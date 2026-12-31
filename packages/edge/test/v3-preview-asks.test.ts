// The preview of a pull request whose app needs approvals, with combined approvals on. One yes covers the pull request, and
// "once" covers one push.
import { describe, expect } from "vitest";
import { evaluateRule, type CardId, type JsonObject, type MemberId, saidOnce } from "@kitshn/core";
import { getCard, putCard, putMeta, putValue, putWire } from "../src/v3/db/store.ts";
import { IDENTITY_SWITCH_KEY } from "../src/v3/db/identity-migration.ts";
import { card } from "../src/v3/db/testkit.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { saveRecipe } from "../src/v3/kernel/recipes.ts";
import { usualPreviews } from "./kernel.ts";
import { type Answer, type Fixture, REPO, TWO, approval, scenario } from "./two-approvals.ts";

const HOUR = 3_600_000;
const push = (id: number, pr = 5, more: object = {}) => ({
  ...REPO,
  preview: true,
  oidcEvent: "pull_request",
  oidcRef: `refs/pull/${pr}/merge`,
  oidcRunId: String(id),
  oidcPr: pr,
  oidcHeadRef: "feat/a",
  ...more,
});
const ensure = (f: Fixture, who: object = push(1), more: object = {}): Promise<Answer> =>
  f.as(who, "deploy.preview_ensure", {
    cardId: "site",
    pr: 5,
    hostname: "site-pr-5.example.com",
    ...more,
  });
/** What a run may do with its preview: a deploy step that needs control of that card. */
const inspects = (f: Fixture, who: object) =>
  f.as(who, "release.inspect", { cardId: "site-pr-5", requestId: "x" });
