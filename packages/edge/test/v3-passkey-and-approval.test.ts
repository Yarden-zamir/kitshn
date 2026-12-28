// A share that needs an approval and a passkey of its caller, for the calls that go on for longer: a new version of a
// page, and a new app. The login that verified is the only one that goes on. `v3-client-grant` has the same for an app.
import { describe, expect } from "vitest";
import { putWire } from "../src/v3/db/store.ts";
import {
  FILES,
  type Fixture,
  TWO,
  type Answer,
  approval,
  byRun,
  kimVerifies,
  scenario,
} from "./two-approvals.ts";
import { manifestOf } from "./site.ts";

const MINUTE = 60_000;
const VERIFY = { kind: "verification", methods: ["access-passkey"], maxAgeMs: 10 * MINUTE } as const;
type Send = (parent?: string) => Promise<Answer>;
const CALLS: Record<string, (f: Fixture) => Promise<Send>> = {
  "a new version of a page": async (f) => {
    const manifest = await manifestOf(FILES, { hostnames: [] });
    return (parent) => f.own("kim", "release.deploy", { cardId: "site", manifest }, parent ? { parent } : {});
  },
  "a new app": async (f) => {
    const input = { cardId: "web", key: "app", driver: "site", hostnames: [], suggest: { room: "Garden" } };
    return () => f.own("kim", "deploy.ensure_card", input);
  },
};
const SHARES: Record<string, (f: Fixture, who?: string) => void> = {
  "one approver": (f, who = "kim") => {
    f.unshare();
    f.grant("garden", who, { id: "both", asks: "owner", needsPasskey: true });
  },
  "one approver and a recent passkey": (f, who = "kim") => f.share([approval("owner"), VERIFY], { who }),
  "two approvers": (f, who = "kim") => f.share([...TWO, VERIFY], { who }),
};
const pending = async (f: Fixture, send: Send, askId: string) => {
  const answer = await send(askId);
  expect(answer, JSON.stringify(answer)).toMatchObject({ ok: false, askId });
};
const people = (share: string) => (share === "two approvers" ? ["owner", "jo"] : ["owner"]);

for (const [share, give] of Object.entries(SHARES))
  for (const [what, prepare] of Object.entries(CALLS))
    scenario(
      `${what}, ${share}: goes on after the approvals and then the passkey, and not before`,
      async (f) => {
        give(f);
        f.changed();
        const send = await prepare(f);
        const asked = await send();
        expect(asked, JSON.stringify(asked)).toMatchObject({ ok: false, identityRequest: true });
        const id = asked.askId!;
        const mayVerify = async () =>
          (await f.view("kim", id))!.rows.some(({ actions }) => actions.includes("verify"));
        for (const who of people(share)) {
          // The passkey comes last, so it is never old when the call goes on.
          expect(await mayVerify()).toBe(false);
          await pending(f, send, id);
          await f.approve(who, id);
        }
        await pending(f, send, id);
        await kimVerifies(f, id);
        const done = await send(id);
        expect(done, JSON.stringify(done)).toMatchObject({ ok: true });
        expect(f.requests()).toEqual(["consumed"]);
        expect(f.sql.exec("SELECT 1 FROM asks").toArray()).toEqual([]);
      },
    );

describe("a passkey counts from its moment", () => {
  for (const [what, prepare] of Object.entries(CALLS))
    scenario(
      `${what}: one that is too old when the call comes is asked for again, and nobody approves twice`,
      async (f) => {
        SHARES["one approver and a recent passkey"]!(f);
        f.changed();
        const send = await prepare(f);
        const id = (await send()).askId!;
        await f.approve("owner", id);
        await kimVerifies(f, id);
        f.advance(11 * MINUTE);
        await pending(f, send, id);
        const rows = (await f.view("owner", id))?.rows ?? [];
        expect(rows.some(({ actions }) => actions.includes("approve"))).toBe(false);
        await kimVerifies(f, id);
        expect(await send(id)).toMatchObject({ ok: true });
      },
    );
});

