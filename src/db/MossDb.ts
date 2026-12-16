/**
 * MossDb — read-only adapter against BuildTools' MySQL read replica
 * (PR #82). Mirrors the read-shape of BuildToolsAPI exactly so tool
 * handlers can swap to DB transparently when MYSQL_* credentials are
 * configured.
 *
 * Schema source: live probe 2026-06-28 against `moss-online-replica`.
 * Tables: projects, schedule_tasks, schedule_published, change_orders,
 * financial_statements, projects_users, users, budgets, budget_categories,
 * purchase_orders, selections, budgets_items.
 *
 * Status enum reminders:
 *   - projects.status: 1=Templates, 2=On Hold, 3=Warranty, 4=Completed,
 *     5=Nexus, 6=Omega, 7=Invicta, 8=Alpha, 10=Maintenance Plans,
 *     12=Cancelled, 14=Excluded Reporting
 *   - change_orders.status: 1=Draft, 2=Pending, 3=Approved, 4=Rejected (verified 2026-08-21)
 *   - selections.status: 1=Open, 2=Selected, 3=Approved, 4=Rejected, 5=Complete
 *     (verified against the replica 2026-08-21 — NO status 6 exists. The header block that
 *      previously said "4=Approved, 5=Purchased, 6=Rejected" was shifted by one; see the map.)
 *   - financial_statements.status: 1=Draft, 2=?, 4=Sent unpaid (paid_amount=0),
 *     5=Partly Paid, 6=Paid (verified live 2026-06-28)
 *   - users.role: 1=Core Admin, 2=Employee, 3=Client, 4=Company Rep
 *   - purchase_orders.status: 1=Draft, 2=Sent, 3=Confirmed, 4=Rejected
 *
 * Authorization note: this adapter reads with full DB privileges — no
 * per-user BT permission filtering. Acceptable for the internal Moss
 * MCP because the tool itself is gated by OAuth and only employees
 * have access. Do NOT use this adapter for tools that need per-user
 * row-level security.
 */

import mysql from "mysql2/promise";
import type { Pool, RowDataPacket } from "mysql2/promise";

import { UnsupportedQueryError } from "../operations/errors.js";

export interface MossDbConfig {
  host: string;
  port?: number;
  user: string;
  password: string;
  database: string;
  ssl?: { rejectUnauthorized: boolean };
  connectionLimit?: number;
}

// ---------------------------------------------------------------------------
// Status mapping helpers — translate DB tinyints into the HTTP-wrapper labels
// so existing tool code that string-matches on "Sent" / "Paid" / "Approved"
// keeps working unchanged.
// ---------------------------------------------------------------------------

/**
 * Raw `financial_statements.status` → the label BuildTools renders.
 *
 * VERIFIED against the live system by pulling statements of each code from the
 * replica and reading what the HTTP grid showed for those same ids:
 *
 *   1 -> "Draft"        2 -> "Unknown"   (BT itself has no label; 1 row exists)
 *   4 -> "To Pay"       5 -> "Partly Paid"        6 -> "Paid"
 *
 * The code ALONE decides the label — paid amount does not refine it. Checked at
 * the boundaries that matter: code 5 fully paid still renders "Partly Paid",
 * code 5 with a negative paid amount still renders "Partly Paid", and code 6
 * with nothing paid still renders "Paid". All 123 code-4 rows are unpaid, so
 * that branch never had another case to serve.
 *
 * This previously mapped 4 to "Sent" and 2 to "Pending" — neither is a label
 * BuildTools produces. `uncollected_invoices` and `list_financial_statements`
 * both display this string.
 */
const FS_STATUS_LABELS: Record<number, string> = {
  1: "Draft",
  2: "Unknown",
  4: "To Pay",
  5: "Partly Paid",
  6: "Paid",
};
const FS_SENT_STATUSES = new Set([4, 5, 6]); // populate sent_date for these

function fsStatusLabel(code: number, _paid: number, _amount: number): string {
  // Paid/amount are accepted for signature parity with the HTTP wrapper but are
  // deliberately unused: the live check above shows the status code alone
  // decides the rendered label. The previous refinement produced labels
  // BuildTools never shows.
  return FS_STATUS_LABELS[code] ?? `Unknown(${code})`;
}

const CO_STATUS_LABELS: Record<number, string> = {
  1: "Draft",
  2: "Pending",
  3: "Approved",
  4: "Rejected",
};

// VERIFIED against the replica 2026-08-21 — the previous map was shifted by one and reported
// REJECTED picks as "Approved", the worst possible direction:
//
//   status | count | approved_date | rejected_date
//      1   |  2241 |             1 | 0
//      2   |  1595 |            40 | 0
//      3   |  9615 |          9033 | 0     <- Approved (was labelled "Selected")
//      4   |    31 |             0 | 31    <- Rejected (was labelled "APPROVED")
//      5   |  4258 |          4258 | 0     <- downstream of approval, 100% carry approved_date
//
// There is NO status 6, so the old "Rejected" label could never be applied to anything.
// Labels follow BuildToolsAPI.ts's STATUS_MAP — the vocabulary parsed from the live UI, i.e. what
// a human actually sees — which is also what listSelections' status filter already offers. Before
// this, filtering "Complete" matched nothing and filtering "Approved" returned the rejected picks.
const SELECTION_STATUS_LABELS: Record<number, string> = {
  1: "Open",
  2: "Selected",
  3: "Approved",
  4: "Rejected",
  5: "Complete",
};

function selectionStatusLabel(code: number): string {
  return SELECTION_STATUS_LABELS[code] ?? `Status${code}`;
}

function mmddyyyy(d: Date | string | null | undefined): string {
  if (!d) return "";
  const dt = d instanceof Date ? d : new Date(d);
  if (Number.isNaN(dt.getTime())) return "";
  const mm = String(dt.getMonth() + 1).padStart(2, "0");
  const dd = String(dt.getDate()).padStart(2, "0");
  return `${mm}/${dd}/${dt.getFullYear()}`;
}

function fmtDuration(days: number): string {
  return `${days} days`;
}

