// Whoever removes an app and its card asks first whether the card may go (`state.readiness`). The answer comes from the
// deletion itself, so it names every reason for which the deletion refuses.
import { type CardId, screenTiles, zoneCardId } from "@kitshn/core";
import { describe, expect, vi } from "vitest";
import { IDENTITY_SWITCH_KEY } from "../src/v3/db/identity-migration.ts";
import { getCard, putCard, putMeta } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { syncZoneCards } from "../src/v3/kernel/zones.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { type Fixture, scenario } from "./two-approvals.ts";

const input = { cardId: "app" };
const other = (f: Fixture) =>
  [...loadGraph(f.sql).cards.values()].find((each) => each.id !== "app" && screenTiles(each) !== null)!.id;
const start = (f: Fixture, cardId: string, on: boolean) =>
  f.op("owner", "card.set_capability", { cardId, capability: "screen", config: { start: on } });

interface Reason {
  readonly says: RegExp;
  readonly make: (f: Fixture) => unknown;
  readonly cardId?: string;
  /** Who meets it. An owner may do more than others. */
  readonly who?: string;
}
/** Every reason for which `card.delete` refuses somebody who may delete the card. */
const REASONS: Record<string, Reason> = {
  "it holds values": {
    says: /holds values/,
    make: (f) =>
      f.sql.exec(
        `INSERT INTO "values" (card_id, key, value, encrypted, set_at) VALUES ('app', 'KEY', 'x', 0, 1)`,
      ),
  },
  "another card uses it": {
    says: /is linked from user \(uses\)/,
    make: (f) =>
      putCard(
        f.sql,
        card("user", {
          roomId: "garden",
          links: [{ relation: "uses", toCardId: "app" as CardId, config: {} }],
        }),
      ),
  },
  "cards run on it": { says: /runs cards/, make: () => {}, cardId: "box" },
  "a move of its Site is not finished": {
    says: /its app from before is still on box\. Wait until box is connected and deploy the app again, which removes the one from before\. If box never comes back, an owner can remove that machine from kitshn\.$/,
    make: (f) =>
      f.sql.exec(
        `INSERT INTO site_releases (revision, card_id, caller, request_id, manifest, state, plan)
          VALUES ('r', 'app', 'owner', 'q', '{}', 'cleanup', '{"retire":{"kind":"compose","placeId":"box"}}')`,
      ),
  },
  "a move of its Site is not finished, and somebody asks who does not see the old machine": {
    says: /its app from before is still on its old machine\. Wait until its old machine is connected/,
    who: "jo",
    make: (f) =>
      f.sql.exec(
        `INSERT INTO site_releases (revision, card_id, caller, request_id, manifest, state, plan)
          VALUES ('r', 'app', 'owner', 'q', '{}', 'cleanup', '{"retire":{"kind":"compose","placeId":"box"}}')`,
      ),
  },
  "its Worker from before is still there": {
    says: /the app from before is still there\. Deploy it again, which removes that one\.$/,
    make: (f) =>
      f.sql.exec(
        `INSERT INTO site_releases (revision, card_id, caller, request_id, manifest, state, plan)
          VALUES ('r', 'app', 'owner', 'q', '{}', 'cleanup', '{"retire":{"kind":"cf-worker","script":"x"}}')`,
      ),
  },
  "it keeps the settings of its repository, and somebody else than an owner asks": {
    says: /keeps the settings of its GitHub repository/,
    who: "jo",
    make: (f) => {
      const repo = { repoId: "777", repo: "acme/shop", trustedActors: ["somebody"] };
      const held = getCard(f.sql, "app")!;
      putCard(f.sql, {
        ...held,
        capabilities: { ...held.capabilities, repo: { version: 1, config: repo, grantedBy: null } },
      });
    },
  },
  "it is the Screen of devices that chose none": {
    says: /Let them show another one first/,
    make: async (f) => {
      expect(await start(f, "app", true)).toMatchObject({ ok: true });
      expect(await start(f, other(f), false)).toMatchObject({ ok: true });
    },
  },
  "it is the only Screen": {
    says: /This is the only Screen/,
    make: async (f) => {
      expect(await start(f, "app", true)).toMatchObject({ ok: true });
      expect(await f.op("owner", "card.delete", { cardId: other(f) })).toMatchObject({ ok: true });
    },
  },
  "it is a domain of kitshn": {
    says: /zone card of example\.com stays/,
    make: (f) => {
      vi.spyOn(f.kernel() as unknown as { zones(): string[] }, "zones").mockReturnValue(["example.com"]);
      syncZoneCards(f.sql, ["example.com"]);
    },
    cardId: zoneCardId("example.com")!,
  },
};

const look = (f: Fixture, who: string, cardId: string) =>
  f.op(who, "state.readiness", { _passive: true, call: { op: "card.delete", input: { cardId } } });
/** All of the map, its History and its requests. */
const all = (f: Fixture) =>
  [
    ...[
      "cards",
      "card_capabilities",
      "card_links",
      "changes",
      "wires",
      "members",
      "asks",
      "request_parents",
    ].map((table) => `${table} ORDER BY 1, 2`),
    "meta WHERE key='graph_revision'",
  ].map((from) => f.sql.exec(`SELECT * FROM ${from}`).toArray());

for (const on of [false, true])
  describe(`with combined approvals ${on ? "on" : "off"}`, () => {
    const setUp = (f: Fixture) => {
      f.unshare();
      f.grant("garden", "kim", { asks: "owner" });
      f.grant("garden", "jo");
      putMeta(
        f.sql,
        IDENTITY_SWITCH_KEY,
        JSON.stringify(on ? { state: "on", since: Date.now() + 1 } : { state: "off" }),
      );
      f.flags.enabled = on;
      f.changed();
    };
    for (const [name, { says, make, cardId = "app", who = "owner" }] of Object.entries(REASONS))
      scenario(`the look says it when ${name}`, async (f) => {
        setUp(f);
        await make(f);
        f.changed();
        const before = all(f);
        const said = await look(f, who, cardId);
        expect(said).toMatchObject({
          data: { decision: "refused", reason: "card-stays", message: expect.stringMatching(says) },
        });
        // Nobody asks an owner for a deletion that cannot work.
        if (cardId === "app")
          expect(await look(f, "kim", cardId)).toMatchObject({ data: { reason: "card-stays" } });
        expect(all(f)).toEqual(before);
        const gone = await f.op(who, "card.delete", { cardId });
        expect(gone.error?.message).toBe(said.data.message);
        expect(getCard(f.sql, cardId)).not.toBeNull();
      });

    scenario("the look lets a card go that nothing keeps, and changes nothing", async (f) => {
      setUp(f);
      const before = all(f);
      expect(await look(f, "owner", "app")).toMatchObject({ data: { decision: "ready" } });
      expect(await look(f, "kim", "app")).toMatchObject({ data: { decision: "approval" } });
      expect(all(f)).toEqual(before);
      expect(await f.op("owner", "card.delete", input)).toMatchObject({ ok: true });
    });
  });

describe("a reason that nobody wrote down", () => {
  scenario("keeps the card in the look too", async (f) => {
    f.unshare();
    f.sql.exec(
      "CREATE TRIGGER keeps BEFORE DELETE ON cards WHEN old.id='app' BEGIN SELECT RAISE(ABORT, 'no'); END",
    );
    f.changed();
    expect(await look(f, "owner", "app")).toMatchObject({ data: { reason: "card-stays" } });
    expect((await f.op("owner", "card.delete", input)).ok).toBe(false);
  });
});