const start = (f: Fixture, requirements = TWO) => {
  f.unshare();
  f.shareAll([{ id: "shops", targetKind: "room", targetId: "garden", who: "shop", requirements }]);
  putWire(f.sql, {
    id: "zone",
    targetKind: "card",
    targetId: "zone-example_com",
    who: "shop",
    level: "use",
    ops: null,
    asks: null,
    needsPasskey: false,
    endsAt: null,
  });
  f.changed();
};
scenario("the page names the machine, and the cards whose keys the pull request can get", async (f) => {
  start(f);
  const vault = (id: string, more: JsonObject = {}) => {
    putCard(f.sql, {
      ...card(id, { roomId: "shed", capabilities: { values_meta: more } }),
      name: `${id} keys`,
    });
    for (const key of ["A", "B"]) putValue(f.sql, { cardId: id, key, value: "x", encrypted: true });
    f.grant(id, "shop", { id: `reads-${id}`, targetKind: "card", ops: ["secrets.read.*"] });
  };
  vault("open");
  vault("half", { keys: { B: { allowInPreviews: false } } });
  vault("closed", { allowInPreviews: false });
  vault("private");
  f.sql.exec("DELETE FROM wires WHERE id='reads-private'");
  putCard(f.sql, card("studio", { roomId: "shed", capabilities: { place: { name: "studio" } } }));
  const page = async (pr: number) => {
    f.changed();
    const { askId } = await ensure(f, push(pr, pr), { pr, hostname: `site-pr-${pr}.example.com` });
    return (await f.view("owner", askId!))!.decision!;
  };
  const texts = ({ lines }: Awaited<ReturnType<typeof page>>, kind: string) =>
    lines.filter((each) => each.kind === kind).map(({ text }) => text);
  const power = texts(await page(5), "power");
  expect(power).toContain("Its code can get all keys of these cards now: open");
  expect(power).toContain("Its code can get some keys of these cards now: half");
  expect(power.join()).not.toMatch(/closed|private|machine/);
  f.sql.exec("UPDATE cards SET place_id='studio' WHERE id='site'");
  const moved = await page(6);
  expect(texts(moved, "power")).toContain("Each push runs on the machine studio.");
  putCard(f.sql, {
    ...card("site", {
      roomId: "garden",
      capabilities: { workload: { driver: "compose", status: "online", hostnames: [] } },
    }),
    placeId: "studio",
  });
  expect(texts(await page(7), "power")).toContain(
    "Each push is built and runs on the machine studio, in containers.",
  );
  expect(texts(moved, "choice")).toEqual([
    "Approve: for this pull request, until its preview goes.",
    "Approve once: only this push.",
  ]);
});
scenario("another computer that takes over the machine gets no approved preview", async (f) => {
  start(f);
  const is = (clientId: string) => {
    const machine = { clientId, key: { kind: "public", publicKey: "x", fingerprint: clientId } };
    putCard(f.sql, card("studio", { roomId: "shed", capabilities: { place: { machine } } }));
    f.changed();
  };
  is("first.access");
  putCard(f.sql, { ...getCard(f.sql, "site")!, placeId: "studio" });
  f.changed();
  const first = await ensure(f);
  is("second.access");
  const { askId } = await ensure(f);
  expect(askId).not.toBe(first.askId);
  await f.approve("owner", askId);
  await f.approve("jo", askId);
  expect(await ensure(f)).toMatchObject({ ok: true });
  expect(await ensure(f, push(2))).toMatchObject({ ok: true });
  expect((await inspects(f, push(2))).ok).toBe(true);
  is("third.access");
  expect((await inspects(f, push(2))).ok).toBe(false);
  expect((await ensure(f, push(3))).askId).toEqual(expect.any(String));
});
scenario("an app that goes to a machine takes no preview there without a new yes", async (f) => {
  start(f);
  putCard(f.sql, card("studio", { roomId: "shed", capabilities: { place: { name: "studio" } } }));
  const { askId } = await ensure(f);
  const move = (to: string | null) => {
    putCard(f.sql, { ...getCard(f.sql, "site")!, placeId: to });
    f.changed();
  };
  const from = getCard(f.sql, "site")!.placeId;
  await f.approve("owner", askId);
  await f.approve("jo", askId);
  // Before the push that they approved, and after it.
  move("studio");
  expect((await ensure(f)).ok).toBe(false);
  move(from);
  const again = await ensure(f);
  if (!again.ok) {
    await f.approve("owner", again.askId);
    await f.approve("jo", again.askId);
    expect(await ensure(f)).toMatchObject({ ok: true });
  }
  expect(await ensure(f, push(2))).toMatchObject({ ok: true });
  move("studio");
  const asks = await ensure(f, push(3));
  expect(asks.ok).toBe(false);
  expect((await f.view("owner", asks.askId!))!.effects).toContain("Each push runs on the machine studio.");
});
const old = (f: Fixture) => f.sql.exec("SELECT 1 FROM asks").toArray().length;