describe("a new version that started", () => {
  const started = async (f: Fixture) => {
    SHARES["one approver"]!(f);
    f.changed();
    const send = await CALLS["a new version of a page"]!(f);
    const id = (await send()).askId!;
    await f.approve("owner", id);
    await kimVerifies(f, id);
    const { data } = await send(id);
    const manifest = await manifestOf(FILES, { hostnames: [] });
    const ref = { cardId: "site", revision: data.revision as string };
    const upload = (path: string, by: "own" | "op" = "own") =>
      by === "own"
        ? f.own("kim", "release.upload", { ...ref, path }, { body: FILES[path]! })
        : f.op("kim", "release.upload", { ...ref, path }, FILES[path]!);
    const live = (by: "own" | "op" = "own") => f[by]("kim", "release.activate", { ...ref, manifest });
    return { id, send, upload, live, revision: ref.revision };
  };
  const paths = Object.keys(FILES);
  scenario("goes on to its end, also for longer than the passkey counts", async (f) => {
    const { upload, live, revision } = await started(f);
    for (const path of paths) {
      f.advance(8 * MINUTE);
      expect(await upload(path)).toMatchObject({ ok: true });
    }
    expect(await live()).toMatchObject({ ok: true });
    expect(f.live()).toBe(revision);
  });
  scenario("takes no file from another login of the same person, and that one asks anew", async (f) => {
    const { id, send, upload, live } = await started(f);
    f.advance(2000);
    f.newLogin("kim");
    for (const by of ["own", "op"] as const) {
      expect((await upload(paths[0]!, by)).ok).toBe(false);
      expect((await live(by)).ok).toBe(false);
    }
    const next = await send();
    expect(next.ok).toBe(false);
    expect(next.askId).not.toBe(id);
    expect(f.live()).toBeNull();
  });
  scenario("ends when that login is signed out", async (f) => {
    const { id, upload, live } = await started(f);
    expect(await upload(paths[0]!)).toMatchObject({ ok: true });
    await disown(f, id);
    expect((await upload(paths[1]!)).ok).toBe(false);
    expect((await live()).ok).toBe(false);
    expect(f.live()).toBeNull();
  });
  scenario("ends with the share", async (f) => {
    const { upload } = await started(f);
    f.sql.exec("DELETE FROM wires WHERE id='both'");
    f.changed();
    expect((await upload(paths[0]!)).ok).toBe(false);
  });
});

scenario("an approver whose own share needs a passkey verifies too", async (f) => {
  SHARES["one approver"]!(f);
  f.sql.exec("DELETE FROM wires WHERE who='owner'");
  const all = {
    targetKind: "room",
    targetId: "kitshn",
    level: "control",
    ops: null,
    asks: null,
    endsAt: null,
  };
  putWire(f.sql, { ...all, id: "owner", who: "owner", needsPasskey: true } as never);
  f.changed();
  const send = await CALLS["a new app"]!(f);
  const id = (await send()).askId!;
  expect(await f.approve("owner", id).catch(() => null)).not.toEqual({ accepted: true });
  await pending(f, send, id);
});

describe("somebody with a login, who has a share that asks jo beside one that needs a passkey", () => {
  for (const [asks, passkey] of [
    ["a", "b"],
    ["b", "a"],
  ] as const)
    scenario(
      `an owner is asked for a new app that jo cannot give whole, ${passkey} is the passkey`,
      async (f) => {
        f.unshare();
        f.grant("garden", "kim", { id: asks, asks: "jo" });
        f.grant("garden", "kim", { id: passkey, needsPasskey: true });
        f.changed();
        const input = { cardId: "web", key: "app", driver: "site", suggest: { room: "Garden" } };
        const send = () => f.own("kim", "deploy.ensure_card", { ...input, hostnames: ["web.example.com"] });
        const asked = await send();
        expect(asked, JSON.stringify(asked)).toMatchObject({ ok: false, identityRequest: true });
        const labels = (await f.view("kim", asked.askId!))!.rows.map(({ label }) => label);
        expect(labels).toContain("an owner");
        expect((await send()).askId).toBe(asked.askId);
        expect(f.requests()).toEqual([null]);
      },
    );
});

