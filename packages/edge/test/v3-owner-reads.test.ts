// An owner whose share asks for their own passkey reads kitshn as before: the map, its Members and the pages of an owner,
// with combined approvals and without. Each change still asks for the passkey. A share that somebody else has to approve
// shows what it reaches, and nobody else gets more (`access/reads-without-proof`).
import { saveRecipe } from "../src/v3/kernel/recipes.ts";
import { isOwner, type CardId, type MemberId, type WireRequirement } from "@kitshn/core";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  deleteWire,
  getRoom,
  putCard,
  putJob,
  putMember,
  putMeta,
  putWire,
  recordedWire,
  type Job,
} from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { liveAudience } from "../src/v3/kernel/live-audience.ts";
import { jobPushes, VAPID_META_KEY, writeDevices } from "../src/v3/kernel/parity.ts";
import { generateVapidJwk } from "../src/v3/kernel/push.ts";
import { pushGraph } from "../src/v3/kernel/unattended.ts";
import { IDENTITY_SWITCH_KEY } from "../src/v3/db/identity-migration.ts";
import { loadGraph, reviewGraph } from "../src/v3/kernel/graph.ts";
import { seenMembers, seenTargets } from "../src/v3/kernel/state.ts";
import type { V3Env } from "../src/v3/worker.ts";
import { type Fixture, approval, fixture, RECIPE } from "./two-approvals.ts";

/** What the pages of an owner read, beside the map. */
const PAGES = ["plugins", "diagnostics", "usage", "installation", "machines", "changes"].map(
  (each) => `/api/${each}`,
);
const verifies = (maxAgeMs: number | null): WireRequirement =>
  ({ kind: "verification", methods: ["access-passkey", "trusted-device"], maxAgeMs }) as WireRequirement;
const top = { targetKind: "room", targetId: "kitshn", level: "control", ops: null, endsAt: null } as const;
const again = (f: Fixture, requirements: readonly WireRequirement[]) => {
  deleteWire(f.sql, "admin");
  f.share(requirements, { id: "owns", who: "owner", targetId: "kitshn" });
};
const TIMED = "with a time of its own for the passkey";
/** Each shape that the share of an owner with a passkey can have. */
const PASSKEY: Readonly<Record<string, (f: Fixture) => void>> = {
  "from before combined approvals": (f) =>
    putWire(f.sql, { ...top, id: "admin", who: "owner", needsPasskey: true, asks: null }),
  "saved again since": (f) => again(f, [verifies(null)]),
  [TIMED]: (f) => again(f, [verifies(300_000)]),
};
interface State {
  readonly admin: boolean;
  readonly members: readonly { readonly id: string }[];
  readonly wires: readonly { readonly id: string }[];
  readonly cards: readonly { readonly id: string }[];
  readonly screens: readonly { readonly id: string; readonly arranges: boolean }[];
}
const inside = (on: boolean, share: (f: Fixture) => void, body: (f: Fixture) => Promise<void>) =>
  runInDurableObject((env as unknown as V3Env).KITSHN.getByName(crypto.randomUUID()), async (_, state) => {
    const f = await fixture(state);
    f.flags.enabled = on;
    if (!on) putMeta(f.sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state: "off" }));
    // Somebody else keeps kitshn, so that the share of the owner can be any.
    putWire(f.sql, { ...top, id: "kim-top", who: "kim", needsPasskey: false, asks: null });
    share(f);
    f.changed();
    await body(f);
  });
const stored = (f: Fixture) =>
  saveRecipe(f.storage, "777", "acme/shop", { ...RECIPE, cards: { app: "app" }, at: 1 } as never);
const reads = (f: Fixture, who: string, path: string) =>
  f.post(who, path, null, f.flags.enabled ? { "Kitshn-Identity": "1" } : {}, "GET");
const map = async (f: Fixture, who: string) => (await reads(f, who, "/api/state")).json<State>();
const pages = async (f: Fixture, who: string) =>
  Promise.all(PAGES.map(async (path) => [path, (await f.post(who, path, null, {}, "GET")).status]));

