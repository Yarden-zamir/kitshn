// What the page compares to know that its list of shares and its list of who has access are about one map and one person.
import { expect } from "vitest";
import { scenario, TWO } from "./two-approvals.ts";

const look = { _passive: true, roomId: "garden" };

scenario("both answers name the same map until a share changes, and say who is signed in", async (f) => {
  const kim = await f.browser("kim");
  const post = async (path: string, body: object = {}) => {
    const init = {
      method: "POST",
      headers: { "Kitshn-Identity": "1", "content-type": "application/json" },
      body: JSON.stringify(body),
    };
    return (await kim(path, init)).json<Record<string, unknown> & { data: Record<string, unknown> }>();
  };
  const both = async () => {
    const list = (await post("/op/state.access", look)).data;
    const { revision, person, expiresAt } = await post("/api/identity/sharing/snapshot");
    return { list: list["revision"], shares: revision, person, expiresAt, caller: list["caller"] };
  };
  f.shareAll([{ id: "kims", targetId: "garden", who: "kim", requirements: [] }]);
  const { person, expiresAt } = await post("/api/identity/refresh");
  const first = await both();
  expect(first).toEqual({
    list: expect.any(String),
    shares: first.list,
    person,
    expiresAt,
    caller: "kim",
  });
  f.shareAll([{ id: "kims-too", targetId: "garden", who: "kim", requirements: TWO }]);
  const second = await both();
  expect(second.list).toBe(second.shares);
  expect(second.list).not.toBe(first.list);
});

scenario("a caller without the login of a page hears of no map", async (f) => {
  f.shareAll([{ id: "bots", targetId: "garden", who: "bot", requirements: [] }]);
  const answer = await f.op("bot", "state.access", look);
  expect(JSON.stringify(answer)).toContain('"caller":"bot"');
  expect(JSON.stringify(answer)).not.toContain("revision");
});
