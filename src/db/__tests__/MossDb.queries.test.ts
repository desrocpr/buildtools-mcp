/**
 * Hermetic tests for the MossDb fast path (the path production uses).
 *
 * WHY THIS FILE EXISTS — the SQL behaviour of MossDb was pinned only by
 * `*.live.test.ts` suites that need MYSQL_HOST, so a plain `npm test` could
 * delete the search wiring, the status wiring, the group_concat hook, the
 * company relation fields or the PO aliases and stay green (11 such mutations
 * were applied in the 2026-12-15 release test and none turned a test red).
 *
 * These tests drive the real `MossDb` over a recording fake of mysql2's pool:
 * no socket is opened. Each one asserts what was SENT to the database (SQL
 * fragment + bound parameters) and what the method RETURNED for canned rows.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

interface Recorded {
  sql: string;
  params: unknown[];
}

const state: {
  calls: Recorded[];
  respond: (sql: string, params: unknown[]) => unknown[];
  pools: Array<{ on: ReturnType<typeof vi.fn>; query: ReturnType<typeof vi.fn> }>;
} = { calls: [], respond: () => [], pools: [] };

vi.mock("mysql2/promise", () => {
  const createPool = vi.fn(() => {
    const pool = {
      query: vi.fn(async (sql: string, params: unknown[] = []) => {
        state.calls.push({ sql, params });
        return [state.respond(sql, params), []];
      }),
      on: vi.fn(),
      end: vi.fn(async () => {}),
    };
    state.pools.push(pool);
    return pool;
  });
  return { default: { createPool }, createPool };
});

import { MossDb } from "../MossDb.js";

function makeDb(): MossDb {
  return new MossDb({ host: "h", user: "u", password: "p", database: "d" });
}

/** The single query the last call issued. */
function last(): Recorded {
  const c = state.calls[state.calls.length - 1];
  if (!c) throw new Error("no query was issued");
  return c;
}

/** Bound parameters minus the trailing LIMIT. */
function filterParams(c: Recorded): unknown[] {
  return c.params.slice(0, -1);
}

beforeEach(() => {
  state.calls = [];
  state.pools = [];
  state.respond = () => [];
});

describe("MossDb — connection hook", () => {
  it("raises group_concat_max_len on every new connection", () => {
    makeDb();
    const pool = state.pools[0];
    const onCall = pool.on.mock.calls.find((c) => c[0] === "connection");
    expect(onCall, "a 'connection' handler must be registered").toBeDefined();
    const conn = { query: vi.fn() };
    (onCall![1] as (c: typeof conn) => void)(conn);
    expect(conn.query).toHaveBeenCalledTimes(1);
    expect(String(conn.query.mock.calls[0][0])).toMatch(
      /SET SESSION group_concat_max_len\s*=\s*32768/,
    );
  });
});

describe("MossDb.getProjects — search and status wiring", () => {
  it("no filters: only the base status range, limit bound last", async () => {
    await makeDb().getProjects({ length: 25 });
    const c = last();
    expect(c.sql).toContain("p.status BETWEEN 1 AND 20");
    expect(c.sql).not.toContain("LIKE");
    expect(c.sql).not.toContain("p.status IN");
    expect(c.params).toEqual([25]);
  });

  it("search term reaches the SQL as three LIKE predicates (name, address, city)", async () => {
    await makeDb().getProjects({ "search[value]": "Katchmark" });
    const c = last();
    expect(c.sql).toContain("p.name LIKE ?");
    expect(c.sql).toContain("p.address LIKE ?");
    expect(c.sql).toContain("p.city LIKE ?");
    expect(filterParams(c)).toEqual(["%Katchmark%", "%Katchmark%", "%Katchmark%"]);
  });

  it("single status code filters on p.status with a bound code", async () => {
    await makeDb().getProjects({ "columns[1][search][value]": "6" });
    const c = last();
    expect(c.sql).toContain("p.status IN (?)");
    expect(filterParams(c)).toEqual([6]);
  });

  it("pipe-joined status codes become an IN list", async () => {
    await makeDb().getProjects({ "columns[1][search][value]": "5|6|7|8" });
    const c = last();
    expect(c.sql).toContain("p.status IN (?, ?, ?, ?)");
    expect(filterParams(c)).toEqual([5, 6, 7, 8]);
  });

  it("search and status combine, status params first", async () => {
    await makeDb().getProjects({
      "search[value]": "x",
      "columns[1][search][value]": "6",
    });
    expect(filterParams(last())).toEqual([6, "%x%", "%x%", "%x%"]);
  });

  it("an unparseable status throws instead of returning unfiltered rows", async () => {
    await expect(
      makeDb().getProjects({ "columns[1][search][value]": "Active" }),
    ).rejects.toThrow(/status filter/);
    expect(state.calls).toHaveLength(0);
  });

  it("returns id, status_id and the duration label from the rows", async () => {
    state.respond = () => [{ id: 7, name: "Smith", status: 6, duration_days: 30 }];
    const out = await makeDb().getProjects<{ data: Array<Record<string, unknown>> }>();
    expect(out.data[0]).toMatchObject({
      id: 7,
      name: "Smith",
      status: 6,
      status_id: 6,
      schedule_published_duration: "30 days",
    });
  });
});

