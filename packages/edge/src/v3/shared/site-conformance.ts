// One behavior suite for the Worker, Bun and local try. The host supplies the identity and transport.
import type { ActiveConfig } from "@kitshn/core/active-site";
import { expect } from "vitest";

export const testConfig = {
  state: true,
  kv: true,
  live: true,
  uploads: { enabled: true },
  collections: { notes: { rules: { create: "control" } }, locked: { rules: { create: "none" } } },
  queries: { staff: { level: "control", sql: "SELECT 1 AS one" } },
} satisfies ActiveConfig;

export const scenarios = [
  { identity: "anonymous", level: "view", denied: 401 },
  { identity: "view", level: "view", denied: 403 },
  { identity: "use", level: "use", denied: 403 },
  { identity: "owner", level: "control", denied: 403 },
  { identity: "expired", level: null, denied: 403 },
] as const;

export async function checkSite(
  scenario: (typeof scenarios)[number],
  send: (path: string, init: RequestInit) => Promise<Response>,
) {
  const { identity, level, denied } = scenario;
  const owner = level === "control";
  const use = owner || level === "use";
  const call = async (path: string, status: number, method = "GET") => {
    const response = await send(
      "/_kitshn/" + path,
      method === "GET"
        ? {}
        : {
            method,
            headers: { "x-kitshn-requested": "1", "content-type": "application/json", "content-length": "2" },
            body: "{}",
          },
    );
    expect(response.status, identity + " " + method + " " + path).toBe(status);
    return response.json();
  };
  expect(await call("me", 200)).toMatchObject({
    level,
    signedIn: identity !== "anonymous",
    canUse: use,
    canControl: owner,
  });
  await call("state", level === null ? denied : 200);
  await call("state", use ? 200 : denied, "PUT");
  await call("kv/me/draft", use ? 200 : denied, "PUT");
  await call("data/notes", owner ? 201 : denied, "POST");
  await call("data/locked", denied, "POST");
  const answer = await call("query/staff", owner ? 200 : denied);
  if (owner) expect(answer).toEqual({ rows: [{ one: 1 }], truncated: false });
  await call("uploads", use ? 201 : denied, "POST");
  const csrf = await send("/_kitshn/state", { method: "PUT", body: "{}" });
  expect([csrf.status, await csrf.json()]).toMatchObject([403, { error: { code: "csrf" } }]);
}
