import { describe, expect, it } from "vitest";

import {
  assertAllowedDomain,
  identityFromClaims,
  isAllowedDomain,
  loadAzureConfig,
} from "../azure.js";

describe("loadAzureConfig", () => {
  const baseEnv = {
    AZURE_AD_TENANT_ID: "tenant-uuid",
    AZURE_AD_SSO_CLIENT_ID: "client-uuid",
    AZURE_AD_SSO_CLIENT_SECRET: "secret",
  };

  it("returns config when all required vars are present", () => {
    expect(loadAzureConfig(baseEnv)).toEqual({
      tenantId: "tenant-uuid",
      clientId: "client-uuid",
      clientSecret: "secret",
      allowedDomain: "mossbuildinganddesign.com",
    });
  });

  it("throws when AZURE_AD_TENANT_ID missing", () => {
    const { AZURE_AD_TENANT_ID: _drop, ...rest } = baseEnv;
    expect(() => loadAzureConfig(rest)).toThrow(/TENANT_ID/);
  });

  it("throws when AZURE_AD_SSO_CLIENT_ID missing", () => {
    const { AZURE_AD_SSO_CLIENT_ID: _drop, ...rest } = baseEnv;
    expect(() => loadAzureConfig(rest)).toThrow(/CLIENT_ID/);
  });

  it("throws when AZURE_AD_SSO_CLIENT_SECRET missing", () => {
    const { AZURE_AD_SSO_CLIENT_SECRET: _drop, ...rest } = baseEnv;
    expect(() => loadAzureConfig(rest)).toThrow(/CLIENT_SECRET/);
  });
});

describe("identityFromClaims", () => {
  it("extracts sub + email + name from valid claims", () => {
    expect(
      identityFromClaims({
        sub: "abc123",
        email: "Alice@Moss.example",
        name: "Alice Smith",
      }),
    ).toEqual({
      sub: "abc123",
      email: "alice@moss.example",
      name: "Alice Smith",
      claims: {
        sub: "abc123",
        email: "Alice@Moss.example",
        name: "Alice Smith",
      },
    });
  });

  it("falls back to preferred_username when no email claim", () => {
    expect(
      identityFromClaims({
        sub: "x",
        preferred_username: "Bob@example.com",
      }).email,
    ).toBe("bob@example.com");
  });

  it("returns null name when not present", () => {
    expect(
      identityFromClaims({ sub: "x", email: "a@b.com" }).name,
    ).toBeNull();
  });

  it("throws when sub is missing", () => {
    expect(() =>
      identityFromClaims({ email: "a@b.com" }),
    ).toThrow(/sub/);
  });

  it("throws when no email-like claim is present", () => {
    expect(() => identityFromClaims({ sub: "x" })).toThrow(/email/);
  });
});

describe("isAllowedDomain / assertAllowedDomain", () => {
  it("matches on case-insensitive domain", () => {
    expect(
      isAllowedDomain("p@MossBuildingAndDesign.com", "mossbuildinganddesign.com"),
    ).toBe(true);
  });

  it("rejects different domain", () => {
    expect(isAllowedDomain("p@example.com", "mossbuildinganddesign.com")).toBe(false);
  });

  it("rejects emails without an @", () => {
    expect(isAllowedDomain("not-an-email", "moss.example")).toBe(false);
  });

  it("assertAllowedDomain throws with a helpful message", () => {
    expect(() => assertAllowedDomain("p@evil.com", "mossbuildinganddesign.com")).toThrow(
      /mossbuildinganddesign\.com/,
    );
  });
});

import { assertMossIdentity, type AzureConfig } from "../azure.js";

describe("Moss-only sign-in", () => {
  const cfg: AzureConfig = {
    tenantId: "moss-dir",
    clientId: "c",
    clientSecret: "s",
    allowedDomain: "mossbuildinganddesign.com",
  };
  const ident = (email: string, tid?: unknown) =>
    identityFromClaims({ sub: "x", email, ...(tid === undefined ? {} : { tid }) });

  it("admits a Moss account from the Moss directory", () => {
    expect(() => assertMossIdentity(ident("a@mossbuildinganddesign.com", "moss-dir"), cfg)).not.toThrow();
  });

  it("refuses a Moss-domain email from any other Microsoft directory", () => {
    expect(() => assertMossIdentity(ident("a@mossbuildinganddesign.com", "other-dir"), cfg)).toThrow(/directory/i);
  });

  it("refuses an ID token with no tid claim (no fallback that admits it)", () => {
    expect(() => assertMossIdentity(ident("a@mossbuildinganddesign.com"), cfg)).toThrow(/directory/i);
  });

  it.each(["a@gmail.com", "a@mossbuildinganddesign.com.evil.com", "a@evilmossbuildinganddesign.com", "nodomain"])(
    "refuses email %s even from the Moss directory",
    (email) => {
      expect(() => assertMossIdentity(ident(email, "moss-dir"), cfg)).toThrow();
    },
  );

  it("loadAzureConfig refuses a MCP_ALLOWED_EMAIL_DOMAIN that is not Moss's", () => {
    const env = { AZURE_AD_TENANT_ID: "t", AZURE_AD_SSO_CLIENT_ID: "c", AZURE_AD_SSO_CLIENT_SECRET: "s" };
    expect(() => loadAzureConfig({ ...env, MCP_ALLOWED_EMAIL_DOMAIN: "example.com" })).toThrow(/Moss/);
    expect(loadAzureConfig({ ...env, MCP_ALLOWED_EMAIL_DOMAIN: "MossBuildingAndDesign.com" }).allowedDomain).toBe(
      "mossbuildinganddesign.com",
    );
  });

  it("both sign-in callbacks go through assertMossIdentity", async () => {
    const { readFileSync } = await import("node:fs");
    for (const f of ["../../web/enroll.ts", "../../web/oauth.ts"]) {
      const src = readFileSync(new URL(f, import.meta.url), "utf8");
      expect(src, f).toContain("assertMossIdentity(identity, deps.azure)");
      expect(src, f).not.toContain("assertAllowedDomain(");
    }
  });
});
