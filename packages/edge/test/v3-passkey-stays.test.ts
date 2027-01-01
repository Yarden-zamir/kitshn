// Random shares of a person with a login: whoever kitshn asks, also an owner in place of the people of a share, the
// passkey that the share of the caller needs is in the request. The judge knows nothing of how kitshn chooses: without the
// shares that need a passkey, the same call has to get a request too, or the passkey was needed for it.
import { describe, expect, it } from "vitest";
import { addMemberEdge, getCard, putCard, putMember, putWire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { actionsOf } from "../src/v3/kernel/exec.ts";
import { accessToken } from "./access.ts";
import {
  type Answer,
  type Fixture,
  FILES,
  approval,
  kimVerifies,
  machineOf,
  origin,
  scenario,
} from "./two-approvals.ts";
import { manifestOf } from "./site.ts";

const rng = (seed: number) => () => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return ((seed ^ (seed >>> 15)) >>> 0) / 2 ** 32;
};
const VERIFY = { kind: "verification", methods: ["access-passkey"], maxAgeMs: 600_000 } as const;
const top = {
  targetKind: "room",
  targetId: "kitshn",
  level: "control",
  ops: null,
  asks: null,
  needsPasskey: false,
  endsAt: null,
};
const kindOf = (id: string) => (["garden", "shed", "kitshn"].includes(id) ? "room" : "card");
const base = (f: Fixture) => {
  f.unshare();
  f.sql.exec("DELETE FROM wires WHERE id='jo'");
  for (const id of ["maxine", "ann"])
    putMember(f.sql, {
      id,
      kind: "leaf",
      verifier: "person",
      externalId: id + "@example.com",
      body: { name: id },
    } as never);
  putWire(f.sql, { ...top, id: "aa-first", who: "maxine" } as never);
  putMember(f.sql, { kind: "set", id: "label:deploy", body: { name: "Deploy machines" } } as never);
  for (const id of ["attic", "zoo"]) {
    putCard(f.sql, card(id, { roomId: "shed", capabilities: { place: { name: id } } }));
    putMember(f.sql, {
      kind: "leaf",
      id: "m-" + id,
      verifier: "place",
      externalId: id,
      body: { name: id },
    } as never);
    addMemberEdge(f.sql, "label:deploy", "m-" + id);
  }
};
/** What a share of kim asks for. The second half of them needs a passkey too, or nothing else. */
const CONDITIONS = [
  [approval("jo")],
  [approval("ann")],
  [approval("jo"), approval("ann")],
  [approval("jo"), VERIFY],
  [approval("jo"), VERIFY],
  [approval("ann"), VERIFY],
  [approval("jo"), approval("ann"), VERIFY],
  [VERIFY],
];
/** Where shares of kim and of the people whom they ask stand, so that enough of them fit the call. */
const PLACES: Record<string, readonly string[]> = {
  "a new app": ["garden", "garden", "garden", "zone-example_com", "attic", "zoo", "kitshn"],
  "a share": ["garden", "garden", "app", "kitshn"],
  "one Wire": ["garden", "garden", "app", "kitshn"],
  "a new version of a page": ["garden", "site", "kitshn"],
  "a move": ["garden", "shed", "kitshn", "kitshn"],
};
type Send = (name: string, input: unknown) => Promise<Answer>;
/** The ways in which a person comes with a login: their own client, and the map with the cookie of its browser. */
const WAYS: Record<string, (f: Fixture) => Promise<Send>> = {
  "a client": async (f) => (name, input) => f.own("kim", name, input),
  "the map": async (f) => {
    const at = Math.floor(Date.now() / 1000);
    const time = { issuedAt: at, expiresAt: at + 300 };
    const token = await accessToken("admin", { email: "kim@example.com" }, time);
    const login = { origin, "cf-access-jwt-assertion": token };
    const path = "/api/identity/capabilities";
    const answer = await f.post("kim", path, JSON.stringify({ version: 1 }), login);
    const cookie = answer.headers.get("set-cookie")!.split(";")[0]!;
    const headers = { ...login, "sec-fetch-site": "same-origin", cookie };
    return async (name, input) =>
      (await f.post("kim", "/op/" + name, JSON.stringify(input), headers)).json<Answer>();
  },
};
type Call = (f: Fixture, r: () => number, send: Send) => Promise<() => Promise<Answer>>;
const share = {
  targetKind: "card",
  targetId: "app",
  level: "control",
  ops: null,
  asks: null,
  needsPasskey: false,
  endsAt: null,
};
const CALLS: Record<string, Call> = {
  "a new app": async (_f, r, send) => {
    const [a, b] = [r(), r()];
    const input = {
      cardId: "web",
      key: "app",
      driver: a < 0.5 ? "site" : "compose",
      hostnames: b < 0.3 ? [] : ["web.example.com"],
      suggest: { room: "Garden" },
    };
    return () => send("deploy.ensure_card", input);
  },
  "a share": async (_f, r, send) => {
    const who =
      r() < 0.6 ? { memberId: "shop" } : { create: { verifier: "person", externalId: "new@else.example" } };
    const more = r() < 0.5 ? share : { ...share, targetKind: "room", targetId: "garden" };
    return () => send("wire.share", { ...more, who: [who] });
  },
  "a new version of a page": async (_f, _r, send) => {
    const manifest = await manifestOf(FILES, { hostnames: [] });
    return () => send("release.deploy", { cardId: "site", manifest });
  },
  "one Wire": async (_f, _r, send) => () => send("wire.set", { ...share, wireId: null, who: "shop" }),
  "a move": async (_f, _r, send) => () => send("card.move", { cardId: "app", toRoomId: "shed" }),
};
const rowsOf = (f: Fixture, id: string) =>
  f.sql
    .exec<{ kind: string; label: string }>(
      "SELECT json_extract(requirement,'$.kind') kind, json_extract(requirement,'$.label') label FROM request_rows WHERE parent=?",
      id,
    )
    .toArray();

