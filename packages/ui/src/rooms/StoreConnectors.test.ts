import { buildGraph, type CardId, type MemberId, type WireId } from "@kitshn/core/client";
import { describe, expect, it } from "vitest";
import { DEMO_VIEWER } from "../ask/demo.ts";
import { canCheckEnv } from "../viewers/stores.ts";
import { demoGraph, demoRoomsSource } from "./demo.ts";
import { linkState, storeLinks } from "./StoreConnectors.tsx";

describe("store connectors", () => {
  it("links each app to its wired stores and, by name, to its convention stores", () => {
    const links = storeLinks(buildGraph(demoGraph(Date.now())));
    expect(links).toEqual([
      { storeId: "notes-secrets", appId: "notes", byName: false },
      { storeId: "shared-smtp", appId: "notes", byName: false },
      { storeId: "flags", appId: "notes", byName: false },
      { storeId: "flags", appId: "notes-api", byName: false },
      { storeId: "notes-api-values", appId: "notes-api", byName: true },
    ]);
  });

  it("counts the keys of a link and marks a failing or ambiguous store", async () => {
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    const notes = await source.stores.check({ cardId: "notes" as CardId });
    expect(linkState(notes, "notes-secrets")).toEqual({ keys: 3, bad: true, amb: true });
    expect(linkState(notes, "flags")).toEqual({ keys: 2, bad: false, amb: false });
    expect(linkState(undefined, "flags").keys).toBeNull();
  });

  it("only allows passive stores.check when the viewer's rule runs without an Ask or passkey", () => {
    const now = Date.now();
    const base = demoGraph(now);
    const graph = buildGraph({
      ...base,
      members: [
        ...base.members,
        {
          kind: "leaf",
          id: "bob" as MemberId,
          name: "bob",
          verifier: "person",
          externalId: "bob@example.com",
        },
        {
          kind: "leaf",
          id: "carol" as MemberId,
          name: "carol",
          verifier: "person",
          externalId: "carol@example.com",
        },
      ],
      wires: [
        // Drop public `everyone` Wires so bob and carol only reach `notes` through their gated Wires.
        ...base.wires.filter((wire) => wire.who !== "everyone"),
        {
          id: "w-you-notes" as WireId,
          targetKind: "card",
          targetId: "notes" as CardId,
          who: DEMO_VIEWER,
          level: "view",
          ops: null,
          needsPasskey: false,
          asks: null,
          endsAt: null,
        },
        {
          id: "w-bob-ask" as WireId,
          targetKind: "card",
          targetId: "notes" as CardId,
          who: "bob" as MemberId,
          level: "view",
          ops: null,
          needsPasskey: false,
          asks: DEMO_VIEWER,
          endsAt: null,
        },
        {
          id: "w-carol-pk" as WireId,
          targetKind: "card",
          targetId: "notes" as CardId,
          who: "carol" as MemberId,
          level: "view",
          ops: null,
          needsPasskey: true,
          asks: null,
          endsAt: null,
        },
      ],
    });
    expect(canCheckEnv(graph, DEMO_VIEWER, "notes" as CardId, now)).toBe(true);
    expect(canCheckEnv(graph, "bob" as MemberId, "notes" as CardId, now)).toBe(false);
    expect(canCheckEnv(graph, "carol" as MemberId, "notes" as CardId, now)).toBe(false);
    expect(canCheckEnv(graph, DEMO_VIEWER, "missing" as CardId, now)).toBe(false);
  });
});
