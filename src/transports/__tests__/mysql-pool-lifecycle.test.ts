/**
 * MySQL pool lifecycle — guards the connection leak that saturated the
 * BuildTools replica ("Too many connections", 2026-12).
 *
 * The HTTP transport used to call `buildMossDbFromEnv()` inside
 * `buildPerSessionServer`, so EVERY SSE connect created a fresh mysql2 pool
 * (up to 8 connections each) and session cleanup never ended it. Idle
 * connections were kept forever (mysql2's default maxIdle = connectionLimit),
 * so the process climbed to ~140 sockets on :3306 within days of a restart.
 *
 * These tests drive the REAL transport in-process with `mysql2/promise`
 * mocked, open several SSE sessions, and assert the process built exactly one
 * pool with a hard, bounded config — and that the pool is ended on shutdown.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const createPool = vi.fn();
const fakePools: Array<{ end: ReturnType<typeof vi.fn>; query: ReturnType<typeof vi.fn> }> = [];

vi.mock("mysql2/promise", () => {
  createPool.mockImplementation(() => {
    const pool = {
      query: vi.fn(async () => [[{ ok: 1 }], []]),
      execute: vi.fn(async () => [[{ ok: 1 }], []]),
      end: vi.fn(async () => {}),
      on: vi.fn(),
    };
    fakePools.push(pool);
    return pool;
  });
  return { default: { createPool }, createPool };
});

const BEARER = "test-bearer-pool-lifecycle";
const MYSQL_ENV = {
  MYSQL_HOST: "replica.invalid",
  MYSQL_USER: "u",
  MYSQL_PASSWORD: "p",
  MYSQL_DATABASE: "d",
};

describe("MySQL pool lifecycle — HTTP transport", () => {
  const saved: Record<string, string | undefined> = {};
  let handle: Awaited<ReturnType<typeof import("../http.js").startHttpTransport>>;
  let baseUrl: string;

  beforeAll(async () => {
    for (const k of [...Object.keys(MYSQL_ENV), "MCP_OAUTH_ENABLED"]) saved[k] = process.env[k];
    Object.assign(process.env, MYSQL_ENV);
    delete process.env.MCP_OAUTH_ENABLED;
    const { startHttpTransport } = await import("../http.js");
    handle = await startHttpTransport({ port: 0, bearerToken: BEARER });
    baseUrl = `http://127.0.0.1:${handle.port}`;
  });

  afterAll(async () => {
    handle?.httpServer.closeAllConnections?.();
    await new Promise<void>((r) => handle?.httpServer.close(() => r()) ?? r());
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  /** Open an SSE session and wait until the server has wired it (endpoint event). */
  async function openSession(): Promise<AbortController> {
    const ac = new AbortController();
    const res = await fetch(`${baseUrl}/sse`, {
      headers: { Authorization: `Bearer ${BEARER}` },
      signal: ac.signal,
    });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let buf = "";
    while (!buf.includes("sessionId=")) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value);
    }
    expect(buf).toContain("sessionId=");
    return ac;
  }

  it("builds ONE pool for the process, however many SSE sessions connect", async () => {
    const sessions = [];
    for (let i = 0; i < 5; i++) sessions.push(await openSession());
    for (const s of sessions) s.abort();
    // Let the server observe the disconnects and run session cleanup.
    await new Promise((r) => setTimeout(r, 50));

    expect(createPool).toHaveBeenCalledTimes(1);
  });

  it("the pool has a hard connection ceiling, a bounded queue and an idle reaper", () => {
    const cfg = createPool.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(cfg).toBeDefined();
    expect(cfg.connectionLimit).toBeGreaterThan(0);
    expect(cfg.connectionLimit).toBeLessThanOrEqual(10);
    // queueLimit 0 means UNBOUNDED in mysql2 — a stalled replica would then
    // pile up requests without limit.
    expect(cfg.queueLimit).toBeGreaterThan(0);
    expect(cfg.maxIdle).toBeLessThan(cfg.connectionLimit as number);
    expect(cfg.idleTimeout).toBeGreaterThan(0);
  });

  it("closeSharedMossDb ends the pool exactly once and is idempotent", async () => {
    const { closeSharedMossDb } = await import("../../db/MossDb.js");
    await closeSharedMossDb();
    await closeSharedMossDb();
    expect(fakePools).toHaveLength(1);
    expect(fakePools[0]!.end).toHaveBeenCalledTimes(1);
  });
});

describe("MySQL pool lifecycle — replica pool", () => {
  it("is bounded, built once, and ended exactly once on shutdown", async () => {
    const saved = { ...process.env };
    Object.assign(process.env, MYSQL_ENV);
    try {
      const replica = await import("../../client/MysqlReadReplica.js");
      const before = createPool.mock.calls.length;
      expect(await replica.pingReplica()).toBe(true);
      expect(await replica.pingReplica()).toBe(true);
      expect(createPool.mock.calls.length - before).toBe(1);

      const cfg = createPool.mock.calls.at(-1)?.[0] as Record<string, unknown>;
      expect(cfg.connectionLimit).toBeLessThanOrEqual(10);
      expect(cfg.queueLimit).toBeGreaterThan(0);
      expect(cfg.maxIdle).toBeLessThan(cfg.connectionLimit as number);
      expect(cfg.idleTimeout).toBeGreaterThan(0);

      const pool = fakePools.at(-1)!;
      await replica.closeReplicaPool();
      await replica.closeReplicaPool();
      expect(pool.end).toHaveBeenCalledTimes(1);
    } finally {
      process.env = saved;
    }
  });
});

describe("MySQL pool lifecycle — source guard", () => {
  const srcRoot = resolve(fileURLToPath(new URL(".", import.meta.url)), "..", "..");

  function walk(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) return name === "__tests__" ? [] : walk(p);
      return p.endsWith(".ts") ? [p] : [];
    });
  }

  it("no per-call connections: createConnection / getConnection are never used", () => {
    // pool.query()/pool.execute() check a connection out and release it on
    // every path, including errors. A hand-held getConnection() is the shape
    // that leaks when a release is missed, and createConnection() bypasses the
    // pool's ceiling entirely. Neither is needed here; keep it that way.
    const offenders = walk(srcRoot).filter((f) =>
      /\b(createConnection|getConnection)\s*\(/.test(readFileSync(f, "utf8")),
    );
    expect(offenders).toEqual([]);
  });

  it("createPool is called only from the process-level singletons", () => {
    const callers = walk(srcRoot)
      .filter((f) => /\bcreatePool\s*\(/.test(readFileSync(f, "utf8")))
      .map((f) => f.slice(srcRoot.length + 1));
    expect(callers.sort()).toEqual(["client/MysqlReadReplica.ts", "db/MossDb.ts"]);
  });

  it("transports never call the pool factory directly — they take the shared pool", () => {
    for (const f of ["transports/http.ts", "transports/stdio.ts"]) {
      expect(readFileSync(join(srcRoot, f), "utf8")).not.toMatch(/buildMossDbFromEnv\s*\(/);
    }
  });
});