for (const requirements of [TWO, [approval("jo")]])
  describe(`${requirements.length} approvers`, () => {
    const all = async (f: Fixture, id: string | undefined) => {
      if (requirements.length === 2) await f.approve("owner", id);
      await f.approve("jo", id);
    };
    scenario("later pushes of the same pull request run, and no other caller", async (f) => {
      start(f, requirements);
      const asked = await ensure(f);
      expect(asked).toMatchObject({ ok: false, askId: expect.any(String) });
      expect(old(f)).toBe(0);
      const page = (await f.view("jo", asked.askId!))!.effects.join("\n");
      expect(page).toContain("the branch feat/a of acme/shop. Everyone who can push to acme/shop can change");
      expect(page).toContain("Later pushes to this pull request go live without asking");
      await all(f, asked.askId);
      expect(await ensure(f)).toMatchObject({ ok: true });
      // Also days later.
      f.advance(48 * HOUR);
      expect(await ensure(f, push(2))).toMatchObject({ ok: true });
      expect((await inspects(f, push(2))).ok).toBe(true);
      f.advance(48 * HOUR);
      expect(await ensure(f, push(3))).toMatchObject({ ok: true });
      expect((await inspects(f, push(3))).ok).toBe(true);
      expect(f.requests()).toEqual(["consumed"]);
      // Another address is another preview.
      expect((await ensure(f, push(3), { hostname: "other-pr-5.example.com" })).ok).toBe(false);
      // Another pull request, and a run of the main branch.
      expect((await ensure(f, push(4, 6), { pr: 6, hostname: "site-pr-6.example.com" })).ok).toBe(false);
      expect((await inspects(f, { ...REPO, oidcRunId: "9" })).ok).toBe(false);
      expect((await inspects(f, push(5, 6))).ok).toBe(false);
    });
    scenario("once: the next push asks again, also when only one of them says once", async (f) => {
      start(f, requirements);
      const asked = await ensure(f);
      if (requirements.length === 2) await f.approve("owner", asked.askId);
      await f.approveOnce("jo", asked.askId!);
      expect(await ensure(f)).toMatchObject({ ok: true });
      expect((await inspects(f, push(1))).ok).toBe(true);
      const next = await ensure(f, push(2));
      expect(next).toMatchObject({ ok: false, askId: expect.any(String) });
      expect(next.askId).not.toBe(asked.askId);
      expect((await inspects(f, push(2))).ok).toBe(false);
    });
    for (const [what, end] of [
      ["a Pause", (f) => (f.pause(true), f.op("owner", "pause.set", { paused: false }))],
      ["a share that goes", async (f) => (f.shareAll([{ id: "shops", delete: true } as never]), f.changed())],
    ] as [string, (f: Fixture) => Promise<unknown>][])
      scenario(`it ends with ${what}`, async (f) => {
        start(f, requirements);
        await all(f, (await ensure(f)).askId);
        expect(await ensure(f)).toMatchObject({ ok: true });
        await end(f);
        expect((await ensure(f, push(2))).ok).toBe(false);
        expect((await inspects(f, push(2))).ok).toBe(false);
      });
    scenario("a newer push takes the place of an open request", async (f) => {
      start(f, requirements);
      const first = await ensure(f);
      const next = await ensure(f, push(2));
      expect(next.askId).not.toBe(first.askId);
      expect(f.requests().filter((state) => state === null)).toHaveLength(1);
    });
    scenario("it ends with the preview, and a new one asks", async (f) => {
      start(f, requirements);
      await all(f, (await ensure(f)).askId);
      expect(await ensure(f)).toMatchObject({ ok: true });
      expect(await f.as(push(2), "deploy.preview_remove", { cardId: "site", pr: 5 })).toMatchObject({
        ok: true,
      });
      expect((await ensure(f, push(3))).ok).toBe(false);
    });
  });

/** The owner shares the app with the repository as the guide says, for its previews and nothing else. */
const only = (f: Fixture, endsAt: number | null) => {
  f.grant("site", "shop", {
    id: "previews",
    targetKind: "card",
    ops: ["deploy.preview_ensure"],
    asks: null,
    endsAt,
  });
  f.changed();
};
const may = (f: Fixture, op: string) => {
  const need = { targetKind: "card", targetId: "site" as CardId, level: "control", op } as const;
  const call = { caller: "shop" as MemberId, passkey: false, requirements: [need] };
  return evaluateRule(loadGraph(f.sql), call, Date.now()).verdict === "run";
};
/** What the last deploy of the default branch stored for the app. */
const recipe = (f: Fixture, previews: object | null) =>
  saveRecipe(f.storage, "777", "acme/shop", {
    source: { commit: "a", sha256: "f".repeat(64) },
    inputs: {
      zone: "example.com",
      zones: ["example.com"],
      repo: { owner: "acme", name: "shop", slug: "shop" },
    },
    at: 1,
    apps: { site: { site: { output: "dist" }, ...(previews && { previews }) } },
    cards: { site: "site" },
  } as never);
