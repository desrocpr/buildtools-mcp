import { describe, expect, it } from "vitest";

import { createSessionCredentialsTool } from "../sessions.js";
import { SessionStore } from "../../transports/session-store.js";

function setup(defaultTenant?: string) {
  const sessionStore = new SessionStore();
  const tool = createSessionCredentialsTool({ sessionStore, sessionId: "s1", defaultTenant });
  const call = (args: Record<string, unknown>) =>
    tool.handler({ username: "u@x.com", password: "pw", ...args }, {} as never);
  return { sessionStore, call };
}

const text = (r: { content: Array<{ type: string; text?: string }> }) =>
  r.content.map((c) => c.text ?? "").join("");

describe("set_session_credentials is locked to Moss", () => {
  it("refuses another company and stores nothing", async () => {
    const { sessionStore, call } = setup("moss");
    const r = await call({ tenant: "acme" });
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/Moss/);
    expect(sessionStore.get("s1")).toBeUndefined();
  });

  it("refuses when server config names another company, even with tenant=moss", async () => {
    const { sessionStore, call } = setup("acme");
    const r = await call({ tenant: "moss" });
    expect(r.isError).toBe(true);
    expect(sessionStore.get("s1")).toBeUndefined();
  });

  it("accepts moss, and an omitted tenant resolves to moss", async () => {
    const a = setup("moss");
    expect((await a.call({ tenant: "moss" })).isError).toBeFalsy();
    expect(a.sessionStore.get("s1")?.tenant).toBe("moss");
    const b = setup(undefined);
    expect((await b.call({})).isError).toBeFalsy();
    expect(b.sessionStore.get("s1")?.tenant).toBe("moss");
  });
});
