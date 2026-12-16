/**
 * Registry + minimal handler tests for the company tools.
 *
 * The tools are thin wrappers over `BuildToolsAPI.searchCompanies` /
 * `getCompany`; live behaviour has been smoke-tested against the moss
 * tenant (search_companies("Kai Muten") returns row 977,
 * get_company(977) populates the PO-history block). These tests pin the
 * tool contract — input schemas, registry order, name → handler wiring —
 * so future refactors can't silently drop them.
 */

import { describe, expect, it, vi } from "vitest";

import type { OperationsManagementApi } from "../../operations/types.js";
import type { ToolContext } from "../projects.js";
import {
  companyTools,
  getCompanyTool,
  searchCompaniesTool,
} from "../companies.js";

/**
 * Build a fake tool context. These handlers read through the neutral operations
 * interface (MOS-747), so the stubs hang off `ops`.
 */
function fakeApi(overrides: Partial<OperationsManagementApi> = {}): ToolContext {
  return { ops: overrides } as unknown as ToolContext;
}

describe("companyTools registry", () => {
  it("exports the two tools in declared order", () => {
    expect(companyTools.map((t) => t.name)).toEqual([
      "search_companies",
      "get_company",
    ]);
  });

  it("both tools are read-only", () => {
    expect(searchCompaniesTool.permission).toBe("read");
    expect(getCompanyTool.permission).toBe("read");
  });

  it("descriptions are version-tagged", () => {
    expect(searchCompaniesTool.description).toMatch(/^\[v\d+ \d{4}-\d{2}-\d{2}\]/);
    expect(getCompanyTool.description).toMatch(/^\[v\d+ \d{4}-\d{2}-\d{2}\]/);
  });
});

describe("search_companies handler", () => {
  it("rejects queries shorter than 2 chars", async () => {
    const out = await searchCompaniesTool.handler({ query: "a" }, fakeApi());
    expect(out.isError).toBe(true);
    expect((out.content[0] as { text: string }).text).toContain("Invalid input");
  });

  it("passes role + limit through to the API", async () => {
    const searchCompanies = vi.fn().mockResolvedValue({
      data: [
        {
          DT_RowId: "row_977",
          name: "Kai Muten, LLC",
          type_name: "Subcontractor",
          phone: "555-1212",
          email: "kai@example.com",
          address: "1 Foo St",
          city: "Bar",
          state: "VA",
          zip: "20000",
          budget_relations:
            "<div>1510 - Demolition, 6030 - Plumbing Subcontractor</div>",
        },
      ],
      recordsTotal: 1095,
      recordsFiltered: 1,
    });
    const api = fakeApi({ getCompanies: searchCompanies } as Partial<OperationsManagementApi>);

    const out = await searchCompaniesTool.handler(
      { query: "Kai Muten", role: "Subcontractor", limit: 25 },
      api,
    );
    // search_companies now reads through getCompanies with named facets; the
    // role→column-3 encoding is the adapter's job (MOS-747).
    expect(searchCompanies).toHaveBeenCalledWith({
      search: "Kai Muten",
      companyType: "Subcontractor",
      limit: 25,
    });
    const text = (out.content[0] as { text: string }).text;
    expect(text).toContain("**1 company**");
    expect(text).toContain("| 977 | Kai Muten, LLC | Subcontractor | 1510 - Demolition |");
  });

  it("omits role from the API call when 'All' is selected", async () => {
    const searchCompanies = vi.fn().mockResolvedValue({ data: [], recordsFiltered: 0 });
    const api = fakeApi({ getCompanies: searchCompanies } as Partial<OperationsManagementApi>);
    await searchCompaniesTool.handler({ query: "abc", role: "All" }, api);
    expect(searchCompanies).toHaveBeenCalledWith({
      search: "abc",
      companyType: undefined,
      limit: 25,
    });
  });
});

describe("search_companies — description and ids match what the DB path does", () => {
  it("promises only the fields the DB search covers (name, email, address)", () => {
    const text = `${searchCompaniesTool.description} ${JSON.stringify(searchCompaniesTool.inputSchema)}`;
    expect(text).toMatch(/name, email or address/);
    // MossDb.getCompanies searches c.name / c.email / c.address and nothing else,
    // so contact and budget-relation matching must not be advertised as hits.
    expect(text).toMatch(/NOT search/);
    expect(text).not.toMatch(/name, contact, email/);
  });

  async function idsFor(rows: Array<Record<string, unknown>>): Promise<string> {
    const api = fakeApi({
      getCompanies: vi.fn().mockResolvedValue({ data: rows, recordsFiltered: rows.length }),
    } as Partial<OperationsManagementApi>);
    const out = await searchCompaniesTool.handler({ query: "acme" }, api);
    return (out.content[0] as { text: string }).text;
  }

  it("renders the normalised `id` (adapter output has no DT_RowId)", async () => {
    const text = await idsFor([{ id: 977, name: "Acme", type_name: "Vendor" }]);
    expect(text).toContain("| 977 | Acme |");
    expect(text).not.toContain("| ? |");
  });

  it("prefers `id` over a DT_RowId marker when both are present", async () => {
    const text = await idsFor([{ id: 12, DT_RowId: "row_99", name: "Acme" }]);
    expect(text).toContain("| 12 | Acme |");
  });

  it("falls back to the DT_RowId marker for a raw HTTP row", async () => {
    const text = await idsFor([{ DT_RowId: "row_977", name: "Acme" }]);
    expect(text).toContain("| 977 | Acme |");
  });

  it("renders ? only when the row has no id at all", async () => {
    const text = await idsFor([{ name: "Acme" }]);
    expect(text).toContain("| ? | Acme |");
  });
});