describe("MossDb.getTasks — search, status and project wiring", () => {
  it("status column 1 filters t.status with bound codes", async () => {
    await makeDb().getTasks({ "columns[1][search][value]": "1|2" });
    const c = last();
    expect(c.sql).toContain("t.status IN (?, ?)");
    expect(filterParams(c)).toEqual([1, 2]);
  });

  it("project id scopes by t.project_id", async () => {
    await makeDb().getTasks({ "PR[]": "100002" });
    const c = last();
    expect(c.sql).toContain("t.project_id = ?");
    expect(filterParams(c)).toEqual([100002]);
  });

  it("search matches task name/description, NOT the project name", async () => {
    await makeDb().getTasks({ "search[value]": "tile" });
    const c = last();
    expect(c.sql).toContain("t.name LIKE ?");
    expect(c.sql).toContain("t.description LIKE ?");
    expect(c.sql).not.toContain("p.name LIKE");
  });

  it("rows carry project_id and project_name for per-project filtering", async () => {
    state.respond = () => [
      { id: 1, project_id: 9, project_name: "Nine", name: "T", status: 1, priority: 1 },
    ];
    const out = await makeDb().getTasks<{ data: Array<Record<string, unknown>> }>();
    expect(out.data[0]).toMatchObject({ id: 1, project_id: 9, project_name: "Nine" });
  });
});

describe("MossDb.getCompanies — type, status, search and relations", () => {
  it.each([
    ["Customer", 1],
    ["Subcontractor", 2],
    ["Vendor", 3],
    ["vendor", 3],
  ])("type name %s filters c.type = %i", async (name, code) => {
    await makeDb().getCompanies({ "columns[3][search][value]": name });
    const c = last();
    expect(c.sql).toContain("c.type = ?");
    expect(filterParams(c)).toEqual([code]);
  });

  it("a numeric type code is still accepted (legacy column 1)", async () => {
    await makeDb().getCompanies({ "columns[1][search][value]": "2" });
    expect(last().sql).toContain("c.type = ?");
    expect(filterParams(last())).toEqual([2]);
  });

  it("several type names (pipe form) become an IN list, not a dropped filter", async () => {
    await makeDb().getCompanies({
      "columns[3][search][value]": "Vendor|Subcontractor",
      "columns[3][search][regex]": "true",
    });
    const c = last();
    expect(c.sql).toContain("c.type IN (?, ?)");
    expect(filterParams(c)).toEqual([3, 2]);
  });

  it("an unknown type name throws rather than returning every company", async () => {
    await expect(
      makeDb().getCompanies({ "columns[3][search][value]": "Banana" }),
    ).rejects.toThrow(/company type/i);
    expect(state.calls).toHaveLength(0);
  });

  it("status column 0 filters c.status", async () => {
    await makeDb().getCompanies({ "columns[0][search][value]": "1" });
    const c = last();
    expect(c.sql).toContain("c.status IN (?)");
    expect(filterParams(c)).toEqual([1]);
  });

  it("search matches name, email and address only", async () => {
    await makeDb().getCompanies({ "search[value]": "acme" });
    const c = last();
    expect(c.sql).toContain("(c.name LIKE ? OR c.email LIKE ? OR c.address LIKE ?)");
    expect(filterParams(c)).toEqual(["%acme%", "%acme%", "%acme%"]);
  });

  it("selects the main-contact and budget-relation joins and maps them onto rows", async () => {
    state.respond = () => [
      {
        id: 5, name: "Acme", type: 3, type_name: "Vendor", status: 1,
        main_contact: "Ann Lee", budget_relations: "7031 - Tile, 7030 - Paint",
      },
    ];
    const out = await makeDb().getCompanies<{ data: Array<Record<string, unknown>> }>();
    const c = last();
    expect(c.sql).toContain("companies_users");
    expect(c.sql).toContain("companies_budget_categories");
    expect(c.sql).toContain("AS main_contact");
    expect(c.sql).toContain("AS budget_relations");
    expect(out.data[0]).toMatchObject({
      id: 5,
      main_contact: "Ann Lee",
      budget_relations: "7031 - Tile, 7030 - Paint",
    });
  });

  it("missing relations render as empty strings, not undefined", async () => {
    state.respond = () => [{ id: 5, name: "Acme", type: 3, status: 1 }];
    const out = await makeDb().getCompanies<{ data: Array<Record<string, unknown>> }>();
    expect(out.data[0].main_contact).toBe("");
    expect(out.data[0].budget_relations).toBe("");
  });
});

