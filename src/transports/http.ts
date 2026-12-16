/**
 * HTTP/SSE transport for buildtools-mcp (MOS-220, Phase 6).
 *
 * Adds a second MCP transport so the same server binary can serve hosted
 * agents (not just Claude Desktop). Auth happens in two layers:
 *
 *   1. Express-level bearer-token check — proves the caller is a trusted
 *      MCP client (e.g. the hosted agent gateway). The bearer is read from
 *      `HTTP_BEARER_TOKEN` at boot.
 *   2. Per-session `set_session_credentials` handshake — every SSE session
 *      must hand the server BuildTools credentials before any
 *      BuildTools-bound tool will run for that session. The bearer alone
 *      grants nothing in BuildTools; the credentials live in
 *      `SessionStore` keyed by the SDK-generated `sessionId` and are wiped
 *      on SSE `close`.
 *
 * Per-session BuildTools client:
 *   We construct a brand new `BuildToolsAPI({...})` per session lazily on
 *   first BuildTools-bound tool call (see `resolveApi` below). This keeps
 *   the read-tools' `(args, api) => ToolResult` signature unchanged —
 *   session-awareness is a transport concern, not a tool concern.
 *
 * SDK choice — `SSEServerTransport`:
 *   The MOS-220 contract pins on `SSEServerTransport` (over the newer
 *   `StreamableHTTPServerTransport`) to match the issue's pseudocode and to
 *   minimize migration risk. The SDK deprecates SSE but ships it; we accept
 *   the deprecation warning for Phase 6.
 *
 * Confirmation framework:
 *   The Phase 4 `ConfirmationStore` remains process-local. The Phase 6
 *   contract explicitly defers multi-session isolation of the confirmation
 *   store to a future issue — see `src/confirm/Confirmation.ts` notes. Two
 *   concurrent HTTP sessions could theoretically observe each other's
 *   pending mutation tokens; this is documented and accepted scope.
 */

import express, { type Request, type Response, type NextFunction } from "express";
import { resolveCompany } from "../client/company.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { timingSafeEqual } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server as HttpServer } from "node:http";

import { BuildToolsAPI } from "../client/BuildToolsAPI.js";
import { ConfirmationStore } from "../confirm/index.js";
import { getOperationsManagementApi } from "../operations/factory.js";
import { getSharedMossDb, type MossDb } from "../db/MossDb.js";
import { IdempotencyStore } from "../idempotency/index.js";
import {
  attachmentTools,
  briefTools,
  budgetTools,
  companyTools,
  createMutationTools,
  forecastTools,
  invoiceTools,
  createSessionCredentialsTool,
  customerTools,
  financialTools,
  operationTools,
  projectTools,
  purchaseOrderTools,
  selectionTools,
  taskTools,
  workTrackingTools,
  type ToolContext,
  type ToolDefinition,
} from "../tools/index.js";
import { auditLog, SessionStore, sessionOwnerKey } from "./session-store.js";
import { runWithRequestAuth, currentRequestAuth } from "./request-context.js";
// Type-only import — no runtime edge, so it does not reintroduce the
// import cycle that `session-store.ts` avoids by typing its auth store as
// `unknown`. Lets the cast sites below use the real interface instead of a
// hand-copied fragment that would silently drift if `AuthContext` changed.
import type { AuthContext } from "../auth/resolver.js";

const SSE_ENDPOINT = "/sse";
const MESSAGES_ENDPOINT = "/messages";

