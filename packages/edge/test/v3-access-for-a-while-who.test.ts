// Which requests kitshn marks as asked by the caller itself (`asItself`), and what the share of a repository covers.
import type { MemberId } from "@kitshn/core";
import { describe, expect } from "vitest";
import { getCard, putCard, getAsk } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { manifestOf } from "./site.ts";
import { type Answer, type Fixture, HOUR, TWO, both, scenario } from "./two-approvals.ts";

const offerOf = (f: Fixture, request: string | undefined) =>
  f.identity<{ revision: string; offer: null | { count: number; scope: object } }>("jo", "offer", {
    installation: "home",
    viewer: "jo",
    request,
  });
const give = async (f: Fixture, { revision, offer }: Awaited<ReturnType<typeof offerOf>>) => {
  const id = crypto.randomUUID();
  const wires = [{ ...offer!.scope, id, endsAt: Date.now() + HOUR }];
  const review = await f.identity<object>("jo", "sharing/review", {
    viewer: "jo",
    revision,
    requestId: id,
    wires,
  });
  expect(await f.identity("jo", "sharing/commit", review)).toEqual({ state: "committed" });
  f.changed();
};
const setUp = (f: Fixture) => {
  f.grant("kitshn", "jo");
  f.changed();
};
const marked = (f: Fixture) =>
  f.sql
    .exec(
      "SELECT p.id, json_extract(o.projection,'$.asItself') AS own FROM request_parents p JOIN request_operation_refs o ON o.parent=p.id ORDER BY p.rowid",
    )
    .toArray()
    .map(({ own }) => own === 1);
const asksWhom = async (f: Fixture, asked: Answer) => {
  if (asked.ok) return [];
  if (!asked.askId) return asked.error?.message;
  const ask = getAsk(f.sql, asked.askId as never);
  return ask ? [ask.approver] : (await f.view("owner", asked.askId))!.rows.map(({ label }) => label).sort();
};

describe("who gets the mark", () => {
  const LAMP = {
    cardId: "panel",
    op: "site.kv_set",
    fixedInput: { key: "lamp" },
    allowInputKeys: ["value"],
    grantedBy: "owner",
  };
  const ready = (f: Fixture) => {
    const data = { workload: { driver: "site" }, data: { kv: true } } as never;
    putCard(f.sql, card("panel", { roomId: "garden", capabilities: data }));
    f.shareWith("kim", { id: "opens" });
    f.shareAll([{ id: "kims", targetKind: "card", targetId: "panel", who: "kim", requirements: TWO }]);
    const { capabilities } = getCard(f.sql, "site")!;
    const site = { workload: capabilities["workload"]!.config, data: { ops: { lamp: LAMP } } } as never;
    putCard(f.sql, card("site", { roomId: "garden", capabilities: site }));
    setUp(f);
  };
  const press = (f: Fixture, value: string) =>
    f.site().siteOp("site", "lamp", { leafId: "kim" as MemberId, passkey: false }, { value } as never);
  for (const first of ["kim", "the button"])
    scenario(`the same input from kim and from the button, ${first} first`, async (f) => {
      ready(f);
      const direct = () => f.op("kim", "site.kv_set", { cardId: "panel", key: "lamp", value: "on" });
      const calls = first === "kim" ? [direct, () => press(f, "on")] : [() => press(f, "on"), direct];
      for (const call of calls) await call();
      // Two requests, and only the one of kim has the mark.
      expect(marked(f)).toEqual([first === "kim", first !== "kim"]);
      expect(f.requests()).toEqual(["stale", null]);
    });
});

describe("a repository", () => {
  scenario("a later run of another branch", async (f) => {
    f.shareAll([{ id: "shops", targetKind: "room", targetId: "garden", who: "shop", requirements: TWO }]);
    setUp(f);
    f.shareAll([{ id: "all", targetKind: "card", targetId: "app", who: "shop", requirements: [] }]);
    f.changed();
    const from = {
      verifier: "repo",
      externalId: "acme/shop",
      oidcRepoId: "777",
      oidcRunAttempt: "1",
      oidcActor: "x",
      oidcOwner: "acme",
    };
    for (const [oidcEvent, oidcRef] of [
      ["push", "refs/heads/main"],
      ["release", "refs/tags/v1"],
      ["schedule", "refs/heads/master"],
      ["push", "refs/heads/topic"],
      ["workflow_dispatch", "refs/heads/topic"],
      ["workflow_run", "refs/heads/main"],
    ])
      expect(
        await f.as({ ...from, oidcEvent, oidcRef, oidcRunId: "7" }, "card.set_data", {
          cardId: "app",
          name: "n" + oidcRef,
        }),
      ).toMatchObject({ ok: oidcEvent === "push" && oidcRef === "refs/heads/main" });
  });
  scenario("a later run", async (f) => {
    f.shareAll([{ id: "shops", targetKind: "room", targetId: "garden", who: "shop", requirements: TWO }]);
    setUp(f);
    const files = (n: number) => ({ "index.html": "v" + n });
    for (const n of [1, 2]) {
      const { askId } = await f.run("r" + n, files(n));
      await both(f, askId);
      const again = await f.run("r" + n, files(n));
      expect(again, JSON.stringify(again)).toMatchObject({ ok: true });
    }
    const { askId } = await f.run("r3", files(3));
    const offered = await offerOf(f, askId);
    expect(offered.offer).toMatchObject({ count: 3 });
    await give(f, offered);
    // Its card names more than `main`.
    const trustedRefs = ["refs/heads/main", "refs/heads/master", "refs/tags/*"];
    putCard(
      f.sql,
      card("shop-repo", {
        roomId: "garden",
        capabilities: { repo: { repo: "acme/shop", repoId: "777", trustedRefs } },
      }),
    );
    f.changed();
    const from = {
      verifier: "repo",
      externalId: "acme/shop",
      oidcRepoId: "777",
      oidcRunAttempt: "1",
      oidcActor: "somebody",
      oidcOwner: "acme",
    };
    for (const [n, more] of Object.entries({
      "a tag": { oidcEvent: "release", oidcRef: "refs/tags/v9" },
      "a schedule on master": { oidcEvent: "schedule", oidcRef: "refs/heads/master" },
    })) {
      const input = {
        cardId: "site",
        requestId: "github-" + n.replaceAll(" ", "-"),
        manifest: await manifestOf(files(9), { hostnames: [] }),
      };
      expect(
        await asksWhom(
          f,
          await f.as({ ...from, ...more, oidcRunId: "x" + n.length }, "release.deploy", input),
        ),
        n,
      ).toEqual(["owner"]);
    }
  });
});
scenario("a share to remove an app is offered too, so its page has to say that", async (f) => {
  setUp(f);
  const remove = () => f.op("bot", "cf-app.teardown", { cardId: "api" });
  for (const _ of [1, 2]) {
    await both(f, (await remove()).askId);
    await remove();
  }
  const { offer } = await offerOf(f, (await remove()).askId);
  expect(offer!.scope).toMatchObject({ ops: ["cf-app.teardown"] });
});