const USUAL = { hostname: "site-pr-{pr}.example.com" };
describe("a read of a run of a pull request", () => {
  const read = (f: Fixture, who: object) => f.as(who, "jobs.list", { cardId: "site" });
  const main = { ...REPO, oidcRunId: "9" };
  scenario("asks nobody where the share needs two people", async (f) => {
    start(f);
    expect(await read(f, push(1))).toMatchObject({ ok: false, error: { code: "refused" } });
  });
  scenario("asks one person, for that pull request alone", async (f) => {
    start(f);
    f.sql.exec("DELETE FROM wires WHERE id='shops'");
    f.grant("garden", "shop", { id: "asks", asks: "owner" });
    f.changed();
    const asked = await read(f, push(1));
    expect(asked, JSON.stringify(asked)).toMatchObject({
      identityRequest: true,
      askId: expect.any(String),
    });
    const lines = (await f.view("owner", asked.askId!))!.decision!.lines.map(({ text }) => text);
    expect(lines).toContain("The code of pull request 5 gets the answer.");
    expect(lines).toContain("This counts for this pull request only.");
    // Another pull request and the main branch ask for themselves.
    const others = [await read(f, push(2, 6)), await read(f, main)];
    expect(new Set([asked, ...others].map(({ askId }) => askId)).size).toBe(3);
    await f.approve("owner", asked.askId);
    expect((await read(f, push(2, 6))).ok).toBe(false);
    expect((await read(f, main)).ok).toBe(false);
    expect(await read(f, push(1))).toMatchObject({ ok: true });
    expect((await read(f, push(1))).ok).toBe(false);
    expect(f.sql.exec("SELECT id FROM asks").toArray()).toEqual([]);
  });
});
describe("the address of a preview whose repository needs no approval", () => {
  const at = (pr: number, hostname: string) => ({ pr, hostname });
  const lines = async (f: Fixture, askId: string) =>
    (await f.view("owner", askId))!.decision!.lines.map(({ text }) => text).join("\n");
  scenario("asks nobody for the one of the stored recipe, and a person for any other", async (f) => {
    start(f);
    only(f, null);
    recipe(f, USUAL);
    expect(await ensure(f)).toMatchObject({ ok: true });
    const other = at(6, "login.example.com");
    const asked = await ensure(f, push(2, 6), other);
    expect(asked, JSON.stringify(asked)).toMatchObject({ ok: false, askId: expect.any(String) });
    const page = await lines(f, asked.askId!);
    expect(page).toContain('Previews of this app have the address "site-pr-{pr}.example.com".');
    expect(page).toContain("A yes covers each push until this pull request closes.");
    expect(page).not.toMatch(/Approve once|asks for itself/);
    await f.approve("owner", asked.askId);
    expect(await ensure(f, push(2, 6), other)).toMatchObject({ ok: true });
    // The next push of it has that address already, and another pull request does not.
    expect(await ensure(f, push(3, 6), other)).toMatchObject({ ok: true });
    expect(await ensure(f, push(4, 7), at(7, "login7.example.com"))).toMatchObject({ ok: false });
    expect(await ensure(f, push(5, 7), at(7, "site-pr-7.example.com"))).toMatchObject({ ok: true });
  });
  scenario("asks when the default branch has no previews yet, for each pull request", async (f) => {
    start(f);
    only(f, null);
    recipe(f, null);
    const asked = await ensure(f);
    expect(await lines(f, asked.askId!)).toContain(
      "The recipe on the default branch has no previews of this app.",
    );
    await f.approve("owner", asked.askId);
    expect(await ensure(f)).toMatchObject({ ok: true });
    const six = at(6, "site-pr-6.example.com");
    expect(await ensure(f, push(2, 6), six)).toMatchObject({ ok: false });
    recipe(f, USUAL);
    expect(await ensure(f, push(3, 6), six)).toMatchObject({ ok: true });
  });
  scenario("asks for each pull request while no recipe is stored, and remembers nothing", async (f) => {
    start(f);
    only(f, null);
    const asked = await ensure(f);
    expect(await lines(f, asked.askId!)).toContain(
      "kitshn has no recipe of this app from its default branch.",
    );
    // A no keeps nothing.
    await f.op("owner", "ask.answer", { askId: asked.askId, answer: "deny" });
    const again = await ensure(f, push(2));
    await f.approve("owner", again.askId);
    expect(await ensure(f, push(2))).toMatchObject({ ok: true });
    expect(await ensure(f, push(3))).toMatchObject({ ok: true });
    const six = at(6, "site-pr-6.example.com");
    expect(await ensure(f, push(4, 6), six)).toMatchObject({ ok: false });
    // The yes ends with the pull request.
    expect(await f.as(push(5), "deploy.preview_remove", { cardId: "site", pr: 5 })).toMatchObject({
      ok: true,
    });
    expect(await ensure(f, push(6))).toMatchObject({ ok: false });
    // What a deploy of the default branch says counts from then on.
    recipe(f, { hostname: "p{pr}.example.com" });
    expect(await ensure(f, push(7, 9), at(9, "site-pr-9.example.com"))).toMatchObject({ ok: false });
    expect(await ensure(f, push(8, 9), at(9, "p9.example.com"))).toMatchObject({ ok: true });
  });
  scenario("asks nobody for the address that kitshn makes up, also without a recipe", async (f) => {
    start(f);
    only(f, null);
    const site = getCard(f.sql, "site")!;
    const { config } = site.capabilities["workload"]!;
    const key = (appKey: string) => {
      const workload = { ...site.capabilities["workload"]!, config: { ...config, appKey } };
      putCard(f.sql, { ...site, capabilities: { ...site.capabilities, workload } } as never);
      f.changed();
    };
    key("site");
    for (const [pr, name, ok] of [
      [5, "shop-site-pr-5", true],
      [6, "shop-pr-6", false],
      [7, "shop-site-pr-8", false],
      [8, "shop-site", false],
    ] as const)
      expect((await ensure(f, push(pr, pr), at(pr, `${name}.example.com`))).ok, name).toBe(ok);
    // The app `app` has the name of its repository alone. A recipe with an address of its own changes nothing.
    key("app");
    expect(await ensure(f, push(9, 9), at(9, "shop-pr-9.example.com"))).toMatchObject({ ok: true });
    recipe(f, USUAL);
    expect(await ensure(f, push(10, 10), at(10, "shop-pr-10.example.org"))).toMatchObject({ ok: false });
  });
  for (const on of [true, false])
    scenario(
      `asks whoever is closest to the app and may use the domain, with combined approvals ${on ? "on" : "off"}`,
      async (f) => {
        start(f);
        only(f, null);
        f.flags.enabled = on;
        const once = { duration: "once", targetScope: "card", opScope: "op" };
        const says = async (who: string, askId: string | undefined) =>
          (await f.op(who, "ask.answer", { askId, answer: "approve", ...once })).ok;
        // jo fully holds the Room of the app, and nothing of the domain.
        const first = await ensure(f);
        expect(await says("jo", first.askId)).toBe(false);
        expect(await says("owner", first.askId)).toBe(true);
        expect(await ensure(f)).toMatchObject({ ok: true });
        // With the domain, jo decides, also about an address that no preview had yet.
        f.grant("zone-example_com", "jo", { id: "jo-zone", targetKind: "card", level: "use" });
        f.changed();
        const other = at(6, "beta.example.com");
        const second = await ensure(f, push(2, 6), other);
        expect(second, JSON.stringify(second)).toMatchObject({ ok: false, askId: expect.any(String) });
        expect(await says("jo", second.askId)).toBe(true);
        expect(await ensure(f, push(2, 6), other)).toMatchObject({ ok: true });
        // An answer that comes after the right is gone counts no more.
        const last = at(7, "gamma.example.com");
        const third = await ensure(f, push(3, 7), last);
        f.sql.exec("DELETE FROM wires WHERE id='jo-zone'");
        f.changed();
        await says("jo", third.askId);
        expect(await ensure(f, push(3, 7), last)).toMatchObject({ ok: false });
      },
    );
  scenario("asks nobody for an address that the preview cannot have", async (f) => {
    start(f);
    only(f, null);
    recipe(f, USUAL);
    expect(await ensure(f)).toMatchObject({ ok: true });
    // Another preview has this one.
    const taken = at(6, "site-pr-5.example.com");
    const refused = await ensure(f, push(2, 6), taken);
    expect(refused.error?.code, JSON.stringify(refused)).toBe("refused");
    expect(refused.askId).toBeUndefined();
    // A repository that asks for each preview still asks the same people, who read the address.
    f.sql.exec("DELETE FROM wires WHERE who='shop'");
    f.grant("site", "shop", { id: "asks", targetKind: "card", asks: "owner" });
    f.changed();
    const asked = await ensure(f, push(3, 6), taken);
    expect(asked, JSON.stringify(asked)).toMatchObject({ ok: false, askId: expect.any(String) });
    expect(await lines(f, asked.askId!)).toContain("site-pr-5.example.com");
  });
  scenario("takes no other address in a later step either", async (f) => {
    start(f);
    only(f, null);
    recipe(f, USUAL);
    expect(await ensure(f)).toMatchObject({ ok: true });
    const file = { path: "index.html", contentType: "text/html", sha256: "a".repeat(64) };
    const to = (address: string) => ({
      cardId: "site-pr-5",
      manifest: { key: "site", move: false, hostnames: [address], files: [file] },
    });
    const other = await f.as(push(1), "release.deploy", to("login.example.com"));
    expect(other.error?.message).toContain("has the address site-pr-5.example.com, not login.example.com.");
    expect(await f.as(push(1), "release.deploy", to("site-pr-5.example.com"))).toMatchObject({ ok: true });
    // Also a repository that controls all of the app.
    f.grant("site", "shop", { id: "all", targetKind: "card", asks: null });
    f.changed();
    const { config } = getCard(f.sql, "site-pr-5" as CardId)!.capabilities.workload!;
    const set = (hostnames: string[]) =>
      f.as(push(2), "card.set_capability", {
        cardId: "site-pr-5",
        capability: "workload",
        config: { ...config, hostnames },
      });
    expect((await set(["login.example.com"])).error?.message, "set").toContain("not login.example.com");
  });

  scenario("nor when a Compose app or a Worker starts", async (f) => {
    start(f);
    const starts = {
      app: [
        "deploy.start",
        {
          key: f.thumbprint,
          bundle: { file: "compose.yaml", port: null, digest: "a", envNames: [], secretKeys: [] },
        },
      ],
      api: ["cf-app.deploy", { module: "export default {}" }],
    } as const;
    for (const [app, [op, input]] of Object.entries(starts)) {
      f.grant(app, "shop", { id: "ensures-" + app, targetKind: "card", ops: ["deploy.preview_ensure"] });
      usualPreviews(f.sql, { [app]: app });
      f.changed();
      const own = `${app}-pr-5.example.com`;
      expect(await ensure(f, push(1), { cardId: app, hostname: own }), app).toMatchObject({ ok: true });
      const send = async (...hostnames: string[]) =>
        (await f.as(push(1), op, { cardId: app + "-pr-5", ...input, hostnames })).error?.message ?? "";
      const other = await send("login.example.com");
      expect(other, op).toContain(`has the address ${own}, not login.example.com.`);
      expect(await send(own, "login.example.com"), op).toContain("not login.example.com.");
      // What it says about its own address, if anything, is something else.
      expect(await send(own), op).not.toContain("has the address");
    }
  });

  scenario("takes no answer that lasts, with combined approvals off", async (f) => {
    start(f);
    only(f, null);
    recipe(f, USUAL);
    f.flags.enabled = false;
    const other = at(5, "login.example.com");
    const { askId } = await ensure(f, push(1), other);
    const answer = { askId, answer: "approve", duration: "forever", targetScope: "card", opScope: "op" };
    expect((await f.op("owner", "ask.answer", answer)).error?.message).toBe(
      "This request needs a one-time approval.",
    );
    expect(await f.op("owner", "ask.answer", { ...answer, duration: "once" })).toMatchObject({ ok: true });
    expect(await ensure(f, push(1), other)).toMatchObject({ ok: true });
  });
  scenario("asks one owner also with combined approvals off", async (f) => {
    start(f);
    only(f, null);
    f.flags.enabled = false;
    const asked = await ensure(f);
    expect(asked, JSON.stringify(asked)).toMatchObject({ ok: false, askId: expect.any(String) });
    const answer = {
      askId: asked.askId,
      answer: "approve",
      duration: "once",
      targetScope: "card",
      opScope: "op",
    };
    expect(await f.op("owner", "ask.answer", answer)).toMatchObject({ ok: true });
    expect(await ensure(f)).toMatchObject({ ok: true });
    expect(await ensure(f, push(3, 6), at(6, "site-pr-6.example.com"))).toMatchObject({ ok: false });
  });
});
describe("other terms, by a share for this one operation", () => {
  for (const [what, ends] of [
    ["for a while", true],
    ["for good", false],
  ] as const)
    scenario(`all pull requests, ${what}`, async (f) => {
      start(f);
      only(f, ends ? Date.now() + 24 * HOUR : null);
      recipe(f, USUAL);
      expect(await ensure(f)).toMatchObject({ ok: true });
      expect(await ensure(f, push(2))).toMatchObject({ ok: true });
      const six = { pr: 6, hostname: "site-pr-6.example.com" };
      expect(await ensure(f, push(3, 6), six)).toMatchObject({ ok: true });
      expect((await inspects(f, push(2))).ok).toBe(true);
      expect(f.requests()).toEqual([]);
      expect(["release.deploy", "secrets.read.KEY", "wire.set"].filter((op) => may(f, op))).toEqual([]);
      f.advance(25 * HOUR);
      expect((await ensure(f, push(4))).ok).toBe(!ends);
    });
  scenario("the third request of a week offers it, and it gives nothing but previews", async (f) => {
    start(f, [approval("jo")]);
    const offer = async (request: string | undefined) =>
      (
        await f.identity<{ offer: null | { scope: { ops: string[]; targetId: string } } }>("jo", "offer", {
          installation: "home",
          viewer: "jo",
          request,
        })
      ).offer;
    for (const pr of [5, 6]) {
      const at = { pr, hostname: `site-pr-${pr}.example.com` };
      const { askId } = await ensure(f, push(pr, pr), at);
      expect(await offer(askId)).toBeNull();
      await f.approve("jo", askId);
      expect(await ensure(f, push(pr, pr), at)).toMatchObject({ ok: true });
    }
    const { askId } = await ensure(f, push(7, 7), { pr: 7, hostname: "site-pr-7.example.com" });
    expect((await offer(askId))?.scope).toMatchObject({
      who: "shop",
      targetKind: "card",
      targetId: "site",
      ops: ["deploy.preview_ensure"],
    });
  });
});