/** Options accepted by `startHttpTransport`. Kept narrow for testability. */
export interface HttpTransportOptions {
  /** TCP port to listen on. */
  port: number;
  /** Bearer-token enforced on every HTTP request. */
  bearerToken: string;
  /**
   * Fallback BuildTools tenant when an SSE client omits `tenant` in
   * `set_session_credentials`. Typically `process.env.BUILDTOOLS_TENANT`.
   */
  defaultTenant?: string;
  /**
   * When true, mount the OAuth 2.1 + enrollment routes alongside the
   * MCP transport. The bearer middleware excludes those paths so
   * they can have their own auth. Defaults to the truthiness of
   * `MCP_OAUTH_ENABLED`.
   */
  oauthEnabled?: boolean;
  /**
   * Public origin Claude Desktop will hit (for absolute redirect URLs
   * inside the OAuth flow). Defaults to `MCP_PUBLIC_ORIGIN` env.
   */
  publicOrigin?: string;
  /**
   * Test-only dependency-injection seam: override the bearer → AuthContext
   * resolver. When provided, the OAuth path uses this instead of the
   * Supabase-backed `resolveBearer`, and the web/enrollment routes +
   * credential preload are skipped (no DB required) — which lets the RBAC /
   * owner-binding / filtering behavior be integration-tested in-process
   * without a live Supabase. Production never sets this (see `src/index.ts`).
   */
  authResolver?: (bearer: string) => Promise<AuthContext | null>;
}

/** Handle returned from `startHttpTransport` — exposes the underlying HTTP
 *  server for graceful shutdown in tests. */
export interface HttpTransportHandle {
  /** The express HTTP server. Call `.close()` to shut down. */
  httpServer: HttpServer;
  /** The shared in-memory session store (tests inspect this). */
  sessionStore: SessionStore;
  /** Actual port the server is bound to (useful when `port=0` for tests). */
  port: number;
}

/**
 * Build a per-session MCP `Server` instance with all standard tools PLUS
 * `set_session_credentials`. The dispatcher resolves a `BuildToolsAPI` from
 * the session store on first BuildTools-bound call.
 */