function fmtUsdStr(n: number): string {
  return `$ ${n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

// ---------------------------------------------------------------------------
// MossDb
// ---------------------------------------------------------------------------

/**
 * Company type name → BuildTools numeric code.
 *
 * The HTTP grid filters by role NAME; the replica stores a numeric `type`.
 * Mapping here keeps the neutral `companyType` facet meaning one thing on both
 * back ends.
 */
const COMPANY_TYPE_CODES: Record<string, number> = {
  customer: 1,
  subcontractor: 2,
  vendor: 3,
};


/**
 * Build a search WHERE fragment for a set of columns.
 *
 * WHY THIS EXISTS — five list methods on this adapter silently ignored
 * `search[value]`. The HTTP path honours it, so whenever MYSQL_* is configured
 * (i.e. production) a searched read returned the first N rows UNFILTERED, and
 * the tool rendered them as matches. `list_projects` with a `query` argument was
 * live-affected: searching "Katchmark" returned an arbitrary project list with
 * no error and no client-side fallback.
 */
export function searchClause(
  opts: Record<string, unknown>,
  columns: string[],
): { sql: string | null; params: string[] } {
  const term = String(opts["search[value]"] ?? "").trim();
  if (term === "" || columns.length === 0) return { sql: null, params: [] };
  const like = `%${term}%`;
  return {
    sql: `(${columns.map((c) => `${c} LIKE ?`).join(" OR ")})`,
    params: columns.map(() => like),
  };
}

/**
 * Refuse a search this method cannot honour.
 *
 * The alternative — ignoring it — is how the bug above stayed invisible: a
 * filter that silently stops filtering returns plausible rows and no error.
 * Failing loudly means the next person to wire a search arg to one of these
 * grids finds out immediately instead of shipping wrong results.
 */
export function rejectUnsupportedSearch(
  opts: Record<string, unknown>,
  method: string,
): void {
  if (String(opts["search[value]"] ?? "").trim() !== "") {
    throw new UnsupportedQueryError(
      `MossDb.${method} cannot honour search[value] — no searchable columns are ` +
        "mapped for this grid. Returning unfiltered rows would silently present " +
        "them as matches; add the columns to this method instead.",
    );
  }
}


/**
 * Build a status filter from the DataTables column-search param.
 *
 * WHY THIS EXISTS — this adapter ignored the status filter entirely, and so
 * does BuildTools over HTTP (verified live: sending
 * `columns[1][search][value]=5|6|7|8` with the regex flag returns byte-identical
 * rows to an unfiltered request, while `length` IS honoured — so the params
 * arrive and the column filter specifically is discarded, almost certainly
 * because BT's own UI also sends `columns[i][data]`/`[name]` definitions that
 * map an index to a field, and this client sends only the search value).
 *
 * Net effect before this fix: `list_projects` with status "Active" returned
 * EVERY project — 333 Completed among them — under a header reading
 * "(status: Active)". Same for `list_tasks`.
 *
 * Accepts both wire forms the tool layer emits: a single code ("6") and the
 * pipe-joined multi-code form used with the regex flag ("5|6|7|8").
 *
 * FAILS LOUD on a value it cannot parse. The first version returned
 * `{sql: null}` for unparseable input — silently dropping the filter, which is
 * the exact failure this function was written to eliminate, and inconsistent
 * with `rejectUnsupportedSearch` directly above. "Absent" and "garbage" are
 * different questions and must not share an answer.
 */
export function statusClause(
  opts: Record<string, unknown>,
  column: number,
  sqlColumn: string,
): { sql: string | null; params: number[] } {
  const raw = opts[`columns[${column}][search][value]`];
  if (raw === undefined || raw === null) return { sql: null, params: [] };

  // An empty value means "no filter selected", not "status 0" — `Number("")`
  // is 0 and passes Number.isFinite, which would have produced `IN (0)` and
  // matched nothing. `searchClause` already treats empty this way.
  const text = String(raw).trim();
  if (text === "") return { sql: null, params: [] };

  const parts = text.split("|").map((p) => p.trim());
  const codes = parts.map(Number).filter((n) => Number.isFinite(n));

  if (codes.length !== parts.length) {
    throw new UnsupportedQueryError(
      `MossDb: status filter "${text}" is not a valid code or pipe-joined code list. ` +
        "Dropping it would silently return unfiltered rows and present them as " +
        "filtered — the bug this filter exists to prevent.",
    );
  }
  if (codes.length > MAX_STATUS_CODES) {
    throw new Error(
      `MossDb: status filter carries ${codes.length} codes (max ${MAX_STATUS_CODES}).`,
    );
  }

  return {
    sql: `${sqlColumn} IN (${codes.map(() => "?").join(", ")})`,
    params: codes,
  };
}

/**
 * Upper bound on codes in one status filter.
 *
 * Every caller today is bounded by a small static enum→code map, but this is an
 * exported helper taking an untyped bag, and `ListQuery.status` is an unbounded
 * array — so it defends itself rather than trusting every future caller.
 */
const MAX_STATUS_CODES = 64;

export class MossDb {
  private pool: Pool;

  constructor(cfg: MossDbConfig) {
    this.pool = mysql.createPool({
      host: cfg.host,
      port: cfg.port ?? 3306,
      user: cfg.user,
      password: cfg.password,
      database: cfg.database,
      ssl: cfg.ssl ?? { rejectUnauthorized: false },
      // Hard ceiling for the WHOLE process: this pool is a singleton (see
      // getSharedMossDb). The replica's max_connections is shared with
      // every other BuildTools reader (Power BI, the dashboard), so keep it
      // small.
      connectionLimit: cfg.connectionLimit ?? 8,
      waitForConnections: true,
      // 0 would mean UNBOUNDED: a stalled replica would let callers pile up
      // without limit. Past this, getConnection rejects fast and the tool
      // renders an error instead of hanging.
      queueLimit: 100,
      // mysql2's default maxIdle equals connectionLimit, i.e. idle sockets
      // are never reaped. Keep two warm and close the rest after 60s idle.
      maxIdle: 2,
      idleTimeout: 60_000,
      enableKeepAlive: true,
    });

    // Raise GROUP_CONCAT's output cap on every connection.
    //
    // The default is 1024 bytes, and `getCompanies` was hitting it on real
    // data: 15 of 1,098 companies exceeded it (largest 1,922 bytes), and MySQL
    // truncates mid-entry and reports it only as a WARNING — which mysql2 does
    // not surface, so the caller silently received a corrupted list. The tool
    // layer reads the FIRST entry, which survives, so nothing looked broken.
    this.pool.on("connection", (conn) => {
      conn.query("SET SESSION group_concat_max_len = 32768");
    });
  }

  async ping(): Promise<void> {
    const [rows] = await this.pool.query<RowDataPacket[]>("SELECT 1 AS ok");
    if (!rows[0]) throw new Error("ping returned no rows");
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.pool.end();
  }

  private closed = false;

  // -------------------------------------------------------------------------
  // Projects
  // -------------------------------------------------------------------------

  /**
   * Mirrors BuildToolsAPI.getProject for read paths used by briefs /
   * forecasts / invoices. Computes `budget_revised` as the working
   * budget total + sum of approved CO totals (matching BT's HTTP shape,
   * verified live for Katchmark: $575,000 + $90,124.94 = $665,124.94).
   */
  async getProject<T = Record<string, unknown>>(id: number | string): Promise<T | null> {
    const projectId = Number(id);
    if (!Number.isFinite(projectId) || projectId <= 0) return null;
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT p.id, p.name, p.status, p.budget_total, p.address, p.city, p.state,
              p.financial_amounts, p.financial_payments, p.financial_balance
         FROM projects p
        WHERE p.id = ?
        LIMIT 1`,
      [projectId],
    );
    const p = rows[0];
    if (!p) return null;
    const [coRows] = await this.pool.query<RowDataPacket[]>(
      `SELECT COALESCE(SUM(total), 0) AS approved_total
         FROM change_orders
        WHERE project_id = ? AND status = 3 AND deleted_at IS NULL`,
      [projectId],
    );
    const approved = Number(coRows[0]?.approved_total ?? 0);
    const budgetRevised = Number(p.budget_total) + approved;

    // PM list: projects_users with role = 2 (Employee)
    // PR #82 fix: DISTINCT — projects_users can have multiple rows per
    // user (different role/config combos), causing the PM list to show
    // duplicates ("Elizabeth Maughan, Elizabeth Maughan").
    const [pmRows] = await this.pool.query<RowDataPacket[]>(
      `SELECT DISTINCT u.first_name, u.last_name
         FROM projects_users pu
         JOIN users u ON u.id = pu.user_id
        WHERE pu.project_id = ? AND pu.role = 2 AND pu.deleted = 0
        ORDER BY u.first_name`,
      [projectId],
    );
    const managers = pmRows
      .map((r) => `${r.first_name ?? ""} ${r.last_name ?? ""}`.trim())
      .filter(Boolean)
      .join(", ");

    // schedule_published_duration: latest is_published_last snapshot's
    // span in days (max(end_date) - min(start_date) on its tasks)
    const [durRows] = await this.pool.query<RowDataPacket[]>(
      `SELECT DATEDIFF(MAX(st.end_date), MIN(st.start_date)) AS duration_days
         FROM schedule_tasks st
         JOIN schedule_published sp ON sp.id = st.published_id
        WHERE st.project_id = ? AND sp.is_published_last = 1`,
      [projectId],
    );
    const durationDays = durRows[0]?.duration_days;

    const result: Record<string, unknown> = {
      id: p.id,
      name: p.name ?? `#${p.id}`,
      status: p.status,
      status_id: p.status,
      budget_revised: fmtUsdStr(budgetRevised),
      address: p.address ?? "",
      city: p.city ?? "",
      state: p.state ?? "",
      managers,
      schedule_published_duration: durationDays != null ? fmtDuration(Number(durationDays)) : "-",
    };
    return result as T;
  }

  /**
   * Mirrors BuildToolsAPI.getProjects for the team-enumeration path used
   * by briefs / forecasts / invoices. Returns project rows including the
   * `schedule_published_duration` field that the team-resolution path
   * filters on.
   */
  async getProjects<T = { data: Array<Record<string, unknown>> }>(
    opts: Record<string, unknown> = {},
  ): Promise<T> {
    const limit = Math.max(1, Math.min(Number(opts["length"] ?? 100), 500));
    // The HTTP grid's global search spans the displayed columns; name/address/
    // city is the closest faithful equivalent here.
    const search = searchClause(opts, ["p.name", "p.address", "p.city"]);
    // Column 1 is the projects grid's status column.
    const status = statusClause(opts, 1, "p.status");
    // Built as a list, like every other method here. An earlier fix computed
    // `search` and then interpolated nothing into the query — the clause was
    // dead and the search silently kept returning unfiltered rows. Assembling
    // the predicates in one place makes that failure mode structural rather
    // than a matter of remembering to interpolate.
    const where: string[] = ["p.status BETWEEN 1 AND 20"];
    const params: unknown[] = [];
    if (status.sql) {
      where.push(status.sql);
      params.push(...status.params);
    }
    if (search.sql) {
      where.push(search.sql);
      params.push(...search.params);
    }

    // One query: join projects to the latest published-snapshot duration
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT
         p.id, p.name, p.status,
         dur.duration_days
       FROM projects p
       LEFT JOIN (
         SELECT st.project_id, DATEDIFF(MAX(st.end_date), MIN(st.start_date)) AS duration_days
           FROM schedule_tasks st
           JOIN schedule_published sp ON sp.id = st.published_id
          WHERE sp.is_published_last = 1
          GROUP BY st.project_id
       ) dur ON dur.project_id = p.id
       WHERE ${where.join(" AND ")}
       ORDER BY p.id DESC
       LIMIT ?`,
      [...params, limit],
    );
    const data = rows.map((r) => ({
      id: r.id,
      DT_RowId: `row_${r.id}`,
      name: r.name ?? `#${r.id}`,
      status: r.status,
      status_id: r.status,
      schedule_published_duration: r.duration_days != null ? fmtDuration(Number(r.duration_days)) : "-",
    }));
    return { data } as T;
  }

  // -------------------------------------------------------------------------
  // Financial statements
  // -------------------------------------------------------------------------

  async getFinancialStatements(projectId: number | string): Promise<{
    statusCount: Record<string, number>;
    statements: Array<{
      id: string;
      name: string;
      status: string;
      amount: number;
      paid: number;
      balance: number;
      date: string;
      sent_date: string;
    }>;
  }> {
    const pid = Number(projectId);
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT id, name, status, amount, paid_amount, to_pay_at, paid_at
         FROM financial_statements
        WHERE project_id = ?
        ORDER BY to_pay_at ASC, id ASC`,
      [pid],
    );
    const statusCount: Record<string, number> = {};
    const statements = rows.map((r) => {
      const amount = Number(r.amount);
      const paid = Number(r.paid_amount);
      const balance = Math.round((amount - paid) * 100) / 100;
      const status = fsStatusLabel(Number(r.status), paid, amount);
      statusCount[status] = (statusCount[status] ?? 0) + 1;
      const date = mmddyyyy(r.to_pay_at);
      return {
        id: String(r.id),
        name: r.name ?? "",
        status,
        amount,
        paid,
        balance,
        date,
        sent_date: FS_SENT_STATUSES.has(Number(r.status)) ? date : "",
      };
    });
    return { statusCount, statements };
  }

  // -------------------------------------------------------------------------
  // Change orders
  // -------------------------------------------------------------------------

  /**
   * Mirrors BuildToolsAPI.getChangeOrders. The HTTP wrapper accepts a
   * `PR[]` param for project scoping; here we accept the same opt shape
   * and translate to a SQL filter. Numeric status preserved (1/2/3/4)
   * to match what the HTTP datatable row exposes.
   */
  async getChangeOrders<T = { data: Array<Record<string, unknown>>; recordsTotal?: number }>(
    opts: Record<string, unknown> = {},
  ): Promise<T> {
    // No searchable columns are mapped for this grid, and silently ignoring a
    // search is how `list_change_orders` came to return portfolio-wide rows for
    // a single-project request.
    rejectUnsupportedSearch(opts, "getChangeOrders");
    const projectId = opts["PR[]"];
    const limit = Math.max(1, Math.min(Number(opts["length"] ?? 50), 500));
    // PR #82 fix: qualify deleted_at with co.* — projects table also
    // has a deleted_at column, making the unqualified ref ambiguous.
    const where: string[] = ["co.deleted_at IS NULL"];
    const params: unknown[] = [];
    if (projectId !== undefined && projectId !== null) {
      where.push("co.project_id = ?");
      params.push(Number(projectId));
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT co.id, co.project_id, co.status, co.name, co.number, co.approved_number,
              co.total, co.approved_date, co.created_at,
              p.name AS project_name
         FROM change_orders co
         JOIN projects p ON p.id = co.project_id
         ${whereSql}
         ORDER BY co.id DESC
         LIMIT ?`,
      [...params, limit],
    );
    const data = rows.map((r) => ({
      DT_RowId: `row_${r.id}`,
      status: r.status, // numeric, matches HTTP wrapper
      info: r.id,
      project_name: r.project_name,
      number: r.number,
      approved_number: r.approved_number,
      name: r.name ?? "",
      total: fmtUsdStr(Number(r.total)),
      dates: r.approved_date ? mmddyyyy(r.approved_date) : "-",
      created_at: r.created_at ? mmddyyyy(r.created_at) : "",
    }));
    return { data, recordsTotal: data.length } as T;
  }

  // -------------------------------------------------------------------------
  // Schedule (DHTMLX-shape)
  // -------------------------------------------------------------------------

  async getSchedule(
    projectId: number | string,
    kind: "working" | "published" = "working",
  ): Promise<{
    tasks: Array<Record<string, unknown> & {
      id: number;
      project_id: number;
      parent: number | null;
      text: string;
      type: string;
      start_date: string;
      duration: number;
      progress: number;
      hide_client: number;
    }>;
    links: Array<Record<string, unknown>>;
    hide_client?: number;
  }> {
    const pid = Number(projectId);
    const join = kind === "published"
      ? `INNER JOIN schedule_published sp ON sp.id = st.published_id AND sp.is_published_last = 1`
      : "";
    const where = kind === "working"
      ? "st.project_id = ? AND st.published_id IS NULL"
      : "st.project_id = ?";
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT st.id, st.project_id, st.parent, st.text, st.type,
              st.start_date, st.duration, st.progress, st.hide_client,
              st.budget_category_id, bc.name AS budget_category_name,
              st.locations_room_id, st.published_id, st.published_task_id
         FROM schedule_tasks st
         LEFT JOIN budget_categories bc ON bc.id = st.budget_category_id
         ${join}
        WHERE ${where}
        ORDER BY st.start_date ASC, st.id ASC`,
      [pid],
    );
    const tasks = rows.map((r) => {
      // DB type tinyint: 1=Task, 2=Project (group/root), 3=Milestone
      // DHTMLX strings: "task", "project", "milestone"
      const typeStr = r.type === 2 ? "project" : r.type === 3 ? "milestone" : "task";
      return {
        id: Number(r.id),
        project_id: Number(r.project_id),
        parent: r.parent != null ? Number(r.parent) : null,
        text: r.text ?? "",
        type: typeStr,
        start_date: r.start_date ? new Date(r.start_date).toISOString().slice(0, 19).replace("T", " ") : "",
        duration: Number(r.duration ?? 0),
        progress: Number(r.progress ?? 0),
        hide_client: Number(r.hide_client ?? 0),
        budget_category: r.budget_category_name ?? null,
        budget_category_full_name: r.budget_category_name ?? null,
        locations_room: null,
        published_id: r.published_id ?? null,
        published_task_id: r.published_task_id ?? null,
      };
    });
    return { tasks, links: [], hide_client: 0 };
  }

  // -------------------------------------------------------------------------
  // Budget (project-scoped, cells[9]=Sent POs total per category — matches
  // the HTTP shape that forecasts.ts + briefs.ts depend on)
  // -------------------------------------------------------------------------

  async getBudget(projectId: number | string): Promise<{
    items: Array<{
      id: string;
      categoryId: string;
      name: string;
      isAllowance: boolean;
      publishedBudget: number;
      workingBudget: number;
      approvedCOs: number;
      publishedRevised: number;
      workingRevised: number;
      cells: string[];
    }>;
    columns: string[];
  }> {
    const pid = Number(projectId);
    // PR #85: rewrite as grouped LEFT JOINs instead of per-row correlated
    // subqueries. With ~100 budget rows × 2 subqueries each, the original
    // shape was ~200 sub-queries per call (~2s). The grouped joins below
    // execute the PO + CO aggregates ONCE each per project (~50ms total).
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT b.id, b.budget_category_id,
              bc.code AS category_code, bc.name AS category_name,
              b.amount_published, b.amount_working,
              b.fees_published, b.fees_working,
              b.allowance,
              COALESCE(po_agg.sent_po_total, 0)  AS sent_po_total,
              COALESCE(co_agg.approved_co_total, 0) AS approved_co_total
         FROM budgets b
         LEFT JOIN budget_categories bc ON bc.id = b.budget_category_id
         LEFT JOIN (
           -- Sent PO totals per budget category (Sent/Confirmed, excluding
           -- CO-attached POs which are tracked through CO instead).
           SELECT poi.budget_category_id, SUM(poi.total) AS sent_po_total
             FROM purchase_orders po
             INNER JOIN purchase_orders_items poi
                     ON poi.purchase_order_id = po.id
            WHERE po.project_id = ? AND po.status >= 2 AND po.change_order_id IS NULL
            GROUP BY poi.budget_category_id
         ) po_agg ON po_agg.budget_category_id = b.budget_category_id
         LEFT JOIN (
           -- Approved CO impact per budget category. Includes fees.
           SELECT coi.budget_category_id,
                  SUM(coi.total + COALESCE(coi.fees_total, 0)) AS approved_co_total
             FROM change_orders co
             INNER JOIN change_orders_items coi
                     ON coi.change_order_id = co.id
            WHERE co.project_id = ? AND co.status = 3 AND co.deleted_at IS NULL
            GROUP BY coi.budget_category_id
         ) co_agg ON co_agg.budget_category_id = b.budget_category_id
        WHERE b.project_id = ?
          AND b.deleted_working = 0
        ORDER BY bc.code ASC`,
      [pid, pid, pid],
    );
    // Some BT budget rows have category_code "" — derive a display name
    // from code + name like "1010 - Design".
    const items = rows.map((r) => {
      const fullName = [r.category_code, r.category_name].filter(Boolean).join(" - ") || (r.category_name ?? "");
      const publishedBudget = Number(r.amount_published ?? 0);
      const workingBudget = Number(r.amount_working ?? 0);
      const approvedCOs = Number(r.approved_co_total ?? 0);
      const publishedRevised = publishedBudget + approvedCOs;
      const workingRevised = workingBudget + approvedCOs;
      const sentPoTotal = Number(r.sent_po_total ?? 0);
      // cells[] index map per probe-budget.ts:
      // 0:empty, 1:BUDGET CATEGORY, 2:SUBCONTRACTORS, 3:INFO,
      // 4-5:empty, 6:BUDGET, 7:APPROVED CO'S, 8:REVISED BUDGET,
      // 9:SENT PO'S, 10:REMAINING BUDGET, 11:APPROVED INVOICES,
      // 12:BUDGET VS. ACTUAL, 13:PENDING CO'S, 14:PAID INVOICES,
      // 15:TOTAL INVOICES
      const cells: string[] = [
        "", fullName, "", "", "", "",
        fmtUsdStr(publishedBudget),       // BUDGET (we only fill published; the HTTP wrapper combines published+working)
        fmtUsdStr(approvedCOs),           // APPROVED CO'S
        fmtUsdStr(publishedRevised),      // REVISED BUDGET
        fmtUsdStr(sentPoTotal),           // SENT PO'S — the cell forecasts.ts reads
        "", "", "", "", "", "",
      ];
      return {
        id: String(r.id),
        categoryId: String(r.budget_category_id),
        name: fullName,
        isAllowance: Number(r.allowance) === 1,
        publishedBudget,
        workingBudget,
        approvedCOs,
        publishedRevised,
        workingRevised,
        cells,
      };
    });
    const columns = [
      "", "BUDGET CATEGORY", "SUBCONTRACTORS", "INFO", "", "",
      "BUDGET", "APPROVED CO'S", "REVISED BUDGET", "SENT PO'S",
      "REMAINING BUDGET", "APPROVED INVOICES", "BUDGET VS. ACTUAL",
      "PENDING CO'S", "PAID INVOICES", "TOTAL INVOICES",
    ];
    return { items, columns };
  }

  // -------------------------------------------------------------------------
  // Selections (project-scoped — only what briefs.ts consumes)
  // -------------------------------------------------------------------------

  async getSelections(projectId: number | string): Promise<{
    statusCount: Record<string, number>;
    selections: Array<{
      id: string;
      statusCode: number;
      status: string;
      category: string;
      location: string;
      item: string;
      price: string;
      dueDate: string;
      selection: string;
      notes: string;
      createdAt: string | null;
      updatedAt: string | null;
      approvedDate: string | null;
      rejectedDate: string | null;
    }>;
  }> {
    const pid = Number(projectId);
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT s.id, s.status, s.name, s.total, s.due_date, s.approved_date, s.rejected_date,
              s.created_at, s.updated_at,
              s.budget_category_id, bc.code AS bc_code, bc.name AS bc_name
         FROM selections s
         LEFT JOIN budget_categories bc ON bc.id = s.budget_category_id
        WHERE s.project_id = ?
        ORDER BY s.id DESC`,
      [pid],
    );
    const statusCount: Record<string, number> = {};
    const selections = rows.map((r) => {
      const statusCode = Number(r.status);
      const label = selectionStatusLabel(statusCode);
      statusCount[label] = (statusCount[label] ?? 0) + 1;
      const cat = [r.bc_code, r.bc_name].filter(Boolean).join(" - ") || (r.bc_name ?? "");
      return {
        id: String(r.id),
        statusCode,
        status: label,
        category: cat,
        location: "",
        item: r.name ?? "",
        price: fmtUsdStr(Number(r.total ?? 0)),
        dueDate: r.due_date ? mmddyyyy(r.due_date) : "",
        selection: r.name ?? "",
        notes: "",
        createdAt: r.created_at ? new Date(r.created_at).toISOString().slice(0, 10) : null,
        updatedAt: r.updated_at ? new Date(r.updated_at).toISOString().slice(0, 10) : null,
        approvedDate: r.approved_date ? new Date(r.approved_date).toISOString().slice(0, 10) : null,
        rejectedDate: r.rejected_date ? new Date(r.rejected_date).toISOString().slice(0, 10) : null,
      };
    });
    return { statusCount, selections };
  }

  // -------------------------------------------------------------------------
  // PR #83: list-style methods for the broader sweep.
  // Each mirrors the HTTP wrapper's return shape so tool handlers can swap
  // via `(api.db ?? api).getX(...)` with no other changes.
  // -------------------------------------------------------------------------

  /** companies — used by list_customers (type-filtered), search_companies, get_company. */
  async getCompanies<T = { data: Array<Record<string, unknown>>; recordsTotal?: number }>(
    opts: Record<string, unknown> = {},
  ): Promise<T> {
    const length = Math.max(1, Math.min(Number(opts["length"] ?? 100), 500));
    const search = String(opts["search[value]"] ?? "").trim();
    const where: string[] = [];
    const params: unknown[] = [];
    if (search) {
      where.push("(c.name LIKE ? OR c.email LIKE ? OR c.address LIKE ?)");
      params.push(`%${search}%`, `%${search}%`, `%${search}%`);
    }
    // Company type filter.
    //
    // Reads column 3 with the STRING role name (Vendor / Subcontractor /
    // Customer), matching what BuildToolsAPI.searchCompanies sends
    // (BuildToolsAPI.ts:1049) and what the neutral `companyType` facet encodes
    // (operations/adapters/buildtools/query.ts).
    //
    // This previously read column 1 as a NUMERIC code, which no caller ever
    // sent — the branch was dead, and the two back ends silently disagreed on
    // both the column index and the value format. Left as-is, the first caller
    // of the neutral `companyType` facet would have got every company back,
    // unfiltered, on the DB fast path (i.e. in production) with no error.
    //
    // Numeric codes are still accepted so any direct caller keeps working.
    const typeFilter =
      opts["columns[3][search][value]"] ?? opts["columns[1][search][value]"];
    if (typeFilter !== undefined && String(typeFilter).trim() !== "") {
      // The regex form joins several names with "|" (see applyColumnFilter in
      // the adapter). An unknown name FAILS LOUD: dropping the filter would
      // return every company under a header that claims a role filter.
      const raw = String(typeFilter).trim();
      const codes = raw.split("|").map((part) => {
        const name = part.trim();
        const code = COMPANY_TYPE_CODES[name.toLowerCase()] ?? Number(name);
        if (name === "" || !Number.isFinite(code)) {
          throw new UnsupportedQueryError(
            `MossDb.getCompanies: unknown company type "${name}" in "${raw}" ` +
              "(expected Customer, Subcontractor or Vendor). Ignoring it would " +
              "silently return companies of every type.",
          );
        }
        return code;
      });
      where.push(
        codes.length === 1
          ? "c.type = ?"
          : `c.type IN (${codes.map(() => "?").join(", ")})`,
      );
      params.push(...codes);
    }

    // Status lives in column 0 on this grid. `query.ts` records that index as
    // verified and the adapter is wired to compensate for it over HTTP — but
    // this method never read it, so a status-filtered companies read was a
    // silent no-op on the DB fast path, which is production. Claiming support
    // in one layer and not implementing it in another is worse than not
    // claiming it.
    const status = statusClause(opts, 0, "c.status");
    if (status.sql) {
      where.push(status.sql);
      params.push(...status.params);
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const [rows] = await this.pool.query<RowDataPacket[]>(
      // `main_contact` and `budget_relations` are relations the HTTP grid renders
      // inline; neither is a column on `companies`. Both correlated subqueries
      // were VERIFIED against the live system rather than inferred:
      //
      //   main_contact     — companies_users.main_contact = 1 joined to users,
      //                      "First Last". Matched the HTTP render exactly for
      //                      companies 1102-1109.
      //   budget_relations — companies_budget_categories joined to
      //                      budget_categories, rendered "code - name" and
      //                      comma-joined. ORDER BY cbc.id (association order)
      //                      is load-bearing: the tool layer treats the FIRST
      //                      entry as the company's default budget category.
      //                      Association order reproduced the live render for
      //                      every probed company, including company 1033
      //                      ("7031, 7521, 7030"), which neither budget_category
      //                      id order nor `sort` order matches.
      // Aggregated ONCE per relation, then joined — not correlated subqueries
      // run per outer row. Measured on the replica: the correlated form took
      // 592-893ms for length=500; this returns identical rows in ~116ms. Same
      // rewrite `getBudget` got in PR #85, and there are no secondary indexes
      // on these tables (only PRIMARY), so a per-row dependent scan is a full
      // scan every time.
      //
      // NOTE on main_contact: some companies carry more than one row with
      // main_contact = 1 (e.g. 15, 70, 95, 266, 775). The previous `LIMIT 1`
      // with no ORDER BY picked non-deterministically. This takes the WHOLE
      // name of the lowest user id — MIN(first_name) with MIN(last_name) would
      // have been worse than non-deterministic, splicing one person's forename
      // onto another's surname.
      `SELECT c.id, c.name, c.type, c.type_name, c.email, c.phone, c.address, c.city, c.state, c.zip, c.status,
              mc.main_contact,
              br.budget_relations
         FROM companies c
         LEFT JOIN (
           SELECT cu.company_id,
                  SUBSTRING_INDEX(
                    GROUP_CONCAT(
                      TRIM(CONCAT(u.first_name, ' ', u.last_name))
                      ORDER BY u.id SEPARATOR '\\n'
                    ), '\\n', 1
                  ) AS main_contact
             FROM companies_users cu
             JOIN users u ON u.id = cu.user_id
            WHERE cu.main_contact = 1
            GROUP BY cu.company_id
         ) mc ON mc.company_id = c.id
         LEFT JOIN (
           SELECT cbc.company_id,
                  GROUP_CONCAT(CONCAT(bc.code, ' - ', bc.name) ORDER BY cbc.id SEPARATOR ', ') AS budget_relations
             FROM companies_budget_categories cbc
             JOIN budget_categories bc ON bc.id = cbc.budget_category_id
            GROUP BY cbc.company_id
         ) br ON br.company_id = c.id
         ${whereSql}
         ORDER BY c.id DESC
         LIMIT ?`,
      [...params, length],
    );
    const data = rows.map((r) => ({
      DT_RowId: `row_${r.id}`,
      id: r.id,
      name: r.name ?? "",
      type: r.type,
      type_name: r.type_name ?? "",
      email: r.email ?? "",
      phone: r.phone ?? "",
      address: r.address ?? "",
      city: r.city ?? "",
      state: r.state ?? "",
      zip: r.zip ?? "",
      status: r.status,
      // Neither of these is a column on `companies`; both are relations the
      // HTTP grid renders inline. Reconstructed here so the two back ends agree
      // — see the ordering note on the query above.
      main_contact: r.main_contact ?? "",
      budget_relations: r.budget_relations ?? "",
    }));
    return { data, recordsTotal: data.length } as T;
  }

  /** searchCompanies — thin alias around getCompanies with the same `search[value]` shape. */
  async searchCompanies<T = unknown>(query: string, opts: Record<string, unknown> = {}): Promise<T> {
    return this.getCompanies<T>({ ...opts, "search[value]": query });
  }

  /** Single company detail row. */
  async getCompany<T = Record<string, unknown>>(id: number | string): Promise<T | null> {
    const cid = Number(id);
    if (!Number.isFinite(cid) || cid <= 0) return null;
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT id, name, type, type_name, email, phone, fax, address, city, state, zip, country, website, rating, status, created_at, updated_at
         FROM companies WHERE id = ? LIMIT 1`,
      [cid],
    );
    return (rows[0] as T) ?? null;
  }

  /** customers = companies of type 1. */
  async getCustomer<T = Record<string, unknown>>(id: number | string): Promise<T | null> {
    return this.getCompany<T>(id);
  }

  /** tasks datatable. */
  async getTasks<T = { data: Array<Record<string, unknown>>; recordsTotal?: number }>(
    opts: Record<string, unknown> = {},
  ): Promise<T> {
    const length = Math.max(1, Math.min(Number(opts["length"] ?? 100), 500));
    const projectId = opts["PR[]"] ?? opts["project_id"];
    const search = String(opts["search[value]"] ?? "").trim();
    const where: string[] = ["t.deleted_at IS NULL"];
    const params: unknown[] = [];
    if (projectId !== undefined && projectId !== null) {
      where.push("t.project_id = ?");
      params.push(Number(projectId));
    }
    if (search) {
      where.push("(t.name LIKE ? OR t.description LIKE ?)");
      params.push(`%${search}%`, `%${search}%`);
    }
    // Column 1 is the tasks grid's status column.
    const status = statusClause(opts, 1, "t.status");
    if (status.sql) {
      where.push(status.sql);
      params.push(...status.params);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT t.id, t.project_id, t.priority, t.status, t.name, t.due_date,
              t.created_at, t.updated_at,
              p.name AS project_name
         FROM tasks t
         JOIN projects p ON p.id = t.project_id
         ${whereSql}
         ORDER BY t.id DESC
         LIMIT ?`,
      [...params, length],
    );
    const data = rows.map((r) => ({
      DT_RowId: `row_${r.id}`,
      id: r.id,
      project_id: r.project_id,
      project_name: r.project_name,
      priority: r.priority,
      status: r.status,
      name: r.name ?? "",
      due_date: r.due_date ? mmddyyyy(r.due_date) : "",
      created_at: r.created_at ? mmddyyyy(r.created_at) : "",
    }));
    return { data, recordsTotal: data.length } as T;
  }

  async searchTasks<T = unknown>(query: string, limit: number = 50): Promise<T> {
    return this.getTasks<T>({ "search[value]": query, length: limit });
  }

  /** RFIs datatable. */
  async getRFIs<T = { data: Array<Record<string, unknown>>; recordsTotal?: number }>(
    opts: Record<string, unknown> = {},
  ): Promise<T> {
    const length = Math.max(1, Math.min(Number(opts["length"] ?? 100), 500));
    const projectId = opts["PR[]"] ?? opts["project_id"];
    const search = String(opts["search[value]"] ?? "").trim();
    const where: string[] = ["r.deleted_at IS NULL"];
    const params: unknown[] = [];
    if (projectId !== undefined && projectId !== null) {
      where.push("r.project_id = ?");
      params.push(Number(projectId));
    }
    if (search) {
      // p.name included deliberately: `list_rfis` documents `project_name` as
      // "substring match against the project name", and it forwards that value
      // as the global search. Without the join column this matched RFI SUBJECT
      // and DESCRIPTION text instead — so asking for one project's RFIs
      // returned RFIs from anywhere that happened to mention it. getServices
      // already searched its project column; this one did not.
      where.push("(r.subject LIKE ? OR r.description LIKE ? OR p.name LIKE ?)");
      params.push(`%${search}%`, `%${search}%`, `%${search}%`);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT r.id, r.project_id, r.priority, r.status, r.subject, r.due_date,
              r.created_at, r.number,
              p.name AS project_name
         FROM rfis r
         JOIN projects p ON p.id = r.project_id
         ${whereSql}
         ORDER BY r.id DESC
         LIMIT ?`,
      [...params, length],
    );
    const data = rows.map((r) => ({
      DT_RowId: `row_${r.id}`,
      id: r.id,
      project_id: r.project_id,
      project_name: r.project_name,
      priority: r.priority,
      status: r.status,
      number: r.number,
      subject: r.subject ?? "",
      due_date: r.due_date ? mmddyyyy(r.due_date) : "",
      created_at: r.created_at ? mmddyyyy(r.created_at) : "",
    }));
    return { data, recordsTotal: data.length } as T;
  }

  /** services datatable. */
  async getServices<T = { data: Array<Record<string, unknown>>; recordsTotal?: number }>(
    opts: Record<string, unknown> = {},
  ): Promise<T> {
    const length = Math.max(1, Math.min(Number(opts["length"] ?? 100), 500));
    const projectId = opts["PR[]"] ?? opts["project_id"];
    const where: string[] = ["s.deleted_at IS NULL"];
    const params: unknown[] = [];
    if (projectId !== undefined && projectId !== null) {
      where.push("s.project_id = ?");
      params.push(Number(projectId));
    }
    const search = searchClause(opts, ["s.name", "s.number", "p.name"]);
    if (search.sql) {
      where.push(search.sql);
      params.push(...search.params);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT s.id, s.project_id, s.status, s.name, s.number, s.due_date, s.created_at,
              p.name AS project_name
         FROM services s
         JOIN projects p ON p.id = s.project_id
         ${whereSql}
         ORDER BY s.id DESC
         LIMIT ?`,
      [...params, length],
    );
    const data = rows.map((r) => ({
      DT_RowId: `row_${r.id}`,
      id: r.id,
      project_id: r.project_id,
      project_name: r.project_name,
      status: r.status,
      number: r.number,
      name: r.name ?? "",
      due_date: r.due_date ? mmddyyyy(r.due_date) : "",
      created_at: r.created_at ? mmddyyyy(r.created_at) : "",
    }));
    return { data, recordsTotal: data.length } as T;
  }

  /** users datatable. */
  async getUsers<T = { data: Array<Record<string, unknown>>; recordsTotal?: number }>(
    opts: Record<string, unknown> = {},
  ): Promise<T> {
    const length = Math.max(1, Math.min(Number(opts["length"] ?? 100), 500));
    const search = String(opts["search[value]"] ?? "").trim();
    const where: string[] = ["u.deleted_at IS NULL"];
    const params: unknown[] = [];
    if (search) {
      where.push("(u.first_name LIKE ? OR u.last_name LIKE ? OR u.email LIKE ?)");
      params.push(`%${search}%`, `%${search}%`, `%${search}%`);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT u.id, u.first_name, u.last_name, u.email, u.role, u.status, u.phone, u.title_name
         FROM users u
         ${whereSql}
         ORDER BY u.id DESC
         LIMIT ?`,
      [...params, length],
    );
    const data = rows.map((r) => ({
      DT_RowId: `row_${r.id}`,
      id: r.id,
      first_name: r.first_name ?? "",
      last_name: r.last_name ?? "",
      email: r.email ?? "",
      role: r.role,
      status: r.status,
      phone: r.phone ?? "",
      title_name: r.title_name ?? "",
    }));
    return { data, recordsTotal: data.length } as T;
  }

  async searchUsers<T = unknown>(query: string, limit: number = 50): Promise<T> {
    return this.getUsers<T>({ "search[value]": query, length: limit });
  }

  async getEmployees<T = unknown>(opts: Record<string, unknown> = {}): Promise<T> {
    // Employees are users with role=2.
    const length = Math.max(1, Math.min(Number(opts["length"] ?? 100), 500));
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT id, first_name, last_name, email, role, status, phone, title_name
         FROM users
        WHERE deleted_at IS NULL AND role = 2
        ORDER BY first_name ASC
        LIMIT ?`,
      [length],
    );
    const data = rows.map((r) => ({
      DT_RowId: `row_${r.id}`,
      id: r.id,
      first_name: r.first_name ?? "",
      last_name: r.last_name ?? "",
      email: r.email ?? "",
      role: r.role,
      status: r.status,
      phone: r.phone ?? "",
      title_name: r.title_name ?? "",
    }));
    return { data, recordsTotal: data.length } as T;
  }

  /** purchase_orders datatable. */
  async getPurchaseOrders<T = { data: Array<Record<string, unknown>>; recordsTotal?: number }>(
    opts: Record<string, unknown> = {},
  ): Promise<T> {
    const length = Math.max(1, Math.min(Number(opts["length"] ?? 100), 500));
    const projectId = opts["PR[]"] ?? opts["project_id"];
    const search = String(opts["search[value]"] ?? "").trim();
    const where: string[] = [];
    const params: unknown[] = [];
    if (projectId !== undefined && projectId !== null) {
      where.push("po.project_id = ?");
      params.push(Number(projectId));
    }
    if (search) {
      where.push("(po.name LIKE ? OR p.name LIKE ? OR c.name LIKE ?)");
      params.push(`%${search}%`, `%${search}%`, `%${search}%`);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT po.id, po.project_id, po.status, po.name, po.number, po.prefix, po.total,
              po.confirmed_date, po.created_at, po.change_order_id,
              p.name AS project_name,
              c.name AS company_name
         FROM purchase_orders po
         JOIN projects p ON p.id = po.project_id
         LEFT JOIN companies c ON c.id = po.company_id
         ${whereSql}
         ORDER BY po.id DESC
         LIMIT ?`,
      [...params, length],
    );
    const data = rows.map((r) => ({
      DT_RowId: `row_${r.id}`,
      id: r.id,
      // HTTP-shape aliases. The HTTP grid names these `info` (the canonical PO
      // id consumers render) and `company`; emitting only `id`/`company_name`
      // broke every consumer that reads the HTTP names — e.g. get_company
      // filtered PO history on `r.company` and matched nothing, reporting
      // "0 POs" for every company. Shape parity with BuildToolsAPI is the whole
      // contract that lets a caller swap back ends.
      info: r.id,
      company: r.company_name,
      project_id: r.project_id,
      project_name: r.project_name,
      company_name: r.company_name,
      status: r.status,
      number: r.number,
      prefix: r.prefix ?? "",
      name: r.name ?? "",
      total: fmtUsdStr(Number(r.total ?? 0)),
      confirmed_date: r.confirmed_date ? mmddyyyy(r.confirmed_date) : "",
      created_at: r.created_at ? mmddyyyy(r.created_at) : "",
      change_order_id: r.change_order_id,
    }));
    return { data, recordsTotal: data.length } as T;
  }

  async searchPurchaseOrders<T = unknown>(query: string, limit: number = 50): Promise<T> {
    return this.getPurchaseOrders<T>({ "search[value]": query, length: limit });
  }

  /** allowances — budgets where allowance=1, similar shape to getBudget items. */
  async getAllowances(projectId: string | number): Promise<Array<{
    id: string;
    categoryId: string;
    name: string;
    publishedBudget: number;
    workingBudget: number;
    approvedCOs: number;
    publishedRevised: number;
    workingRevised: number;
    cells: string[];
  }>> {
    const full = await this.getBudget(projectId);
    return full.items
      .filter((i) => i.isAllowance)
      .map(({ isAllowance: _i, ...rest }) => rest);
  }

  // -------------------------------------------------------------------------
  // Work-tracking: certificates, daily_logs, weekly_reports, work_days
  // -------------------------------------------------------------------------

  async getCertificates<T = { data: Array<Record<string, unknown>>; recordsTotal?: number }>(
    opts: Record<string, unknown> = {},
  ): Promise<T> {
    const length = Math.max(1, Math.min(Number(opts["length"] ?? 100), 500));
    const search = String(opts["search[value]"] ?? "").trim();
    const where: string[] = ["c.deleted_at IS NULL"];
    const params: unknown[] = [];
    if (search) {
      where.push("(c.policy_number LIKE ? OR co.name LIKE ?)");
      params.push(`%${search}%`, `%${search}%`);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT c.id, c.status, c.policy_number, c.amount, c.expiration_date,
              co.name AS company_name, ct.name AS certificate_type
         FROM certificates c
         LEFT JOIN companies co ON co.id = c.company_id
         LEFT JOIN certificates_types ct ON ct.id = c.certificates_type_id
         ${whereSql}
         ORDER BY c.id DESC
         LIMIT ?`,
      [...params, length],
    );
    const data = rows.map((r) => ({
      DT_RowId: `row_${r.id}`,
      id: r.id,
      status: r.status,
      policy_number: r.policy_number ?? "",
      amount: fmtUsdStr(Number(r.amount ?? 0)),
      expiration_date: r.expiration_date ? mmddyyyy(r.expiration_date) : "",
      company_name: r.company_name ?? "",
      certificate_type: r.certificate_type ?? "",
    }));
    return { data, recordsTotal: data.length } as T;
  }

  async searchCertificates<T = unknown>(query: string, limit: number = 50): Promise<T> {
    return this.getCertificates<T>({ "search[value]": query, length: limit });
  }

  async getDailyLogs<T = { data: Array<Record<string, unknown>>; recordsTotal?: number }>(
    opts: Record<string, unknown> = {},
  ): Promise<T> {
    rejectUnsupportedSearch(opts, "getDailyLogs");
    const length = Math.max(1, Math.min(Number(opts["length"] ?? 100), 500));
    const projectId = opts["PR[]"] ?? opts["project_id"];
    const where: string[] = ["d.deleted_at IS NULL"];
    const params: unknown[] = [];
    if (projectId !== undefined && projectId !== null) {
      where.push("d.project_id = ?");
      params.push(Number(projectId));
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT d.id, d.project_id, d.date, d.created_at,
              p.name AS project_name
         FROM daily_logs d
         JOIN projects p ON p.id = d.project_id
         ${whereSql}
         ORDER BY d.date DESC, d.id DESC
         LIMIT ?`,
      [...params, length],
    );
    const data = rows.map((r) => ({
      DT_RowId: `row_${r.id}`,
      id: r.id,
      project_id: r.project_id,
      project_name: r.project_name,
      date: r.date ? mmddyyyy(r.date) : "",
      created_at: r.created_at ? mmddyyyy(r.created_at) : "",
    }));
    return { data, recordsTotal: data.length } as T;
  }

  async getWeeklyReports<T = { data: Array<Record<string, unknown>>; recordsTotal?: number }>(
    opts: Record<string, unknown> = {},
  ): Promise<T> {
    rejectUnsupportedSearch(opts, "getWeeklyReports");
    const length = Math.max(1, Math.min(Number(opts["length"] ?? 100), 500));
    const projectId = opts["PR[]"] ?? opts["project_id"];
    const where: string[] = ["w.deleted_at IS NULL"];
    const params: unknown[] = [];
    if (projectId !== undefined && projectId !== null) {
      where.push("w.project_id = ?");
      params.push(Number(projectId));
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT w.id, w.project_id, w.name, w.status, w.created_at,
              p.name AS project_name
         FROM weekly_reports w
         JOIN projects p ON p.id = w.project_id
         ${whereSql}
         ORDER BY w.id DESC
         LIMIT ?`,
      [...params, length],
    );
    const data = rows.map((r) => ({
      DT_RowId: `row_${r.id}`,
      id: r.id,
      project_id: r.project_id,
      project_name: r.project_name,
      name: r.name ?? "",
      status: r.status,
      created_at: r.created_at ? mmddyyyy(r.created_at) : "",
    }));
    return { data, recordsTotal: data.length } as T;
  }

  // -------------------------------------------------------------------------
  // PR #84: detail fetchers + findUnbilledChangeOrders (single-query rewrite)
  // -------------------------------------------------------------------------

  /**
   * Project-level financial statement form data.
   * The HTTP wrapper parses the FS form HTML for budget_revised,
   * financial_amount (sum of all FS), financial_past_amount, etc.
   * DB version computes the same totals directly.
   */
  async getFinancialStatement<T = Record<string, unknown>>(
    projectId: string | number,
  ): Promise<T | null> {
    const pid = Number(projectId);
    if (!Number.isFinite(pid) || pid <= 0) return null;
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT
         p.id, p.name, p.budget_total,
         COALESCE(co_sum.approved_total, 0) AS approved_co_total,
         (p.budget_total + COALESCE(co_sum.approved_total, 0)) AS budget_revised_value,
         COALESCE(fs_sum.fs_total, 0) AS financial_amount,
         COALESCE(fs_sum.fs_total, 0) AS financial_past_amount
       FROM projects p
       LEFT JOIN (
         SELECT project_id, SUM(total) AS approved_total
           FROM change_orders WHERE status = 3 AND deleted_at IS NULL
           GROUP BY project_id
       ) co_sum ON co_sum.project_id = p.id
       LEFT JOIN (
         SELECT project_id, SUM(amount) AS fs_total
           FROM financial_statements GROUP BY project_id
       ) fs_sum ON fs_sum.project_id = p.id
       WHERE p.id = ? LIMIT 1`,
      [pid],
    );
    const r = rows[0];
    if (!r) return null;
    const budgetRevisedValue = Number(r.budget_revised_value ?? 0);
    return {
      id: r.id,
      name: r.name,
      budget_total: fmtUsdStr(Number(r.budget_total ?? 0)),
      budget_revised: fmtUsdStr(budgetRevisedValue),
      budget_revised_value: budgetRevisedValue,
      change_orders_approved: fmtUsdStr(Number(r.approved_co_total ?? 0)),
      financial_amount: Number(r.financial_amount ?? 0),
      financial_past_amount: Number(r.financial_past_amount ?? 0),
      financial_current_amount: 0, // matches HTTP shape (always 0 on a blank form)
    } as T;
  }

  /** Selection detail with items + selected flag. Mirrors HTTP shape. */
  async getSelectionDetail(
    selectionId: string | number,
    _projectId: string | number,
  ): Promise<null | {
    items: Array<{
      id: number;
      selectionId: number;
      title: string;
      description: string;
      model: string;
      url: string;
      price: number | null;
      companyId: number | null;
      companyName: string;
      selected: boolean;
      files: Array<{ id: number; name: string; size: number; type: string; url: string; isImage: boolean }>;
      subitems: Array<Record<string, unknown>>;
    }>;
  }> {
    const sid = Number(selectionId);
    if (!Number.isFinite(sid) || sid <= 0) return null;
    const [selRows] = await this.pool.query<RowDataPacket[]>(
      `SELECT id, selected_item_id FROM selections WHERE id = ? LIMIT 1`,
      [sid],
    );
    if (!selRows[0]) return null;
    const selectedItemId = selRows[0].selected_item_id ? Number(selRows[0].selected_item_id) : null;
    const [itemRows] = await this.pool.query<RowDataPacket[]>(
      `SELECT si.id, si.selection_id, si.title, si.description, si.model, si.url, si.price,
              si.company_id, c.name AS company_name
         FROM selections_items si
         LEFT JOIN companies c ON c.id = si.company_id
        WHERE si.selection_id = ?
        ORDER BY si.id ASC`,
      [sid],
    );
    const items = itemRows.map((r) => {
      let subitems: Array<Record<string, unknown>> = [];
      if (r.subitems && typeof r.subitems === "string") {
        try { subitems = JSON.parse(r.subitems); } catch { subitems = []; }
      }
      return {
        id: Number(r.id),
        selectionId: Number(r.selection_id),
        title: r.title ?? "",
        description: r.description ?? "",
        model: r.model ?? "",
        url: r.url ?? "",
        price: r.price != null ? Number(r.price) : null,
        companyId: r.company_id != null ? Number(r.company_id) : null,
        companyName: r.company_name ?? "",
        selected: selectedItemId !== null && Number(r.id) === selectedItemId,
        // Files would require a separate join to an attachments table;
        // schema not mapped yet — empty for now. Mirrors HTTP nullable
        // behavior when no files attached.
        files: [] as Array<{ id: number; name: string; size: number; type: string; url: string; isImage: boolean }>,
        subitems,
      };
    });
    return { items };
  }

  /** Just the selection name (used by mutations to fill confirmation prompts). */
  async getSelectionName(
    selectionId: string | number,
    _projectId: string | number,
  ): Promise<string | null> {
    const sid = Number(selectionId);
    if (!Number.isFinite(sid) || sid <= 0) return null;
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT name FROM selections WHERE id = ? LIMIT 1`,
      [sid],
    );
    return rows[0]?.name ?? null;
  }

  /** Budget categories that selections can target — same shape as HTTP. */
  async getSelectionBudgetCategories(
    projectId: string | number,
  ): Promise<Array<{ id: string; name: string }>> {
    const pid = Number(projectId);
    // All allowance budget categories on this project
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT DISTINCT b.budget_category_id AS id,
              CONCAT_WS(' - ', NULLIF(bc.code, ''), bc.name) AS name
         FROM budgets b
         LEFT JOIN budget_categories bc ON bc.id = b.budget_category_id
        WHERE b.project_id = ? AND b.deleted_working = 0 AND b.allowance = 1
        ORDER BY bc.code ASC`,
      [pid],
    );
    return rows.map((r) => ({ id: String(r.id), name: r.name ?? "" }));
  }

  /** Single CO record (matches the datatable row shape used by getChangeOrder). */
  async getChangeOrder<T = Record<string, unknown>>(id: string | number): Promise<T | null> {
    const cid = Number(id);
    if (!Number.isFinite(cid) || cid <= 0) return null;
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT co.id, co.project_id, co.status, co.name, co.number, co.approved_number,
              co.total, co.approved_date, co.created_at, co.due_date,
              co.description, co.notes,
              p.name AS project_name
         FROM change_orders co
         JOIN projects p ON p.id = co.project_id
        WHERE co.id = ? AND co.deleted_at IS NULL
        LIMIT 1`,
      [cid],
    );
    const r = rows[0];
    if (!r) return null;
    return {
      DT_RowId: `row_${r.id}`,
      info: r.id,
      id: r.id,
      project_id: r.project_id,
      project_name: r.project_name,
      status: r.status,
      number: r.number,
      approved_number: r.approved_number,
      name: r.name ?? "",
      total: fmtUsdStr(Number(r.total ?? 0)),
      dates: r.approved_date ? mmddyyyy(r.approved_date) : "-",
      due_date: r.due_date ? mmddyyyy(r.due_date) : "",
      description: r.description ?? "",
      notes: r.notes ?? "",
    } as T;
  }

  /** Single PO with line items. Mirrors PurchaseOrderDetail. */
  async getPurchaseOrder(id: string | number): Promise<{
    id: number;
    projectId: number | null;
    name: string;
    number: string;
    prefix: string;
    status: number | null;
    description: string;
    companyId: number | null;
    companyName: string;
    items: Array<{
      id: number | null;
      budgetCategoryId: number | null;
      budgetCategoryCode: string;
      budgetCategoryName: string;
      total: string;
      notes: string;
      internalNotes: string;
      invoiceRelated: string;
      amounts: Array<Record<string, unknown>>;
      companyId: number | null;
      companyName: string;
    }>;
    totalNumeric: number;
  } | null> {
    const pid = Number(id);
    if (!Number.isFinite(pid) || pid <= 0) return null;
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT po.id, po.project_id, po.name, po.number, po.prefix, po.status,
              po.description, po.company_id, c.name AS company_name, po.total
         FROM purchase_orders po
         LEFT JOIN companies c ON c.id = po.company_id
        WHERE po.id = ?
        LIMIT 1`,
      [pid],
    );
    const r = rows[0];
    if (!r) return null;
    const [itemRows] = await this.pool.query<RowDataPacket[]>(
      `SELECT poi.id, poi.budget_category_id, bc.code AS bc_code, bc.name AS bc_name,
              poi.total, poi.notes, poi.internal_notes, poi.invoice_related, poi.amounts,
              poi.company_id, c.name AS company_name
         FROM purchase_orders_items poi
         LEFT JOIN budget_categories bc ON bc.id = poi.budget_category_id
         LEFT JOIN companies c ON c.id = poi.company_id
        WHERE poi.purchase_order_id = ?
        ORDER BY poi.id ASC`,
      [pid],
    );
    let totalNumeric = 0;
    const items = itemRows.map((it) => {
      const itTotal = Number(it.total ?? 0);
      totalNumeric += itTotal;
      let amounts: Array<Record<string, unknown>> = [];
      if (it.amounts && typeof it.amounts === "string") {
        try { amounts = JSON.parse(it.amounts); } catch { amounts = []; }
      }
      return {
        id: it.id != null ? Number(it.id) : null,
        budgetCategoryId: it.budget_category_id != null ? Number(it.budget_category_id) : null,
        budgetCategoryCode: it.bc_code ?? "",
        budgetCategoryName: it.bc_name ?? "",
        total: fmtUsdStr(itTotal),
        notes: it.notes ?? "",
        internalNotes: it.internal_notes ?? "",
        invoiceRelated: fmtUsdStr(Number(it.invoice_related ?? 0)),
        amounts,
        companyId: it.company_id != null ? Number(it.company_id) : null,
        companyName: it.company_name ?? "",
      };
    });
    return {
      id: Number(r.id),
      projectId: r.project_id != null ? Number(r.project_id) : null,
      name: r.name ?? "",
      number: String(r.number ?? ""),
      prefix: r.prefix ?? "",
      status: r.status != null ? Number(r.status) : null,
      description: r.description ?? "",
      companyId: r.company_id != null ? Number(r.company_id) : null,
      companyName: r.company_name ?? "",
      items,
      totalNumeric: Math.round(totalNumeric * 100) / 100,
    };
  }

  /**
   * Portfolio-wide unbilled-CO analysis in a single SQL query — matches
   * the gap formula in BuildToolsAPI.findUnbilledChangeOrders:
   *   unbilled_gap = (budget_total + approved_co_total) - sum(all_FS_amounts)
   *
   * The HTTP wrapper does this with a per-project FS fetch — ~50 HTTPS
   * calls for a typical portfolio. DB does it in ONE query.
   */
  async findUnbilledChangeOrders(
    filters: { min_amount?: number; older_than_days?: number } = {},
  ): Promise<Array<Record<string, unknown> & { total_value: number }>> {
    const minAmount = filters.min_amount ?? 0.01;
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT
         p.id, p.name, p.status,
         p.address, p.city, p.state,
         p.budget_total,
         COALESCE(co_sum.approved_total, 0) AS approved_co_total,
         (p.budget_total + COALESCE(co_sum.approved_total, 0)) AS budget_revised_value,
         COALESCE(fs_sum.fs_total, 0) AS requested_amount,
         ((p.budget_total + COALESCE(co_sum.approved_total, 0)) - COALESCE(fs_sum.fs_total, 0)) AS unbilled_gap
       FROM projects p
       LEFT JOIN (
         SELECT project_id, SUM(total) AS approved_total
           FROM change_orders
          WHERE status = 3 AND deleted_at IS NULL
          GROUP BY project_id
       ) co_sum ON co_sum.project_id = p.id
       LEFT JOIN (
         SELECT project_id, SUM(amount) AS fs_total
           FROM financial_statements
          GROUP BY project_id
       ) fs_sum ON fs_sum.project_id = p.id
       WHERE p.status BETWEEN 5 AND 8
         AND COALESCE(co_sum.approved_total, 0) > 0
         AND ((p.budget_total + COALESCE(co_sum.approved_total, 0)) - COALESCE(fs_sum.fs_total, 0)) >= ?
       ORDER BY unbilled_gap DESC`,
      [minAmount],
    );
    return rows.map((r) => ({
      id: r.id,
      name: r.name ?? "",
      status: r.status,
      address: r.address ?? "",
      city: r.city ?? "",
      state: r.state ?? "",
      budget_revised: fmtUsdStr(Number(r.budget_revised_value)),
      budget_revised_value: Number(r.budget_revised_value),
      change_orders_approved: fmtUsdStr(Number(r.approved_co_total)),
      requested_amount: Number(r.requested_amount),
      unbilled_gap: Math.round(Number(r.unbilled_gap) * 100) / 100,
      total_value: Math.round(Number(r.unbilled_gap) * 100) / 100,
    }));
  }

  async getWorkDays<T = { data: Array<Record<string, unknown>>; recordsTotal?: number }>(
    opts: Record<string, unknown> = {},
  ): Promise<T> {
    rejectUnsupportedSearch(opts, "getWorkDays");
    const length = Math.max(1, Math.min(Number(opts["length"] ?? 100), 500));
    const projectId = opts["PR[]"] ?? opts["project_id"];
    const where: string[] = [];
    const params: unknown[] = [];
    if (projectId !== undefined && projectId !== null) {
      where.push("wd.project_id = ?");
      params.push(Number(projectId));
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT wd.id, wd.project_id, wd.is_working_day, wd.type, wd.start_date, wd.end_date,
              wd.description, wd.notes,
              p.name AS project_name
         FROM work_days wd
         JOIN projects p ON p.id = wd.project_id
         ${whereSql}
         ORDER BY wd.start_date DESC
         LIMIT ?`,
      [...params, length],
    );
    const data = rows.map((r) => ({
      DT_RowId: `row_${r.id}`,
      id: r.id,
      project_id: r.project_id,
      project_name: r.project_name,
      is_working_day: r.is_working_day,
      type: r.type,
      start_date: r.start_date ? mmddyyyy(r.start_date) : "",
      end_date: r.end_date ? mmddyyyy(r.end_date) : "",
      description: r.description ?? "",
      notes: r.notes ?? "",
    }));
    return { data, recordsTotal: data.length } as T;
  }
}

