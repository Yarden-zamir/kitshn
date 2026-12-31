// What a person sets up with their passkey and what then runs with nobody there: it rests on the request that keeps the
// passkey, and it really runs. "Ok" for something that never runs is what this file rules out.
import { KITSHN_ROOM_ID } from "@kitshn/core";
import { expect, vi } from "vitest";
import { putCard, putWire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { ConnectBridge } from "../src/v3/kernel/connect.ts";
import { accessToken } from "./access.ts";
import { manifestOf } from "./site.ts";
import {
  type Answer,
  asks,
  DAY,
  FILES,
  type Fixture,
  kimVerifies,
  machineOf,
  scenario,
} from "./two-approvals.ts";

const backup = { title: "Backup", level: "control", run: ["restic", "backup"], schedule: "0 3 * * *" };
const actions = { backup };
type Send = (name: string, input: object) => Promise<Answer>;

const SHARES = {
  "with a passkey": (f: Fixture) =>
    putWire(f.sql, {
      id: "kims",
      who: "kim",
      targetKind: "room",
      targetId: KITSHN_ROOM_ID,
      level: "control",
      ops: null,
      endsAt: null,
      asks: null,
      needsPasskey: true,
    } as never),
  "with a passkey of the last ten minutes": (f: Fixture) => {
    const requirements = [{ kind: "verification", methods: ["access-passkey"], maxAgeMs: 600_000 }];
    f.shareAll([{ id: "kims", who: "kim", targetId: KITSHN_ROOM_ID, requirements }]);
  },
};
const CLIENTS: Record<string, (f: Fixture) => Promise<Send>> = {
  "the command line": async (f) => (name, input) => f.own("kim", name, input),
  // The map sends the call again behind a passkey login when it hears that one is missing.
  "the map": async (f) => {
    const browser = await f.browser("kim");
    return async (name, input) => {
      const headers = { "cf-access-jwt-assertion": await accessToken("step", { email: "kim@example.com" }) };
      const sent = await browser(`/op/passkey/${name}`, {
        method: "POST",
        body: JSON.stringify(input),
        headers,
      });
      return sent.json<Answer>();
    };
  },
};
/** Each call that sets up an Action. `lands`: what the machine reports, so that the card gets it. */
const WAYS: Record<
  string,
  { cardId: string; send: (f: Fixture, call: Send) => Promise<Answer>; lands?: true }
> = {
  "actions.configure": {
    cardId: "nas",
    send: (_f, call) => call("actions.configure", { cardId: "nas", actions }),
  },
  "a deploy of a Compose app": {
    cardId: "app",
    send: (f, call) =>
      call("deploy.start", {
        cardId: "app",
        key: f.thumbprint,
        hostnames: ["app.example.com"],
        bundle: {
          file: "compose.yaml",
          port: null,
          environment: "production",
          recipeKey: "app",
          dump: null,
          files: { count: 1, digest: "a".repeat(64) },
          envNames: [],
        },
        actions,
      }),
    lands: true,
  },
  "a deploy of a service": {
    cardId: "nas",
    send: (_f, call) => call("service.apply", { cardId: "nas", command: ["./archive.sh"], actions }),
  },
};

const ready = (f: Fixture, share: keyof typeof SHARES) => {
  f.unshare();
  SHARES[share](f);
  vi.spyOn(ConnectBridge.prototype, "osUser").mockReturnValue("dana");
  machineOf(f);
  const workload = { driver: "service" };
  putCard(f.sql, card("nas", { roomId: "garden", placeId: "box", capabilities: { workload } as never }));
  const operation = { name: "service.apply", level: "control", mode: "call" };
  f.sites.plugins = [
    {
      plugin: "service",
      version: "3.0.0",
      external: false,
      capability: { workload: ["service"] },
      ops: [operation],
    },
  ] as never;
  f.restart();
  f.changed();
  return vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue({ pid: 1 } as never);
};
const LIVE = {
  kind: "exit",
  code: 0,
  signal: null,
  deploy: { release: "r-1", strategy: "recreate", slot: null, retainedReleases: [] },
};
const row = async (f: Fixture, cardId: string) =>
  (await f.op("owner", "actions.schedules", { cardId })).data.schedules[0];
const night = async (f: Fixture) => {
  f.advance(DAY);
  await f.ticks();
};

for (const share of Object.keys(SHARES) as (keyof typeof SHARES)[])
  for (const [client, open] of Object.entries(CLIENTS))
    for (const [way, { cardId, send, lands }] of Object.entries(WAYS))
      scenario(`${way} from ${client}, by a person ${share}: it asks once and runs each night`, async (f) => {
        const start = ready(f, share);
        const call = await open(f);
        const asked = await send(f, call);
        expect(asked, JSON.stringify(asked)).toMatchObject(asks);
        await kimVerifies(f, asked.askId!);
        const done = await send(f, call);
        expect(done, JSON.stringify(done)).toMatchObject({ ok: true });
        if (lands) {
          expect(await f.opens(done.data)).toMatchObject({ ok: true });
          f.report(done.data.jobId, { kind: "start" });
          f.report(done.data.jobId, LIVE);
          await f.done();
        }
        start.mockClear();
        await night(f);
        expect(start).toHaveBeenCalledTimes(1);
        expect((await row(f, cardId)).approval).toMatchObject({
          request: asked.askId,
          ended: null,
          people: 0,
        });
      });

const configure = (f: Fixture, input: object = { actions }) =>
  f.own("kim", "actions.configure", { cardId: "nas", ...input });
const verified = async (f: Fixture, input?: object) => {
  const asked = await configure(f, input);
  expect(asked, JSON.stringify(asked)).toMatchObject(asks);
  await kimVerifies(f, asked.askId!);
  expect(await configure(f, input)).toMatchObject({ ok: true });
  return asked.askId!;
};

const ENDS: Record<string, { by: (f: Fixture, request: string) => unknown; why: string }> = {
  "the share of the person goes": {
    by: (f) => {
      f.sql.exec("DELETE FROM wires WHERE id='kims'");
      f.changed();
    },
    why: "share",
  },
  "somebody ends it": {
    by: async (f, request) =>
      expect(
        await f.op("owner", "card.look_end", { cardId: "nas", request, action: "backup" }),
      ).toMatchObject({
        ok: true,
      }),
    why: "end",
  },
};
for (const [what, { by, why }] of Object.entries(ENDS))
  scenario(`stops when ${what}, and says so`, async (f) => {
    const start = ready(f, "with a passkey");
    const request = await verified(f);
    await by(f, request);
    await night(f);
    expect(start).not.toHaveBeenCalled();
    expect((await row(f, "nas")).approval).toMatchObject({ request, ended: { why } });
  });

scenario("asks again for a change, also just after another passkey", async (f) => {
  ready(f, "with a passkey");
  const first = await verified(f);
  const next = { actions: { backup: { ...backup, run: ["restic", "check"] } } };
  const second = await verified(f, next);
  expect(second).not.toBe(first);
  expect((await row(f, "nas")).approval).toMatchObject({ request: second, ended: null });
});

scenario("one from before stays stopped, says so, and starts with one passkey", async (f) => {
  const start = ready(f, "with a passkey");
  const workload = { driver: "service" };
  const old = { backup: { ...backup, grantedBy: "kim" } };
  putCard(
    f.sql,
    card("nas", { roomId: "garden", placeId: "box", capabilities: { workload, actions: old } as never }),
  );
  f.restart();
  f.changed();
  await f.ticks();
  await night(f);
  expect(start).not.toHaveBeenCalled();
  expect(await row(f, "nas")).toMatchObject({
    approval: { ended: { why: "share" } },
    lastError: expect.stringContaining("Press Ask again on its card"),
  });
  await verified(f, { again: "backup" });
  await night(f);
  expect(start).toHaveBeenCalledTimes(1);
  expect(await row(f, "nas")).toMatchObject({ approval: { ended: null } });
});

scenario("without combined approvals it is refused, and nothing changes", async (f) => {
  ready(f, "with a passkey");
  f.flags.enabled = false;
  f.restart();
  const input = { cardId: "nas", actions };
  const answer = await f.onPage("kim", null, "/op/actions.configure", input, { passkey: true });
  expect(answer).toMatchObject({
    ok: false,
    error: { message: expect.stringContaining("Nothing was changed") },
  });
  expect((await f.op("owner", "actions.schedules", { cardId: "nas" })).data.schedules).toEqual([]);
  // A button that a person presses needs nobody there later.
  const { schedule: _none, ...button } = backup;
  const plain = { cardId: "nas", actions: { backup: button } };
  expect(await f.onPage("kim", null, "/op/actions.configure", plain, { passkey: true })).toMatchObject({
    ok: true,
  });
});

scenario(
  "the hook and the webhook of a Site take calls after one passkey, until the share goes",
  async (f) => {
    ready(f, "with a passkey");
    putCard(f.sql, card("vault", { roomId: "garden" }));
    for (const [key, value] of Object.entries({ URL: "https://hooks.example.org/in", CI: "ci-token" }))
      expect(
        await f.op("owner", "secrets.set", { cardId: "vault", key, value, preview: false }),
      ).toMatchObject({ ok: true });
    const from = (key: string) => ({ storeId: "vault", key });
    const active = {
      collections: { notes: {} },
      hooks: { contact: { target: { kind: "external", urlStore: from("URL") }, delivery: "queue" } },
      inbound: {
        ci: { auth: { secretStore: from("CI") }, target: { kind: "collection", collection: "notes" } },
      },
    };
    const set = () => f.own("kim", "site.configure", { cardId: "site", active });
    const works = async () => [
      (await f.site().resolveHook("site", "contact", false)).ok,
      await f.site().inboundSecretMatches("site", "ci", "ci-token"),
    ];
    const manifest = await manifestOf(FILES, { hostnames: [], active } as never);
    const deploy = () => f.own("kim", "release.deploy", { cardId: "site", manifest });
    const asked = await set();
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    await kimVerifies(f, asked.askId!);
    const done = await set();
    expect(done, JSON.stringify(done)).toMatchObject({ ok: true });
    expect(await works()).toEqual([true, true]);
    // The next deploy keeps what rests on that request, and asks only for itself.
    await kimVerifies(f, (await deploy()).askId!);
    expect(await deploy()).toMatchObject({ ok: true });
    f.sql.exec("DELETE FROM wires WHERE id='kims'");
    f.changed();
    expect(await works()).toEqual([false, false]);
  },
);

scenario(
  "a webhook that came with a deploy says that it takes no calls, and starts with one passkey",
  async (f) => {
    ready(f, "with a passkey");
    f.grant("site", "bot", { targetKind: "card", level: "view" });
    putCard(f.sql, card("vault", { roomId: "garden" }));
    await f.op("owner", "secrets.set", { cardId: "vault", key: "CI", value: "ci-token", preview: false });
    const auth = { secretStore: { storeId: "vault", key: "CI" } };
    const target = { kind: "collection", collection: "notes" };
    const active = {
      collections: { notes: {} },
      inbound: { ci: { auth, target }, own: { auth: "wire", target } },
    };
    // The owner needs no passkey, so it works, and nothing is there to say.
    expect(await f.op("owner", "site.configure", { cardId: "site", active })).toMatchObject({ ok: true });
    const works = () => f.site().inboundSecretMatches("site", "ci", "ci-token");
    const says = async (who = "owner") =>
      (await f.op(who, "site.approvals", { cardId: "site" })).data.approvals as object[];
    expect([await works(), await says()]).toEqual([true, []]);
    const manifest = await manifestOf(FILES, { hostnames: [], active } as never);
    const deploy = () => f.own("kim", "release.deploy", { cardId: "site", manifest });
    await kimVerifies(f, (await deploy()).askId!);
    const { revision } = (await deploy()).data;
    for (const [path, body] of Object.entries(FILES))
      await f.own("kim", "release.upload", { cardId: "site", revision, path }, { body });
    expect(await f.own("kim", "release.activate", { cardId: "site", revision, manifest })).toMatchObject({
      ok: true,
    });
    expect(await works()).toBe(false);
    expect(await says()).toMatchObject([
      { name: "webhook:ci", approval: { request: "", ended: { why: "share" } } },
    ]);
    expect(await says("bot")).toEqual([]);
    const again = () => f.own("kim", "site.configure", { cardId: "site", again: "webhook:ci" });
    await kimVerifies(f, (await again()).askId!);
    expect(await again()).toMatchObject({ ok: true });
    expect(await works()).toBe(true);
    expect(await says()).toMatchObject([{ name: "webhook:ci", approval: { ended: null } }]);
  },
);