function buildPerSessionServer(opts: {
  sessionId: string;
  sessionStore: SessionStore;
  confirmationStore: ConfirmationStore;
  idempotencyStore: IdempotencyStore;
  defaultTenant?: string;
  /**
   * Phase 6c (MOS-328): when present, audit log writes go to
   * `mcp_audit_log` and rate-limit checks consult `mcp_rate_buckets`.
   * Always undefined for stdio + when MCP_OAUTH_ENABLED is off.
   */
  authDb?: import("../auth/db.js").Db;
}): Server {
  const server = new Server(
    { name: "buildtools-mcp", version: "0.0.1" },
    // listChanged: true tells compliant MCP clients (incl. Claude Desktop)
    // that we may emit `notifications/tools/list_changed` — and that they
    // should re-call tools/list when they see it. Wired up to the
    // `refresh_tools` tool below so users can force a schema refresh
    // from inside a conversation.
    { capabilities: { tools: { listChanged: true } } },
  );

  // PR #82: shared MossDb pool (process-scoped). getSharedMossDb() builds it
  // once on the first session and returns the same pool to every later one.
  // (This line used to call the env factory directly — a NEW pool per
  // SSE session that was never ended; see getSharedMossDb.) Null when
  // MYSQL_* env vars aren't set, in which case the opt-in fast-path tools
  // fall back to HTTP per-project fetches.
  const sharedDb: MossDb | null = getSharedMossDb();

  // Lazy per-session BuildToolsAPI; constructed once credentials are set.
  let apiInstance: BuildToolsAPI | null = null;
  function resolveApi(): BuildToolsAPI {
    if (apiInstance) return apiInstance;
    const creds = opts.sessionStore.get(opts.sessionId);
    if (!creds) {
      throw new Error(
        "No BuildTools credentials for this session. " +
          "Call the `set_session_credentials` tool first with your BuildTools username + password.",
      );
    }
    const company = resolveCompany(creds.tenant, opts.defaultTenant);
    // Build and fully wire a LOCAL instance, then memoize. Assigning the
    // singleton first and attaching afterwards would memoize a half-built
    // client if any attachment step threw — and the `if (apiInstance) return`
    // fast path never retries, so every later call would reuse the broken one.
    const built = new BuildToolsAPI({
      tenant: company,
      baseUrl: `https://${company}.buildtools.app`,
      username: creds.username,
      password: creds.password,
    });
    built.db = sharedDb;
    // The neutral operations adapter (MOS-747), attached alongside the DB fast
    // path so handlers read through one surface that owns both the db-vs-http
    // choice and DT_RowId normalisation.
    built.ops = getOperationsManagementApi(
      { provider: "buildtools" },
      { buildToolsApi: built },
    );
    apiInstance = built;
    return apiInstance;
  }

  // Build the tool registry. `createMutationTools` takes a `() => API`
  // resolver (matches the stdio path).
  //
  // Confirmation subject (third arg) scopes who can consume each
  // confirmation_id. Originally session-scoped (PR #42 hardening), but
  // that broke Claude Desktop's two-step retry — Claude Desktop opens
  // a fresh SSE session per call, so the second call's session can't
  // consume the first call's token. Switched to user-scoped: same
  // identity across sessions consumes; cross-user still denied.
  //   - OAuth/service: AuthContext.user.id (stable across the user's
  //     sessions)
  //   - Legacy bearer (no user): undefined → agnostic (matches stdio,
  //     preserves the pre-Phase-6.5 behaviour for legacy callers)
  const authCtx = opts.sessionStore.getAuth<{
    kind: "human" | "service" | "legacy";
    user: { id: string } | null;
  }>(opts.sessionId);
  const confirmationSubject = authCtx?.user?.id;
  const mutationTools = createMutationTools(
    () => resolveApi(),
    opts.confirmationStore,
    confirmationSubject,
    opts.idempotencyStore,
  );
  const sessionTool = createSessionCredentialsTool({
    sessionStore: opts.sessionStore,
    sessionId: opts.sessionId,
    defaultTenant: opts.defaultTenant,
  });

  const toolsByName: Map<string, ToolDefinition<ToolContext>> = new Map([
    [sessionTool.name, sessionTool] as const,
    ...projectTools.map((t) => [t.name, t] as const),
    ...financialTools.map((t) => [t.name, t] as const),
    ...customerTools.map((t) => [t.name, t] as const),
    ...attachmentTools.map((t) => [t.name, t] as const),
    ...taskTools.map((t) => [t.name, t] as const),
    ...purchaseOrderTools.map((t) => [t.name, t] as const),
    ...companyTools.map((t) => [t.name, t] as const),
    ...workTrackingTools.map((t) => [t.name, t] as const),
    ...operationTools.map((t) => [t.name, t] as const),
    ...selectionTools.map((t) => [t.name, t] as const),
    ...budgetTools.map((t) => [t.name, t] as const),
    ...briefTools.map((t) => [t.name, t] as const),
    ...forecastTools.map((t) => [t.name, t] as const),
    ...invoiceTools.map((t) => [t.name, t] as const),
    ...mutationTools.map((t) => [t.name, t] as const),
  ]);

  // Whether this session authenticated as a non-legacy OAuth/service identity
  // at connect time, read from the connect-time snapshot. This is the
  // fail-closed signal: for such a session, a MISSING per-request auth context
  // means the ALS bridge broke (a bug) — not a legacy/unauthenticated caller —
  // so the handlers deny rather than fall through to "show/allow everything".
  const sessionAuthenticatedAtConnect = (): boolean => {
    const c = opts.sessionStore.getAuth<{ kind: string; user: unknown | null }>(
      opts.sessionId,
    );
    return c !== undefined && c.kind !== "legacy" && c.user !== null;
  };

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    // Filter the advertised tool list by the caller's permissions when
    // we have an OAuth/service AuthContext for THIS request. Legacy
    // bearer sessions (kind=legacy) and the absence of any auth context
    // both fall through to "show everything" — preserves pre-Phase-6
    // behavior so existing clients continue to work during cutover.
    // Read from the per-request context (AsyncLocalStorage), not a session
    // snapshot: the resolver re-reads roles from the DB on every request, so
    // a role change is reflected on the user's next `tools/list`.
    const authCtx = currentRequestAuth();
    // Fail-closed guard: if this session authenticated as a non-legacy
    // OAuth/service identity at connect time but the per-request context is
    // missing, the AsyncLocalStorage bridge did not propagate (a bug, or a
    // future SDK dispatch change). Advertise only the meta tools rather than
    // fall through to the unfiltered "show everything" branch — absence of
    // context must not read as "no auth configured" for an authenticated
    // session. See `sessionAuthenticatedAtConnect`.
    const contextLost = sessionAuthenticatedAtConnect() && !authCtx?.user;
    const shouldFilter =
      authCtx !== undefined && authCtx.kind !== "legacy" && authCtx.user !== null;
    const { hasPermission } = await import("../auth/types.js");
    const tools = Array.from(toolsByName.values());
    const filtered = contextLost
      ? []
      : shouldFilter
        ? tools.filter((t) =>
            hasPermission(authCtx!.user!.permissions, t.permission),
          )
        : tools;
    return {
      tools: [
        {
          name: "ping",
          description:
            "Returns pong. Used to verify the buildtools-mcp server is reachable.",
          inputSchema: { type: "object", properties: {} },
        },
        {
          name: "refresh_tools",
          description:
            "[v1 2026-06-03] Force the MCP client to refresh its tool-list cache. Calls notifications/tools/list_changed on the active session; compliant clients (incl. Claude Desktop) re-fetch tools/list immediately. Use after a schema change when the client appears to have stale tool descriptions or input schemas.",
          inputSchema: { type: "object", properties: {} },
        },
        ...filtered.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
        })),
      ],
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    const sessionId = opts.sessionId;

    // Local helper: write an audit entry to whichever sink applies
    // (Supabase mcp_audit_log when OAuth session is active, otherwise
    // the legacy stderr formatter).
    const writeAudit = async (
      tool: string,
      result: "ok" | "error" | "denied" | "rate_limited",
      errorMessage?: string,
    ): Promise<void> => {
      const ctx = currentRequestAuth();
      if (opts.authDb && ctx && ctx.kind !== "legacy" && ctx.user) {
        const { logAuditEvent } = await import("../auth/audit.js");
        await logAuditEvent(opts.authDb, {
          userId: ctx.user.id,
          tool,
          result,
          errorMessage: errorMessage ?? null,
          tokenId: ctx.tokenId,
          tokenKind: ctx.tokenKind,
        });
      } else {
        auditLog({
          sessionId,
          username:
            ctx?.user?.email ?? opts.sessionStore.get(sessionId)?.username,
          tool,
          result: result === "ok" ? "ok" : "error",
        });
      }
    };

    if (name === "ping") {
      await writeAudit("ping", "ok");
      return { content: [{ type: "text", text: "pong" }] };
    }

    if (name === "refresh_tools") {
      // Fire the standard MCP notification on this session. Compliant
      // clients re-fetch tools/list when they see it. We fire it
      // before responding so the client's protocol state machine
      // sees the notification first.
      try {
        await server.sendToolListChanged();
      } catch (err) {
        process.stderr.write(
          `[http-transport] sendToolListChanged failed: ${(err as Error)?.message ?? err}\n`,
        );
      }
      await writeAudit("refresh_tools", "ok");
      return {
        content: [
          {
            type: "text",
            text:
              "Sent `notifications/tools/list_changed` to this session. " +
              "Your client should refresh its tool-list cache automatically. " +
              "If you still see stale tool descriptions, fully quit and relaunch the client.",
          },
        ],
      };
    }

    const tool = toolsByName.get(name);
    if (!tool) {
      await writeAudit(name, "error", "unknown tool");
      return {
        content: [{ type: "text", text: `**Unknown tool**: ${name}` }],
        isError: true,
      };
    }

    // Permission + rate-limit enforcement (MOS-328 Phase 6b/6c). Both
    // gating rules apply only when the request has an OAuth/service
    // AuthContext; legacy and unauthed sessions are unaffected. Read from
    // the per-request context so enforcement uses freshly-resolved roles.
    const authCtx = currentRequestAuth();
    // Fail-closed: an authenticated session (per the connect snapshot) whose
    // per-request context is missing means the ALS bridge broke — deny rather
    // than skip the gate.
    if (sessionAuthenticatedAtConnect() && !authCtx?.user) {
      await writeAudit(name, "denied", "request auth context unavailable (fail-closed)");
      return {
        content: [
          {
            type: "text",
            text: "**Permission denied**: the authentication context for this request was unavailable. This is an internal error, not a permissions problem — please retry; if it persists, report it.",
          },
        ],
        isError: true,
      };
    }
    if (
      authCtx !== undefined &&
      authCtx.kind !== "legacy" &&
      authCtx.user !== null
    ) {
      const { hasPermission } = await import("../auth/types.js");
      if (!hasPermission(authCtx.user.permissions, tool.permission)) {
        await writeAudit(
          name,
          "denied",
          `requires ${tool.permission}; has ${authCtx.user.permissions.join(",")}`,
        );
        return {
          content: [
            {
              type: "text",
              text:
                `**Permission denied**: tool \`${name}\` requires \`${tool.permission}\`. ` +
                `Your roles grant: ${authCtx.user.permissions.join(", ") || "(none)"}. ` +
                `Ask an admin to upgrade your role at /admin/users.`,
            },
          ],
          isError: true,
        };
      }

      // Rate limit (sliding 1h window). Skip when there's no DB wire.
      if (opts.authDb) {
        const { bucketFor, maxLimitFor, checkAndIncrementBucket } =
          await import("../auth/audit.js");
        const bucket = bucketFor(tool.permission);
        if (bucket) {
          const roleNames = authCtx.user.roles.map((r) => r.name);
          const limit = maxLimitFor(roleNames, bucket);
          const check = await checkAndIncrementBucket(
            opts.authDb,
            authCtx.user.id,
            bucket,
            limit,
          );
          if (!check.allowed) {
            await writeAudit(
              name,
              "rate_limited",
              `bucket=${bucket} count=${check.count}/${check.limit}`,
            );
            return {
              content: [
                {
                  type: "text",
                  text:
                    `**Rate limit exceeded**: you've used ${check.count} of your ${check.limit} per-hour \`${bucket}\` quota. ` +
                    `Try again next hour or ask an admin to raise the cap.`,
                },
              ],
              isError: true,
            };
          }
        }
      }
    }

    // `set_session_credentials` does not need a BuildToolsAPI — it stores
    // credentials so future calls CAN construct one.
    if (name === "set_session_credentials") {
      // `api` is not used by this tool's handler. The handler signature
      // requires the second arg, so pass an un-callable sentinel cast.
      // Safe only because this handler never reads its second argument
      // (`sessions.ts` declares `handler: async (args) => …`). If it ever starts
      // reading `ctx.ops`, this cast erases the type and the failure would be a
      // runtime "cannot read properties of undefined" with no compile signal —
      // change the tool's shape rather than feeding it a fake context.
      const sentinel = undefined as unknown as ToolContext;
      const result = await tool.handler(args, sentinel);
      // Invalidate any cached BuildToolsAPI from a prior handshake so the
      // next BuildTools-bound call reconstructs the client from the new
      // credentials (and discards the old cookie jar). Without this,
      // repeated `set_session_credentials` calls within the same SSE
      // session would silently keep using the original user's session
      // because `resolveApi` is memoised. (HIGH-1, MOS-220 review.)
      if (!result.isError) {
        apiInstance = null;
      }
      await writeAudit(name, result.isError ? "error" : "ok");
      return result as { content: typeof result.content; isError?: boolean };
    }

    // All other tools need an API; surface "no creds yet" as a tool error
    // rather than a transport-level failure so the client can recover.
    let api: BuildToolsAPI;
    try {
      api = resolveApi();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await writeAudit(name, "error", "not authenticated");
      return {
        content: [
          {
            type: "text",
            text:
              `**Session not authenticated**: ${message}\n\n` +
              "Run `set_session_credentials` first.",
          },
        ],
        isError: true,
      };
    }

    // `ops` is attached when the client is built, so this is a real
    // ToolContext rather than a hopeful cast.
    const result = await tool.handler(args, api as ToolContext);
    await writeAudit(name, result.isError ? "error" : "ok");
    return result as { content: typeof result.content; isError?: boolean };
  });

  return server;
}

