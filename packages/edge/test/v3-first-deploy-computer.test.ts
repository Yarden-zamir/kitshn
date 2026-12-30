// The first deploy from a computer (`deploys/claim`): it makes the card, the next one finds it, and the repository gets
// that card only from somebody who could give it a new one too.
import { capabilityConfig, evaluateRule, PRIVATE_ROOM_ID, type CardId, type MemberId } from "@kitshn/core";
import { describe, expect } from "vitest";
import { addMemberEdge, deleteWire, getCard, putCard, putMember } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { approval, type Fixture, REPO, scenario } from "./two-approvals.ts";

const SHOP = { repo: "Acme/Shop" };
const app = (extra: object) => ({ key: "app", driver: "cf-worker", hostnames: [], ...extra });
const from = (f: Fixture, who: string, extra: object = {}) =>
  f.op(who, "deploy.ensure_card", app({ claim: SHOP, suggest: { room: "Garden" }, ...extra }));
const run = (f: Fixture, id = 1, extra: object = {}) =>
  f.as(
    { ...REPO, oidcRunId: String(id), oidcRunAttempt: "1", oidcEvent: "push" },
    "deploy.ensure_card",
    app(extra),
  );
const start = (f: Fixture) => {
  f.unshare();
  f.changed();
};
const workload = (f: Fixture, id: string) => capabilityConfig(getCard(f.sql, id as CardId)!, "workload")!;
const controls = (f: Fixture, who: string, id: string) => {
  const need = { targetKind: "card", targetId: id as CardId, level: "control", op: "secrets.set" } as const;
  const call = { caller: who as MemberId, passkey: false, requirements: [need] };
  return evaluateRule(loadGraph(f.sql), call, Date.now()).verdict === "run";
};
/** A card that says it is acme/shop. */
const claimed = (f: Fixture, id: string, extra: object = {}, more: object = {}) =>
  putCard(
    f.sql,
    card(id, {
      roomId: "garden",
      placeId: "place-edge",
      capabilities: {
        workload: { driver: "cf-worker", appKey: "app", claim: "github:acme/shop", hostnames: [], ...extra },
      },
      ...more,
    }),
  );
const text = async (f: Fixture, askId: string | undefined, who = "owner") =>
  (await f.view(who, askId!))!.effects.join("\n");
const isNew = (page: string) => page.includes("Its Room:");

