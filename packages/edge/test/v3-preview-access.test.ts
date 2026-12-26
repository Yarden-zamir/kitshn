// What a workflow run may do with the preview of its pull request (`preview-access.ts`): the answer to
// `deploy.preview_ensure` belongs to one run.
import { runInDurableObject } from "cloudflare:test";
import { KITSHN_ROOM_ID, type CardId, type MemberId } from "@kitshn/core";
import { OPERATION_LEVELS } from "../../core/src/levels.generated.ts";
import { describe, expect, it } from "vitest";
import { getCard, putCard, putMember, putRoom, putWire, type Wire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { syncZoneCards } from "../src/v3/kernel/zones.ts";
import { previewProblem } from "../src/v3/kernel/preview-access.ts";
import { contracts } from "../scripts/operations.ts";
import { inDb, stub, wire } from "./kernel.ts";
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
    putRoom(sql, { id: "team", parentRoomId: null, name: "team" });
    putMember(sql, { id: "ana", kind: "leaf", ...ana, body: {} });
    putMember(sql, { id: "shop", kind: "leaf", verifier: "repo", externalId: "acme/shop", body: {} });
    putMember(sql, { id: "agent", kind: "leaf", ...agent, body: {} });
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
    await approved(object);
    const problem = await inDb(object, (sql) =>
      previewProblem(
        loadGraph(sql),
        { memberId: "shop" as MemberId },
        "deploy.start",
        id as CardId,
        Date.now(),
      ),
    );
    expect(problem?.message).toContain(NOBODY);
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

  it("keeps a share of the preview that an owner gave", async () => {
    const object = await seed();
    await approved(object);
    await inDb(object, (sql) =>
      putWire(sql, wire("given", { targetKind: "card", targetId: id, who: "shop" })),
    );
    expect(text(await deploy(object, push("2")))).toBe("ran");
  });
});