/**
 * Start the HTTP/SSE transport. Resolves once the server is listening; the
 * returned handle exposes the underlying HTTP server for graceful shutdown.
 *
 * The bearer token is enforced on EVERY request. The token value is never
 * logged: failures emit a plain `Unauthorized` body and a generic stderr
 * line that names the offending route only.
 */
export async function startHttpTransport(
  opts: HttpTransportOptions,
): Promise<HttpTransportHandle> {
  if (!opts.bearerToken || opts.bearerToken.length === 0) {
    throw new Error("HTTP_BEARER_TOKEN must be set when MCP_TRANSPORT=http");
  }
  // Single-company (Moss) by design: refuse to boot if config names another.
  resolveCompany(undefined, opts.defaultTenant ?? process.env.BUILDTOOLS_TENANT);

  const sessionStore = new SessionStore();

  // One process-wide ConfirmationStore. The Phase 4 design is single-tenant;
  // Phase 6's contract defers multi-session isolation explicitly (see
  // file-level docblock and src/confirm/ comments).
  const confirmationStore = new ConfirmationStore();
  const sweepInterval = setInterval(
    () => confirmationStore.sweep(),
    confirmationStore.ttlMilliseconds,
  );
  sweepInterval.unref();

  // Process-wide IdempotencyStore (PR #60). One cache shared across
  // sessions — entries are namespaced by user.id inside the store so
  // cross-session collisions on the same key are impossible. Sweep
  // unref'd so the express process exits cleanly.
  const idempotencyStore = new IdempotencyStore();
  const idemSweep = setInterval(
    () => idempotencyStore.sweep(),
    idempotencyStore.ttlMilliseconds,
  );
  idemSweep.unref();

  // Map sessionId → live SSE transport, used by /messages to route POST bodies
  // back into the right SSE stream.
  const transports = new Map<string, SSEServerTransport>();

  const app = express();

  // Decide whether to mount the OAuth + enrollment routes. We do it
  // before installing the bearer middleware so the middleware can skip
  // the public paths cleanly.
  const oauthEnabled =
    opts.oauthEnabled ??
    /^(1|true|yes)$/i.test(process.env.MCP_OAUTH_ENABLED ?? "");
  let resolverDb: import("../auth/db.js").Db | undefined;
  let oauthEncryptionKey: Buffer | undefined;
  if (oauthEnabled && !opts.authResolver) {
    const publicOrigin =
      opts.publicOrigin ??
      process.env.MCP_PUBLIC_ORIGIN ??
      "https://buildtools-mcp.mossbuildinganddesign.com";
    const { mountWebRoutes } = await import("../web/router.js");
    const handles = await mountWebRoutes(app, { publicOrigin });
    resolverDb = handles.db;
    oauthEncryptionKey = handles.encryptionKey;
    process.stderr.write(
      `[http-transport] OAuth + enrollment routes mounted (origin=${publicOrigin})\n`,
    );
  }

  // Pre-compute the expected `Authorization` header value once, then use
  // `timingSafeEqual` on every request so the comparison does not leak bytes
  // of the bearer via response timing. (MEDIUM-1, MOS-220 review.)
  const expectedAuthHeader = Buffer.from(`Bearer ${opts.bearerToken}`);

  const { isPublicRoute } = await import("../web/router.js");
  const { parseBearerHeader } = await import("../auth/tokens.js");
  const { resolveBearer } = await import("../auth/resolver.js");

  // Bearer-token middleware — applied to MCP routes only. /oauth/*,
  // /enroll/*, and /.well-known/* are exempt; they have their own auth.
  //
  // When OAuth is enabled we route through the resolver, which:
  //   - accepts mcpa_ / mcps_ tokens and attaches an AuthContext to req
  //   - falls back to constant-time legacy bearer compare during the
  //     2-week deprecation window so existing Claude Desktop sessions
  //     keep working until users re-enroll
  //
  // When OAuth is off the behaviour is exactly the pre-Phase-6 path:
  // constant-time compare against HTTP_BEARER_TOKEN, no DB lookups.
  app.use(async (req: Request, res: Response, next: NextFunction) => {
    if (oauthEnabled && isPublicRoute(req.path)) {
      return next();
    }

    if (!oauthEnabled) {
      const presented = Buffer.from(req.headers.authorization ?? "");
      if (
        presented.length !== expectedAuthHeader.length ||
        !timingSafeEqual(presented, expectedAuthHeader)
      ) {
        res.status(401).type("text/plain").send("Unauthorized");
        return;
      }
      return next();
    }

    // OAuth-enabled path.
    const bearer = parseBearerHeader(req.headers.authorization ?? null);
    if (!bearer || (!resolverDb && !opts.authResolver)) {
      res.status(401).type("text/plain").send("Unauthorized");
      return;
    }
    try {
      const ctx = opts.authResolver
        ? await opts.authResolver(bearer)
        : await resolveBearer(bearer, {
            db: resolverDb as import("../auth/db.js").Db,
            legacyBearer: opts.bearerToken,
          });
      if (!ctx) {
        res.status(401).type("text/plain").send("Unauthorized");
        return;
      }
      // Attach so the /sse handler can copy it into the session store
      // and the /messages handler can read it back.
      (req as Request & { auth?: unknown }).auth = ctx;
      next();
    } catch (err) {
      // Resolver hit a DB error — fail closed but log loud so we
      // notice infrastructure issues. Token value never reaches stderr;
      // we only log the error message from the DB lookup.
      process.stderr.write(
        `[http-transport] auth resolver error: ${(err as Error)?.message ?? err}\n`,
      );
      res.status(401).type("text/plain").send("Unauthorized");
    }
  });

  app.get(SSE_ENDPOINT, async (req: Request, res: Response) => {
    const transport = new SSEServerTransport(MESSAGES_ENDPOINT, res);
    const sessionId = transport.sessionId;
    transports.set(sessionId, transport);

    // Phase 6a (MOS-328): if the bearer middleware resolved an
    // AuthContext, persist it on the session so subsequent /messages
    // calls can identify the user without re-resolving. Legacy bearer
    // requests have ctx.kind === 'legacy' (no user) and continue to
    // rely on `set_session_credentials`.
    const ctx = (req as Request & { auth?: unknown }).auth as
      | { kind: "human" | "service" | "legacy"; user?: { id: string; email: string } | null }
      | undefined;
    if (ctx) {
      sessionStore.setAuth(sessionId, ctx);
      // Owner-binding (MOS-631 follow-up): record the connecting principal so
      // `/messages` can reject requests whose bearer resolves to a different
      // identity — a leaked/guessed sessionId alone must not grant a foothold
      // in someone else's session.
      const ownerKey = sessionOwnerKey(ctx);
      if (ownerKey) sessionStore.setOwner(sessionId, ownerKey);

      // Phase 6c: when the session is OAuth-authenticated, transparently
      // pre-load the user's BuildTools credentials from Supabase so
      // tools work without a separate set_session_credentials handshake.
      // We do it best-effort here; a missing/decrypt-failed credential
      // surfaces as the same "not enrolled" error on the first tool call
      // it would have otherwise produced via resolveApi().
      if (
        ctx.kind !== "legacy" &&
        ctx.user &&
        resolverDb &&
        oauthEncryptionKey
      ) {
        try {
          const { getServiceCredentials } = await import("../auth/credentials.js");
          const creds = await getServiceCredentials(
            resolverDb,
            ctx.user.id,
            "buildtools",
            oauthEncryptionKey,
          );
          if (creds) {
            sessionStore.set(sessionId, {
              tenant: resolveCompany(undefined, opts.defaultTenant ?? process.env.BUILDTOOLS_TENANT),
              username: creds.email,
              password: creds.password,
            });
          }
        } catch (err) {
          process.stderr.write(
            `[http-transport] credential preload failed for ${ctx.user.email}: ${(err as Error)?.message ?? err}\n`,
          );
        }
      }
    }

    const server = buildPerSessionServer({
      sessionId,
      sessionStore,
      confirmationStore,
      idempotencyStore,
      defaultTenant: opts.defaultTenant,
      authDb: resolverDb,
    });

    // Clean up the session store + transport map on disconnect. Both events
    // are wired so we cover both client-initiated close and transport errors.
    // A `cleaned` guard makes the double-fire idempotent in a way that
    // survives future extensions to cleanup (today `Map.delete` is itself
    // idempotent, but future cleanup steps may not be). (MEDIUM-3, review.)
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      transports.delete(sessionId);
      sessionStore.delete(sessionId);
    };
    res.on("close", cleanup);
    transport.onclose = cleanup;

    try {
      await server.connect(transport);
    } catch (err) {
      // Connection failed before any tool dispatch — clean up immediately.
      cleanup();
      const message = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[http-transport] sse connect failed: ${message}\n`);
    }
  });

  app.post(MESSAGES_ENDPOINT, async (req: Request, res: Response) => {
    const sessionId = typeof req.query.sessionId === "string" ? req.query.sessionId : undefined;
    if (!sessionId) {
      res.status(400).type("text/plain").send("Missing sessionId query param");
      return;
    }
    const transport = transports.get(sessionId);
    if (!transport) {
      res.status(404).type("text/plain").send("Session not found");
      return;
    }
    // Owner-binding: `/messages` routes only by the `?sessionId=` query param,
    // which is not a secret with bearer-grade handling (it rides in the URL).
    // Reject any request whose bearer resolves to a different principal than
    // the one that opened this session — otherwise a leaked session id would
    // let another caller inject messages into (and drive BuildTools actions
    // under) someone else's session. Unbound sessions (owner key absent, e.g.
    // OAuth disabled) keep the pre-Phase-6 behavior.
    const requestAuth = (req as Request & { auth?: unknown }).auth as
      | AuthContext
      | undefined;
    const ownerKey = sessionStore.getOwner(sessionId);
    if (ownerKey !== undefined && sessionOwnerKey(requestAuth) !== ownerKey) {
      // Audit the attempt server-side (no sessionId/token values — this is a
      // hostile input path), but return the SAME 404 as an unknown session so
      // the status code can't be used to probe whether a given sessionId maps
      // to a live session owned by someone else.
      process.stderr.write(
        "[http-transport] SECURITY: /messages owner-binding rejection — caller identity does not match session owner\n",
      );
      res.status(404).type("text/plain").send("Session not found");
      return;
    }
    // Carry the freshly-resolved request auth into the MCP handlers via
    // AsyncLocalStorage. Permission filtering, the call gate, and audit all
    // read this live context (not a mutable session snapshot), so a role
    // change takes effect on the next request with no reconnect.
    await runWithRequestAuth(requestAuth, () =>
      transport.handlePostMessage(req, res),
    );
  });

  return new Promise<HttpTransportHandle>((resolve, reject) => {
    const httpServer = app.listen(opts.port, () => {
      const address = httpServer.address() as AddressInfo | null;
      const boundPort = address?.port ?? opts.port;
      process.stderr.write(
        `buildtools-mcp HTTP transport listening on :${boundPort}\n`,
      );
      resolve({ httpServer, sessionStore, port: boundPort });
    });
    httpServer.on("error", (err) => reject(err));
  });
}