describe("from a computer", () => {
  scenario("makes the card in Private, and the same call and a second person find it", async (f) => {
    start(f);
    const made = await f.op("owner", "deploy.ensure_card", app({ claim: SHOP }));
    expect(made).toMatchObject({ ok: true, data: { created: true, roomId: PRIVATE_ROOM_ID } });
    const { cardId } = made.data;
    expect(workload(f, cardId)).toMatchObject({ claim: "github:acme/shop", appKey: "app" });
    expect(workload(f, cardId)["repoId"]).toBeUndefined();
    const again = await f.op("owner", "deploy.ensure_card", app({ claim: { repo: "acme/shop" } }));
    expect(again.data).toMatchObject({ cardId, created: false });
    // Another app of the recipe, and another repository, get their own.
    const other = await f.op("owner", "deploy.ensure_card", { ...app({ claim: SHOP }), key: "admin" });
    expect(other.data).toMatchObject({ created: true });
    // Somebody who does not see it gets a new one, and hears nothing of it.
    f.grant("garden", "kim");
    f.changed();
    const kim = await from(f, "kim");
    expect(kim).toMatchObject({ ok: true, data: { created: true, roomId: "garden" } });
    expect(kim.data.cardId).not.toBe(cardId);
  });

  scenario("names the app once where its key is the name of the folder or repository", async (f) => {
    start(f);
    const names = async (claim: object, key: string) => {
      const input = { ...app({ claim }), key };
      const { cardId } = (await f.op("owner", "deploy.ensure_card", input)).data;
      expect((await f.op("owner", "deploy.ensure_card", input)).data).toMatchObject({
        cardId,
        created: false,
      });
      return getCard(f.sql, cardId as CardId)!.name;
    };
    expect(await names({ folder: "a".repeat(64), name: "deploy-try" }, "deploy-try")).toBe("deploy-try");
    expect(await names(SHOP, "shop")).toBe("Shop");
    expect(await names(SHOP, "admin")).toBe("Shop admin");
  });

  scenario("an agent asks once, and the page says what is not checked", async (f) => {
    f.unshare();
    f.grant("garden", "bot", { asks: "owner" });
    f.changed();
    const { askId } = await from(f, "bot");
    expect(await text(f, askId)).toContain(
      "The computer says that this is Acme/Shop. kitshn did not check that.",
    );
    // The reply got lost, so the same call finds the same request.
    expect((await from(f, "bot")).askId).toBe(askId);
    expect(await f.approve("owner", askId)).toEqual({ accepted: true });
    const made = await from(f, "bot");
    expect(made).toMatchObject({ ok: true, data: { created: true, roomId: "garden" } });
    expect((await from(f, "bot")).data).toMatchObject({ cardId: made.data.cardId, created: false });
  });

  scenario("the name gives nobody a right on the card", async (f) => {
    start(f);
    claimed(f, "theirs");
    f.shareWith("kim", { targetId: "theirs", level: "view" });
    f.changed();
    const kim = await f.op("kim", "deploy.ensure_card", app({ claim: SHOP, suggest: { room: "Garden" } }));
    expect(kim).toMatchObject({ ok: false, error: { code: "refused" } });
  });

  scenario("finds the card that the same person made in a shared Room, also without its Room", async (f) => {
    start(f);
    f.grant("garden", "kim");
    f.changed();
    const made = await from(f, "owner");
    expect(made).toMatchObject({ data: { created: true, roomId: "garden" } });
    const { cardId } = made.data;
    const again = await from(f, "owner", { suggest: null });
    expect(again).toMatchObject({ ok: true, data: { created: false, cardId } });
    // Somebody else who controls it did not make it, so they have to name it.
    expect((await from(f, "kim", { suggest: null })).error?.message).toContain("would not control a new one");
  });

  scenario("never sends the code by itself to a card that somebody else made with that name", async (f) => {
    start(f);
    claimed(f, "other");
    f.shareWith("kim", { targetId: "other", level: "control" });
    f.changed();
    const refused = await from(f, "owner");
    expect(refused.error?.message).toContain("somebody controls it who would not control a new one");
    expect(refused.error?.message).toContain("kitshn deploy --app app --to other");
  });

  for (const [what, part] of Object.entries({
    "in part": { ops: ["card.rename"] },
    "only with a yes": { asks: "owner" },
    "only for a time": { endsAt: 2_000_000_000_000 },
  }))
    scenario(`nor where they control the Room ${what}, and that card in full`, async (f) => {
      start(f);
      claimed(f, "other");
      f.grant("garden", "kim", { id: "part", ...part });
      f.changed();
      // That share alone reaches a new card in the same way.
      expect((await from(f, "owner")).data).toMatchObject({ cardId: "other", created: false });
      f.shareWith("kim", { targetId: "other", level: "control" });
      f.changed();
      expect((await from(f, "owner")).error?.message).toContain("would not control a new one");
    });

  scenario(
    "nor where they control the Room only together with somebody, and that card in full",
    async (f) => {
      start(f);
      claimed(f, "other");
      f.share([approval("owner"), approval("jo")], { id: "both", who: "kim" });
      f.shareWith("kim", { targetId: "other", level: "control" });
      f.changed();
      expect((await from(f, "owner")).error?.message).toContain("would not control a new one");
    },
  );

  describe("on a machine", () => {
    const compose = { driver: "compose", hostnames: [] };
    /** "studio" is a Deploy machine. "attic" is one of kim's own. */
    const machines = (f: Fixture) => {
      start(f);
      putMember(f.sql, { kind: "set", id: "label:deploy", body: { name: "Deploy machines" } });
      for (const [id, name] of [
        ["box", "studio"],
        ["attic", "attic"],
      ] as const) {
        putCard(f.sql, card(id, { roomId: "shed", name, capabilities: { place: { name } } }));
        putMember(f.sql, { kind: "leaf", id: `m-${id}`, verifier: "place", externalId: id, body: { name } });
      }
      addMemberEdge(f.sql, "label:deploy", "m-box");
      f.grant("attic", "kim", { targetKind: "card" });
      f.changed();
    };
    const on = (f: Fixture, placeId: string) => claimed(f, "app-there", { driver: "compose" }, { placeId });

    scenario("stops for one that no new card could go to, also for an owner", async (f) => {
      machines(f);
      on(f, "attic");
      f.changed();
      const { error } = await from(f, "owner", compose);
      expect(error?.message).toContain(
        "runs on the machine attic (attic), and a new card of this recipe cannot",
      );
      expect(error?.message).toContain("kitshn deploy --app app --to app-there");
    });

    scenario("does not name one that the caller does not see", async (f) => {
      machines(f);
      on(f, "attic");
      f.changed();
      const { error } = await from(f, "jo", compose);
      expect(error?.message).toContain("runs on a machine that you do not see");
      expect(error?.message).not.toContain("attic");
    });

    scenario("goes on to a shared Deploy machine, also while it is offline", async (f) => {
      machines(f);
      f.grant("garden", "bot", { asks: "owner" });
      f.awake.add("box");
      f.changed();
      const { askId } = await from(f, "bot", compose);
      expect(await f.approve("owner", askId)).toEqual({ accepted: true });
      const made = await from(f, "bot", compose);
      expect(made).toMatchObject({ ok: true, data: { created: true, placeId: "box" } });
      const { cardId } = made.data;
      expect((await from(f, "bot", compose)).data).toMatchObject({ cardId, created: false });
      f.awake.delete("box");
      expect((await from(f, "bot", compose)).data).toMatchObject({ cardId, created: false });
      // The same for people who hold the Room, whatever they may do on the machine.
      const own = await from(f, "owner", { ...compose, key: "admin" });
      expect(own).toMatchObject({ ok: true, data: { created: true, placeId: "box" } });
      for (const who of ["owner", "jo"])
        expect((await from(f, who, { ...compose, key: "admin" })).data).toMatchObject({
          cardId: own.data.cardId,
          created: false,
        });
    });

    scenario("reads the machines of the recipe", async (f) => {
      machines(f);
      addMemberEdge(f.sql, "label:deploy", "m-attic");
      on(f, "attic");
      f.changed();
      expect((await from(f, "owner", { ...compose, runsOn: "attic" })).data).toMatchObject({
        cardId: "app-there",
      });
      expect((await from(f, "owner", { ...compose, runsOn: "studio" })).error?.message).toContain(
        "cannot go there",
      );
      // An app that a new card would run at Cloudflare.
      expect((await from(f, "owner", { driver: "site" })).error?.message).toContain("cannot go there");
    });
  });

  describe("on the network of its machine", () => {
    /** A Compose app of a computer on a Deploy machine that finished its join. */
    const made = (f: Fixture, ingress: object) => {
      start(f);
      const place = { name: "studio", machine: { clientId: "studio.access" } };
      const body = { name: "studio" };
      putCard(f.sql, card("box", { roomId: "shed", name: "studio", capabilities: { place } }));
      putMember(f.sql, { kind: "leaf", id: "m-box", verifier: "place", externalId: "box", body });
      putMember(f.sql, { kind: "set", id: "label:deploy", body: { name: "Deploy machines" } });
      addMemberEdge(f.sql, "label:deploy", "m-box");
      claimed(f, "home", { driver: "compose", ...ingress }, { placeId: "box" });
      f.changed();
    };
    const lan = { driver: "compose", ingress: "lan" };

    scenario("the repository gets a card there, and the page says who reaches it", async (f) => {
      made(f, { ingress: "lan" });
      const { askId } = await run(f, 1, lan);
      const page = await text(f, askId);
      expect(page).toContain("Only its own network reaches it, and so what acme/shop deploys to it.");
      expect(page).not.toContain("Cloudflare stops serving it.");
      expect(await f.approve("owner", askId)).toEqual({ accepted: true });
      expect((await run(f, 1, lan)).data).toMatchObject({ cardId: "home", created: false, ingress: "lan" });
      expect(workload(f, "home")).toMatchObject({ repoId: "777", ingress: "lan" });
    });

    scenario("one yes gives the card and takes it from Cloudflare, where the recipe says so", async (f) => {
      made(f, {});
      const { askId } = await run(f, 1, lan);
      const page = await text(f, askId);
      expect(page).toContain(
        "After a yes, only its own network reaches it, as the recipe says. Cloudflare stops serving it.",
      );
      expect(page).toMatch(/Approve once: .* The change to the network of its machine stays\./);
      expect(workload(f, "home")["ingress"]).toBeUndefined();
      expect(await f.approve("owner", askId)).toEqual({ accepted: true });
      expect((await run(f, 1, lan)).data).toMatchObject({ cardId: "home", created: false, ingress: "lan" });
      expect(workload(f, "home")).toMatchObject({ repoId: "777", ingress: "lan" });
      const before = f.requests().length;
      expect((await run(f, 2, lan)).data).toMatchObject({ cardId: "home", created: false, ingress: "lan" });
      expect(f.requests()).toHaveLength(before);
    });
  });

  scenario("asks for a name where several cards say the same", async (f) => {
    start(f);
    claimed(f, "one");
    claimed(f, "two");
    f.changed();
    expect((await from(f, "owner")).error?.message).toContain("2 cards are for this app");
  });

  scenario("leaves a card alone that a repository deploys", async (f) => {
    start(f);
    claimed(f, "live", { repoId: "777" });
    f.changed();
    const { error } = await from(f, "owner");
    expect(error?.message).toContain("GitHub Actions deploys live (live), so nothing changed.");
    expect(error?.message).toContain("kitshn deploy --app app --to live");
  });

  scenario("nobody changes what a card says of itself without a deploy", async (f) => {
    start(f);
    claimed(f, "mine");
    f.changed();
    const config = { ...workload(f, "mine"), claim: "github:acme/bank" };
    const answer = await f.own("owner", "card.set_capability", {
      cardId: "mine",
      capability: "workload",
      config,
    });
    expect(answer.error?.message).toContain("Only a deploy sets or changes repoId, appKey and claim.");
    expect(workload(f, "mine")["claim"]).toBe("github:acme/shop");
  });
});

