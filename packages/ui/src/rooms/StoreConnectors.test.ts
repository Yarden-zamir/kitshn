import { buildGraph, type CardId } from "@kitshn/core/client";
import { describe, expect, it } from "vitest";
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
});