describe("MossDb.getPurchaseOrders — HTTP-shape aliases", () => {
  it("emits info (the PO id) and company alongside id/company_name", async () => {
    state.respond = () => [
      { id: 42, project_id: 9, project_name: "Nine", company_name: "Acme", status: 2, name: "PO", number: 3, total: 10 },
    ];
    const out = await makeDb().getPurchaseOrders<{ data: Array<Record<string, unknown>> }>();
    expect(out.data[0]).toMatchObject({
      id: 42,
      info: 42,
      company: "Acme",
      company_name: "Acme",
      project_id: 9,
    });
  });

  it("scopes by project and searches name/project/company", async () => {
    await makeDb().getPurchaseOrders({ "PR[]": 9, "search[value]": "z" });
    const c = last();
    expect(c.sql).toContain("po.project_id = ?");
    expect(c.sql).toContain("po.name LIKE ? OR p.name LIKE ? OR c.name LIKE ?");
    expect(filterParams(c)).toEqual([9, "%z%", "%z%", "%z%"]);
  });
});

describe("MossDb.getChangeOrders — scoping and the search refusal", () => {
  it("refuses a search instead of returning unfiltered rows", async () => {
    await expect(
      makeDb().getChangeOrders({ "search[value]": "Smith Residence" }),
    ).rejects.toThrow(/cannot honour search/);
    expect(state.calls).toHaveLength(0);
  });

  it("scopes by co.project_id and keeps the numeric status", async () => {
    state.respond = () => [
      { id: 3, project_id: 9, project_name: "Nine", status: 3, name: "Skylight", number: 2, total: 1500 },
    ];
    const out = await makeDb().getChangeOrders<{ data: Array<Record<string, unknown>> }>({
      "PR[]": 9,
    });
    const c = last();
    expect(c.sql).toContain("co.project_id = ?");
    expect(filterParams(c)).toEqual([9]);
    expect(out.data[0]).toMatchObject({ info: 3, status: 3, name: "Skylight", project_name: "Nine" });
    expect(out.data[0].total).toContain("1,500.00");
  });
});

describe("MossDb.getRFIs / getServices — search columns", () => {
  it("RFI search includes the project name", async () => {
    await makeDb().getRFIs({ "search[value]": "Smith" });
    const c = last();
    expect(c.sql).toContain("r.subject LIKE ? OR r.description LIKE ? OR p.name LIKE ?");
    expect(filterParams(c)).toEqual(["%Smith%", "%Smith%", "%Smith%"]);
  });

  it("services search matches name, number and project name", async () => {
    await makeDb().getServices({ "search[value]": "Smith" });
    const c = last();
    expect(c.sql).toContain("s.name LIKE ?");
    expect(c.sql).toContain("s.number LIKE ?");
    expect(c.sql).toContain("p.name LIKE ?");
    expect(filterParams(c)).toEqual(["%Smith%", "%Smith%", "%Smith%"]);
  });

  it("service rows carry id and project_name", async () => {
    state.respond = () => [{ id: 11, project_id: 9, project_name: "Nine", status: 1, name: "Svc", number: 4 }];
    const out = await makeDb().getServices<{ data: Array<Record<string, unknown>> }>();
    expect(out.data[0]).toMatchObject({ id: 11, project_name: "Nine", name: "Svc" });
  });
});

describe("MossDb.getWorkDays — project name", () => {
  it("joins projects and returns project_name (the renderer reads it)", async () => {
    state.respond = () => [
      { id: 1, project_id: 9, project_name: "Nine", is_working_day: 1, type: 1, start_date: null, end_date: null },
    ];
    const out = await makeDb().getWorkDays<{ data: Array<Record<string, unknown>> }>({ "PR[]": 9 });
    const c = last();
    expect(c.sql).toMatch(/JOIN projects p ON p\.id = wd\.project_id/);
    expect(c.sql).toContain("p.name AS project_name");
    expect(c.sql).toContain("wd.project_id = ?");
    expect(filterParams(c)).toEqual([9]);
    expect(out.data[0]).toMatchObject({ id: 1, project_id: 9, project_name: "Nine" });
  });
});

describe("MossDb — grids with no searchable columns refuse a search", () => {
  it.each([
    ["getDailyLogs"],
    ["getWeeklyReports"],
    ["getWorkDays"],
    ["getChangeOrders"],
  ] as const)("%s throws on a search", async (method) => {
    const db = makeDb() as unknown as Record<string, (o: unknown) => Promise<unknown>>;
    await expect(db[method]({ "search[value]": "x" })).rejects.toThrow(/cannot honour search/);
    expect(state.calls).toHaveLength(0);
  });
});
