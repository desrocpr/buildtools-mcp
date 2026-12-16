/**
 * Adapter conformance (MOS-747).
 *
 * Phase 3 rewrites ~150 tool tests onto the mock adapter. From that point on, a
 * green test proves the tool works *against the mock* — which is only useful if
 * the mock and the real adapter agree. Where they diverge, a test passes and
 * production breaks, which is worse than having no mock at all.
 *
 * So this file pins the places the two MUST behave identically, and documents
 * the places they legitimately cannot.
 */

import { describe, expect, it } from "vitest";

import {
  assertStatusFilterSupported,
  toDatatableParams,
  type GridName,
} from "../adapters/buildtools/query.js";
import { MockOperationsApi } from "../adapters/mock.js";
import { BuildToolsOperationsAdapter } from "../adapters/buildtools/adapter.js";
import type { BuildToolsAPI } from "../../client/BuildToolsAPI.js";
import type { RawWriteAttempt } from "../../client/types.js";
import type { OperationsManagementApi } from "../types.js";

/** Every grid reachable through the interface, and its list method. */
const GRIDS: Array<{ grid: GridName; call: keyof MockOperationsApi }> = [
  { grid: "projects", call: "getProjects" },
  { grid: "companies", call: "getCompanies" },
  { grid: "purchaseOrders", call: "getPurchaseOrders" },
  { grid: "tasks", call: "getTasks" },
  { grid: "rfis", call: "getRFIs" },
  { grid: "services", call: "getServices" },
  { grid: "users", call: "getUsers" },
  { grid: "certificates", call: "getCertificates" },
  { grid: "dailyLogs", call: "getDailyLogs" },
  { grid: "weeklyReports", call: "getWeeklyReports" },
  { grid: "workDays", call: "getWorkDays" },
];

describe("status filtering: mock and BuildTools adapter agree on throw-vs-filter", () => {
  it.each(GRIDS)(
    "$grid behaves the same in both adapters",
    async ({ grid, call }) => {
      // Ask the real translator whether this grid supports status filtering.
      let realThrows = false;
      try {
        assertStatusFilterSupported(grid);
      } catch {
        realThrows = true;
      }

      // Ask the mock the same question by actually calling it.
      const mock = new MockOperationsApi({ [grid]: [{ id: 1, status: 1 }] });
      const invoke = mock[call] as (q: unknown) => Promise<unknown>;
      let mockThrows = false;
      try {
        await invoke.call(mock, { status: 1 });
      } catch {
        mockThrows = true;
      }

      // The point of the file: identical failure surface. A mock that filtered
      // where production throws would make a Phase 3 test green and the real
      // call explode.
      expect(mockThrows).toBe(realThrows);

      // The block above asks the TRANSLATOR, not the adapter, so it cannot see
      // an adapter method wired to the wrong grid or skipping the check. Ask
      // the real adapter the same question by calling it, over a back end that
      // answers every read with an empty grid.
      const backend = new Proxy(
        {},
        { get: () => async () => ({ data: [], recordsTotal: 0 }) },
      );
      const adapter = new BuildToolsOperationsAdapter({
        db: backend,
        ...(backend as object),
      } as unknown as BuildToolsAPI);
      let adapterThrows = false;
      try {
        await (
          (adapter as unknown as Record<string, (q: unknown) => Promise<unknown>>)[call as string]
        ).call(adapter, {
          status: 1,
        });
      } catch {
        adapterThrows = true;
      }
      expect(adapterThrows).toBe(mockThrows);
    },
  );

  it("confirms the verified/unverified split is what we think it is", () => {
    // Guards against someone "fixing" a throw by guessing a column index.
    expect(() => toDatatableParams("projects", { status: 1 })).not.toThrow();
    expect(() => toDatatableParams("tasks", { status: 1 })).not.toThrow();
    expect(() => toDatatableParams("companies", { status: 1 })).not.toThrow();
    expect(() => toDatatableParams("changeOrders", { status: 1 })).not.toThrow();

    for (const grid of [
      "purchaseOrders",
      "rfis",
      "services",
      "users",
      "certificates",
      "dailyLogs",
      "weeklyReports",
      "workDays",
    ] as GridName[]) {
      expect(() => toDatatableParams(grid, { status: 1 })).toThrow(
        /not verified/,
      );
    }
  });
});

describe("non-status facets are accepted by both on every grid", () => {
  it.each(GRIDS)("$grid accepts search and paging", async ({ grid, call }) => {
    expect(() =>
      toDatatableParams(grid, { search: "x", limit: 5, offset: 1 }),
    ).not.toThrow();

    const mock = new MockOperationsApi({ [grid]: [{ id: 1, name: "x" }] });
    const invoke = mock[call] as (q: unknown) => Promise<unknown>;
    await expect(
      invoke.call(mock, { search: "x", limit: 5, offset: 1 }),
    ).resolves.toBeDefined();
  });
});

