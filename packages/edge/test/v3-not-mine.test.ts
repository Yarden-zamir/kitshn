// "This wasn't me" on a request that ended, and what else ends with the login that sent it.
import type { RequestView } from "@kitshn/core";
import { describe, expect } from "vitest";
import { approval, disown, input, named, scenario, type Fixture, type Login } from "./identity-login.ts";

describe("a request that ended, under the name of a person who did not send it", () => {
  const signedOut = "Chrome on a Mac is signed out.";
  const close = (state: string) => async (f: Fixture, askId: string) =>
    void f.sql.exec("UPDATE request_parents SET closed=?,closed_at=1 WHERE id=?", state, askId);
  const answers = (action: "approve" | "deny") => async (f: Fixture, askId: string, other: Login) => {
    await f.admin.post("respond", { response: await f.admin.action(askId, action) });
    if (action === "approve") expect((await other.op("room.rename", input, askId)).status).toBe(200);
  };
  const ways: Record<string, [(f: Fixture, askId: string, other: Login) => Promise<void>, string, string]> = {
    "somebody denied": [answers("deny"), "Garden", signedOut],
    "somebody took back": [close("cancelled"), "Garden", signedOut],
    "nobody answered": [close("expired"), "Garden", signedOut],
    ran: [
      answers("approve"),
      "Orchard",
      `${signedOut} What the request did stays. What kitshn can undo is in History.`,
    ],
  };
  for (const [what, [end, room, message]] of Object.entries(ways))
    scenario(`that ${what}: they sign its login out`, async (f) => {
      await f.grant([approval]);
      const other = await f.login("sam", false, 9);
      const sam = await f.login("sam", true);
      named(f);
      const { askId } = await (await other.op("room.rename", input)).json<{ askId: string }>();
      await end(f, askId, other);
      const [{ state, login }] = (await sam.inbox(askId)) as [RequestView];
      expect(login).toMatchObject({ current: false });
      expect(login).not.toHaveProperty("ended");
      expect(await disown(f.admin, askId)).toMatchObject([409, { error: { reason: "request-gone" } }]);
      expect(await disown(other, askId)).toMatchObject([409, { error: { reason: "this-login" } }]);
      expect(await disown(sam, askId)).toEqual([200, { message }]);
      expect((await other.post("inbox")).status).toBe(403);
      // It ended as it did, and nothing that it did is taken back.
      const after = state === "expired" ? "cancelled" : state;
      for (const who of [sam, f.admin])
        expect(await who.inbox(askId)).toMatchObject([{ state: after, disowned: true }]);
      expect(await sam.inbox(askId)).toMatchObject([{ login: { ended: true } }]);
      expect(f.room()).toBe(room);
      const entries = () =>
        f.sql.exec("SELECT id FROM changes WHERE summary LIKE 'request.disown %'").toArray();
      expect(entries()).toHaveLength(1);
      expect(await disown(sam, askId)).toEqual([
        200,
        { message: message.replace("is signed out", "was signed out already") },
      ]);
      expect(entries()).toHaveLength(1);
    });
});

scenario("ends the other open requests of that login too, and says why", async (f) => {
  await f.grant([approval]);
  const other = await f.login("sam", false, 9);
  const sam = await f.login("sam", true, 9, Date.now() - 60_000);
  named(f);
  const { askId } = await (await other.op("room.rename", input)).json<{ askId: string }>();
  const ask = async (who: Login, name: string) =>
    (await (await who.op("room.rename", { ...input, name }, undefined, name)).json<{ askId: string }>())
      .askId;
  const [second, own] = [await ask(other, "Meadow"), await ask(sam, "Field")];
  await f.admin.post("respond", { response: await f.admin.action(second, "approve") });
  expect(await disown(sam, askId)).toEqual([
    200,
    {
      message:
        "Chrome on a Mac is signed out, and the request is closed. Its other open request is closed too.",
    },
  ]);
  const why = "The person whose name this request has did not send it, so nothing ran.";
  for (const id of [askId, second]) {
    expect(await f.admin.inbox(id)).toEqual(
      expect.arrayContaining([expect.objectContaining({ id, state: "cancelled", disowned: true })]),
    );
    const read = await sam.op("ask.read", { askId: id });
    expect(await read.json()).toMatchObject({ data: { state: "denied", next: why } });
  }
  // Nobody is asked for nothing, and the person goes on with a request of their own.
  expect((await f.admin.inbox()).map(({ id }) => id)).toEqual([own]);
  expect(f.room()).toBe("Garden");
});
