// A connected app asks for a share: its request ends with its connection, and each approver reads who gets the access.
import { describe, expect, vi } from "vitest";
import { migrateV3 } from "../src/v3/db/schema.ts";
import { putMember, putMeta } from "../src/v3/db/store.ts";
import { endAllConnections, sweepConnections } from "../src/v3/oauth/connections.ts";
import { type Fixture, HOUR, TWO, approval, scenario } from "./two-approvals.ts";

const APP = { memberId: "app1", verifier: "oauth", externalId: "client-1" };
const share = (who = "kim") => ({
  targetKind: "card",
  targetId: "app",
  level: "view",
  ops: null,
  needsPasskey: false,
  asks: null,
  endsAt: null,
  who: [{ memberId: who }],
});
const setUp = (f: Fixture, requirements: readonly ReturnType<typeof approval>[] = TWO) => {
  f.unshare();
  f.grant("garden", "jo", { id: "jo" });
  // dana connected it.
  const dana = { kind: "leaf", verifier: "person", externalId: "dana@example.com", body: {} };
  putMember(f.sql, { id: "dana", ...dana } as never);
  const app = { kind: "leaf", verifier: "oauth", externalId: "client-1", body: { name: "Notes" } };
  putMember(f.sql, { id: "app1", ...app } as never);
  f.sql.exec(
    `INSERT INTO oauth_connections (id, client_id, client_name, redirect_host, member_id, granted_by, state,
       generation, refresh_hash, renewed_at, created_at, expires_at)
     VALUES ('c1', 'client-1', 'Notes', 'app.example', 'app1', 'dana', 'connected', 1, ?, 1, 1, ?)`,
    "b".repeat(64),
    Date.now() + 6 * HOUR,
  );
  f.shareAll([{ id: "apps", targetId: "garden", targetKind: "room", who: "app1", requirements }]);
  f.changed();
};
const revoke = (f: Fixture, reason: string) =>
  f.sql.exec(
    "UPDATE oauth_connections SET state='revoked', refresh_hash=NULL, ended_at=1, ended_reason=? WHERE id='c1'",
    reason,
  );
const yes = (f: Fixture, askId: string | undefined) =>
  f.op("owner", "ask.answer", {
    askId,
    answer: "approve",
    duration: "once",
    targetScope: "card",
    opScope: "op",
  });
const kims = (f: Fixture) => f.sql.exec("SELECT 1 FROM wires WHERE who='kim'").toArray().length;

const ENDS: Record<string, (f: Fixture) => unknown> = {
  "its time was over": (f) => {
    f.sql.exec("UPDATE oauth_connections SET expires_at=?", Date.now() - 1);
    sweepConnections(f.sql, Date.now());
  },
  "one of its tokens came twice": (f) => revoke(f, "renewal twice"),
  "an owner turned apps off": (f) => endAllConnections(f.sql, "turned off", Date.now()),
  "somebody disconnected it": (f) => f.op("owner", "oauth.disconnect", { memberId: "app1" }),
  "the person who connected it was deleted": (f) => f.op("owner", "member.delete", { memberId: "dana" }),
};

describe("nothing is made for an app whose connection is over", () => {
  for (const [name, end] of Object.entries(ENDS))
    for (const at of [0, 1, 2])
      scenario(`${name}, after ${at} of 2 approvals`, async (f) => {
        setUp(f);
        const { askId } = await f.as(APP, "wire.share", share());
        const map = f.site() as unknown as { restartRuns(): void };
        const starts = vi.spyOn(map, "restartRuns").mockImplementation(() => {});
        for (const [n, who] of ["jo", "owner"].entries()) {
          if (n === at) await end(f);
          await f.approve(who, askId).catch(() => null);
        }
        await f.done();
        if (at === 2) await end(f);
        f.changed();
        starts.mockRestore();
        map.restartRuns();
        await f.settle();
        expect(kims(f)).toBe(0);
        expect(f.requests()).toEqual(["stale"]);
      });
  for (const at of [0, 1, 2])
    scenario(
      `its request goes on when the same app signs in again, after ${at} of 2 approvals`,
      async (f) => {
        setUp(f);
        const { askId } = await f.as(APP, "wire.share", share());
        for (const [n, who] of ["jo", "owner"].entries()) {
          if (n === at) revoke(f, "signed in again");
          await f.approve(who, askId);
        }
        if (at === 2) revoke(f, "signed in again");
        await f.settle();
        expect(kims(f)).toBe(1);
        expect(f.requests()).toEqual(["consumed"]);
      },
    );
});

describe("and the same where the share asks one person", () => {
  const ONE = [approval("owner")];
  for (const [name, end] of Object.entries(ENDS))
    for (const at of ["before", "after"])
      scenario(`${name}, ${at} the approval`, async (f) => {
        setUp(f, ONE);
        const { askId } = await f.as(APP, "wire.share", share());
        expect(askId).toBeTruthy();
        if (at === "before") await end(f);
        await yes(f, askId).catch(() => null);
        if (at === "after") await end(f);
        f.changed();
        await f.settle();
        // The one approval makes the share, and then it is no share of the app any more.
        expect(kims(f)).toBe(at === "before" ? 0 : 1);
      });
  scenario("its request goes on when the same app signs in again", async (f) => {
    setUp(f, ONE);
    const { askId } = await f.as(APP, "wire.share", share());
    revoke(f, "signed in again");
    await yes(f, askId);
    await f.settle();
    expect(kims(f)).toBe(1);
  });
});

scenario("a kitshn that has combined approvals already learns it with its update", async (f) => {
  setUp(f);
  const triggers = () =>
    f.sql
      .exec("SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'oauth_connection_%_several'")
      .toArray().length;
  for (const what of ["ends", "goes"]) f.sql.exec(`DROP TRIGGER oauth_connection_${what}_several`);
  putMeta(f.sql, "v3_additions", "additions-before");
  expect(triggers()).toBe(0);
  migrateV3(f.storage);
  expect(triggers()).toBe(2);
  await f.as(APP, "wire.share", share());
  revoke(f, "renewal twice");
  expect(f.requests()).toEqual(["stale"]);
});

scenario("each approver reads by name who gets the access", async (f) => {
  setUp(f);
  const pat = { kind: "leaf", verifier: "person", externalId: "pat@secret.example", body: { name: "Pat" } };
  // jo does not see Pat on the map.
  putMember(f.sql, { id: "8f2c-91", ...pat } as never);
  f.changed();
  for (const [who, name] of [
    ["8f2c-91", "Pat"],
    ["app1", "Notes"],
  ] as const)
    for (const [op, input] of [
      ["wire.share", share(who)],
      ["wire.set", { ...share(), who, wireId: null }],
    ] as const) {
      const { askId } = await f.as(APP, op, input);
      for (const by of ["owner", "jo"]) {
        const seen = JSON.stringify((await f.view(by, askId!))!.effects);
        expect(seen).toContain(`${name} gets view on app`);
        expect(seen).not.toContain("secret.example");
      }
    }
});
