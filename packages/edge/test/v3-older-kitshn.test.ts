// People go on after an update. Each database here is one that an older kitshn left, made by its own code, so it holds
// what that version wrote and lacks what it did not know. Whoever made an app deploys it again, shares it, and so on.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureCopy, openCopy } from "../src/v3/kernel/copy.ts";
import { testClock } from "./clock.ts";
import { copyOf, ORIGIN, RECOVERY_KEY } from "./copy.ts";
import { inDb, testEnv } from "./kernel.ts";
import worker, { testDatabase, TEST_IDENTITY_HEADER, TEST_OBJECT_HEADER } from "./v3-kernel-worker.ts";

const databases = import.meta.glob<string>("./databases/used/*.sql", {
  query: "?raw",
  import: "default",
  eager: true,
});

const ana = { verifier: "person", externalId: "ana@example.com", passkeyApp: true };
const bob = { verifier: "person", externalId: "bob@example.com", passkeyApp: false };
const repo = (name: string, oidcRepoId: string) => ({
  verifier: "repo",
  externalId: `acme/${name}`,
  passkeyApp: false,
  oidcRepoId,
  oidcOwner: "acme",
  oidcRunId: "9001",
  oidcRunAttempt: "1",
  oidcEvent: "push",
  oidcRef: "refs/heads/main",
});
const pullRequest = { oidcEvent: "pull_request", oidcPr: 7, oidcHeadRef: "topic", preview: true };

/** Each app of the databases, by the name of its card: who deploys it, and what they send. */
const apps: Record<string, { id?: string; claim?: object; key?: string; driver: string; host: string }> = {
  // From kitshn 2. Such a card does not say which repository it belongs to.
  shop: { id: "777", driver: "compose", host: "shop.example.com" },
  api: { id: "778", driver: "cf-worker", host: "api.example.com" },
  // From kitshn 3.
  web: { id: "779", driver: "cf-worker", host: "web.example.com" },
  // From a computer, since 3.0.
  desk: { claim: { repo: "acme/desk" }, driver: "cf-worker", host: "desk.example.com" },
  "desk late": { claim: { repo: "acme/desk" }, key: "late", driver: "cf-worker", host: "late.example.com" },
  "folder notes": {
    claim: { folder: "0123456789abcdef".repeat(4), name: "notes" },
    driver: "cf-worker",
    host: "notes.example.com",
  },
};

let object = "";
async function op(who: { readonly passkeyApp: boolean }, name: string, input: object) {
  const request = new Request(`https://kit.example.com/op/${who.passkeyApp ? "passkey/" : ""}${name}`, {
    method: "POST",
    headers: { [TEST_OBJECT_HEADER]: object, [TEST_IDENTITY_HEADER]: JSON.stringify(who) },
    body: JSON.stringify(input),
  });
  return (await worker.fetch(request, testEnv)).json();
}
/** The ID of each card, by its name. */
const cards = () =>
  inDb(object, (sql) =>
    Object.fromEntries(
      sql
        .exec<{ name: string; id: string }>("SELECT name, id FROM cards")
        .toArray()
        .map(({ name, id }) => [name, id]),
    ),
  );

afterEach(() => {
  testDatabase.text = "";
  vi.restoreAllMocks();
});

describe.each(Object.entries(databases))("after an update of %s", (_, text) => {
  beforeEach(() => {
    object = crypto.randomUUID();
    testDatabase.text = text;
    // An hour after its last change, so what had an end then still has it.
    const times = [...text.matchAll(/^INSERT INTO "changes" .*? VALUES \(\d+,(\d+),/gm)].map(([, at]) =>
      Number(at),
    );
    testClock(() => Math.max(...times) + 60 * 60_000);
  });

  it("deploys each app again to its own card, from its repository or from the computer", async () => {
    const before = await cards();
    let apart = 0;
    for (const [name, { id, claim, key = "app", driver, host }] of Object.entries(apps)) {
      const cardId = before[name];
      if (cardId === undefined) continue;
      apart += 1;
      const who = id === undefined ? ana : repo(name, id);
      const call = { key, driver, hostnames: [host], ...(claim && { claim }) };
      const own = { ok: true, data: { cardId, created: false } };
      // A pull request can come before the next deploy of the main branch.
      const pr = { ...who, ...pullRequest };
      if (id !== undefined)
        expect(await op(pr, "deploy.ensure_card", { ...call, hostnames: [] }), name).toMatchObject(own);
      for (const _ of ["the first", "the next"])
        expect(await op(who, "deploy.ensure_card", call), name).toMatchObject(own);
      if (id !== undefined) {
        const preview = { cardId, pr: 7, hostname: `${name}-pr-7.example.com` };
        expect(await op(pr, "deploy.preview_ensure", preview), name).toMatchObject({ ok: true });
      }
    }
    expect(apart).toBe(text.includes("folder notes") ? 6 : 3);
  });

  it("gives an app that comes again after a deletion another card", async () => {
    const { shop } = await cards();
    expect(await op(ana, "card.delete", { cardId: shop })).toMatchObject({ ok: true });
    const call = { key: "app", driver: "cf-worker", hostnames: ["shop.example.com"] };
    // For its repository it is a new app now, so somebody is asked.
    expect(await op(repo("shop", "777"), "deploy.ensure_card", call)).toMatchObject({
      ok: false,
      askId: expect.any(String),
    });
    const made = await op(ana, "deploy.ensure_card", { ...call, claim: { repo: "acme/shop" } });
    expect(made).toMatchObject({ ok: true, data: { created: true } });
    expect(made).not.toMatchObject({ data: { cardId: shop } });
  });

  it("shares what was there, and Undo brings back what somebody deleted before", async () => {
    const { web, blog } = await cards();
    for (const targetId of [web, blog]) {
      const who = [{ create: { verifier: "person", externalId: "new@example.com" } }];
      const how = { level: "view", ops: null, needsPasskey: false, asks: null, endsAt: null };
      const share = { targetKind: "card", targetId, who, ...how };
      expect(await op(ana, "wire.share", share)).toMatchObject({ ok: true });
    }
    const changeId = await inDb(object, (sql) =>
      String(
        sql.exec<{ id: number }>("SELECT id FROM changes WHERE summary GLOB 'card.delete Gone*'").one().id,
      ),
    );
    expect(await op(ana, "change.undo", { changeId })).toMatchObject({ ok: true });
    expect(await cards()).toHaveProperty("Gone");
  });

  it("asks again for what waited, and keeps the keys, also in a copy", async () => {
    const { blog, "web keys": vault } = await cards();
    expect(await op(bob, "card.set_tags", { cardId: blog, tags: ["archived"] })).toMatchObject({
      ok: false,
      askId: expect.any(String),
    });
    expect(await op(ana, "secrets.list", { cardId: vault })).toMatchObject({
      ok: true,
      data: { keys: [{ key: "API_KEY", secret: true }] },
    });
    const bytes = await inDb(object, (sql) => copyOf(sql));
    await expect(openCopy(bytes, RECOVERY_KEY)).resolves.toBeTruthy();
    // Nothing that an older version left is unknown to a copy.
    expect(await inDb(object, (sql) => captureCopy(sql, ORIGIN).unknown)).toEqual([]);
  });
});