describe("documented divergences", () => {
  // These are NOT bugs in the mock — they are places the mock cannot faithfully
  // model the back ends, recorded so a green mock-backed test is not read as
  // proof about production.

  it("search scope: the mock matches any string field; the DB path does not", () => {
    // MossDb.getProjects ignores search entirely (no search[value] handling),
    // and MossDb.getCompanies/getTasks narrow to specific columns via SQL LIKE.
    // So a passing mock search test says nothing about the DB fast path — which
    // is the production path whenever MYSQL_* is configured.
    const mock = new MockOperationsApi({
      projects: [{ id: 1, city: "Fairfax" }],
    });

    // The mock finds it by a non-name field. MossDb would not.
    return mock
      .getProjects({ search: "fairfax" })
      .then((r) => {
        expect((r as { data: unknown[] }).data).toHaveLength(1);
      });
  });

  it("recordsTotal: the mock reports the filtered count, not a grand total", () => {
    // Real DataTables envelopes carry recordsTotal (unfiltered grand total)
    // distinct from recordsFiltered. Every current call site reads
    // `recordsFiltered ?? recordsTotal ?? rows.length`, so this is invisible
    // today — but code that reads recordsTotal expecting "how many exist"
    // would get the filtered count from the mock.
    const mock = new MockOperationsApi({
      projects: [
        { id: 1, name: "a" },
        { id: 2, name: "b" },
      ],
    });

    return mock.getProjects({ search: "a" }).then((r) => {
      const env = r as { recordsTotal: number; recordsFiltered: number };
      expect(env.recordsTotal).toBe(env.recordsFiltered);
    });
  });
});

describe("writes: mock and BuildTools adapter agree on the outcome vocabulary", () => {
  // The mock does NOT imitate BuildTools' wire format — the classifier owns
  // that, and classify.test.ts covers it. What must agree is the SHAPE of what
  // comes back, because that is what tool handlers branch on. A mock that only
  // ever returned `ok` would let the ambiguity branch ship untested, which is
  // the branch that exists to stop duplicate writes.

  it("returns ok with an id, and the row becomes readable", async () => {
    const mock = new MockOperationsApi();

    const outcome = await mock.createProject({ name: "Katchmark" });

    expect(outcome.status).toBe("ok");
    // A write that claims success must be visible to the next read. Asserting
    // only the return value would pass against a mock that recorded nothing.
    const rows = (await mock.getProjects({ search: "Katchmark" })) as {
      data: unknown[];
    };
    expect(rows.data).toHaveLength(1);
  });

  it("returns failed with a reason, and does NOT record the row", async () => {
    const mock = new MockOperationsApi();
    mock.scriptWrites("projects", ["failed"]);

    const outcome = await mock.createProject({ name: "Rejected" });

    expect(outcome.status).toBe("failed");
    const rows = (await mock.getProjects({})) as { data: unknown[] };
    expect(rows.data).toHaveLength(0);
  });

  it("returns ambiguous carrying a probe the caller can act on", async () => {
    const mock = new MockOperationsApi();
    mock.scriptWrites("changeOrders", ["ambiguous"]);

    const outcome = await mock.createChangeOrder({
      name: "Extra tile",
      projectId: 1,
    });

    expect(outcome.status).toBe("ambiguous");
    // Without a probe, "ambiguous" tells a caller to worry and not what to do.
    expect(outcome.status === "ambiguous" && outcome.probe).toEqual({
      kind: "search",
      resource: "changeOrders",
      query: "Extra tile",
    });
  });

  it("never throws for a scripted refusal — the contract is return-not-throw", async () => {
    // A throw would put the caller back where the boolean contract left them:
    // unable to tell refused from unknown.
    const mock = new MockOperationsApi();
    mock.scriptWrites("projects", ["failed", "ambiguous"]);

    await expect(mock.createProject({ name: "a" })).resolves.toBeDefined();
    await expect(mock.createProject({ name: "b" })).resolves.toBeDefined();
  });
});