scenario("a read that asks nobody after the start leaves the yes to an older one", async (f) => {
  f.unshare();
  f.grant("garden", "bot", { id: "asks", asks: "owner" });
  const turn = (on: boolean) => {
    putMeta(f.sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state: on ? "on" : "off" }));
    f.flags.enabled = on;
    f.changed();
  };
  const job = (jobId: string) => f.op("bot", "jobs.get", { cardId: "site", jobId });
  turn(false);
  const { askId } = await job("a");
  const yes = { askId, answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
  expect(await f.op("owner", "ask.answer", yes)).toMatchObject({ ok: true });
  f.advance(1000);
  turn(true);
  expect(await job("b")).toMatchObject({ ok: false, error: { code: "refused" } });
  // It runs on its yes, and only then finds out that there is no such Job.
  expect(await job("a")).toMatchObject({ error: { code: "not-found" } });
});

scenario(
  "a preview gets the shares of its recipe from a yes for good, and its page says so before",
  async (f) => {
    start(f);
    const open = {
      id: "open",
      targetKind: "card",
      targetId: "site",
      who: "everyone",
      level: "view",
    } as const;
    putWire(f.sql, { ...open, ops: null, needsPasskey: false, asks: null, endsAt: null } as never);
    f.changed();
    const send = (run = 1) =>
      ensure(f, push(run), {
        suggest: { room: "Garden", wires: [{ who: { kind: "everyone" }, level: "view" }] },
      } as never);
    const shared = () =>
      f.sql.exec("SELECT 1 FROM wires WHERE target_id='site-pr-5' AND who='everyone'").toArray().length;
    const says = async (askId: string) => (await f.view("owner", askId))!.effects.join("\n");
    const first = await send();
    expect(await says(first.askId!)).toContain("may open the preview");
    expect(await says(first.askId!)).toContain("Approve once: only this push, and no share comes from it.");
    await f.approveOnce("jo", first.askId!);
    // Nobody can give it any more, so whoever answers next reads nothing of it.
    expect(await says(first.askId!)).not.toContain("may open the preview");
    await f.approve("owner", first.askId);
    expect(await send()).toMatchObject({
      ok: true,
      data: { skipped: ["the shares: an approver approved this once"] },
    });
    expect(shared()).toBe(0);
    const view = (await f.view("owner", first.askId!))!;
    expect(saidOnce(view, true)).toBe(
      "jo approved this once. So it was for one push, and no share came from it. The next one asks again.",
    );
    // The next push asks again. Once more leaves them out again, and a yes for good gives what its page says.
    const second = await send(2);
    await f.approveOnce("jo", second.askId!);
    await f.approve("owner", second.askId);
    expect(await send(2)).toMatchObject({ ok: true });
    expect(shared()).toBe(0);
    const third = await send(3);
    expect(await says(third.askId!)).toContain("may open the preview");
    for (const who of ["jo", "owner"]) await f.approve(who, third.askId);
    expect(await send(3)).toMatchObject({ ok: true, data: { skipped: [] } });
    expect(shared()).toBe(1);
    // Somebody takes it away, and a later push does not bring it back.
    f.sql.exec("DELETE FROM wires WHERE target_id='site-pr-5' AND who='everyone'");
    f.changed();
    expect(await send(4)).toMatchObject({ ok: true });
    expect(shared()).toBe(0);
  },
);

