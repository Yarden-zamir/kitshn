// Where one owner takes the place of the people whom the shares name, for a share and for a new app alike: nobody of them
// can give all of it, alone or together, and one of the shares asks one person for all of it. Without that share, kitshn
// refuses, because the caller could not ask any single person before.
import { describe, expect } from "vitest";
import { putMember, putWire } from "../src/v3/db/store.ts";
import { type Answer, type Fixture, approval, scenario } from "./two-approvals.ts";

const top = {
  targetKind: "room",
  targetId: "kitshn",
  level: "control",
  ops: null,
  asks: null,
  needsPasskey: false,
  endsAt: null,
};
/** bot may ask jo and kim together in Garden, and with `one` also Ann, who holds nothing. `whole`: jo and kim hold all of it. */
const setUp = (f: Fixture, held: object, { one, whole }: { one: boolean; whole: boolean }) => {
  f.unshare();
  f.sql.exec("DELETE FROM wires WHERE id='jo'");
  for (const [id, name] of [
    ["maxine", "Maxine"],
    ["ann", "Ann"],
  ])
    putMember(f.sql, {
      id,
      kind: "leaf",
      verifier: "person",
      externalId: `${id}@example.com`,
      body: { name },
    } as never);
  putWire(f.sql, { ...top, id: "aa-first", who: "maxine" } as never);
  for (const who of ["jo", "kim"]) {
    f.grant("garden", who, { id: who, ...(whole ? {} : held) });
    if (whole) f.grant("zone-example_com", who, { id: `${who}-zone`, targetKind: "card" });
  }
  f.shareAll([
    { id: "both", targetKind: "room", targetId: "garden", requirements: [approval("jo"), approval("kim")] },
  ]);
  if (one) f.grant("garden", "bot", { id: "alone", asks: "ann" });
  f.changed();
};
const asked = async (f: Fixture, { askId }: Answer) => {
  const all: string[] = [];
  for (const who of ["maxine", "owner", "ann", "jo", "kim"])
    if ((await f.view(who, askId!))?.rows.some(({ actions }) => actions.includes("approve"))) all.push(who);
  return all;
};
const CALLS = {
  share: {
    // They may share, and do not hold what this share gives.
    held: { ops: ["wire.*"] },
    call: (f: Fixture) =>
      f.op("bot", "wire.share", {
        targetKind: "card",
        targetId: "app",
        level: "control",
        ops: null,
        asks: null,
        needsPasskey: false,
        endsAt: null,
        who: [{ memberId: "shop" }],
      }),
  },
  "new app": {
    // They can give the Room together, and not the address.
    held: {},
    call: (f: Fixture) =>
      f.op("bot", "deploy.ensure_card", {
        cardId: "web",
        key: "app",
        driver: "site",
        hostnames: ["web.example.com"],
        suggest: { room: "Garden" },
      }),
  },
};

describe.each(Object.entries(CALLS))(
  "a %s that nobody of the shares can give whole",
  (_what, { held, call }) => {
    scenario("only a share that asks several: refused, and nobody is asked", async (f) => {
      setUp(f, held, { one: false, whole: false });
      const answer = await call(f);
      expect(answer).toMatchObject({ ok: false, error: { code: "refused" } });
      expect(answer.askId).toBeUndefined();
      expect(f.requests()).toEqual([]);
    });
    scenario("with a share that asks one person for all of it: one owner", async (f) => {
      setUp(f, held, { one: true, whole: false });
      const answer = await call(f);
      expect(answer, JSON.stringify(answer)).toMatchObject({ ok: false, identityRequest: true });
      expect(await asked(f, answer)).toEqual(["maxine"]);
    });
    scenario("once the people of the shares can give all of it: they are asked, and no owner", async (f) => {
      setUp(f, held, { one: true, whole: true });
      const answer = await call(f);
      expect(answer, JSON.stringify(answer)).toMatchObject({ ok: false, identityRequest: true });
      expect(await asked(f, answer)).toEqual(["jo", "kim"]);
    });
  },
);
