/**
 * End-to-end tests of the tools over the DB fast path — the path production
 * runs — with no database: the real `MossDb` and the real BuildTools
 * operations adapter, over a fake mysql2 pool that EMULATES the replica
 * (it applies the project scope and the LIKE columns the real SQL would).
 *
 * WHY THIS FILE EXISTS — the tool tests stub `ops` with HTTP-shaped rows, so
 * two regressions shipped green: `list_services` rendered `#?` for every id
 * (the formatter read `info`/`DT_RowId`, which the DB row lacks) and
 * `project_status_brief` reported "Change orders unavailable" for every
 * project (it sent a search to a grid that refuses searches). Both are
 * properties of MossDb's ROW SHAPE and CONTRACT, which a stub cannot have.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ToolContext } from "../projects.js";

interface Row {
  [k: string]: unknown;
}

const db: {
  calls: Array<{ sql: string; params: unknown[] }>;
  tasks: Row[];
  purchase_orders: Row[];
  change_orders: Row[];
  rfis: Row[];
  services: Row[];
  statements: Row[];
} = {
  calls: [],
  tasks: [],
  purchase_orders: [],
  change_orders: [],
  rfis: [],
  services: [],
  statements: [],
};

/** Columns each list query's LIKE predicates cover (mirrors the SQL in MossDb). */
const LIKE_FIELDS: Record<string, string[]> = {
  tasks: ["name", "description"],
  purchase_orders: ["name", "project_name", "company_name"],
  rfis: ["subject", "description", "project_name"],
  services: ["name", "number", "project_name"],
};

function listTable(sql: string): keyof typeof LIKE_FIELDS | "change_orders" | null {
  if (/FROM tasks t\b/.test(sql)) return "tasks";
  if (/FROM purchase_orders po\b/.test(sql)) return "purchase_orders";
  if (/FROM change_orders co\b/.test(sql)) return "change_orders";
  if (/FROM rfis r\b/.test(sql)) return "rfis";
  if (/FROM services s\b/.test(sql)) return "services";
  return null;
}

function respond(sql: string, params: unknown[]): Row[] {
  const table = listTable(sql);
  if (table) {
    const filterParams = params.slice(0, -1);
    let rows: Row[] = (db as unknown as Record<string, Row[]>)[table];
    let i = 0;
    if (/project_id = \?/.test(sql)) {
      const pid = Number(filterParams[i++]);
      rows = rows.filter((r) => r.project_id === pid);
    }
    if (/LIKE \?/.test(sql)) {
      const term = String(filterParams[i]).replace(/%/g, "").toLowerCase();
      const fields = table === "change_orders" ? [] : LIKE_FIELDS[table];
      rows = rows.filter((r) =>
        fields.some((f) => String(r[f] ?? "").toLowerCase().includes(term)),
      );
    }
    return rows;
  }
  if (/FROM projects p\s+WHERE p\.id = \?/.test(sql)) {
    return [
      { id: 100002, name: "Jones Addition", status: 6, budget_total: 100000, address: "1 Main", city: "X", state: "MD" },
    ];
  }
  if (/SUM\(total\)/.test(sql)) return [{ approved_total: 0 }];
  if (/FROM financial_statements/.test(sql)) return db.statements;
  return [];
}

vi.mock("mysql2/promise", () => {
  const createPool = vi.fn(() => ({
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      db.calls.push({ sql, params });
      return [respond(sql, params), []];
    }),
    on: vi.fn(),
    end: vi.fn(async () => {}),
  }));
  return { default: { createPool }, createPool };
});

import { MossDb } from "../../db/MossDb.js";
import { buildBuildToolsOperationsAdapter } from "../../operations/adapters/buildtools/adapter.js";
import { projectStatusBriefTool } from "../briefs.js";
import { listChangeOrdersTool, listFinancialStatementsTool } from "../financial.js";
import { listServicesTool } from "../operations.js";

function ctx(): ToolContext {
  const api = { db: new MossDb({ host: "h", user: "u", password: "p", database: "d" }) };
  return {
    ops: buildBuildToolsOperationsAdapter(api as never),
  } as unknown as ToolContext;
}

function textOf(r: { content: Array<{ type: string; text?: string }> }): string {
  return r.content.map((c) => c.text ?? "").join("");
}

beforeEach(() => {
  db.calls = [];
  db.tasks = [];
  db.purchase_orders = [];
  db.change_orders = [];
  db.rfis = [];
  db.services = [];
  db.statements = [];
});

