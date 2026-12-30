// Who is asked for an answer (#829): the rule that refuses an answer also decides who gets the message, the count and the
// Approve button. Combined approvals are off here. Closing a request is always safe, so who reads it can deny it.
import "./old-approvals.ts";
import { runInDurableObject } from "cloudflare:test";
import { KITSHN_ROOM_ID } from "@kitshn/core";
import { expect, it } from "vitest";
import { addMemberEdge, putCard, putMember, putMeta, putWire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import type { AskView } from "../src/v3/kernel/asks.ts";
import { VAPID_META_KEY, writeDevices } from "../src/v3/kernel/parity.ts";
import { generateVapidJwk } from "../src/v3/kernel/push.ts";
import { inDb, stub, wire } from "./kernel.ts";
import { ana, bob, op, respond, send } from "./new-app.ts";

const web = { verifier: "person", externalId: "ana@work.example.com" };
const laptop = { verifier: "token", externalId: "laptop" };
const eve = { verifier: "person", externalId: "eve@example.com" };
const people = { ana, web, laptop, bob, eve };
type Who = keyof typeof people;
const FROM_AN_APP =
  "A request of your own needs you, not this app. Open it in a browser where you are signed in.";

/** Two logins and a paired token of one person, bob and eve. All of them are Owners. eve can only view the Card. */
async function seed() {
  const object = crypto.randomUUID();
  const jwk = await generateVapidJwk();
  await inDb(object, (sql) => {
    for (const [id, who] of Object.entries(people))
      putMember(sql, { id, kind: "leaf", ...who, body: { name: id } });
    putMember(sql, { id: "person", kind: "identity", body: { name: "Ana" } });
    for (const id of ["ana", "web", "laptop"]) addMemberEdge(sql, "person", id);
    putMember(sql, { id: "owners", kind: "set", body: { name: "Owners" } });
    for (const id of ["person", "bob", "eve"]) addMemberEdge(sql, "owners", id);
    putCard(sql, card("app"));
    // Without a permanent owner, no change of the map could run.
    const root = { kind: "leaf", id: "root", verifier: "person", externalId: "root@example.com" } as const;
    putMember(sql, { ...root, body: { name: "Root" } });
    putWire(sql, wire("w-root", { targetId: KITSHN_ROOM_ID, who: "root", level: "control" }));
    const app = { targetKind: "card", targetId: "app" } as const;
    putWire(sql, wire("w-ask", { ...app, who: "ana", asks: "owners" }));
    putWire(sql, wire("w-bob-asks", { ...app, who: "bob", asks: "owners" }));
    for (const who of ["web", "laptop", "bob"])
      putWire(sql, wire(`w-${who}`, { ...app, who, level: "control" }));
    putWire(sql, wire("w-eve", { ...app, who: "eve", level: "view" }));
    putMeta(sql, VAPID_META_KEY, jwk);
    for (const who of Object.keys(people))
      writeDevices(sql, who, [
        {
          id: who,
          endpoint: `https://push.example.com/${who}`,
          keys: { p256dh: "p", auth: "a" },
          label: null,
          createdAt: 1,
        },
      ]);
  });
  return object;
}
/** The request of this login for one change of the Card. */
async function asks(object: string, who: Who) {
  const answer = await op(object, people[who], "card.set_data", { cardId: "app", notes: "hello" });
  expect(answer).toEqual({ ok: false, askId: expect.any(String) });
  return answer.askId!;
}
const read = async (object: string, who: Who, askId: string) => {
  const response = await send(object, people[who], `/api/asks/${askId}`);
  return response.ok ? ((await response.json()) as AskView) : null;
};
const queue = async (object: string, who: Who) => {
  const { asks: open } = (await (await send(object, people[who], "/api/asks/pending")).json()) as {
    asks: AskView[];
  };
  const ids = open.map(({ id }) => id);
  // The CLI and agents read the same queue here.
  const { data } = await op(object, people[who], "state.read", {});
  expect((data!["asksToAnswer"] as { id: string }[]).map(({ id }) => id)).toEqual(ids);
  return ids;
};
/** Whose devices got the message about a request. */
const messaged = (object: string) =>
  expect.poll(() =>
    runInDurableObject(stub(object), (instance) =>
      instance.pushes.map(({ endpoint }) => endpoint.split("/").at(-1)!).sort(),
    ),
  );

it("asks a paired token of the same person for nothing, and it can read and close the request", async () => {
  const object = await seed();
  const askId = await asks(object, "ana");
  await messaged(object).toEqual(["bob", "web"]);
  expect(await queue(object, "laptop")).toEqual([]);
  // The other login of this person and bob can answer.
  expect(await queue(object, "web")).toEqual([askId]);
  expect(await queue(object, "bob")).toEqual([askId]);
  expect(await read(object, "laptop", askId)).toMatchObject({ id: askId, cannotApprove: FROM_AN_APP });
  expect(await read(object, "web", askId)).toMatchObject({ cannotApprove: null });
  expect(await op(object, laptop, "ask.answer", { askId, answer: "deny" })).toMatchObject({ ok: true });
  expect(await read(object, "ana", askId)).toMatchObject({ state: "denied" });
});

it("says to a paired token of the same person what stopped its approval, and the login can give it", async () => {
  const object = await seed();
  const askId = await asks(object, "ana");
  expect(await respond(object, askId, {}, laptop)).toEqual({
    ok: false,
    error: { code: "refused", message: FROM_AN_APP },
  });
  expect(await respond(object, askId, {}, web)).toMatchObject({ ok: true });
});

it("still asks a token for the request of somebody else", async () => {
  const object = await seed();
  await inDb(object, (sql) => sql.exec("DELETE FROM wires WHERE id='w-bob'"));
  const askId = await asks(object, "bob");
  // ana's own login can only ask, so it could never say yes.
  await messaged(object).toEqual(["laptop", "web"]);
  expect(await queue(object, "laptop")).toEqual([askId]);
  expect(await respond(object, askId, {}, laptop)).toMatchObject({ ok: true });
});

it("asks nobody in the group whose own access is too low, and says so to who opens it", async () => {
  const object = await seed();
  const askId = await asks(object, "ana");
  await messaged(object).toEqual(["bob", "web"]);
  expect(await queue(object, "eve")).toEqual([]);
  const cannotApprove =
    "You can't approve more than your own access allows. Ask an owner for more access, or to change who approves this.";
  expect(await read(object, "eve", askId)).toMatchObject({ cannotApprove });
  expect(await respond(object, askId, {}, eve)).toEqual({
    ok: false,
    error: { code: "refused", message: cannotApprove },
  });
  expect(await op(object, eve, "ask.answer", { askId, answer: "deny" })).toMatchObject({ ok: true });
});