describe("the first run of the repository", () => {
  scenario("asks the owner for that card, and makes no second one", async (f) => {
    start(f);
    const { cardId } = (await from(f, "owner")).data;
    const { askId } = await run(f);
    const page = await text(f, askId);
    for (const part of [
      "A computer made this card and said that it is acme/shop. kitshn did not check that.",
      "Its GitHub number is 777",
      "These control the card, and so what acme/shop deploys to it and the keys there: jo, owner.",
      "acme/shop gets control of this one app, for good.",
      "Deny: the card does not name acme/shop any more, so the next deploy from a computer makes another one unless it names this card. The repository then asks for a card of its own.",
    ])
      expect(page).toContain(part);
    expect(controls(f, "shop", cardId)).toBe(false);
    expect(workload(f, cardId)["repoId"]).toBeUndefined();
    expect(await f.approve("owner", askId)).toEqual({ accepted: true });
    expect((await run(f)).data).toMatchObject({ cardId, created: false });
    expect(workload(f, cardId)).toMatchObject({ repoId: "777", appKey: "app" });
    expect(controls(f, "shop", cardId)).toBe(true);
    expect((await run(f, 2)).data).toMatchObject({ cardId, created: false });
    expect(f.sql.exec("SELECT 1 FROM cards WHERE id LIKE 'app-shop%'").toArray()).toHaveLength(1);
  });

  scenario("the page names who can open the card", async (f) => {
    start(f);
    claimed(f, "ours");
    f.shareWith("everyone", { targetId: "ours", level: "view" });
    f.changed();
    const { askId } = await run(f);
    expect(await text(f, askId)).toMatch(/These can open what acme\/shop deploys to it: Everyone\./i);
  });

  scenario("the repository never reads the name of a card that it does not see", async (f) => {
    start(f);
    claimed(f, "ours", {}, { name: "Secret plan" });
    f.changed();
    const { askId } = await run(f);
    expect(JSON.stringify((await f.view("owner", askId!))!.decision)).toContain("Secret plan");
    const who = { ...REPO, oidcRunId: "1", oidcRunAttempt: "1", oidcEvent: "push" };
    for (const [name, input] of [
      ["ask.read", { askId }],
      ["state.read", {}],
    ] as const) {
      const read = await f.as(who, name, input);
      expect(read.ok).toBe(true);
      expect(JSON.stringify(read)).not.toContain("Secret plan");
    }
  });

  scenario("never asks the person who made the card and may give this repository nothing", async (f) => {
    start(f);
    // kim controls a card of their own with the name of the repository, and no Room.
    claimed(f, "other");
    f.shareWith("kim", { targetId: "other", level: "control" });
    // The share of the repository names jo, who may not touch that card.
    deleteWire(f.sql, "jo");
    f.grant("shed", "jo");
    f.grant("shed", "shop", { asks: "jo" });
    f.changed();
    const { askId } = await run(f, 1, { suggest: { room: "Shed" } });
    expect(await f.view("kim", askId!)).toBeUndefined();
    const page = await text(f, askId, "jo");
    expect(isNew(page)).toBe(true);
    // Nor does jo hear of a card that they do not see.
    expect(page).not.toContain("kitshn does not use it");
    expect(await f.approve("jo", askId)).toEqual({ accepted: true });
    const made = await run(f, 1, { suggest: { room: "Shed" } });
    expect(made).toMatchObject({ ok: true, data: { created: true } });
    expect(made.data.cardId).not.toBe("other");
    expect(workload(f, "other")["repoId"]).toBeUndefined();
  });

  scenario("asks whom the share of the repository names, if they hold the card too", async (f) => {
    start(f);
    claimed(f, "ours");
    f.grant("garden", "shop", { asks: "jo" });
    f.changed();
    const garden = { suggest: { room: "Garden" } };
    const { askId } = await run(f, 1, garden);
    const page = await text(f, askId, "jo");
    expect(page).toContain("A computer made this card and said that it is acme/shop.");
    expect(await f.approve("jo", askId)).toEqual({ accepted: true });
    expect((await run(f, 1, garden)).data).toMatchObject({ cardId: "ours", created: false });
    expect(workload(f, "ours")["repoId"]).toBe("777");
  });

  scenario("not even where that person shared the card with the repository", async (f) => {
    start(f);
    claimed(f, "other");
    f.shareWith("kim", { targetId: "other", level: "control" });
    f.shareWith("shop", { targetId: "other", level: "control" });
    deleteWire(f.sql, "jo");
    f.grant("shed", "jo");
    f.grant("shed", "shop", { asks: "jo" });
    f.changed();
    const { askId } = await run(f, 1, { suggest: { room: "Shed" } });
    expect(isNew(await text(f, askId, "jo"))).toBe(true);
  });

  scenario("the page names whoever made the card, where the owner could give it", async (f) => {
    start(f);
    claimed(f, "other");
    f.shareWith("kim", { targetId: "other", level: "control" });
    f.changed();
    const { askId } = await run(f);
    expect(await text(f, askId)).toContain("deploys to it and the keys there: jo, kim, owner.");
    // The one who made it cannot answer.
    expect((await f.view("kim", askId!))?.rows ?? []).toEqual([]);
    // Somebody else gets control before the answer, so the page that was read counts no more.
    f.shareWith("bot", { targetId: "other", level: "control" });
    f.changed();
    expect(await f.view("owner", askId!)).toBeUndefined();
    const next = await run(f);
    expect(next.askId).toEqual(expect.any(String));
    expect(next.askId).not.toBe(askId);
    expect(workload(f, "other")["repoId"]).toBeUndefined();
  });

  scenario("after a no the card names no repository, and the next run asks for its own", async (f) => {
    start(f);
    const { cardId } = (await from(f, "owner")).data;
    const { askId } = await run(f);
    expect(await f.op("owner", "ask.answer", { askId, answer: "deny" })).toMatchObject({ ok: true });
    expect(workload(f, cardId)["claim"]).toBeUndefined();
    // This no is about that card, so it holds nothing back (`deploys/a-no-holds`).
    expect(f.sql.exec("SELECT 1 FROM app_noes").toArray()).toEqual([]);
    const next = await run(f, 2);
    expect(isNew(await text(f, next.askId))).toBe(true);
    expect(await f.approve("owner", next.askId)).toEqual({ accepted: true });
    const own = await run(f, 2);
    expect(own).toMatchObject({ ok: true, data: { created: true } });
    expect(own.data.cardId).not.toBe(cardId);
  });

  scenario("a request that only ends takes nothing away", async (f) => {
    start(f);
    const { cardId } = (await from(f, "owner")).data;
    const { askId } = await run(f);
    f.advance(8 * 86_400_000);
    expect((await run(f, 2)).askId).not.toBe(askId);
    expect(workload(f, cardId)["claim"]).toBe("github:acme/shop");
  });

  scenario("once lets one deploy go live, and the next one asks", async (f) => {
    start(f);
    const { cardId } = (await from(f, "owner")).data;
    const { askId } = await run(f);
    await f.approveOnce("owner", askId!);
    expect((await run(f)).data).toMatchObject({ cardId });
    expect(controls(f, "shop", cardId)).toBe(false);
    // The reply got lost, and its one deploy goes on.
    const second = await run(f);
    expect(second.data).toMatchObject({ cardId, created: false });
  });

  scenario("once is one yes, also for calls at the same moment", async (f) => {
    start(f);
    const { cardId } = (await from(f, "owner")).data;
    const { askId } = await run(f);
    await f.approveOnce("owner", askId!);
    const calls = await Promise.all([run(f), run(f), run(f)]);
    // One uses the yes. The others end with nothing done, and find the card with their next call.
    expect(calls.filter(({ ok }) => ok)).toHaveLength(1);
    for (const { ok, error } of calls) if (!ok) expect(error?.message).toContain("try once more");
    expect((await run(f)).data).toMatchObject({ cardId, created: false });
    expect(f.sql.exec("SELECT 1 FROM wires WHERE who='shop' AND target_id=?", cardId).toArray()).toHaveLength(
      1,
    );
  });

  scenario("makes its own card where several say the same, or another kind of app does", async (f) => {
    start(f);
    claimed(f, "one", { driver: "site" });
    f.changed();
    const kind = await text(f, (await run(f)).askId);
    expect(isNew(kind)).toBe(true);
    expect(kind).toContain(
      "The card one names acme/shop already. kitshn does not use it, because it is another kind of app than this recipe makes.",
    );
    claimed(f, "two");
    f.changed();
    const several = await text(f, (await run(f, 2)).askId);
    expect(isNew(several)).toBe(true);
    expect(several).toContain(
      "These cards name acme/shop already: one, two. kitshn does not use them, because it cannot tell which one the repository means. To use one of them instead, share its control with acme/shop and name it with card in the recipe.",
    );
  });

  describe("says why it makes its own card", () => {
    const says = async (f: Fixture, extra: object = {}) => {
      f.changed();
      const { askId } = await run(f, 1, extra);
      const page = await text(f, askId);
      expect(isNew(page)).toBe(true);
      // The repository reads its own request, and hears nothing of the older card.
      const who = { ...REPO, oidcRunId: "1", oidcRunAttempt: "1", oidcEvent: "push" };
      expect(JSON.stringify(await f.as(who, "ask.read", { askId }))).not.toContain("Older one");
      return page;
    };
    const older = (f: Fixture, extra: object = {}, more: object = {}) =>
      claimed(f, "older", extra, { name: "Older one", ...more });

    scenario("another repository has the older one", async (f) => {
      start(f);
      older(f, { repoId: "555" });
      const page = await says(f);
      expect(page).toContain("does not use it, because another repository has it.");
      // Two repositories must not deploy to one card.
      expect(page).not.toContain("share its control");
    });

    scenario("the older one runs where a new one could not go", async (f) => {
      start(f);
      older(f, { driver: "site" }, { placeId: "box" });
      expect(await says(f, { driver: "site" })).toContain(
        "does not use it, because it runs where a new card of this recipe could not go.",
      );
    });

    scenario("whoever approves sees the older one, and does not control all of it", async (f) => {
      start(f);
      deleteWire(f.sql, "jo");
      older(f);
      f.grant("shed", "jo");
      f.shareWith("jo", { targetId: "older", level: "view" });
      f.grant("shed", "shop", { asks: "jo" });
      f.changed();
      const { askId } = await run(f, 1, { suggest: { room: "Shed" } });
      expect(await text(f, askId, "jo")).toContain(
        'The card "Older one" names acme/shop already. kitshn does not use it, because whoever approves this app must also control all of that card.',
      );
    });

    scenario("and not where the card is linked to this repository itself", async (f) => {
      start(f);
      const repo = { repo: "acme/shop", repoId: "777" };
      const workload = {
        driver: "cf-worker",
        appKey: "app",
        claim: "github:acme/shop",
        hostnames: [],
      };
      older(f, {}, { capabilities: { workload, repo } });
      f.changed();
      const { askId } = await run(f);
      expect(isNew(await text(f, askId))).toBe(false);
    });
  });
});
