/**
 * Single-company lock: this connector serves Moss only, by design.
 * Every path that takes a company/tenant name goes through `resolveCompany`,
 * which has exactly one allowed value and fails closed.
 */
import { describe, expect, it } from "vitest";

import { MOSS_TENANT, resolveCompany } from "../company.js";

describe("resolveCompany", () => {
  it("the one allowed company is moss", () => {
    expect(MOSS_TENANT).toBe("moss");
  });

  it("returns moss when nothing is requested or configured", () => {
    expect(resolveCompany(undefined, undefined)).toBe("moss");
  });

  it("accepts moss, case- and whitespace-insensitively, from either source", () => {
    expect(resolveCompany(" Moss ", "moss")).toBe("moss");
    expect(resolveCompany(undefined, "MOSS")).toBe("moss");
  });

  it.each(["acme", "moss.evil", "moss-2", "core", "", "mossx", "other.buildtools.app"])(
    "refuses a requested company %j",
    (name) => {
      expect(() => resolveCompany(name, "moss")).toThrow(/single-company|Moss/);
    },
  );

  it("fails closed when config names another company, even if the request says moss", () => {
    expect(() => resolveCompany("moss", "acme")).toThrow(/BUILDTOOLS_TENANT/);
    expect(() => resolveCompany(undefined, "acme")).toThrow(/BUILDTOOLS_TENANT/);
  });

  it("an empty configured value is a misconfiguration, not a fallback to moss", () => {
    expect(() => resolveCompany(undefined, "")).toThrow(/BUILDTOOLS_TENANT/);
  });
});

describe("no scattered company fallbacks", () => {
  it("only company.ts names the tenant default; callers use resolveCompany", async () => {
    const { readFileSync, readdirSync, statSync } = await import("node:fs");
    const { join } = await import("node:path");
    const root = new URL("../../", import.meta.url).pathname;
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const n of readdirSync(dir)) {
        const p = join(dir, n);
        if (statSync(p).isDirectory()) {
          if (n !== "__tests__") walk(p);
        } else if (p.endsWith(".ts") && !p.endsWith("company.ts")) {
          if (/\?\?\s*["']moss["']/.test(readFileSync(p, "utf8"))) offenders.push(p);
        }
      }
    };
    walk(root);
    expect(offenders).toEqual([]);
  });

  it.each(["web/enroll.ts", "web/admin.ts", "transports/http.ts", "tools/sessions.ts", "client/config.ts"])(
    "%s resolves the company through resolveCompany",
    async (f) => {
      const { readFileSync } = await import("node:fs");
      const src = readFileSync(new URL(`../../${f}`, import.meta.url), "utf8");
      expect(src).toContain("resolveCompany(");
    },
  );
});

describe("the HTTP transport refuses to boot against another company", () => {
  it("rejects a non-moss defaultTenant before listening", async () => {
    const { startHttpTransport } = await import("../../transports/http.js");
    await expect(
      startHttpTransport({ port: 0, bearerToken: "t", defaultTenant: "acme" }),
    ).rejects.toThrow(/single-company|BUILDTOOLS_TENANT/);
  });
});