// ---------------------------------------------------------------------------
// Factory: build from env when MYSQL_HOST is present, else null (no fast path)
// ---------------------------------------------------------------------------

export function buildMossDbFromEnv(env: NodeJS.ProcessEnv = process.env): MossDb | null {
  if (!env.MYSQL_HOST || !env.MYSQL_USER || !env.MYSQL_PASSWORD || !env.MYSQL_DATABASE) {
    return null;
  }
  return new MossDb({
    host: env.MYSQL_HOST,
    port: env.MYSQL_PORT ? Number(env.MYSQL_PORT) : 3306,
    user: env.MYSQL_USER,
    password: env.MYSQL_PASSWORD,
    database: env.MYSQL_DATABASE,
    ssl: { rejectUnauthorized: false },
  });
}

// ---------------------------------------------------------------------------
// Process-wide singleton. Transports MUST take the pool from here, never call
// buildMossDbFromEnv() themselves: the HTTP transport once built a pool per
// SSE session and never ended it, which is how one process came to hold ~140
// connections on the replica and lock every other reader out with
// "Too many connections".
// ---------------------------------------------------------------------------

let shared: MossDb | null | undefined;

/** The one MossDb for this process (null when MYSQL_* is not configured). */
export function getSharedMossDb(env: NodeJS.ProcessEnv = process.env): MossDb | null {
  if (shared === undefined) shared = buildMossDbFromEnv(env);
  return shared;
}

/** End the shared pool (shutdown path). Idempotent. */
export async function closeSharedMossDb(): Promise<void> {
  const db = shared;
  shared = undefined;
  if (db) await db.close();
}

export const __test__ = { fsStatusLabel, selectionStatusLabel, mmddyyyy, searchClause, rejectUnsupportedSearch, statusClause };