describe("get_company handler", () => {
  it("renders the company body and best-effort PO history", async () => {
    const getCompany = vi.fn().mockResolvedValue({
      DT_RowId: "row_977",
      name: "Kai Muten, LLC",
      type_name: "Subcontractor",
      status: "Active",
      main_contact: "Kai Muten",
      email: "kai@example.com",
      phone: "555-1212",
      address: "1 Foo St",
      city: "Bar",
      state: "VA",
      zip: "20000",
      country: "United States",
      budget_relations:
        "<div>1510 - Demolition, 6030 - Plumbing Subcontractor</div>",
      created_at: "02/05/2019",
    });
    const searchPurchaseOrders = vi.fn().mockResolvedValue({
      data: [
        {
          DT_RowId: "row_28278",
          info: 28278,
          name: "Bacon credit",
          company: "Kai Muten, LLC",
          total: "$ -100.00",
          project_name: "Bacon 1 Laundry",
          created_at: "08/08/2023",
        },
      ],
      recordsFiltered: 1,
    });
    const api = fakeApi({
      getCompany,
      getPurchaseOrders: searchPurchaseOrders,
    } as Partial<OperationsManagementApi>);

    const out = await getCompanyTool.handler({ company_id: 977 }, api);
    const text = (out.content[0] as { text: string }).text;

    expect(text).toContain("## Company #977 — Kai Muten, LLC");
    expect(text).toContain("**Role**: Subcontractor");
    expect(text).toContain("**Default budget category**: 1510 - Demolition");
    expect(text).toContain("**Purchase order history**: 1 PO");
    expect(text).toContain("Most recent: PO #28278");
    // The PO search must use the comma-stripped query so the BuildTools
    // tokenizer matches — verbatim "Kai Muten, LLC" returns zero hits.
    expect(searchPurchaseOrders).toHaveBeenCalledWith({
      search: "Kai Muten",
      limit: 50,
    });
  });

  it("handles 'company not found' cleanly", async () => {
    const getCompany = vi.fn().mockResolvedValue(null);
    const api = fakeApi({ getCompany } as Partial<OperationsManagementApi>);
    const out = await getCompanyTool.handler({ company_id: 99999 }, api);
    expect((out.content[0] as { text: string }).text).toContain(
      "No company found for ID **99999**",
    );
  });
});

describe("get_company — PO history works on BOTH back-end row shapes", () => {
  // These reads used to be HTTP-only. Routing them through the operations
  // adapter means the DB fast path can now serve them — and the two back ends
  // named the same fields differently (`company`/`info` over HTTP,
  // `company_name`/`id` in SQL). The filter matched neither on the DB path, so
  // every company reported "0 POs" with no error.
  const company = {
    id: 977,
    name: "Kai Muten, LLC",
    type_name: "Subcontractor",
  };

  async function renderWith(poRow: Record<string, unknown>) {
    const api = fakeApi({
      getCompany: vi.fn().mockResolvedValue(company),
      getPurchaseOrders: vi.fn().mockResolvedValue({ data: [poRow] }),
    } as Partial<OperationsManagementApi>);
    const out = await getCompanyTool.handler({ company_id: 977 }, api);
    return (out.content[0] as { text: string }).text;
  }

  it("counts and renders PO history from an HTTP-shaped row", async () => {
    const text = await renderWith({
      info: 28278,
      company: "Kai Muten, LLC",
      name: "Demo work",
      total: "$ 1,200.00",
    });

    expect(text).toContain("**Purchase order history**: 1 PO");
    expect(text).toContain("PO #28278");
  });

  it("counts and renders PO history from a DB-shaped row", async () => {
    // Same PO, as MossDb emits it. Before the field-parity fix this rendered
    // "0 POs" and a "?" id.
    const text = await renderWith({
      id: 28278,
      company_name: "Kai Muten, LLC",
      company: "Kai Muten, LLC",
      name: "Demo work",
      total: "$ 1,200.00",
    });

    expect(text).toContain("**Purchase order history**: 1 PO");
    expect(text).toContain("PO #28278");
    expect(text).not.toContain("PO #?");
  });
});