scenario("a yes for good gives every share that its page names, whatever was approved before", async (f) => {
  start(f);
  const open = { id: "open", targetKind: "card", targetId: "site", who: "everyone", level: "view" } as const;
  putWire(f.sql, { ...open, ops: null, needsPasskey: false, asks: null, endsAt: null } as never);
  f.changed();
  const everyone = { who: { kind: "everyone" }, level: "view" };
  const kim = { who: { kind: "member", name: "kim" }, level: "view" };
  let run = 0;
  const send = async (wires: object[], how: "once" | "good", hostname = "site-pr-5.example.com") => {
    const [who, input] = [push(++run), { hostname, suggest: { room: "Garden", wires } }];
    const { askId } = await ensure(f, who, input);
    if (askId === undefined) return "asks nobody";
    await (how === "once" ? f.approveOnce("jo", askId) : f.approve("jo", askId));
    await f.approve("owner", askId);
    expect(await ensure(f, who, input)).toMatchObject({ ok: true });
    return f.sql
      .exec("SELECT who FROM wires WHERE target_id='site-pr-5' AND id NOT LIKE 'w:%' ORDER BY who")
      .toArray()
      .map((each) => each["who"]);
  };
  // The recipe names its shares only after the first push.
  expect(await send([], "once")).toEqual([]);
  expect(await send([everyone], "once")).toEqual([]);
  expect(await send([], "once")).toEqual([]);
  expect(await send([everyone], "good")).toEqual(["everyone"]);
  // Nobody read this one.
  expect(await send([everyone, kim], "good")).toBe("asks nobody");
  // Another address asks again, and what is there does not come twice.
  expect(await send([everyone, kim], "once", "two.example.com")).toEqual(["everyone"]);
  expect(await send([everyone, kim], "good", "two.example.com")).toEqual(["everyone", "kim"]);
});

scenario("a page about only the address says that once gives no share", async (f) => {
  f.unshare();
  f.grant("garden", "shop", { id: "free" });
  f.grant("zone-example_com", "shop", { id: "zone", targetKind: "card", level: "use" });
  f.changed();
  const input = {
    suggest: { room: "Garden", wires: [{ who: { kind: "member", name: "kim" }, level: "view" }] },
  };
  const { askId } = await ensure(f, push(1), input);
  expect((await f.view("owner", askId!))!.effects).toContain("Approve once: no share comes from it.");
  await f.approveOnce("owner", askId!);
  expect(await ensure(f, push(1), input)).toMatchObject({ ok: true });
  const view = (await f.view("owner", askId!))!;
  expect(saidOnce(view, true)).toBe("an owner approved this once, and no share comes from it.");
  // Unlike the yes to a push, this one stays: the preview has its address now.
  expect(await ensure(f, push(2), input)).toMatchObject({ ok: true });
});
