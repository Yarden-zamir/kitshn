// A command that waits for its approval hears of the answer at once: kitshn holds its read until the request changes.
import { ASK_WAIT_MOST_MS } from "@kitshn/core";
import { fingerprintOf, newMachineKey } from "@kitshn/core/machine";
import { ATTEST_HEADER, signAttestation } from "@kitshn/core/attest";
import { expect } from "vitest";
import { putCard, putMember, putWire } from "../src/v3/db/store.ts";
import { card, withCapability } from "../src/v3/db/testkit.ts";
import worker from "../src/v3/worker.ts";
import { accessToken } from "./access.ts";
import { approval, input, origin, owner, scenario, second } from "./identity-login.ts";

type F = Parameters<Parameters<typeof scenario>[1]>[0];
type Login = Awaited<ReturnType<F["login"]>>;
const LONG = ASK_WAIT_MOST_MS;

async function asked(f: F, requirements: readonly object[] = [approval]) {
  await f.grant([...requirements]);
  const sam = await f.login("sam");
  const { askId } = await (await sam.op("room.rename", input)).json<{ askId: string }>();
  return { sam, askId };
}
const answer = async (from: Login, askId: string, action: "approve" | "deny") =>
  expect((await from.post("respond", { response: await from.action(askId, action) })).status).toBe(200);
/** A read, and whether it is still held. */
function read(from: Login, askId: string, waitMs?: number) {
  const held = { ended: false };
  const said = from
    .op("ask.read", { askId, ...(waitMs === undefined ? {} : { waitMs }) })
    .then((reply) =>
      reply.json<{ ok: boolean; data?: { state: string; holds?: true }; error?: { code: string } }>(),
    )
    .finally(() => (held.ended = true));
  return { held, said };
}
const sockets = (f: F, askId: string) => f.state.getWebSockets("ask:" + askId).length;
const isHeld = async (f: F, askId: string, held: { ended: boolean }) => {
  await expect.poll(() => sockets(f, askId)).toBe(1);
  expect(held.ended).toBe(false);
};

for (const action of ["approve", "deny"] as const)
  scenario(`the caller hears of the answer at once: ${action}`, async (f) => {
    const { sam, askId } = await asked(f);
    expect((await read(sam, askId).said).data).toMatchObject({ state: "pending", holds: true });
    const { held, said } = read(sam, askId, LONG);
    await isHeld(f, askId, held);
    await answer(f.admin, askId, action);
    const { data } = await said;
    expect(data).toMatchObject({ state: action === "deny" ? "denied" : "approved" });
    expect(data).not.toHaveProperty("holds");
    await expect.poll(() => sockets(f, askId)).toBe(0);
  });

scenario("the first of two answers ends the read too, and the next one is held again", async (f) => {
  putWire(f.sql, { ...owner, id: "jo", who: "jo", targetId: "garden" });
  const { sam, askId } = await asked(f, [second, approval]);
  const first = read(sam, askId, LONG);
  await isHeld(f, askId, first.held);
  await answer(f.admin, askId, "approve");
  expect((await first.said).data).toMatchObject({ state: "pending", holds: true });
  const next = read(sam, askId, LONG);
  await isHeld(f, askId, next.held);
  await answer(await f.login("jo"), askId, "approve");
  expect((await next.said).data).toMatchObject({ state: "approved" });
});

scenario("it ends by itself after its time, and at once for a request that is over", async (f) => {
  const { sam, askId } = await asked(f);
  expect((await read(sam, askId, 40).said).data).toMatchObject({ state: "pending" });
  await expect.poll(() => sockets(f, askId)).toBe(0);
  await answer(f.admin, askId, "deny");
  expect((await read(sam, askId, LONG).said).data).toMatchObject({ state: "denied" });
  expect((await read(sam, askId, LONG + 1).said).error).toMatchObject({ code: "invalid" });
});

scenario("nobody can wait for a request that is not for them", async (f) => {
  const { askId } = await asked(f);
  const jo = await f.login("jo");
  const hidden = await read(jo, askId, LONG).said;
  expect(hidden).toEqual(await read(jo, askId).said);
  expect(hidden).toMatchObject({ ok: false, error: { code: "not-found" } });
  expect((await read(jo, crypto.randomUUID(), LONG).said).error).toMatchObject({ code: "not-found" });
  expect(sockets(f, askId)).toBe(0);
});

scenario("a change of another request ends no read", async (f) => {
  const { sam, askId } = await asked(f);
  const other = await (
    await sam.op("room.rename", { ...input, name: "Meadow" }, undefined, "other")
  ).json<{
    askId: string;
  }>();
  const { held, said } = read(sam, askId, LONG);
  await isHeld(f, askId, held);
  await answer(f.admin, other.askId, "deny");
  await new Promise((done) => setTimeout(done, 50));
  expect(held.ended).toBe(false);
  await answer(f.admin, askId, "approve");
  await said;
});

// Most callers that wait are agents, and the service on their machine calls for them.
scenario(
  "an agent that its machine vouches for hears of it too, and another one on that machine does not",
  async (f) => {
    const key = await newMachineKey();
    const publicKey = { kind: "public", publicKey: key.x, fingerprint: await fingerprintOf(key.x) };
    putCard(
      f.sql,
      withCapability(card("box", { capabilities: { place: {} } }), "place", {
        machine: { clientId: "box-token", key: publicKey },
      }),
    );
    for (const [id, externalId] of [
      ["box", "box"],
      ["agent", "box/t3:one"],
    ] as const)
      putMember(f.sql, { id: id + "-leaf", kind: "leaf", verifier: "place", externalId, body: {} } as never);
    await f.grant([approval], "agent-leaf");
    const jwt = await accessToken("admin", { common_name: "box-token" });
    const op = async (subject: string, name: string, body: object) => {
      const { token } = await signAttestation(key, { placeId: "box", plugin: "t3", subject }, Date.now());
      const reply = await worker.fetch(
        new Request(origin + "/op/" + name, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "cf-access-jwt-assertion": jwt,
            [ATTEST_HEADER]: token,
          },
          body: JSON.stringify(body),
        }),
        f.bindings,
      );
      return reply.json<{ askId: string; data?: { state: string }; error?: { code: string } }>();
    };
    const { askId, ...rest } = await op("one", "room.rename", input);
    expect(askId, JSON.stringify(rest)).toEqual(expect.any(String));
    expect((await op("two", "ask.read", { askId, waitMs: LONG })).error).toMatchObject({ code: "not-found" });
    const held = { ended: false };
    const said = op("one", "ask.read", { askId, waitMs: LONG }).finally(() => (held.ended = true));
    await isHeld(f, askId, held);
    await answer(f.admin, askId, "approve");
    expect((await said).data).toMatchObject({ state: "approved" });
  },
);