/** Each kind of condition that a share can have. */
const CONDITIONS: Readonly<Record<string, readonly WireRequirement[]>> = {
  nothing: [],
  "a passkey": [verifies(null)],
  [TIMED]: [verifies(300_000)],
  "a passkey and one approver": [approval("kim"), verifies(null)],
  "two approvers": [approval("jo"), approval("kim")],
};
describe("an owner with a passkey share", () => {
  const shared = (f: Fixture) =>
    f.sql.exec("SELECT id, level FROM wires WHERE target_id='garden' AND who='lou'").toArray();
  /** `lou` has the share, and nobody else approves anything of the owner. */
  const given = (requirements: readonly WireRequirement[] | null, body: (f: Fixture) => Promise<void>) =>
    inside(
      true,
      (f) => {
        PASSKEY["saved again since"]!(f);
        const externalId = "lou@example.com";
        putMember(f.sql, { kind: "leaf", id: "lou", verifier: "person", externalId, body: {} });
        const old = { ...top, targetId: "garden", id: "given", who: "lou", level: "use" } as const;
        // From before combined approvals, which leave each share as it is.
        if (requirements === null) putWire(f.sql, { ...old, needsPasskey: true, asks: "kim" });
        else f.share(requirements, { id: "given", who: "lou", targetId: "garden", level: "use" });
      },
      body,
    );
  const call = (f: Fixture, op: string, input: object) =>
    f.onPage("owner", null, "/op/" + op, input, { passkey: true });

  it.each([["the older approvals", null] as const, ...Object.entries(CONDITIONS)])(
    "ends a share with one call, whatever it asks for: %s",
    (_what, requirements) =>
      given(requirements, async (f) => {
        expect(shared(f)).toHaveLength(1);
        const { ok, data } = await call(f, "wire.delete", { wireId: "given" });
        expect([ok, shared(f)]).toEqual([true, []]);
        // Undo brings back all of it.
        const { changeId } = data as { changeId: string };
        const { patch } = f.sql
          .exec<{ patch: string }>("SELECT patch FROM changes WHERE id=?", changeId)
          .one();
        expect(await call(f, "change.undo", { changeId })).toMatchObject({ ok: true });
        expect(shared(f)).toEqual([{ id: "given", level: "use" }]);
        expect(recordedWire(f.sql, "given")).toEqual(JSON.parse(patch)[0].before);
      }),
  );

  it.each([["the older approvals", null] as const, ...Object.entries(CONDITIONS)])(
    "changes and ends a share only as the page showed it: %s",
    (_what, requirements) =>
      given(requirements, async (f) => {
        const state = await f.own("owner", "state.access", { _passive: true, roomId: "garden" });
        expect(state, JSON.stringify(state)).toMatchObject({ ok: true });
        const listed = (state.data as { wires: Record<string, unknown>[] }).wires.find(
          ({ id }) => id === "given",
        )!;
        const { requirements: _r, revision: _v, defaultAgeMs: _d, ...expectedWire } = listed;
        const guarded = (op: string, input: object, expected: object) =>
          call(f, op, { input, reviewedWire: { viewerId: "owner", expectedWire: expected } });
        const older = { ...expectedWire, level: "view" };
        const more = {
          ...top,
          targetId: "garden",
          who: "lou",
          asks: null,
          needsPasskey: false,
          wireId: "given",
        };
        for (const [op, input] of [
          ["wire.set", more],
          ["wire.delete", { wireId: "given" }],
        ] as const)
          expect((await guarded(op, input, older)).error?.message).toMatch(/^(Access changed|No wire)/);
        expect(shared(f)).toEqual([{ id: "given", level: "use" }]);
        const ended = await guarded("wire.delete", { wireId: "given" }, expectedWire);
        expect(ended, JSON.stringify([ended, listed])).toMatchObject({ ok: true });
        expect(shared(f)).toEqual([]);
      }),
  );

  it.each([
    ["the older approvals", null, true],
    ["nothing", [], true],
    ["a passkey", CONDITIONS["a passkey"]!, true],
    ["a passkey and one approver", CONDITIONS["a passkey and one approver"]!, true],
    [TIMED, CONDITIONS[TIMED]!, false],
    ["two approvers", CONDITIONS["two approvers"]!, false],
  ] as const)("changes a share with one call only where that can say all of it: %s", (_what, before, fits) =>
    given(before, async (f) => {
      const input = {
        ...top,
        targetId: "garden",
        who: "lou",
        level: "view",
        asks: null,
        needsPasskey: false,
      };
      expect((await call(f, "wire.set", { wireId: "given", ...input })).ok).toBe(fits);
      expect(shared(f)).toEqual([{ id: "given", level: fits ? "view" : "use" }]);
    }),
  );
});

