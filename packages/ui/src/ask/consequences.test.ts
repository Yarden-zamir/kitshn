// @vitest-environment node
// What the first screen reads from the Worker's texts, with the texts rendered by the Worker's own code. A change of
// words there that would hide a consequence or a lifetime fails here.
import { buildGraph, kernelAskContext, kernelOps, opNames, type Graph, type OpInput } from "@kitshn/core";
import { renderAsk } from "../../../core/src/ask.ts";
import { describe, expect, it } from "vitest";
import { demoGraph } from "../rooms/demo.ts";
import { accessOf, accessOfEffects, changesOf, mustsOf, sentenceOf, undoable } from "./consequences.ts";
import { demoDeployAsks } from "./demo-deploy.ts";
import { makeAsk, NOW } from "./fixture.ts";
import { initialChoice, type AskView } from "./model.ts";

// The types of this module need the globals of the Worker, so the type check of the UI cannot follow the import.
const worker: string = "../../../edge/src/v3/kernel/asks.ts";
const { memberReview, proposedEffects, requestedWireEffects } = (await import(worker)) as {
  memberReview: (
    sql: object,
    graph: Graph,
    input: OpInput<"member.delete">,
    now: number,
  ) => { effects: string[] };
  proposedEffects: (graph: Graph, spec: object, now: number) => string[];
  requestedWireEffects: (graph: Graph, grant: OpInput<"wire.set">, publicWire: boolean) => string[];
};

const graph = buildGraph(demoGraph(NOW));
const wire = (over: object = {}) =>
  ({
    wireId: null,
    who: "family",
    targetKind: "card",
    targetId: "riffle",
    level: "use",
    ops: null,
    asks: null,
    needsPasskey: false,
    endsAt: null,
    ...over,
  }) as unknown as OpInput<"wire.set">;
const wireAsk = (input: OpInput<"wire.set">, publicWire = false) =>
  makeAsk({
    op: "wire.set",
    oneUse: true,
    command: renderAsk(kernelOps["wire.set"].ask!, input, kernelAskContext("wire.set", input)),
    effects: requestedWireEffects(graph, input, publicWire),
  });
const access = (ask: AskView) => accessOf(ask, initialChoice(ask));
const titles = (ask: AskView) => mustsOf(ask).map((must) => must.title);

describe("texts of the Worker", () => {
  it("reads how long a Wire lasts, apart from the one use of its approval", () => {
    const forever = wireAsk(wire());
    expect(initialChoice(forever).duration).toBe("once");
    expect(access(forever)).toBe("Access forever");
    expect(accessOfEffects(forever.effects!)).toBe("Access forever");
    expect(sentenceOf(forever).text).toMatch(/gains full use on .* permanently\.$/);
    const ends = wireAsk(wire({ endsAt: Date.UTC(2026, 11, 24, 12) }));
    expect(access(ends)).toMatch(/^Access until .*24/);
    // An account request sends the effects only.
    expect(accessOfEffects(ends.effects!)).toBe(access(ends));
    expect(accessOfEffects(["Replace the current site"])).toBe("Access time not stated");
  });

  it("reads how long an app keeps its access", () => {
    const app = (until: string) =>
      access(
        makeAsk({
          op: "client.grant",
          oneUse: true,
          command: `Connect "Orbit" (orbit.example) via "Gate" until ${until}.`,
        }),
      );
    expect(app("revoked")).toBe("Access forever");
    expect(app("2026-12-24 12:00 UTC")).toMatch(/^Access until .*24/);
  });

  it("keeps public access and a deleted Member among what must be read", () => {
    expect(titles(wireAsk(wire({ who: "everyone" }), true))).toEqual(["Open to the internet"]);
    const input = { memberId: "sam" } as OpInput<"member.delete">;
    const review = memberReview({ exec: () => ({ toArray: () => [] }) }, graph, input, NOW);
    const ask = makeAsk({
      op: "member.delete",
      command: `delete the Member ${input.memberId}`,
      effects: review.effects,
    });
    expect(titles(ask)).toContain("Cannot be undone");
    expect(undoable(ask)).toBe(false);
  });

  it("names a detached Job and everything a move to a Site deletes", () => {
    const run = { op: "exec.run", requirements: [], run: {} };
    const job = makeAsk({
      op: "exec.run",
      command: "run\nrm -rf /srv",
      effects: proposedEffects(graph, run, NOW),
    });
    expect(titles(job)).toEqual(["Cannot be undone", "The command. Undo cannot take it back"]);
    const move = demoDeployAsks(NOW)[2]!;
    const { retire, deletes } = move.deploy!.transition!;
    expect(mustsOf(move)[0]!.lines).toEqual([`Retire ${retire}`, ...deletes.map((item) => `Delete ${item}`)]);
  });

  it("shows each effect once: in the sentence, among what must be read or in the list", () => {
    for (const ask of [wireAsk(wire()), wireAsk(wire({ who: "everyone" }), true)]) {
      const shown = [sentenceOf(ask).text, ...mustsOf(ask).flatMap((must) => must.lines), ...changesOf(ask)];
      expect(shown.toSorted()).toEqual(ask.effects!.toSorted());
    }
  });
});

describe("what Undo takes back", () => {
  it("promises Undo only for operations that exist", () => {
    const known = opNames.filter((op) => undoable(makeAsk({ op })));
    expect(known).toEqual(expect.arrayContaining(["card.move", "room.move", "wire.set", "room.rename"]));
  });

  it.each([
    "secrets.delete",
    "values.delete",
    "site.kv_delete",
    "compose.remove",
    "cf-app.teardown",
    "files.drop_offline",
    "github.delete_run_logs",
    "proxy.revoke_token",
  ])("says that %s cannot be undone", (op) => {
    expect(titles(makeAsk({ op, command: "delete it" }))).toContain("Cannot be undone");
  });

  it.each(["card.delete", "room.delete", "wire.delete"])(
    "claims nothing about %s, which History can restore",
    (op) => {
      const ask = makeAsk({ op, command: "delete it" });
      expect(titles(ask)).not.toContain("Cannot be undone");
      expect(undoable(ask)).toBe(false);
    },
  );

  it("shows the exact text of an operation that it does not know", () => {
    const command = `site.sql blog\n${"DROP TABLE posts; ".repeat(12)}`;
    expect(mustsOf(makeAsk({ op: "site.sql", command }))[0]?.lines).toEqual([command]);
  });
});