describe("list_services on the DB path", () => {
  it("renders each service's real id, not #?", async () => {
    db.services = [
      { id: 311, project_id: 9, project_name: "Null 1 Addition", status: 1, name: "Seal steps", number: 4, due_date: null, created_at: null },
      { id: 312, project_id: 9, project_name: "Null 1 Addition", status: 1, name: "Paint", number: 5, due_date: null, created_at: null },
    ];
    const text = textOf(await listServicesTool.handler({}, ctx()));
    expect(text).toContain("- #311 ");
    expect(text).toContain("- #312 ");
    expect(text).not.toContain("#?");
  });

  it("renders the project name from the DB's project_name column", async () => {
    db.services = [
      { id: 311, project_id: 9, project_name: "Null 1 Addition", status: 1, name: "Seal steps", number: 4, due_date: null, created_at: null },
    ];
    const text = textOf(await listServicesTool.handler({}, ctx()));
    expect(text).toContain("project: Null 1 Addition");
  });
});

describe("project_status_brief on the DB path", () => {
  const OTHER_PROJECT = 555;

  it("change orders are fetched by project id and reported, not 'unavailable'", async () => {
    db.change_orders = [
      { id: 1, project_id: 100002, project_name: "Jones Addition", status: 3, name: "Skylight", number: 1, total: 2000 },
      { id: 2, project_id: OTHER_PROJECT, project_name: "Jones Addition Phase 2", status: 3, name: "Other CO", number: 1, total: 9999 },
    ];
    const text = textOf(
      await projectStatusBriefTool.handler(
        { project_ids: [100002], include: ["change_orders"] },
        ctx(),
      ),
    );
    expect(text).not.toContain("Change orders unavailable");
    expect(text).toContain("Skylight");
    expect(text).not.toContain("Other CO");
    // The grid refuses searches; the brief must never have sent one.
    const coQuery = db.calls.find((c) => /FROM change_orders co\b/.test(c.sql));
    expect(coQuery).toBeDefined();
    expect(coQuery!.sql).toContain("co.project_id = ?");
    expect(coQuery!.sql).not.toContain("LIKE");
  });

  it("tasks are scoped by project id: the project name is not searched in task text", async () => {
    db.tasks = [
      { id: 1, project_id: 100002, project_name: "Jones Addition", name: "Order roof tiles", status: 1, priority: 1, due_date: null },
      { id: 2, project_id: OTHER_PROJECT, project_name: "Jones Addition Phase 2", name: "Other project task", status: 1, priority: 1, due_date: null },
    ];
    const text = textOf(
      await projectStatusBriefTool.handler(
        { project_ids: [100002], include: ["tasks"] },
        ctx(),
      ),
    );
    expect(text).toContain("Open tasks**: 1");
    expect(text).toContain("Order roof tiles");
    expect(text).not.toContain("Other project task");
    const q = db.calls.find((c) => /FROM tasks t\b/.test(c.sql))!;
    expect(q.sql).toContain("t.project_id = ?");
    expect(q.sql).not.toContain("LIKE");
  });

  it("purchase orders and RFIs of a similarly named project do not leak in", async () => {
    db.purchase_orders = [
      { id: 1, project_id: 100002, project_name: "Jones Addition", company_name: "Acme", name: "Plumbing", status: 2, total: 4500 },
      { id: 2, project_id: OTHER_PROJECT, project_name: "Jones Addition Phase 2", company_name: "Acme", name: "Foreign PO", status: 2, total: 7000 },
      // Numeric DB status 3 = Confirmed (locked) and 4 = Rejected: neither is "open".
      { id: 3, project_id: 100002, project_name: "Jones Addition", company_name: "Acme", name: "Locked PO", status: 3, total: 1000 },
      { id: 4, project_id: 100002, project_name: "Jones Addition", company_name: "Acme", name: "Rejected PO", status: 4, total: 1000 },
    ];
    db.rfis = [
      { id: 1, project_id: 100002, project_name: "Jones Addition", subject: "Roof pitch", status: 1, priority: 1, number: "R-1" },
      { id: 2, project_id: OTHER_PROJECT, project_name: "Jones Addition Phase 2", subject: "Foreign RFI", status: 1, priority: 1, number: "R-9" },
    ];
    const text = textOf(
      await projectStatusBriefTool.handler(
        { project_ids: [100002], include: ["purchase_orders", "rfis"] },
        ctx(),
      ),
    );
    expect(text).toContain("Open POs**: 1");
    expect(text).toContain("Plumbing");
    expect(text).not.toContain("Foreign PO");
    expect(text).not.toContain("Locked PO");
    expect(text).not.toContain("Rejected PO");
    expect(text).not.toContain("Foreign RFI");
  });

  it("billing counts a 'To Pay' statement as billed (the DB's label for sent-unpaid)", async () => {
    db.statements = [
      { id: 1, name: "Draw 1", status: 4, amount: 30000, paid_amount: 0, to_pay_at: "2026-02-15", paid_at: null },
    ];
    const text = textOf(
      await projectStatusBriefTool.handler(
        { project_ids: [100002], include: ["billing"] },
        ctx(),
      ),
    );
    expect(text).toMatch(/\$30,000/);
    expect(text).not.toMatch(/Billing unavailable/);
  });
});