describe.each([
  ["with combined approvals", true],
  ["without combined approvals", false],
])("%s", (_name, on) => {
  // Without combined approvals nobody enforces a time of its own, so that share gives nothing, as their switch says.
  const SHAPES = Object.keys(PASSKEY).filter((shape) => on || shape !== TIMED);
  it.runIf(!on)("a share that only combined approvals can enforce opens nothing", () =>
    inside(on, PASSKEY[TIMED]!, async (f) => {
      const mine = await map(f, "owner");
      expect([mine.admin, mine.cards]).toEqual([false, []]);
      expect(new Set((await pages(f, "owner")).map(([, status]) => status))).toEqual(new Set([403]));
      expect(seenTargets(f.sql, "owner" as MemberId, Date.now()).cards).toEqual([]);
    }),
  );

  it("an owner sees every Member, also one who holds no share of their own", () =>
    inside(
      on,
      (f) => putMember(f.sql, { kind: "set", id: "crew", body: { name: "Crew" } }),
      async (f) => {
        const mine = await map(f, "owner");
        expect(mine.members.map(({ id }) => id)).toContain("crew");
        expect([...seenMembers(f.sql, "owner" as MemberId, Date.now())].toSorted()).toEqual(
          mine.members.map(({ id }) => id).toSorted(),
        );
      },
    ));

  it.each(SHAPES)("an owner whose passkey share is %s reads what an owner reads", (shape) =>
    inside(on, PASSKEY[shape]!, async (f) => {
      const [mine, kims] = [await map(f, "owner"), await map(f, "kim")];
      expect(mine.admin).toBe(true);
      for (const part of ["members", "wires", "cards"] as const)
        expect(mine[part].map(({ id }) => id)).toEqual(kims[part].map(({ id }) => id));
      expect(await pages(f, "owner")).toEqual(PAGES.map((path) => [path, 200]));
      expect(seenTargets(f.sql, "owner" as MemberId, Date.now())).toEqual(
        seenTargets(f.sql, "kim" as MemberId, Date.now()),
      );
    }),
  );

  it.each(SHAPES)("and the same names for a recipe, without a passkey: %s", (shape) =>
    inside(on, PASSKEY[shape]!, async (f) => {
      stored(f);
      for (const name of ["deploy.context", "deploy.recipe_list"]) {
        const [mine, kims] = [await f.op("owner", name, {}), await f.op("kim", name, {})];
        expect(mine, name).toEqual(kims);
        expect(JSON.stringify(mine)).toMatch(/Garden|acme/);
      }
    }),
  );

  it("whoever holds one Room with a passkey is asked for it, and never reads a part as the whole", () =>
    inside(
      on,
      (f) =>
        putWire(f.sql, {
          ...top,
          id: "jo",
          targetId: "garden",
          who: "jo",
          needsPasskey: true,
          asks: null,
        } as never),
      async (f) => {
        stored(f);
        for (const [name, input] of [
          ["deploy.context", {}],
          ["deploy.recipe_list", {}],
          ["secrets.names", { cardId: "site", _passive: true }],
        ] as const) {
          expect(await f.op("jo", name, input), name).toMatchObject({
            ok: false,
            error: { code: "passkey" },
          });
          const proven = await f.onPage("jo", null, `/op/${name}`, input, { passkey: true });
          expect(proven, name).toMatchObject({ ok: true });
        }
      },
    ));

  it("the names of keys for a command line ask nobody and tell nobody, whoever reads them", () =>
    inside(
      on,
      (f) => {
        putMember(f.sql, {
          kind: "leaf",
          id: "m-box",
          verifier: "place",
          externalId: "box",
          body: { name: "box" },
        });
        f.unshare();
        for (const who of ["jo", "bot", "m-box"])
          putWire(f.sql, {
            ...top,
            id: who,
            targetId: "garden",
            who,
            needsPasskey: true,
            asks: null,
          } as never);
      },
      async (f) => {
        const input = { cardId: "site", _passive: true };
        const names = "secrets.names";
        const heard: string[] = [];
        const page = await f.connect("jo", "/ws", (message) => (heard.push(JSON.stringify(message)), null));
        const quiet = heard.length;
        /** Every row, but how often and by which program something was called. */
        const rows = () =>
          f.sql
            .exec<{ name: string }>(
              "SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' ORDER BY 1",
            )
            .toArray()
            .map(({ name }) => [
              name,
              f.sql
                .exec(
                  `SELECT * FROM "${name}"${name === "meta" ? " WHERE key NOT IN ('operation_usage','outdated_calls')" : ""}`,
                )
                .toArray(),
            ]);
        // The login of the command line, which is there before.
        if (on) await f.identity("jo", "inbox", {});
        const before = [rows(), [...f.told], await (f.storage as DurableObjectStorage).getAlarm()];
        const calls: Record<
          string,
          () => Promise<{ ok: boolean; askId?: string; error?: { code: string } }>
        > = {
          "a person": () => f.op("jo", names, input),
          "a person on the page": () => f.onPage("jo", null, `/op/${names}`, input),
          ...(on && { "a person with a login of the command line": () => f.own("jo", names, input) }),
          "an agent": () => f.op("bot", names, input),
          "a machine": () => f.as({ verifier: "place", externalId: "box" }, names, input),
        };
        for (const [who, call] of Object.entries(calls)) {
          const answer = await call();
          // A share that needs a passkey opens nothing for an agent or a machine, so nothing is missing there.
          const code = who.startsWith("a person") ? "passkey" : "refused";
          expect(answer, who).toMatchObject({ ok: false, error: { code } });
          expect(answer.askId, who).toBeUndefined();
        }
        expect([rows(), f.told, await (f.storage as DurableObjectStorage).getAlarm()]).toEqual(before);
        await scheduler.wait(50);
        expect(heard.slice(quiet)).toEqual([]);
        page.close();
      },
    ));

  it.each(Object.keys(PASSKEY))("and changes nothing without the passkey: %s", (shape) =>
    inside(on, PASSKEY[shape]!, async (f) => {
      const before = f.sql.exec("SELECT count(*) AS n FROM changes").one()["n"];
      for (const [name, input] of [
        ["room.rename", { roomId: "garden", name: "Orchard" }],
        ["wire.delete", { wireId: "kim-top" }],
        ["member.delete", { memberId: "jo" }],
        ["pause.set", { paused: true }],
        ["identity.status", {}],
      ] as const)
        expect((await f.op("owner", name, input)).ok, name).toBe(false);
      expect(getRoom(f.sql, "garden")!.name).toBe("Garden");
      expect(f.sql.exec("SELECT count(*) AS n FROM changes").one()["n"]).toBe(before);
      expect([...loadGraph(f.sql).wires.keys()]).toContain("kim-top");
    }),
  );

  // One rule answers the page and the write.
  it("the map says to each person that they place the tiles exactly where kitshn takes them", () =>
    inside(
      on,
      (f) => {
        putCard(f.sql, card("kitchen", { roomId: "garden", capabilities: { screen: { tiles: "kitchen" } } }));
        // Somebody who holds nothing else.
        const externalId = "lou@example.com";
        putMember(f.sql, { kind: "leaf", id: "lou", verifier: "person", externalId, body: {} });
      },
      async (f) => {
        const targets = [
          { targetKind: "room", targetId: "kitshn" },
          { targetKind: "room", targetId: "garden" },
          { targetKind: "card", targetId: "kitchen" },
        ] as const;
        const conditions = {
          nothing: [],
          passkey: [verifies(null)],
          [TIMED]: [verifies(300_000)],
          "an approval": [approval("kim")],
          "a passkey and an approval": [verifies(null), approval("kim")],
        };
        const said: string[] = [];
        for (const target of targets)
          for (const level of ["control", "use"] as const)
            for (const ops of [null, ["screen.arrange"], ["card.move"]])
              for (const [what, requirements] of Object.entries(conditions)) {
                f.share(requirements, { ...target, id: "place", who: "lou", level, ops });
                f.changed();
                const { screens } = await map(f, "lou");
                expect(screens.length).toBeGreaterThan(0);
                for (const { id, arranges } of screens) {
                  // No tile, because what somebody does not see is a no of its own.
                  const body = JSON.stringify({ screen: id, tiles: { rooms: {} } });
                  const { status } = await f.post("lou", "/api/layout", body, {}, "PUT");
                  const name = [target.targetId, level, ops ?? "all", what, id === "kitchen"].join(" · ");
                  expect([200, 403], name).toContain(status);
                  expect(arranges, name).toBe(status === 200);
                  if (arranges) said.push(name);
                }
              }
        // Both answers come, and also for a passkey on one Room and on one Screen.
        expect(said).toContain("garden · control · all · passkey · true");
        expect(said).toContain("kitchen · control · screen.arrange · passkey · true");
        expect(said.filter((each) => each.includes("approval"))).toEqual([]);
      },
    ));

  it("an owner whose share somebody else approves sees every card, and not the pages of an owner", () =>
    inside(
      on,
      (f) => again(f, [approval("jo")]),
      async (f) => {
        const [mine, kims] = [await map(f, "owner"), await map(f, "kim")];
        expect(mine.admin).toBe(false);
        expect(mine.cards.map(({ id }) => id)).toEqual(kims.cards.map(({ id }) => id));
        expect(mine.members.length).toBeLessThan(kims.members.length);
        expect((await f.post("owner", "/api/diagnostics", null, {}, "GET")).status).toBe(403);
        // The pages still know who they are.
        expect(isOwner(reviewGraph(loadGraph(f.sql)), "owner" as MemberId, Date.now())).toBe(true);
      },
    ));

  it("whoever is no owner gets no more: a share of one Room with a passkey, and none at all", () =>
    inside(
      on,
      (f) =>
        putWire(f.sql, {
          ...top,
          id: "sams",
          targetId: "garden" as never,
          who: "jo",
          needsPasskey: true,
          asks: null,
        }),
      async (f) => {
        const jos = await map(f, "jo");
        expect(jos.admin).toBe(false);
        expect(jos.wires.map(({ id }) => id)).not.toContain("kim-top");
        expect(new Set((await pages(f, "jo")).map(([, status]) => status))).toEqual(new Set([403]));
        expect(isOwner(reviewGraph(loadGraph(f.sql)), "jo" as MemberId, Date.now())).toBe(false);
      },
    ));

  it.runIf(on)("a passkey share of one right on everything, or of one Room, opens no read of an owner", () =>
    inside(
      on,
      (f) => {
        f.share([verifies(null)], { id: "one-right", who: "jo", targetId: "kitshn", ops: ["state.read"] });
        f.share([verifies(300_000)], { id: "one-room", who: "jo", targetId: "garden" });
      },
      async (f) => {
        const jos = await map(f, "jo");
        expect(jos.admin).toBe(false);
        expect(jos.wires.map(({ id }) => id)).not.toContain("kim-top");
        expect(new Set((await pages(f, "jo")).map(([, status]) => status))).toEqual(new Set([403]));
      },
    ),
  );

  /** The owner with this share, an app of a machine, and somebody with a passkey share of that Room. */
  const app = (f: Fixture) => {
    putCard(f.sql, card("app", { roomId: "garden", placeId: "box", capabilities: { "external:shop": {} } }));
    deleteWire(f.sql, "jo");
    f.share([verifies(null)], { id: "jos-room", who: "jo", targetId: "garden" });
    f.changed();
  };
  it.each(SHAPES)("a page of an owner whose passkey share is %s hears what it shows", (shape) =>
    inside(on, PASSKEY[shape]!, async (f) => {
      app(f);
      const live = liveAudience(f.sql);
      const hears = (who: string) => {
        const [viewer, at] = [who as MemberId, Date.now()];
        const job = { cardId: "app", caller: "somebody" };
        return {
          job: live.has({ job }, viewer, at),
          key: live.has({ card: "app", key: "TOKEN" }, viewer, at),
          advice: live.controls(viewer, "app" as CardId, at),
        };
      };
      expect(hears("owner")).toEqual({ job: true, key: true, advice: true });
      expect(hears("owner")).toEqual(hears("kim"));
      // Below the top Room, a passkey share names no key and gives no advice in what comes by itself.
      expect(hears("jo")).toEqual({ job: true, key: false, advice: false });
      const jwk = await generateVapidJwk();
      putMeta(f.sql, VAPID_META_KEY, jwk);
      const device = {
        id: "phone",
        endpoint: "phone",
        keys: { p256dh: "p", auth: "a" },
        label: null,
        createdAt: 1,
      };
      writeDevices(f.sql, "owner", [device]);
      const row = {
        id: "j",
        kind: "deploy",
        state: "failed",
        placeId: "box",
        progress: null,
        summary: null,
      } as const;
      const job: Job = { ...row, cardId: "app", caller: "somebody", createdAt: Date.now() };
      putJob(f.sql, job);
      const pushes = jobPushes(f.sql, pushGraph(f.sql), job, Date.now());
      expect(pushes.flatMap(({ targets }) => targets.map(({ viewer }) => viewer))).toEqual(["owner"]);
    }),
  );

  it.each(SHAPES)(
    "the copies open for an owner whose passkey share is %s only with a login that proves enough",
    (shape) =>
      inside(on, PASSKEY[shape]!, async (f) => {
        app(f);
        const error = async (who: string, name: string, minutes: number | null = null) => {
          const passkey = minutes === null ? {} : { passkeyAt: Date.now() - minutes * 60_000 };
          const result = await f.as(
            { memberId: who as MemberId, passkey: minutes !== null, ...passkey },
            name,
            {},
          );
          return result.ok ? "ok" : result.error ? `${result.error.code}: ${result.error.message}` : "asks";
        };
        expect(await error("owner", "copies.machines")).toBe("ok");
        for (const name of ["copies.list", "copies.recovery_key"]) {
          // Cloudflare keeps a passkey login for ten minutes, so no login there proves one of the last five.
          for (const minutes of shape === TIMED ? [null, 1, 11] : [])
            expect(await error("owner", name, minutes), name).toMatch(
              /^refused: Your share asks for a passkey/,
            );
          if (shape !== TIMED) {
            for (const minutes of [null, 11])
              expect(await error("owner", name, minutes), name).toMatch(/^passkey:/);
            expect(await error("owner", name, 1), name).not.toMatch(/^(passkey|refused):/);
          }
          for (const minutes of [null, 1])
            expect(await error("jo", name, minutes), name).toMatch(/^refused: Only an owner/);
        }
        expect(await error("jo", "copies.machines")).toMatch(/^refused:/);
      }),
  );
});
