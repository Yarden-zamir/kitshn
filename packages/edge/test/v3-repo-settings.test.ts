// The settings of a GitHub repository belong to the repository: a change on one card reaches each card that is linked to
// it, and cards from before that rule count together until somebody sets them once.
import "./old-approvals.ts";
import { capabilityConfig, type CardId, type JsonObject } from "@kitshn/core";
import { beforeEach, describe, expect, it } from "vitest";
import { putCard, putWire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { inDb, wire } from "./kernel.ts";
import { ana, bob, op, respond, run, seed, send, shown, view, wireRepo } from "./new-app.ts";

const REPO = "acme/shop";
const MAIN = "refs/heads/main";
let object: string;
beforeEach(async () => {
  object = await seed();
});
const put = (id: string, repo?: object, roomId = "team") =>
  inDb(object, (sql) =>
    putCard(
      sql,
      card(id, { roomId, capabilities: repo ? { repo: { repo: REPO, repoId: "777", ...repo } } : {} }),
    ),
  );
const kept = (id: string) =>
  inDb(object, (sql) => {
    const config = capabilityConfig(loadGraph(sql).cards.get(id as CardId)!, "repo");
    if (config === null) return null;
    const { repo: _repo, repoId: _id, ...settings } = config;
    return settings;
  });
const link = (cardId: string, extra: object = {}, who: object = ana) =>
  op(object, who, "github.link_repo", { cardId, repo: REPO, ...extra });
const changes = () =>
  inDb(object, (sql) => sql.exec<{ n: number }>("SELECT count(*) AS n FROM changes").one().n);
/** The card as the map and `state.read` show it. */
const seen = async (id: string, who: object = ana) => {
  const map = (await (await send(object, who, "/api/state")).json()) as { cards: { id: string }[] };
  const read = (await op(object, who, "state.read", {})).data as { cards: { id: string }[] };
  const [one, two] = [map, read].map(
    ({ cards }) =>
      (cards as unknown as { id: string; capabilities: { repo: { config: JsonObject } } }[]).find(
        (each) => each.id === id,
      )!.capabilities.repo.config,
  );
  expect(two).toEqual(one);
  return one!;
};

describe("one setting for each repository", () => {
  it("takes the default branch of GitHub once, and writes each change to all of its cards in one change", async () => {
    for (const id of ["one", "two", "three"]) await put(id);
    expect(await link("one")).toMatchObject({ ok: true });
    expect(await kept("one")).toEqual({ trustedRefs: ["refs/heads/trunk"] });
    expect(await link("one", { trustedRefs: [MAIN], previewTrust: "strict" })).toMatchObject({ ok: true });
    // The next card takes what is there, and not the default branch again.
    expect(await link("two")).toMatchObject({ ok: true });
    const before = { trustedRefs: [MAIN], previewTrust: "strict" };
    expect([await kept("one"), await kept("two"), await kept("three")]).toEqual([before, before, null]);

    const count = await changes();
    const done = await link("two", { trustedRefs: [MAIN, "refs/tags/v*"], blockedActors: ["eve"] });
    const after = { trustedRefs: [MAIN, "refs/tags/v*"], previewTrust: "strict", blockedActors: ["eve"] };
    expect([await kept("one"), await kept("two")]).toEqual([after, after]);
    expect(await changes()).toBe(count + 1);
    // Undo never brings back whom an owner took away, so it cannot make the cards differ either.
    const { changeId } = done.data as { changeId: string };
    expect((await op(object, ana, "change.undo", { changeId })).error?.message).toContain(
      "which only github.link_repo changes",
    );
    expect([await kept("one"), await kept("two")]).toEqual([after, after]);
    // Who may start previews and builds changes alone too, and the branches stay.
    const people = { previewTrust: "same-repo", trustedActors: ["ann"], blockedActors: [] };
    expect(await link("one", people)).toMatchObject({ ok: true });
    expect([await kept("one"), await kept("two")]).toEqual([
      { ...after, ...people },
      { ...after, ...people },
    ]);
  });

  it("counts only what all cards allow while they differ, says so, and ends that with one write", async () => {
    await put("app");
    await wireRepo(object, "w-app", { targetKind: "card", targetId: "app", level: "control" });
    await put("a", { trustedRefs: [MAIN, "refs/tags/*"], previewTrust: "strict" });
    await put("b", { trustedRefs: [MAIN] });
    const tag = { ...run(3), oidcEvent: "release", oidcRef: "refs/tags/v1" };
    const push = () => op(object, tag, "card.set_data", { cardId: "app", notes: "x" });
    expect((await push()).error?.message).toContain("is: main.");
    for (const id of ["a", "b"])
      expect(await seen(id)).toMatchObject({ trustedRefs: [MAIN], previewTrust: "strict", differ: true });
    // Whoever sees one card learns that others differ, and not which ones.
    await inDb(object, (sql) =>
      putWire(sql, wire("w-bob", { who: "bob", targetKind: "card", targetId: "a", level: "view" })),
    );
    expect(await seen("a", bob)).toMatchObject({ trustedRefs: [MAIN], differ: true });

    expect(await link("b", { trustedRefs: [MAIN, "refs/tags/*"] })).toMatchObject({ ok: true });
    expect(await kept("a")).toEqual(await kept("b"));
    expect(await seen("a")).toMatchObject({ previewTrust: "strict" });
    expect((await seen("a"))["differ"]).toBeUndefined();
    expect(await push()).toMatchObject({ ok: true });
  });

  it("names the other cards to the approver and not to whoever asks", async () => {
    await put("one", { trustedRefs: [MAIN] });
    await put("hidden", { trustedRefs: [MAIN] }, "deployments");
    await inDb(object, (sql) => {
      putWire(sql, wire("w-one", { who: "bob", targetKind: "card", targetId: "one", level: "control" }));
      putWire(
        sql,
        wire("w-top", {
          who: "bob",
          targetId: "kitshn",
          level: "control",
          ops: ["github.link_repo"],
          asks: "ana",
        }),
      );
    });
    const { askId } = await link("one", { trustedRefs: [MAIN, "refs/heads/dev"] }, bob);
    expect(shown((await view(object, askId!))!).join("\n")).toContain(
      "These settings belong to the repository, so they change also on: hidden",
    );
    // Neither the answer nor the request tells whoever asks about the other cards.
    expect(JSON.stringify(await link("one", { trustedRefs: [MAIN, "refs/heads/dev"] }, bob))).not.toContain(
      "hidden",
    );
    expect(JSON.stringify(await view(object, askId!, bob))).not.toContain("hidden");
    // A card that joins meanwhile is on a page of its own, because nobody read about it.
    await put("later", { trustedRefs: [MAIN] });
    const change = () => link("one", { trustedRefs: [MAIN, "refs/heads/dev"] }, bob);
    await respond(object, askId!);
    const again = await change();
    expect(shown((await view(object, again.askId!))!).join("\n")).toMatch(/change also on: .*later/);
    expect(await respond(object, again.askId!)).toMatchObject({ ok: true });
    expect(await change()).toMatchObject({ ok: true });
    for (const id of ["one", "hidden", "later"])
      expect(await kept(id)).toEqual({ trustedRefs: [MAIN, "refs/heads/dev"] });
  });

  it("says what goes with the last card of a repository", async () => {
    await put("one", { trustedRefs: [MAIN], previewTrust: "strict" });
    await put("two", { trustedRefs: [MAIN], previewTrust: "strict" });
    const page = async () => {
      await inDb(object, (sql) => {
        putWire(sql, wire("w-one", { who: "bob", targetKind: "card", targetId: "one", level: "control" }));
        putWire(
          sql,
          wire("w-top", { who: "bob", targetId: "kitshn", ops: ["github.link_repo"], asks: "ana" }),
        );
      });
      const { askId } = await op(object, bob, "github.link_repo", { cardId: "one", repo: null });
      return shown((await view(object, askId!))!).join("\n");
    };
    expect(await page()).not.toContain("No other card");
    expect(await op(object, ana, "github.link_repo", { cardId: "two", repo: null })).toMatchObject({
      ok: true,
    });
    expect(await page()).toContain(
      "No other card has this repository, so its settings go too. Then only main deploys, and everyone who can push to the repository may start previews and builds of its pull requests.",
    );
  });

  it("keeps the settings when whoever only controls the last card deletes it", async () => {
    const strict = { trustedRefs: ["refs/heads/release"], previewTrust: "strict", blockedActors: ["eve"] };
    for (const id of ["one", "two"]) {
      await put(id, strict);
      await inDb(object, (sql) =>
        putWire(sql, wire(`w-${id}`, { who: "bob", targetKind: "card", targetId: id, level: "control" })),
      );
    }
    const remove = (cardId: string, who: object) => op(object, who, "card.delete", { cardId });
    expect(await remove("two", bob)).toMatchObject({ ok: true });
    expect((await remove("one", bob)).error?.message).toContain("Ask an owner to remove the repository");
    expect(await kept("one")).toEqual(strict);
    expect(await remove("one", ana)).toMatchObject({ ok: true });
    // Nothing gets looser without a card that only says what holds anyway.
    await put("plain", { trustedRefs: [MAIN], previewTrust: "same-repo", trustedActors: [] });
    await inDb(object, (sql) =>
      putWire(sql, wire("w-plain", { who: "bob", targetKind: "card", targetId: "plain", level: "control" })),
    );
    expect(await remove("plain", bob)).toMatchObject({ ok: true });
  });

  it("lets nobody take the settings away by undoing the card itself", async () => {
    await inDb(object, (sql) => putWire(sql, wire("w-team", { who: "bob", targetId: "team" })));
    const made = await op(object, bob, "card.create", {
      name: "Shop",
      roomId: "team",
      placeId: null,
      capabilities: {},
    });
    const { cardId, changeId } = made.data as { cardId: string; changeId: string };
    expect(await link(cardId, { trustedRefs: [MAIN], previewTrust: "strict" })).toMatchObject({ ok: true });
    expect((await op(object, bob, "change.undo", { changeId })).error?.message).toContain(
      "Ask an owner to remove",
    );
    expect(await kept(cardId)).toEqual({ trustedRefs: [MAIN], previewTrust: "strict" });
    expect(await op(object, ana, "change.undo", { changeId })).toMatchObject({ ok: true });
  });

  it("says what goes when the last card of a repository takes another one", async () => {
    await put("one", { repo: "acme/old", repoId: "555", trustedRefs: [MAIN], previewTrust: "strict" });
    await inDb(object, (sql) => {
      putWire(sql, wire("w-one", { who: "bob", targetKind: "card", targetId: "one", level: "control" }));
      putWire(sql, wire("w-top", { who: "bob", targetId: "kitshn", ops: ["github.link_repo"], asks: "ana" }));
    });
    const { askId } = await link("one", {}, bob);
    expect(shown((await view(object, askId!))!).join("\n")).toContain("No other card has acme/old");
  });
});