describe("an owner in the place of jo takes no passkey away", () => {
  const input = {
    cardId: "web",
    key: "app",
    driver: "site",
    hostnames: ["web.example.com"],
    suggest: { room: "Garden" },
  };
  const send = (f: Fixture) => f.own("kim", "deploy.ensure_card", input);
  const rows = (f: Fixture, id: string | undefined) =>
    f.sql
      .exec<{ row: string }>("SELECT requirement row FROM request_rows WHERE parent=?", id ?? "")
      .toArray()
      .map(({ row }) => JSON.parse(row) as { kind: string; label: string })
      .map(({ kind, label }) => (kind === "approval" ? label : kind))
      .sort();
  const only = (f: Fixture, share: object) => {
    f.sql.exec("DELETE FROM wires WHERE id='both'");
    f.grant("garden", "kim", { id: "both", asks: "jo", ...share });
    f.changed();
  };
  scenario("the owner says yes, and nothing goes on before the passkey", async (f) => {
    f.unshare();
    only(f, { needsPasskey: true });
    const { askId } = await send(f);
    expect(rows(f, askId)).toEqual(["an owner", "verification"]);
    expect(await f.approve("owner", askId)).toEqual({ accepted: true });
    expect(await send(f)).toMatchObject({ ok: false, askId });
    await kimVerifies(f, askId!);
    expect(await send(f)).toMatchObject({ ok: true });
  });
  scenario("nor where the one whom the shares ask can give the address and not the Room", async (f) => {
    f.unshare();
    const zone = { id: "zone", targetKind: "card" };
    f.grant("zone-example_com", "kim", { ...zone, asks: "jo" });
    f.grant("zone-example_com", "jo", { ...zone, id: "jos" });
    f.sql.exec("DELETE FROM wires WHERE id='jo'");
    only(f, { needsPasskey: true });
    expect(rows(f, (await send(f)).askId)).toEqual(["an owner", "verification"]);
  });
  scenario("where nobody can say yes to all of it, the answer says so", async (f) => {
    f.sql.exec("DELETE FROM wires WHERE id='jo'");
    f.share(TWO, { who: "kim" });
    f.changed();
    const answer = await send(f);
    expect(answer.askId).toBeUndefined();
    expect(answer.error!.message).not.toContain("Something changed");
  });
  scenario("a second share that asks two people without a passkey takes none away either", async (f) => {
    f.share(TWO, { who: "kim" });
    only(f, { needsPasskey: true });
    expect(rows(f, (await send(f)).askId)).toEqual(["an owner", "verification"]);
  });
  scenario("without a passkey in the share, the owner is enough", async (f) => {
    f.unshare();
    only(f, {});
    expect(rows(f, (await send(f)).askId)).toEqual(["an owner"]);
  });
  scenario("the age that the share says stays, and not the one that kitshn takes by default", async (f) => {
    const hour = { ...VERIFY, maxAgeMs: 60 * MINUTE };
    f.share([approval("jo"), hour], { who: "kim" });
    const { askId } = await send(f);
    expect(rows(f, askId)).toEqual(["an owner", "verification"]);
    const view = await f.view("kim", askId!);
    const label = view!.rows.find(({ kind }) => kind === "verification")!.label;
    f.share([approval("jo"), VERIFY], { who: "kim" });
    const other = await f.view("kim", (await send(f)).askId!);
    expect(other!.rows.find(({ kind }) => kind === "verification")!.label).not.toBe(label);
  });
  for (const [what, before, after, asks] of [
    ["comes to", {}, { needsPasskey: true }, ["an owner", "verification"]],
    ["leaves", { needsPasskey: true }, {}, ["an owner"]],
  ] as const)
    scenario(`a passkey that ${what} the share meanwhile ends the request, also after the yes`, async (f) => {
      f.unshare();
      only(f, before);
      const { askId } = await send(f);
      expect(await f.approve("owner", askId)).toEqual({ accepted: true });
      only(f, after);
      const next = await send(f);
      expect(next).toMatchObject({ ok: false, identityRequest: true });
      expect(next.askId).not.toBe(askId);
      expect(rows(f, next.askId)).toEqual(asks);
    });
});

describe("somebody without a login", () => {
  for (const share of Object.keys(SHARES))
    byRun(`a repository, ${share}: hears at once that it does not go, and no request opens`, async (f) => {
      SHARES[share]!(f, "shop");
      f.changed();
      const answer = await f.run("1");
      expect(answer.ok).toBe(false);
      expect(answer.askId, JSON.stringify(answer)).toBeUndefined();
      expect(f.requests()).toEqual([]);
      expect(f.sql.exec("SELECT 1 FROM asks").toArray()).toEqual([]);
    });
  for (const who of ["bot", "kim"])
    for (const share of Object.keys(SHARES))
      scenario(`${who}, ${share}: hears at once that it does not go, and no request opens`, async (f) => {
        SHARES[share]!(f, who);
        f.changed();
        const manifest = await manifestOf(FILES, { hostnames: [] });
        const answers = [
          await f.op(who, "release.deploy", { cardId: "site", manifest }),
          await f.op(who, "deploy.ensure_card", {
            cardId: "web",
            key: "app",
            driver: "site",
            hostnames: [],
            suggest: { room: "Garden" },
          }),
        ];
        for (const answer of answers) {
          expect(answer.ok).toBe(false);
          expect(answer.askId, JSON.stringify(answer)).toBeUndefined();
        }
        expect(f.requests()).toEqual([]);
      });
});

/** "This wasn't me", from another device of kim. */
const disown = async (f: Fixture, requestId: string) => {
  f.newLogin("kim");
  f.advance(2000);
  await f.identity("kim", "disown", { requestId });
};
describe("the login that asked is signed out", () => {
  for (const [what, prepare] of Object.entries(CALLS))
    for (const after of ["nothing", "the approval", "the passkey"])
      scenario(`${what}: ends the request after ${after}`, async (f) => {
        SHARES["one approver"]!(f);
        f.changed();
        const send = await prepare(f);
        const id = (await send()).askId!;
        if (after !== "nothing") await f.approve("owner", id);
        if (after === "the passkey") await kimVerifies(f, id);
        await disown(f, id);
        expect(f.requests()).toEqual(["cancelled"]);
        const again = await send();
        expect(again.ok).toBe(false);
        expect(again.askId).not.toBe(id);
      });
});