describe("bulk writes: `ok` means applied, not 'everything succeeded'", () => {
  // The reading that had to be fixed before ~20 methods each picked one
  // implicitly. A batch that moved 7 of 10 rows is an APPLIED call with a
  // partial result — not a failure. Collapsing it into a boolean loses the
  // only number the caller can act on.

  it("reports a partial as ok with counts, not as a failure", async () => {
    const mock = new MockOperationsApi({
      purchaseOrders: [{ id: 1, status: 1 }, { id: 2, status: 1 }],
    });

    const outcome = await mock.transitionPurchaseOrders({
      purchaseOrderIds: [1, 2, 999], // 999 does not exist
      status: 2,
    });

    expect(outcome.status).toBe("ok");
    expect(outcome.status === "ok" && outcome.data).toEqual({
      succeeded: 2,
      failed: 1,
    });
  });

  it("actually moves the rows, so a follow-up read sees the new status", async () => {
    // Asserting only the counts would pass against a mock that changed
    // nothing — the same blind spot a call-spy has.
    const mock = new MockOperationsApi({
      purchaseOrders: [{ id: 1, status: 1 }],
    });

    await mock.transitionPurchaseOrders({ purchaseOrderIds: [1], status: 5 });

    const rows = (await mock.getPurchaseOrders({})) as {
      data: Array<Record<string, unknown>>;
    };
    expect(rows.data[0]?.status).toBe(5);
  });

  it("carries an ambiguous transition's probe, which names the ids to re-read", async () => {
    const mock = new MockOperationsApi({ purchaseOrders: [{ id: 1, status: 1 }] });
    mock.scriptWrites("purchaseOrders", ["ambiguous"]);

    const outcome = await mock.transitionPurchaseOrders({
      purchaseOrderIds: [1, 2],
      status: 2,
    });

    expect(outcome.status).toBe("ambiguous");
    // For a transition there is no new record to search for — the ids the
    // caller already holds ARE the reconcile handle.
    expect(outcome.status === "ambiguous" && outcome.probe).toEqual({
      kind: "search",
      resource: "purchaseOrders",
      query: "1,2",
    });
  });
});

// ---------------------------------------------------------------------------
// Writes, against BOTH adapters. The block further up scripts the mock and
// compares it with itself; the real adapter's classification was only reached
// through the tool tests. Here the same scenario goes to each and the outcome
// vocabulary is compared.
// ---------------------------------------------------------------------------

const attempt = (status: number, json?: unknown): RawWriteAttempt =>
  json === undefined
    ? { dispatched: true, status, body: "" }
    : { dispatched: true, status, body: "{}", json };

function realAdapter(raw: Record<string, () => Promise<RawWriteAttempt>>): OperationsManagementApi {
  return new BuildToolsOperationsAdapter({ db: null, ...raw } as unknown as BuildToolsAPI);
}

describe("writes: the BuildTools adapter yields the same outcomes as the mock", () => {
  type Scenario = "ok" | "failed" | "ambiguous";

  const CASES: Array<{
    name: string;
    resource: string;
    call: (api: OperationsManagementApi) => ReturnType<OperationsManagementApi["createProject"]>;
    rawName: string;
    responses: Record<Scenario, RawWriteAttempt>;
  }> = [
    {
      name: "createProject",
      resource: "projects",
      call: (api) => api.createProject({ name: "Katchmark" }),
      rawName: "createProjectRaw",
      responses: {
        ok: attempt(200, { r: 1, projectId: 77 }),
        failed: attempt(422, { e: { name: ["Name is required"] } }),
        ambiguous: attempt(500),
      },
    },
    {
      name: "createChangeOrder",
      resource: "changeOrders",
      call: (api) => api.createChangeOrder({ name: "Extra tile", projectId: 1 }),
      rawName: "createChangeOrderRaw",
      responses: {
        ok: attempt(200, { result: "success", id: 9 }),
        failed: attempt(422, { e: { name: ["Name is required"] } }),
        ambiguous: attempt(500),
      },
    },
  ];

  for (const c of CASES) {
    for (const scenario of ["ok", "failed", "ambiguous"] as Scenario[]) {
      it(`${c.name}: a ${scenario} write is reported identically`, async () => {
        const mock = new MockOperationsApi();
        if (scenario !== "ok") mock.scriptWrites(c.resource as never, [scenario]);
        const real = realAdapter({
          [c.rawName]: async () => c.responses[scenario],
        });

        const m = await c.call(mock);
        const r = await c.call(real);

        expect(r.status).toBe(m.status);
        expect(r.status).toBe(scenario);
        if (scenario === "ok") {
          // Both must hand back the id of the record they created.
          expect(m.status === "ok" && m.data.id).toBeDefined();
          expect(r.status === "ok" && r.data.id).toBeDefined();
        }
        if (scenario === "ambiguous") {
          // Both must carry a probe for the same resource, or the caller has
          // nothing to reconcile with.
          expect(r.status === "ambiguous" && r.probe).toMatchObject({
            kind: "search",
            resource: c.resource,
            query: expect.any(String),
          });
          expect(m.status === "ambiguous" && m.probe).toMatchObject({
            kind: "search",
            resource: c.resource,
          });
        }
        if (scenario === "failed") {
          expect(r.status === "failed" && typeof r.reason).toBe("string");
          expect(m.status === "failed" && typeof m.reason).toBe("string");
        }
      });
    }
  }
});