describe("list_change_orders on the DB path", () => {
  it("renders each of the project's change orders by id, status label, name and total", async () => {
    db.change_orders = [
      { id: 21, project_id: 100002, project_name: "Jones Addition", status: 3, name: "Skylight upgrade", number: 4, total: 2000, created_at: null },
      { id: 22, project_id: 100002, project_name: "Jones Addition", status: 1, name: "Tile change", number: 5, total: 800, created_at: null },
      { id: 23, project_id: 555, project_name: "Other", status: 3, name: "Not mine", number: 1, total: 1, created_at: null },
    ];
    const text = textOf(await listChangeOrdersTool.handler({ project_id: 100002 }, ctx()));
    expect(text).toContain("**2 change orders** for project #100002");
    expect(text).toContain("- #21 [Approved] Skylight upgrade (#4) — $ 2,000.00");
    expect(text).toContain("- #22 [Draft] Tile change (#5) — $ 800.00");
    expect(text).not.toContain("Not mine");
    const q = db.calls.find((c) => /FROM change_orders co\b/.test(c.sql))!;
    expect(q.params[0]).toBe(100002);
  });
});

describe("list_financial_statements on the DB path", () => {
  beforeEach(() => {
    db.statements = [
      { id: 1, name: "Deposit", status: 6, amount: 10000, paid_amount: 10000, to_pay_at: "2026-01-01", paid_at: "2026-01-05" },
      { id: 2, name: "Draw 2", status: 4, amount: 5000, paid_amount: 0, to_pay_at: "2026-02-01", paid_at: null },
      { id: 3, name: "Draw 3", status: 5, amount: 4000, paid_amount: 1000, to_pay_at: "2026-03-01", paid_at: null },
      { id: 4, name: "Draw 4", status: 1, amount: 3000, paid_amount: 0, to_pay_at: "2026-04-01", paid_at: null },
    ];
  });

  it("lists every statement with the DB's real labels when unfiltered", async () => {
    const text = textOf(await listFinancialStatementsTool.handler({ project_id: 100002 }, ctx()));
    expect(text).toContain("**4 financial statements**");
    for (const label of ["Paid", "To Pay", "Partly Paid", "Draft"]) expect(text).toContain(`| ${label} |`);
  });

  it.each([
    ["To Pay", "Draw 2", ["Deposit", "Draw 3", "Draw 4"]],
    ["Partly Paid", "Draw 3", ["Deposit", "Draw 2", "Draw 4"]],
    ["Paid", "Deposit", ["Draw 2", "Draw 3", "Draw 4"]],
    ["Draft", "Draw 4", ["Deposit", "Draw 2", "Draw 3"]],
  ])("status %s matches only its own statements", async (status, wanted, unwanted) => {
    const text = textOf(await listFinancialStatementsTool.handler({ project_id: 100002, status }, ctx()));
    expect(text).toContain("**1 financial statement**");
    expect(text).toContain(wanted);
    for (const other of unwanted) expect(text).not.toContain(other);
  });

  it("offers only statuses a statement can actually carry", () => {
    const schema = listFinancialStatementsTool.inputSchema as {
      properties: { status: { enum: string[] } };
    };
    // Every offered value (bar the "All" sentinel) must be a label MossDb emits.
    expect(schema.properties.status.enum.sort()).toEqual(
      ["All", "Draft", "Paid", "Partly Paid", "To Pay", "Unknown"].sort(),
    );
    expect(listFinancialStatementsTool.description).not.toMatch(/Pending|Partial\b|\bSent\b/);
  });
});
