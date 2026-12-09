import { buildGraph, type Card, type CardId, type RoomId } from "@kitshn/core";
import { describe, expect, it } from "vitest";
import { legacyCard, placeEdgeCard } from "../db/testkit.ts";
import { toCard } from "./graph.ts";
import {
  deriveAppCardId,
  findCardByRepoKey,
  manualPlaceLabels,
  matchingPlaces,
  type PlaceRuntimeInfo,
} from "./placement.ts";

const room = { id: "r" as RoomId, parentRoomId: null, name: "r" };
const card = (id: string, kind: string, body: unknown): Card =>
  toCard(legacyCard({ id, kind, placeId: null, roomId: room.id, body }));
const graphOf = (...cards: Card[]) =>
  buildGraph({ rooms: [room], cards: [...cards, toCard(placeEdgeCard(room.id))], wires: [], members: [] });
const offline: PlaceRuntimeInfo = { online: false, version: null, os: null };

describe("place labels", () => {
  it("reads machine labels from either body shape, lowercased and unique", () => {
    expect(manualPlaceLabels({ machine: { labels: ["Deploy", " docker ", "deploy", 3] } })).toEqual([
      "deploy",
      "docker",
    ]);
    expect(manualPlaceLabels({ labels: ["arm"] })).toEqual(["arm"]);
    expect(manualPlaceLabels(null)).toEqual([]);
  });

  it("matches places that carry deploy plus every runsOn label, with live os facts, in order", () => {
    const graph = graphOf(
      card("m-b", "place", { machine: { labels: ["deploy", "docker"], order: 2 } }),
      card("m-a", "place", { machine: { labels: ["deploy", "docker"], order: 1 } }),
      card("m-nodeploy", "place", { machine: { labels: ["docker"] } }),
      card("m-arm", "place", { labels: ["deploy", "docker"] }),
      card("not-a-place", "file", { labels: ["deploy", "docker"] }),
    );
    const status = (id: CardId): PlaceRuntimeInfo =>
      id === "m-arm" ? { online: true, version: "3", os: "linux arm64" } : offline;
    expect(matchingPlaces(graph, ["docker"], status).map((place) => place.id)).toEqual([
      "m-a",
      "m-b",
      "m-arm",
    ]);
    const arm = matchingPlaces(graph, ["Docker", "arch:arm64"], status);
    expect(arm.map((place) => place.id)).toEqual(["m-arm"]);
    expect(arm[0]).toMatchObject({ online: true, factLabels: ["os:linux", "unix", "arch:arm64"] });
    // The same place stops matching when its daemon is gone, since fact labels come from the live report.
    expect(matchingPlaces(graph, ["arch:arm64"], () => offline)).toEqual([]);
  });
});

describe("deriveAppCardId", () => {
  it("gives the ids of live migrated app cards", () => {
    expect(deriveAppCardId("1404333575", "Yarden-zamir/tick3d")).toBe("app-tick3d-1404333575-prod");
    expect(deriveAppCardId("568822911", "Yarden-zamir/me")).toBe("app-me-568822911-prod");
    expect(deriveAppCardId("568822911", "Yarden-zamir/me", "cv")).toBe("app-me-568822911-cv-prod");
  });

  it("matches the v2 card id of every repo and app key", () => {
    // Outputs of the kitshn 2 `environmentNames(repoId, repo, "prod", key).resourceId`. That code is gone, so they
    // stay fixed here and cannot drift.
    const v2: [repo: string, key: string, cardId: string][] = [
      ["Yarden-zamir/kitshn", "app", "app-kitshn-1234567890-prod"],
      ["Yarden-zamir/kitshn", "site", "app-kitshn-1234567890-site-prod"],
      ["Yarden-zamir/stremio-subtitle-translator", "app", "app-stremio-subtitle-tra-1234567890-prod"],
      [
        "Yarden-zamir/trek-site-template-gr52x",
        "statsdashboard",
        "app-trek-site-template-g-1234567890-statsdashboard-prod",
      ],
      // The 20-character cut ends in a dash, and v2 keeps it.
      ["owner/abcdefghijklmnopqrs-x", "app", "app-abcdefghijklmnopqrs--1234567890-prod"],
      ["owner/My.Site", "app", "app-my-site-1234567890-prod"],
      // Longer than 56 characters: v2 keeps a hash of the key instead.
      [
        "Yarden-zamir/stremio-subtitle-translator",
        "longerstatsdashboard",
        "app-stremio-subtitle-tra-1234567890-02e7731b",
      ],
    ];
    for (const [repo, key, cardId] of v2)
      expect(deriveAppCardId("1234567890", repo, key), `${repo} ${key}`).toBe(cardId);
  });
});

describe("findCardByRepoKey", () => {
  it("finds a card by repo id and app key, so a renamed repo keeps its card", () => {
    const graph = graphOf(
      card("old-name-prod", "cf-app", { repoId: "42", appKey: "app" }),
      card("old-name-site-prod", "cf-app", { repoId: "42", appKey: "site" }),
      card("other", "cf-app", { repoId: "43", appKey: "app" }),
    );
    expect(findCardByRepoKey(graph, "42", "app")).toBe("old-name-prod");
    expect(findCardByRepoKey(graph, "42", "site")).toBe("old-name-site-prod");
    expect(findCardByRepoKey(graph, "42", "cv")).toBeNull();
  });
});
