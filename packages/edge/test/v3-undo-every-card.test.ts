// The Undo of a deleted card, for everything on it that has a rule of its own and for everybody who can press it. Two of
// these rules worked alone and not together, so each combination has a test.
import { type JsonObject } from "@kitshn/core";
import { expect } from "vitest";
import { getCard, getMember, getWire, putMember, putWire, type Wire } from "../src/v3/db/store.ts";
import {
  type Answer,
  approval,
  type Fixture,
  kimVerifies,
  scenario,
  approvesAsPage,
} from "./two-approvals.ts";

const cardId = "site";
const ring = { title: "Ring", level: "control", kind: "http", url: "https://bell.example.org/" };
const full = {
  targetKind: "room",
  targetId: "garden",
  level: "control",
  ops: null,
  asks: null,
  endsAt: null,
};
const gives = (f: Fixture, who: string, more: object = {}) =>
  putWire(f.sql, { ...full, needsPasskey: false, id: `${who}s`, who, ...more } as Wire);

/** What the card has. `by`: whose right it uses. */
const THINGS: Record<string, { alone?: true; op?: string; input?: object; by?: (config: any) => unknown }> = {
  "nothing that works": {},
  "an Action": { op: "actions.configure", input: { actions: { ring } }, by: ({ ring }) => ring.grantedBy },
  "an Action with a schedule": {
    alone: true,
    op: "actions.configure",
    input: { actions: { ring: { ...ring, schedule: "0 3 * * *" } } },
    by: ({ ring }) => ring.grantedBy,
  },
  "an Action with a webhook": {
    alone: true,
    op: "actions.configure",
    input: { actions: { ring: { ...ring, trigger: "webhook" } } },
    by: ({ ring }) => ring.grantedBy,
  },
  "a hook": {
    alone: true,
    op: "site.configure",
    input: { active: { hooks: { x: { target: { kind: "card", cardId: "api", path: "/hook" } } } } },
    by: ({ hooks }) => hooks.x.grantedBy,
  },
  "a button": {
    alone: true,
    op: "site.configure",
    input: { active: { ops: { x: { cardId: "app", op: "action.restart", fixedInput: { detach: true } } } } },
    by: ({ ops }) => ops.x.grantedBy,
  },
};
/** Who deletes and undoes. `yes`: who has to say yes to what they do in the garden. */
const PEOPLE: Record<string, { who: string; yes: readonly string[]; share: (f: Fixture) => unknown }> = {
  "an owner": { who: "owner", yes: [], share: () => {} },
  // Their passkey is fresh. Only what runs with nobody there asks for it once more.
  "control with a passkey": { who: "kim", yes: [], share: (f) => gives(f, "kim", { needsPasskey: true }) },
  "one approver": { who: "bot", yes: ["jo"], share: (f) => f.share([approval("jo")]) },
  "one approver with a passkey": {
    who: "bot",
    yes: ["jo"],
    share(f) {
      f.sql.exec("DELETE FROM wires WHERE who='jo'");
      gives(f, "jo", { needsPasskey: true });
      f.share([approval("jo")]);
    },
  },
  "two approvers": {
    who: "bot",
    yes: ["jo", "kim"],
    share(f) {
      gives(f, "kim");
      f.share([approval("jo"), approval("kim")]);
    },
  },
};

/** Sends it until it is done. Whoever is asked says yes. */
async function done(f: Fixture, who: string, op: string, input: object) {
  const said = new Set<string>();
  for (let round = 0; round < 4; round += 1) {
    const answer: Answer = await (who === "kim" ? f.own(who, op, input) : f.op(who, op, input));
    if (answer.ok) return { answer, said: [...said].toSorted() };
    expect(answer, JSON.stringify(answer)).toMatchObject({ askId: expect.any(String) });
    for (const each of ["jo", "kim", "owner"]) {
      const can = (await f.view(each, answer.askId!))?.rows.flatMap(({ actions }) => actions) ?? [];
      if (can.includes("verify")) await kimVerifies(f, answer.askId!);
      else if (can.includes("approve")) await approvesAsPage(f, each, answer.askId!);
      else continue;
      said.add(each);
    }
  }
  throw new Error(`${op} never ends`);
}

for (const [thing, { alone, op, input, by }] of Object.entries(THINGS))
  for (const shared of ["nobody", "a Member", "a guest"] as const)
    for (const [person, { who, yes, share }] of Object.entries(PEOPLE))
      scenario(`${thing}, shared with ${shared}, by ${person}`, async (f) => {
        const guest = shared === "a guest";
        f.unshare();
        f.sql.exec("DELETE FROM wires WHERE who='kim'");
        if (op) await done(f, "owner", op, { cardId, ...input });
        if (shared !== "nobody") {
          const gus = { kind: "leaf", verifier: "person", externalId: "gus@example.org" } as const;
          putMember(f.sql, { id: "gus", ...gus, body: { name: "Gus", ...(guest && { guest: true }) } });
          gives(f, "gus", { targetKind: "card", targetId: cardId, level: "view" });
        }
        share(f);
        f.changed();
        const { answer } = await done(f, who, "card.delete", { cardId });
        expect([getCard(f.sql, cardId), getMember(f.sql, "gus") !== null]).toEqual([
          null,
          shared === "a Member",
        ]);
        const { said } = await done(f, who, "change.undo", { changeId: answer.data.changeId });
        // Only an owner lets a guest in again.
        expect(said).toEqual(guest && who !== "owner" ? ["owner"] : who === "kim" && alone ? ["kim"] : yes);
        const back = getCard(f.sql, cardId)!;
        const config = back.capabilities[op === "actions.configure" ? "actions" : "data"]
          ?.config as JsonObject;
        if (by) expect(by(config)).toBe(who);
        expect(getWire(f.sql, "guss")?.who).toBe(shared === "nobody" ? undefined : "gus");
        expect(getMember(f.sql, "gus") !== null).toBe(shared !== "nobody");
      });