const N = 60;
const asked: Record<string, number> = {};
const verified: Record<string, number> = {};
const refused: string[] = [];
// The client of a login has another way to change one Wire.
const RUNS = Object.keys(WAYS).flatMap((way) =>
  Object.keys(CALLS).flatMap((what) =>
    way === "a client" && what === "one Wire" ? [] : [[what, way] as const],
  ),
);
describe.each(RUNS)("%s, by %s", (what, way) => {
  for (let part = 0; part < N; part++)
    scenario(`set ${part}`, async (f) => {
      const r = rng(part * 7919 + what.length * 131 + 17);
      const pick = <T>(all: readonly T[]) => all[Math.floor(r() * all.length)]!;
      const places = PLACES[what]!;
      base(f);
      const said: string[] = [];
      const wires = Array.from({ length: 1 + Math.floor(r() * 3) }, (_, i) => {
        const [targetId, requirements] = [pick(places), pick(CONDITIONS)];
        const verifies = requirements.includes(VERIFY as never);
        said.push(
          `kim@${targetId}:${requirements.map((row) => ("memberId" in row ? row.memberId : "passkey")).join("+")}`,
        );
        return {
          id: `${verifies ? "p" : "n"}-${i}`,
          who: "kim",
          targetKind: kindOf(targetId),
          targetId,
          requirements,
        };
      });
      f.shareAll(wires);
      for (const who of ["jo", "ann"])
        for (let i = Math.floor(r() * 3); i > 0; i--) {
          const [targetId, ops] = [pick(places), pick([null, null, null, ["deploy.*"], ["wire.*"]])];
          said.push(`${who}@${targetId}${ops?.join() ?? ""}`);
          f.grant(targetId, who, { id: `h-${who}-${i}`, targetKind: kindOf(targetId), ops });
        }
      f.changed();
      const call = await CALLS[what]!(f, r, await WAYS[way]!(f));
      const first = await call();
      if (!first.askId) {
        refused.push(first.ok ? "runs" : first.error!.message);
        return;
      }
      const rows = rowsOf(f, first.askId);
      asked[what + way] = (asked[what + way] ?? 0) + 1;
      if (rows.some(({ kind }) => kind === "verification")) {
        verified[what + way] = (verified[what + way] ?? 0) + 1;
        return;
      }
      await f.own("kim", "ask.cancel", { askId: first.askId });
      f.sql.exec("DELETE FROM wires WHERE id LIKE 'p-%'");
      f.changed();
      const without = await call();
      expect(
        without.askId !== undefined || without.ok,
        `The passkey is lost: ${said.join(" ")} | asks ${rows.map(({ label }) => label).join()} | without: ${JSON.stringify(without.error)}`,
      ).toBe(true);
    });
  it("asked somebody often enough to say something, with a passkey and without", () => {
    const [all, both] = [asked[what + way] ?? 0, verified[what + way] ?? 0];
    expect(
      [both, all - both].every((times) => times > 0),
      `${both} of ${all} ${JSON.stringify(refused.splice(0))}`,
    ).toBe(true);
  });
});

describe("an Action on a machine that its person holds only with a passkey, and the card without one", () => {
  const nightly = { title: "Nightly", level: "use", run: ["true"] };
  const on = (id: string, requirements: readonly unknown[]) =>
    ({ id, targetId: id, targetKind: "card", who: "kim", requirements }) as never;
  const start = (f: Fixture, machine: readonly unknown[] | null) => {
    machineOf(f);
    const workload = { driver: "compose", status: "online" };
    putCard(f.sql, card("tool", { roomId: "garden", placeId: "box", capabilities: { workload } } as never));
    f.shareAll([on("tool", []), ...(machine ? [on("box", machine)] : [])]);
    f.changed();
  };
  for (const [how, more] of Object.entries({ "by itself": { schedule: "0 3 * * *" }, "by hand": {} }))
    scenario(`is set up after the passkey: it starts ${how}`, async (f) => {
      start(f, [VERIFY]);
      const actions = { nightly: { ...nightly, ...more } };
      const set = () => f.own("kim", "actions.configure", { cardId: "tool", actions });
      const asked = await set();
      // Nobody else has to say yes to it.
      expect(asked, JSON.stringify(asked)).toMatchObject({ askId: expect.any(String), onlyCaller: true });
      expect(actionsOf(getCard(f.sql, "tool")!)).toEqual({});
      await kimVerifies(f, asked.askId!);
      expect(await set()).toMatchObject({ ok: true });
      expect(actionsOf(getCard(f.sql, "tool")!)).toMatchObject({ nightly: { grantedBy: "kim" } });
    });
  scenario("asks nobody for a passkey that would not help", async (f) => {
    start(f, null);
    const actions = { nightly };
    const refused = await f.own("kim", "actions.configure", { cardId: "tool", actions });
    expect(refused.askId).toBeUndefined();
    expect(refused.error).toMatchObject({
      code: "refused",
      message: expect.stringContaining("need exec.run on the machine"),
    });
  });
});
