// A read asks nobody by itself (`approval/read-on-purpose`), on each way to kitshn. `v3-limited-shares` holds every
// operation to it.
import { describe, expect } from "vitest";
import { type Answer, both, type Fixture, QUIET, scenario, TWO } from "./two-approvals.ts";

/** A call as a program sends it that knows nothing of asking. */
const send = async (f: Fixture, name: string, input: object, headers: Record<string, string> = {}) => {
  const answer = await f.post("bot", "/op/" + name, JSON.stringify(input), {
    ...("x-kitshn-no-ask" in headers ? {} : { [QUIET]: "1" }),
    ...headers,
  });
  return answer.json<Answer>();
};
const why = { "x-kitshn-intent": encodeURIComponent("To see why the build failed") };
const shared = (f: Fixture) =>
  f.shareAll([{ id: "bots", targetId: "garden", who: "bot", requirements: TWO } as never]);
const KEYS = ["secrets.list", { cardId: "api" }] as const;
const asks = { ok: false, askId: expect.any(String) };

describe("a read", () => {
  scenario("asks nobody, says so and how to ask, and asks with a reason", async (f) => {
    shared(f);
    const quiet = await send(f, ...KEYS);
    expect(quiet).toMatchObject({ ok: false, error: { code: "approval", canAsk: true } });
    expect(quiet.error!.message).toBe(
      'You can read this only after an approval or with a passkey. A read does not ask by itself, so nobody was asked. To ask, send the same call again with the reason: the header x-kitshn-intent, or --intent "<why>" on the command line.',
    );
    expect(f.requests()).toEqual([]);
    const { askId } = await send(f, ...KEYS, why);
    expect((await f.view("jo", askId!))!.intent).toBe("To see why the build failed");
    // The request is there, so the same read finds it, and asks nobody anew.
    expect(await send(f, ...KEYS)).toMatchObject({ ok: false, askId });
    await both(f, askId);
    expect(await send(f, ...KEYS)).toMatchObject({ ok: true });
    // The approvals were for once.
    expect(await send(f, ...KEYS)).toMatchObject({ ok: false, error: { canAsk: true } });
  });
  scenario("says the same over MCP, in the words of MCP", async (f) => {
    shared(f);
    const call = async (more: object = {}) =>
      (
        (await f.mcp("bot", KEYS[0], { ...KEYS[1], ...more })) as unknown as {
          result: { structuredContent: Answer };
        }
      ).result.structuredContent;
    const quiet = await call();
    // The answer names the argument, so the tool has it.
    const tools = await f.post(
      "bot",
      "/mcp",
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    );
    const { result } = await tools.json<{
      result: { tools: { name: string; inputSchema: { properties: object } }[] };
    }>();
    expect(result.tools.find(({ name }) => name === KEYS[0])!.inputSchema.properties).toHaveProperty(
      "_intent",
    );
    expect(quiet).toMatchObject({ ok: false, error: { code: "approval", canAsk: true } });
    expect(quiet.error!.message).toMatch(
      /nobody was asked\. To ask, call the same tool again with _intent: "<why>"\.$/,
    );
    expect(f.requests()).toEqual([]);
    expect(await call({ _intent: "To see why the build failed" })).toMatchObject(asks);
  });
  scenario("does not offer to ask where nobody can be asked", async (f) => {
    // A stranger to this card has nobody to ask, with a reason or without.
    f.unshare();
    f.sql.exec("DELETE FROM wires WHERE who='bot'");
    f.changed();
    const quiet = await send(f, ...KEYS);
    expect(quiet).toMatchObject({ ok: false, error: { code: "refused" } });
    expect(quiet.error).not.toHaveProperty("canAsk");
    expect(quiet.error!.message).not.toContain("intent");
    expect(await send(f, ...KEYS, why)).toEqual(quiet);
  });
  scenario("asks when a person pressed for it, without a reason", async (f) => {
    shared(f);
    expect(await send(f, ...KEYS, { "x-kitshn-no-ask": "0" })).toMatchObject(asks);
  });
  scenario("of somebody who only needs their own passkey does not ask by itself either", async (f) => {
    const passkey = [{ kind: "verification", methods: ["access-passkey", "trusted-device"], maxAgeMs: null }];
    f.shareAll([{ id: "kims", targetId: "garden", who: "kim", requirements: passkey } as never]);
    await f.identity("kim", "inbox", {});
    const quiet = await f.own("kim", ...KEYS, { quiet: true });
    expect(quiet).toMatchObject({ ok: false, error: { code: "approval", canAsk: true } });
    expect(await f.own("kim", ...KEYS)).toMatchObject(asks);
  });
});
scenario("a call that changes something asks as ever", async (f) => {
  shared(f);
  expect(await send(f, "room.rename", { roomId: "garden", name: "Orchard" })).toMatchObject(asks);
});
