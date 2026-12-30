// What a workflow run may do with the preview of its pull request (`preview-access.ts`): the answer to
// `deploy.preview_ensure` belongs to one run.
import "./old-approvals.ts";
import { runInDurableObject } from "cloudflare:test";
import { KITSHN_ROOM_ID, type CardId, type MemberId } from "@kitshn/core";
import { OPERATION_LEVELS } from "../../core/src/levels.generated.ts";
import { describe, expect, it } from "vitest";
import { getCard, putCard, putMember, putRoom, putWire, type Wire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { actionGrants } from "../src/v3/kernel/schedules.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { olderConfigs } from "../src/v3/kernel/site-standing.ts";
import { syncZoneCards } from "../src/v3/kernel/zones.ts";
import { previewProblem, usesPreview } from "../src/v3/kernel/preview-access.ts";
import { contracts } from "../scripts/operations.ts";
import { inDb, stub, usualPreviews, wire } from "./kernel.ts";
import { ana, manifestOf, op, type Identity } from "./site.ts";

const HOUR = 3_600_000;
const id = "app-pr-5";
const hostname = "app-pr-5.example.com";
const ensure = { cardId: "app", pr: 5, hostname };
/** A run of a pull request. Each push is another run. */
const push = (oidcRunId: string, oidcPr: number | null = 5, oidcHeadRef = "feat/a") =>
  ({
    verifier: "repo",
    externalId: "acme/shop",
    preview: true,
    oidcRepoId: "777",
    oidcEvent: "pull_request",
    oidcRunId,
    oidcPr,
    oidcHeadRef,
  }) as Identity;
const main = { verifier: "repo", externalId: "acme/shop", oidcRepoId: "777", oidcRunId: "50" } as Identity;
const agent = { verifier: "token", externalId: "agent-client" };

/** The repository and the agent hold the app through `share`. */
async function seed(share: Partial<Wire> = { asks: "ana" }) {
  const object = crypto.randomUUID();
  await inDb(object, (sql) => {
    usualPreviews(sql, { app: "app" });
    putRoom(sql, { id: "team", parentRoomId: null, name: "team" });
    putMember(sql, { id: "ana", kind: "leaf", ...ana, body: {} });
    putMember(sql, { id: "shop", kind: "leaf", verifier: "repo", externalId: "acme/shop", body: {} });
    putMember(sql, { id: "agent", kind: "leaf", ...agent, body: {} });
    putMember(sql, {
      id: "dana",
      kind: "leaf",
      verifier: "person",
      externalId: "dana@example.com",
      body: {},
    });
    putWire(sql, wire("admin", { targetId: KITSHN_ROOM_ID }));
    const workload = { driver: "site", hostnames: ["app.example.com"], status: "online" };
    putCard(sql, card("app", { roomId: "team", placeId: "place-edge", capabilities: { workload } }));
    syncZoneCards(sql, ["example.com"]);
    for (const who of ["shop", "agent"]) {
      putWire(sql, wire("app-" + who, { targetKind: "card", targetId: "app", who, ...share }));
      putWire(
        sql,
        wire("zone-" + who, { targetKind: "card", targetId: "zone-example_com", who, level: "use" }),
      );
    }
  });
  return object;
}
const approve = async (object: string, askId: string | undefined) => {
  const answer = { askId, answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
  expect(await op(object, ana, "ask.answer", answer)).toMatchObject({ ok: true });
};
/** The preview that people approved for this run. */
async function approved(object: string, who = push("1")) {
  const asked = await op(object, who, "deploy.preview_ensure", ensure);
  expect(asked.askId, JSON.stringify(asked)).toBeDefined();
  await approve(object, asked.askId);
  expect(await op(object, who, "deploy.preview_ensure", ensure)).toMatchObject({ ok: true });
}
const files = { "index.html": "<h1>hi</h1>" };
const deploy = async (object: string, who: Identity) =>
  op(object, who, "release.deploy", {
    cardId: id,
    manifest: { ...(await manifestOf(files)), hostnames: [hostname] },
  });
const wiresOf = (object: string) =>
  inDb(object, (sql) => [...loadGraph(sql).wires.values()].filter(({ targetId }) => targetId === id));
const text = (answer: { error?: { message: string }; askId?: string; ok: boolean }) =>
  answer.ok ? "ran" : answer.askId ? "asked" : answer.error!.message;
const NOBODY = `Nobody approved this run for the preview ${id}.`;

describe("the preview of a pull request whose app needs an approval", () => {
  it("goes live in the run that somebody approved", async () => {
    const object = await seed();
    await approved(object);
    const plan = await deploy(object, push("1"));
    expect(plan, JSON.stringify(plan)).toMatchObject({ ok: true });
    const release = { cardId: id, revision: plan.data.revision };
    const upload = { ...release, path: "index.html" };
    expect(await op(object, push("1"), "release.upload", upload, files["index.html"])).toMatchObject({
      ok: true,
    });
    const manifest = { ...(await manifestOf(files)), hostnames: [hostname] };
    const live = await op(object, push("1"), "release.activate", { ...release, manifest });
    expect(live, JSON.stringify(live)).toMatchObject({ ok: true });
  });

  it("goes live without the hooks, webhooks and buttons that name another card", async () => {
    const object = await seed({});
    const key = (name: string) => ({ storeId: "mailer", key: name });
    const active = {
      kv: true,
      hooks: {
        contact: { target: { kind: "card", cardId: "mailer", path: "/send" } },
        alert: { target: { kind: "external", urlStore: key("URL") } },
        // Another app of the recipe, in the same pull request.
        api: { target: { kind: "card", cardId: "api-pr-5", path: "/count" } },
      },
      crons: { daily: { schedule: "0 6 * * *", hook: "contact" } },
      inbound: {
        paid: { auth: { secretStore: key("PAY") }, target: { kind: "kv", key: "paid" } },
        ping: { auth: "wire", target: { kind: "kv", key: "ping" } },
      },
      ops: {
        send: { cardId: "mailer", op: "action.run", fixedInput: { action: "send" } },
        mine: { cardId: id, op: "site.kv_set" },
      },
    };
    await inDb(object, (sql) => {
      const workload = { driver: "site", hostnames: ["mailer.example.com"], status: "online" };
      putCard(sql, card("mailer", { roomId: "team", placeId: "place-edge", capabilities: { workload } }));
      const links = [{ relation: "preview_of", toCardId: "mailer", config: { pr: 5 } }] as const;
      putCard(
        sql,
        card("api-pr-5", {
          roomId: "team",
          placeId: "place-edge",
          links,
          capabilities: { workload },
        } as never),
      );
      putWire(sql, wire("api-shop", { targetKind: "card", targetId: "api-pr-5", who: "shop" }));
      putWire(sql, wire("mailer-shop", { targetKind: "card", targetId: "mailer", who: "shop" }));
    });
    for (const name of ["URL", "PAY"])
      expect(
        await op(object, ana, "secrets.set", { cardId: "mailer", key: name, value: "v", preview: false }),
      ).toMatchObject({ ok: true });
    const release = async (who: Identity, cardId: string, address: string) => {
      const manifest = { ...(await manifestOf(files)), hostnames: [address], active };
      const plan = await op(object, who, "release.deploy", { cardId, manifest });
      expect(plan, JSON.stringify(plan)).toMatchObject({ ok: true });
      const { revision, leftOut } = plan.data as { revision: string; leftOut?: string[] };
      await op(object, who, "release.upload", { cardId, revision, path: "index.html" }, files["index.html"]);
      const live = await op(object, who, "release.activate", { cardId, revision, manifest });
      expect(live, JSON.stringify(live)).toMatchObject({ ok: true });
      const stored = await inDb(
        object,
        (sql) => getCard(sql, cardId as CardId)!.capabilities.data!.config as typeof active,
      );
      const names = (all: object = {}) => Object.keys(all).sort();
      return {
        leftOut,
        kv: stored.kv,
        hooks: names(stored.hooks),
        crons: names(stored.crons),
        inbound: names(stored.inbound),
        ops: names(stored.ops),
      };
    };
    expect(await op(object, push("1"), "deploy.preview_ensure", ensure)).toMatchObject({ ok: true });
    expect(await release(push("1"), id, hostname)).toEqual({
      leftOut: [
        "the hook contact (calls mailer)",
        "the hook alert (reads a key of mailer)",
        "the webhook paid (reads a key of mailer)",
        "the button send (starts an Action of mailer)",
      ],
      kv: true,
      hooks: ["api"],
      crons: [],
      inbound: ["ping"],
      ops: ["mine"],
    });
    // The merge deploys the same recipe with all of them.
    expect(await release(main, "app", "app.example.com")).toEqual({
      leftOut: undefined,
      kv: true,
      hooks: ["alert", "api", "contact"],
      crons: ["daily"],
      inbound: ["paid", "ping"],
      ops: ["mine", "send"],
    });
  });

  it("is not the preview of another repository whose pull request has the same number", async () => {
    const object = await seed({});
    await inDb(object, (sql) => {
      const site = (id: string, repoId: string, more: object = {}) => {
        const workload = { driver: "site", hostnames: [`${id}.example.com`], status: "online", repoId };
        putCard(
          sql,
          card(id, { roomId: "team", placeId: "place-edge", capabilities: { workload }, ...more } as never),
        );
      };
      const links = [{ relation: "preview_of", toCardId: "other", config: { pr: 5 } }];
      site("app", "777");
      site("other", "999");
      site("other-pr-5", "", { links });
      putWire(sql, wire("team-shop", { targetId: "team", who: "shop" }));
    });
    expect(await op(object, push("1"), "deploy.preview_ensure", ensure)).toMatchObject({ ok: true });
    const hooks = { a: { target: { kind: "card", cardId: "other-pr-5", path: "/x" } } };
    const manifest = { ...(await manifestOf(files)), hostnames: [hostname], active: { kv: true, hooks } };
    const plan = await op(object, push("1"), "release.deploy", { cardId: id, manifest });
    expect(plan.data, JSON.stringify(plan)).toMatchObject({ leftOut: ["the hook a (calls other-pr-5)"] });
    expect(
      text(await op(object, push("1"), "card.set_data", { cardId: "other-pr-5", notes: "x" })),
    ).toContain("can control only its own preview card, not other-pr-5");
    expect(text(await op(object, push("1"), "card.set_data", { cardId: id, notes: "x" }))).toBe("ran");
  });

  it("goes live on a machine from before it could leave something out", async () => {
    const leftOut = { "hook:a": { cardId: "mailer" as CardId, op: "site.hook" } };
    const ops = { b: { cardId: id as CardId, op: "site.kv_set", approval: "r1", grantedBy: "shop" } };
    const { approval: _approval, ...button } = ops.b;
    // That machine reads the same settings without the field that it does not know.
    expect(olderConfigs({ kv: true, ops, leftOut })).toEqual(
      expect.arrayContaining([
        { kv: true, ops },
        { kv: true, ops: { b: button } },
      ]),
    );
    expect(olderConfigs({ kv: true })).toEqual([{ kv: true }, { kv: true }]);
  });

  it("belongs to one run", async () => {
    const object = await seed();
    await approved(object);
    const plan = await deploy(object, push("1"));
    const manifest = { ...(await manifestOf(files)), hostnames: [hostname] };
    const calls: [string, object][] = [
      ["release.deploy", { cardId: id, manifest }],
      ["release.activate", { cardId: id, revision: plan.data.revision, manifest }],
      ["card.set_data", { cardId: id, notes: "x" }],
      ["secrets.set", { cardId: id, key: "K", value: "v", preview: true }],
      ["secrets.inject", { cardId: id, keys: null }],
      ["site.configure", { cardId: id, active: {} }],
      ["wire.set", { wireId: null, targetKind: "card", targetId: id, who: "shop", level: "control" }],
    ];
    for (const who of [push("2"), main, { ...main, oidcRunId: "51" } as Identity])
      for (const [name, input] of calls)
        expect(text(await op(object, who, name, input)), name).toContain(NOBODY);
    // The next push asks, and then it is the run that counts.
    await approved(object, push("2"));
    expect(text(await deploy(object, push("1")))).toContain(NOBODY);
    expect(text(await deploy(object, push("2")))).toBe("ran");
  });

  it("covers the deploy of that run, for a day", async () => {
    const object = await seed();
    await approved(object);
    const share = { ops: null, needsPasskey: false, asks: null, endsAt: null };
    for (const [name, input] of [
      [
        "wire.set",
        { wireId: null, targetKind: "card", targetId: id, who: "shop", level: "control", ...share },
      ],
      ["secrets.set", { cardId: id, key: "K", value: "v", preview: true }],
      ["card.set_data", { cardId: id, notes: "x" }],
    ] as const)
      expect(text(await op(object, push("1"), name, input)), name).toContain("covers its deploy, and not");
    const now = Date.now();
    const [first, second] = (await wiresOf(object)).toSorted((a, b) => (a.id < b.id ? -1 : 1));
    expect(first).toMatchObject({ who: "shop", ops: null });
    expect(first!.endsAt).toBeGreaterThan(now + 23 * HOUR);
    expect(first!.endsAt).toBeLessThanOrEqual(now + 24 * HOUR);
    expect(second).toMatchObject({ ops: ["compose.remove", "cf-app.teardown", "site.remove"], endsAt: null });
  });

  it("refuses the approved run each operation that is not part of a deploy", async () => {
    const object = await seed();
    await approved(object);
    const names = await runInDurableObject(stub(object), (_, { storage }) =>
      Object.keys(contracts(storage).all),
    );
    expect(names.length).toBeGreaterThan(180);
    const allowed: string[] = [];
    for (const name of new Set([...names, ...Object.keys(OPERATION_LEVELS)])) {
      const said = text(await op(object, push("1"), name, { cardId: id }));
      if (!said.includes(`covers its deploy, and not ${name}.`)) allowed.push(name);
    }
    // A new operation belongs here only if a deploy of a preview needs it.
    expect(allowed.toSorted()).toEqual([
      "cf-app.assets_upload",
      "cf-app.deploy",
      "cf-app.logs",
      "cf-app.teardown",
      "compose.logs",
      "compose.logs_live",
      "compose.remove",
      "compose.stats",
      "deploy.start",
      "jobs.get",
      "jobs.list",
      "jobs.output",
      "jobs.stop",
      "release.activate",
      "release.bundle",
      "release.cancel",
      "release.deploy",
      "release.inspect",
      "release.missing",
      "release.upload",
      "secrets.inject",
      "secrets.list",
      "secrets.names",
      "secrets.read",
      "site.remove",
      // It only says whether a call could work, and runs nothing.
      "state.readiness",
      "stores.check",
      "stores.env",
      "values.read",
    ]);
  });

  it("does not count for what an event starts", async () => {
    const object = await seed();
    await approved(object, agent as never);
    await approved(object);
    await approved(object, agent as never);
    const event = { cause: { deliveryId: "d", depth: 1 } };
    for (const caller of [
      { memberId: "shop" },
      { memberId: "agent", ...event },
      { memberId: "agent", subscriber: true },
    ])
      for (const [name, says] of [
        ["deploy.start", NOBODY],
        ["compose.remove", "deploy.preview_remove asks"],
      ] as const) {
        const problem = await inDb(object, (sql) =>
          previewProblem(loadGraph(sql), caller as never, name, id as CardId, Date.now()),
        );
        // The repository made it before, and removes it in a run only.
        if (name === "compose.remove" && caller.memberId === "shop") continue;
        expect(problem?.message, JSON.stringify([caller, name])).toContain(says);
      }
  });

  it("asks for each push by itself, and only for the newest", async () => {
    const object = await seed();
    const ask = async (run: string) => op(object, push(run), "deploy.preview_ensure", ensure);
    const first = await ask("1");
    const second = await ask("2");
    expect(second.askId).toEqual(expect.any(String));
    expect(second.askId).not.toBe(first.askId);
    const answer = {
      askId: first.askId,
      answer: "approve",
      duration: "once",
      targetScope: "card",
      opScope: "op",
    };
    expect((await op(object, ana, "ask.answer", answer)).ok).toBe(false);
    await approve(object, second.askId);
    expect(text(await ask("3"))).toBe("asked");
    expect(text(await deploy(object, push("3")))).not.toBe("ran");
    // Another pull request keeps its request.
    const other = { ...ensure, pr: 6, hostname: "app-pr-6.example.com" };
    const sixth = await op(object, push("4", 6), "deploy.preview_ensure", other);
    await ask("5");
    await approve(object, sixth.askId);
  });

  it("gives nobody a share that outlives the run", async () => {
    for (const [who, level] of [
      [{ kind: "repo", repo: "acme/shop" }, "control"],
      [{ kind: "repo", repo: "acme/shop" }, "view"],
      [{ kind: "member", name: "agent" }, "control"],
    ] as const) {
      const object = await seed();
      const input = {
        ...ensure,
        suggest: {
          wires: [
            { who, level },
            { who: { kind: "member", name: "dana" }, level: "view" },
          ],
        },
      };
      const asked = await op(object, push("1"), "deploy.preview_ensure", input);
      const page = await op(object, ana, "ask.read", { askId: asked.askId });
      expect(JSON.stringify(page)).toContain("because it would outlive this run");
      await approve(object, asked.askId);
      const made = await op(object, push("1"), "deploy.preview_ensure", input);
      expect(JSON.stringify(made)).toContain("the preview is for one run, and this lasts longer");
      const shared = (await wiresOf(object)).filter(({ id: wireId }) => !wireId.startsWith("w:"));
      expect(shared).toMatchObject([{ who: "dana", level: "view" }]);
    }
  });

  it("leaves nothing of an approval for a day once the day is over", async () => {
    const object = await seed();
    const asked = await op(object, push("1"), "deploy.preview_ensure", ensure);
    const answer = {
      askId: asked.askId,
      answer: "approve",
      duration: "24h",
      targetScope: "card",
      opScope: "op",
    };
    expect(await op(object, ana, "ask.answer", answer)).toMatchObject({ ok: true });
    for (const run of ["1", "2"]) {
      expect(text(await op(object, push(run), "deploy.preview_ensure", ensure))).toBe("ran");
      expect(text(await deploy(object, push(run)))).toBe("ran");
    }
    await inDb(object, (sql) => {
      for (const each of loadGraph(sql).wires.values())
        if (each.targetId === "app" && each.who === "shop" && each.asks === null)
          putWire(sql, { ...each, endsAt: 1 } as never);
    });
    expect(text(await deploy(object, push("3")))).toContain(NOBODY);
    expect(text(await op(object, push("3"), "deploy.preview_ensure", ensure))).toBe("asked");
  });

  it("asks before a run of the main branch removes it", async () => {
    const object = await seed();
    await approved(object);
    expect(text(await op(object, main, "deploy.preview_remove", { cardId: "app", pr: 5 }))).toBe("asked");
    for (const name of ["compose.remove", "cf-app.teardown", "site.remove"])
      expect(text(await op(object, main, name, { cardId: id }))).toContain("deploy.preview_remove asks");
  });

  it("asks for the newest push, also when an older one starts again", async () => {
    const ask = (object: string, run: string) => op(object, push(run), "deploy.preview_ensure", ensure);
    for (const answered of [false, true]) {
      const object = await seed();
      await ask(object, "8");
      const newest = await ask(object, "9");
      if (answered) await approve(object, newest.askId);
      expect(text(await ask(object, "8"))).toContain("A newer run of this pull request");
      if (!answered) await approve(object, newest.askId);
      expect(text(await ask(object, "9"))).toBe("ran");
    }
  });

  it("gives its keys to its own run only", async () => {
    const object = await seed();
    await approved(object);
    await inDb(object, (sql) => {
      const workload = { driver: "site", hostnames: ["own.example.com"], status: "online" };
      putCard(sql, card("own", { roomId: "team", placeId: "place-edge", capabilities: { workload } }));
      putWire(sql, wire("own-shop", { targetKind: "card", targetId: "own", who: "shop" }));
    });
    const value = "only-for-one-run";
    const key = { cardId: id, key: "KEY", value, preview: false };
    expect(text(await op(object, ana, "secrets.set", key))).toBe("ran");
    const given = { params: [], bagged: [] };
    const from = { env: { KEY: { kind: "secret", from: id } }, given };
    const plain = { env: { KEY: { kind: "secret" } }, given };
    const said: string[] = [];
    const tell = async (who: Identity, name: string, input: object) =>
      said.push(JSON.stringify(await op(object, who, name, input)));
    const others = [main, push("2"), push("7", 9, "feat/b")];
    for (const who of others) {
      await tell(who, "stores.env", { cardId: "own", ...from });
      await tell(who, "stores.check", { cardId: "own", ...from });
      await tell(who, "secrets.names", { cardId: id, _passive: true });
    }
    // The same from the settings of the card.
    const pin = { cardId: "own", bindings: { stores: [], aliases: {}, pins: { KEY: id } } };
    expect(text(await op(object, main, "stores.set_bindings", pin))).toContain(NOBODY);
    expect(text(await op(object, ana, "stores.set_bindings", pin))).toBe("ran");
    for (const who of others) {
      await tell(who, "stores.env", { cardId: "own", ...plain });
      await tell(who, "stores.consumers", { cardId: "own" });
    }
    expect(said.join()).not.toContain(value);
    expect(said.filter((each) => each.includes('"keys":["KEY"]'))).toEqual([]);
    const own = await op(object, push("1"), "stores.env", { cardId: id, ...plain });
    expect(JSON.stringify(own)).toContain(value);
  });

  it("keeps its keys with its own Actions", async () => {
    const object = await seed();
    await approved(object);
    const inject = { x: { title: "X", level: "control", run: ["env"], secrets: [id] } } as const;
    const result = await inDb(object, (sql) => {
      putCard(sql, card("m", { roomId: "team", capabilities: { place: {} } }));
      putWire(sql, wire("m-shop", { targetKind: "card", targetId: "m", who: "shop" }));
      const graph = loadGraph(sql);
      const caller = { memberId: "shop" as MemberId, passkey: false };
      const needs = actionGrants(graph, "m" as CardId, inject as never);
      return [
        usesPreview(graph, caller, "other", needs, Date.now()),
        usesPreview(graph, caller, id, needs, Date.now()),
      ];
    });
    expect(result).toEqual([true, false]);
  });

  it("does not stop a call that only mentions a preview", async () => {
    const object = await seed();
    await approved(object);
    const note = async (notes: string) =>
      text(await op(object, main, "card.set_data", { cardId: "app", notes }));
    expect(await note(id)).toBe(await note("see the preview"));
  });

  it("asks once more after an update of kitshn", async () => {
    const object = await seed();
    await approved(object);
    await inDb(object, (sql) => {
      const share = { targetKind: "card", targetId: id, who: "shop" } as const;
      putWire(sql, wire(`w:${id}:deploy:shop`, share));
      const { links, ...rest } = getCard(sql, id)!;
      putCard(sql, { ...rest, links: links.map((link) => ({ ...link, config: { pr: 5 } })) });
    });
    for (const who of [push("1"), push("2"), main]) expect(text(await deploy(object, who))).toContain(NOBODY);
    await approved(object, push("2"));
    expect((await wiresOf(object)).filter(({ ops }) => ops === null)[0]!.endsAt).not.toBeNull();
    expect(text(await deploy(object, push("2")))).toBe("ran");
  });

  it("goes away without a question", async () => {
    const object = await seed();
    const remove = { cardId: "app", pr: 5 };
    const asked = await op(object, push("1"), "deploy.preview_ensure", ensure);
    expect(asked.askId).toBeDefined();
    // The token of a closed pull request names no number.
    expect(await op(object, push("2", null), "deploy.preview_remove", remove)).toMatchObject({
      ok: true,
      data: { removed: false },
    });
    await approve(object, asked.askId);
    await approved(object, push("1")).catch(() => null);
    await inDb(object, (sql) =>
      putWire(sql, { ...loadGraph(sql).wires.get(`w:${id}:deploy:shop` as never)!, endsAt: 1 } as Wire),
    );
    expect(text(await deploy(object, push("1")))).toContain(NOBODY);
    for (const other of [push("3", 9), push("3", null, "feat/b")])
      expect(text(await op(object, other, "deploy.preview_remove", remove))).toMatch(/cannot (touch|remove)/);
    expect(await op(object, push("3", null), "deploy.preview_remove", remove)).toMatchObject({
      ok: true,
      data: { removed: true },
    });
    expect(await wiresOf(object)).toEqual([]);
    // Somebody without any share of the app hears nothing about its previews.
    await inDb(object, (sql) =>
      putMember(sql, { id: "eve", kind: "leaf", verifier: "token", externalId: "eve", body: {} }),
    );
    const eve = { verifier: "token", externalId: "eve" };
    expect(text(await op(object, eve, "deploy.preview_remove", remove))).toContain("needs control on");
  });

  it("covers the deploy of an agent for a day, and nothing else", async () => {
    const object = await seed();
    await approved(object, agent as never);
    expect(text(await deploy(object, agent as never))).toBe("ran");
    expect(text(await op(object, agent, "card.set_data", { cardId: id, notes: "x" }))).toContain(
      "covers its deploy, and not",
    );
    expect(text(await deploy(object, push("1")))).not.toBe("ran");
  });
});

describe("the preview of a pull request whose app needs no approval", () => {
  it("works in each run as before, until the share of the app asks somebody", async () => {
    const object = await seed({});
    for (const run of ["1", "2"]) {
      expect(text(await op(object, push(run), "deploy.preview_ensure", ensure))).toBe("ran");
      expect(text(await deploy(object, push(run)))).toBe("ran");
    }
    const noted = await op(object, push("3"), "card.set_data", { cardId: id, notes: "x" });
    expect(noted, JSON.stringify(noted)).toMatchObject({ ok: true });
    expect(await wiresOf(object)).toMatchObject([{ id: `w:${id}:deploy:shop`, ops: null, endsAt: null }]);
    await inDb(object, (sql) =>
      putWire(sql, wire("app-shop", { targetKind: "card", targetId: "app", who: "shop", asks: "ana" })),
    );
    expect(text(await deploy(object, push("4")))).toContain(NOBODY);
  });

  it("notes each run where the share of the app has an end or names operations", async () => {
    for (const share of [{ endsAt: Date.now() + HOUR }, { ops: ["deploy.*"] }]) {
      const object = await seed(share);
      expect(text(await op(object, push("1"), "deploy.preview_ensure", ensure))).toBe("ran");
      expect(text(await deploy(object, push("1")))).toBe("ran");
      expect(text(await deploy(object, push("2")))).toContain(NOBODY);
    }
  });

  it("takes a share by hand, also beside the one of an older kitshn", async () => {
    const object = await seed();
    await approved(object);
    await inDb(object, (sql) =>
      putWire(sql, wire(`w:${id}:deploy:shop`, { targetKind: "card", targetId: id, who: "shop" })),
    );
    const share = {
      targetKind: "card",
      targetId: id,
      level: "control",
      ops: null,
      needsPasskey: false,
      asks: null,
    };
    const given = await op(object, ana, "wire.share", {
      ...share,
      who: [{ memberId: "shop" }],
      endsAt: null,
    });
    expect(given, JSON.stringify(given)).toMatchObject({ ok: true });
    expect(text(await deploy(object, push("2")))).toBe("ran");
  });

  it("keeps a share of the preview that an owner gave", async () => {
    const object = await seed();
    await approved(object);
    await inDb(object, (sql) =>
      putWire(sql, wire("given", { targetKind: "card", targetId: id, who: "shop" })),
    );
    expect(text(await deploy(object, push("2")))).toBe("ran");
  });
});

it.each([
  ["open", false],
  ["approved", true],
])("an older run at the limit of an hour leaves the newest request alone: %s", async (_, answered) => {
  const object = await seed();
  const ask = (run: string) => op(object, push(run), "deploy.preview_ensure", ensure);
  await ask("8");
  const newest = await ask("9");
  expect(text(newest)).toBe("asked");
  if (answered) await approve(object, newest.askId);
  await inDb(
    object,
    (sql) =>
      void sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<60)
         INSERT INTO asks(id,caller,shape,target,spec,args_hash,approver,state,created_at,expires_at)
         SELECT 'taken-'||i,caller,shape,target,'{}','taken-'||i,approver,'denied',created_at,expires_at FROM asks,n WHERE id=?`,
        newest.askId!,
      ),
  );
  expect(text(await ask("8"))).toContain("A newer run of this pull request");
  if (!answered) await approve(object, newest.askId);
  expect(await ask("9")).toMatchObject({ ok: true });
});
