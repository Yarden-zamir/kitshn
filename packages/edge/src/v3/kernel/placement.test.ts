import {
  buildGraph,
  DEPLOY_SET_ID,
  DEPLOY_SET_NAME,
  type Card,
  type CardId,
  type Member,
  type MemberId,
  type RoomId,
} from "@kitshn/core";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { card as storeCard, placeEdgeCard } from "../db/testkit.ts";
import { toCard } from "./graph.ts";
import {
  DeployAppKey,
  deriveAppCardId,
  findCardByRepoKey,
  fittingPlaces,
  matchingPlaces,
  type PlaceRuntimeInfo,
} from "./placement.ts";

const room = { id: "r" as RoomId, parentRoomId: null, name: "r" };
const worker = (id: string, repoId: string, appKey: string): Card =>
  toCard(
    storeCard(id, { roomId: room.id, capabilities: { workload: { driver: "cf-worker", repoId, appKey } } }),
  );
const graphOf = (...cards: Card[]) =>
  buildGraph({ rooms: [room], cards: [...cards, toCard(placeEdgeCard(room.id))], wires: [], members: [] });
const offline: PlaceRuntimeInfo = { online: false, version: null, os: null };

describe("runsOn placement (K-610)", () => {
  const machine = (id: string, order: number) =>
    toCard(
      storeCard(id, { roomId: room.id, capabilities: { place: { kind: "machine", machine: { order } } } }),
    );
  const placeLeaf = (id: string): Member => ({
    kind: "leaf",
    id: `leaf-${id}` as MemberId,
    name: id,
    verifier: "place",
    externalId: id,
  });
  const set = (id: string, name: string, ...leaves: string[]): Member => ({
    kind: "set",
    id: id as MemberId,
    name,
    memberIds: leaves.map((leaf) => `leaf-${leaf}` as MemberId),
  });
  const graph = buildGraph({
    rooms: [room],
    cards: [
      machine("m-b", 2),
      machine("m-a", 1),
      machine("m-arm", 3),
      machine("m-out", 0),
      toCard(placeEdgeCard(room.id)),
    ],
    wires: [],
    members: [
      ...["m-a", "m-b", "m-arm", "m-out"].map(placeLeaf),
      set(DEPLOY_SET_ID, DEPLOY_SET_NAME, "m-a", "m-b", "m-arm"),
      set("place:docker", "Docker", "m-a", "m-b", "m-arm", "m-out"),
      set("place:arch-arm64", "arm64", "m-arm"),
      set("label:server", "server", "m-b", "m-arm"),
      set("twin-1", "twin"),
      set("twin-2", "Twin"),
    ],
  });
  const status = (id: CardId): PlaceRuntimeInfo =>
    id === "m-arm" ? { online: true, version: "3", os: "linux arm64" } : offline;
  const ids = (runsOn: Parameters<typeof matchingPlaces>[1]) =>
    matchingPlaces(graph, runsOn, status).map((place) => place.id);

  it("passes over a Windows machine for a Site, and not for another app (K-624)", () => {
    const os = (id: CardId): PlaceRuntimeInfo =>
      id === "m-a" ? { online: true, version: "3", os: "win32 x64" } : status(id);
    const fitting = (site: boolean) => fittingPlaces(graph, { site }, os).map((place) => place.id);
    expect(fitting(true)).toEqual(["m-b", "m-arm"]);
    expect(fitting(false)).toEqual(["m-a", "m-b", "m-arm"]);
  });

  it("takes only machines of Deploy machines, by order, and every one of them with no runsOn", () => {
    expect(ids(undefined)).toEqual(["m-a", "m-b", "m-arm"]);
    // m-out has Docker but is no deploy machine: the owner never offered it.
    expect(ids("Docker")).toEqual(["m-a", "m-b", "m-arm"]);
    expect(ids("place:docker")).toEqual(["m-a", "m-b", "m-arm"]);
  });

  it("reads a list as priorities and allOf as an intersection", () => {
    expect(ids(["arm64", "server"])).toEqual(["m-arm", "m-b"]);
    expect(ids({ allOf: ["docker", "server"] })).toEqual(["m-b", "m-arm"]);
    expect(ids({ allOf: ["Docker", "server", "place:arch-arm64"] })).toEqual(["m-arm"]);
    // A machine by its card id or name.
    expect(ids(["m-b", "m-a"])).toEqual(["m-b", "m-a"]);
  });

  it("shows the sets and live state of a candidate", () => {
    expect(matchingPlaces(graph, "arm64", status)[0]).toMatchObject({
      id: "m-arm",
      online: true,
      os: "linux arm64",
      sets: ["arm64", DEPLOY_SET_NAME, "Docker", "server"],
    });
  });

  it("refuses an entry that names no Member, or two", () => {
    expect(() => ids("gpu")).toThrow(/No Member or machine is named "gpu"/);
    expect(() => ids("twin")).toThrow(/2 Members are named "twin"/);
    expect(() => ids({ allOf: ["Docker", "nope"] })).toThrow(/runsOn: No Member/);
  });
});

describe("deriveAppCardId", () => {
  it("gives another ID once an app was deleted, so a new card never meets the data of an old one", () => {
    const ids = ["0", "1", "2"].map((deleted) => deriveAppCardId("123", "owner/demo", "app", deleted));
    expect(new Set(ids).size).toBe(3);
    expect(ids[0]).toBe(deriveAppCardId("123", "owner/demo"));
  });

  it("retains long deploy keys while bounding derived Card IDs", () => {
    const key = "a".repeat(100);
    expect(Schema.decodeUnknownSync(DeployAppKey)(key)).toBe(key);
    expect(Schema.is(DeployAppKey)("1-old-")).toBe(true);
    expect(Schema.is(DeployAppKey)("bad/key")).toBe(false);
    const id = deriveAppCardId("123", "owner/demo", key);
    expect(id.length).toBeLessThanOrEqual(64);
    expect(id).not.toBe(deriveAppCardId("123", "owner/demo", key + "b"));
  });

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
  it("ignores preview links even when only the preview has release metadata", () => {
    const workload = { driver: "site", repoId: "42", appKey: "site" };
    const preview = toCard(
      storeCard("preview", {
        roomId: room.id,
        capabilities: { workload },
        links: [{ relation: "preview_of", toCardId: "original", config: { pr: 7 } }],
      }),
    );
    const original = toCard(storeCard("original", { roomId: room.id, capabilities: { workload } }));
    expect(findCardByRepoKey(graphOf(preview, original), "42", "site")).toBe("original");
    expect(findCardByRepoKey(graphOf(preview), "42", "site")).toBeNull();
  });

  it("finds a card by repo id and app key, so a renamed repo keeps its card", () => {
    const graph = graphOf(
      worker("old-name-prod", "42", "app"),
      worker("old-name-site-prod", "42", "site"),
      worker("other", "43", "app"),
    );
    expect(findCardByRepoKey(graph, "42", "app")).toBe("old-name-prod");
    expect(findCardByRepoKey(graph, "42", "site")).toBe("old-name-site-prod");
    expect(findCardByRepoKey(graph, "42", "cv")).toBeNull();
  });
});
