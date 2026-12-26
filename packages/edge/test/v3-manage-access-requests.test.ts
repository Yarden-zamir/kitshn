// The requests of a login that somebody signs out: none of them starts anything afterwards.
import { afterEach, expect, vi } from "vitest";
import { putCard } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { ConnectBridge } from "../src/v3/kernel/connect.ts";
import { accessToken } from "./access.ts";
import { asks, both, scenario, TWO, type Answer, type Fixture } from "./two-approvals.ts";

afterEach(() => void vi.restoreAllMocks());
const command = { cardId: "box", argv: ["ls"], detach: true };
const start = (f: Fixture) => {
  putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: {} } }));
  f.share(TWO, { who: "kim" });
  const done = { code: 0, signal: null, stdout: "", stderr: "", truncated: false };
  return vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue(done);
};
/** kim signs in on another device and revokes the only other login. */
async function revoke(f: Fixture) {
  f.newLogin("kim");
  f.advance(2000);
  const { sessions } = await f.identity<{ sessions: { id: string }[] }>("kim", "inbox", {});
  expect(sessions).toHaveLength(1);
  return f.identity<{ message: string }>("kim", "revoke", { kind: "sessions", target: sessions[0]!.id });
}
/** Its machine comes back, and kitshn starts what waits for it. */
const later = async (f: Fixture) => {
  f.sites.offline = false;
  f.advance(60_000);
  await f.settle();
};

scenario("approved, but its machine is offline: it never starts", async (f) => {
  const sent = start(f);
  const { askId } = await f.own("kim", "exec.run", command);
  f.sites.offline = true;
  await both(f, askId);
  await expect.poll(() => f.view("owner", askId!)).toMatchObject({ state: "ready" });
  expect((await revoke(f)).message).toContain("Its open request is closed too.");
  await later(f);
  expect(f.requests()).toEqual(["cancelled"]);
  expect(sent).not.toHaveBeenCalled();
});

for (const way of ["Revoke", "This wasn't me"] as const)
  scenario(`sent without a login and approved before ${way}: it never starts`, async (f) => {
    const sent = start(f);
    const named = await f.own("kim", "room.rename", { roomId: "garden", name: "Orchard" });
    // The same side again, on the passkey path and without its cookie.
    const issuedAt = Math.floor(Date.now() / 1000);
    const email = "kim@example.com";
    const jwt = await accessToken("step", { email }, { issuedAt, expiresAt: issuedAt + 600 });
    const headers = { "cf-access-jwt-assertion": jwt };
    const reply = await f.post("kim", "/op/passkey/exec.run", JSON.stringify(command), headers);
    const { askId } = await reply.json<Answer>();
    // A request of somebody else stays.
    f.share(TWO, { id: "bots" });
    const other = await f.op("bot", "room.rename", { roomId: "garden", name: "Meadow" });
    expect(other).toMatchObject(asks);
    f.sites.offline = true;
    await both(f, askId);
    if (way === "Revoke") await revoke(f);
    else {
      f.newLogin("kim");
      f.advance(2000);
      await f.identity("kim", "inbox", {});
      await f.identity("kim", "disown", { requestId: named.askId });
    }
    await later(f);
    expect(sent).not.toHaveBeenCalled();
    const how = (id: string | undefined) =>
      f.sql
        .exec(
          "SELECT closed, json_extract(frozen,'$.disowned') AS disowned FROM request_parents WHERE id=?",
          id!,
        )
        .toArray();
    // Nobody can say who sent it, so its page does not say that it was not this person.
    expect(how(askId)).toEqual([{ closed: "cancelled", disowned: null }]);
    expect(how(named.askId)).toEqual([{ closed: "cancelled", disowned: way === "Revoke" ? null : 1 }]);
    expect(how(other.askId)).toEqual([{ closed: null, disowned: null }]);
  });
