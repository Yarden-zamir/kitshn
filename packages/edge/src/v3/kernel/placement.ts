// Machine label placement and deterministic app card ID derivation for v3 deploys.
import {
  type Card,
  type CardId,
  type Graph,
  isPlaceCard,
  capabilityConfig,
  runtimeConfig,
  PLACE_EDGE_ID,
} from "@kitshn/core";
import { deployLabels, machineFacts } from "./facts.ts";
import { cardTitle } from "./graph.ts";

export interface PlaceRuntimeInfo {
  readonly online: boolean;
  readonly version: string | null;
  readonly os?: string | null;
}

export interface PlaceCandidate {
  readonly id: CardId;
  readonly name: string;
  readonly online: boolean;
  readonly os: string | null;
  readonly order: number;
  /** Manual owner-assigned labels stored on the place card (e.g. `deploy`, `docker`, `arm`). */
  readonly labels: readonly string[];
  /** Fact labels derived from the connected daemon's reported OS/arch (e.g. `os:linux`, `arch:arm64`). */
  readonly factLabels: readonly string[];
  /** Combined lowercase labels used for `runsOn` matching. */
  readonly allLabels: readonly string[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Normalizes a label list to unique lowercase tokens. */
export function normalizeLabels(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const label = item.trim().toLowerCase();
    if (label === "" || seen.has(label)) continue;
    seen.add(label);
    out.push(label);
  }
  return out;
}

/** Reads manual labels stored on a place card (`body.machine.labels` or `body.labels`). */
export function manualPlaceLabels(body: unknown): string[] {
  if (!isRecord(body)) return [];
  const machine = isRecord(body["machine"]) ? body["machine"] : null;
  if (machine && Array.isArray(machine["labels"])) return normalizeLabels(machine["labels"]);
  if (Array.isArray(body["labels"])) return normalizeLabels(body["labels"]);
  return [];
}

/** Reads the display/placement priority order of a place card (lower comes first). */
export function placeOrder(body: unknown): number {
  if (!isRecord(body)) return 999;
  const machine = isRecord(body["machine"]) ? body["machine"] : null;
  const order = machine?.["order"] ?? body["order"];
  return typeof order === "number" && Number.isFinite(order) ? order : 999;
}

/** Derives K-635 fact labels from a daemon `os` string (e.g. `"linux arm64"` or `"darwin arm64"`). */
export function factLabelsFromOs(os: string | null | undefined): string[] {
  if (!os) return [];
  const parts = os.trim().split(/\s+/);
  const platform = parts[0] ?? "";
  const arch = parts[1] ?? "";
  if (!platform && !arch) return [];
  return machineFacts({ os: platform, arch }).map((fact) => fact.label);
}

/** Summarizes a place card's manual labels, live fact labels, online state, and placement order. */
export function describePlace(card: Card, runtime: PlaceRuntimeInfo): PlaceCandidate {
  const labels = manualPlaceLabels(capabilityConfig(card, "place"));
  const os = runtime.os ?? null;
  const factLabels = factLabelsFromOs(os);
  const allLabels = [...new Set([...labels, ...factLabels])];
  return {
    id: card.id,
    name: cardTitle(card),
    online: runtime.online,
    os,
    order: placeOrder(capabilityConfig(card, "place")),
    labels,
    factLabels,
    allLabels,
  };
}

/**
 * Returns every place card in `graph` whose manual + live fact labels satisfy `["deploy", ...runsOn]` (K-610),
 * ordered by `order` ascending then `id`. Evaluates live so labels added after an Ask was created appear immediately.
 */
export function matchingPlaces(
  graph: Graph,
  runsOn: readonly string[],
  statusOf: (placeId: CardId) => PlaceRuntimeInfo,
): PlaceCandidate[] {
  const required = deployLabels(runsOn.map((label) => label.trim().toLowerCase()).filter(Boolean));
  const matches: PlaceCandidate[] = [];
  for (const card of graph.cards.values()) {
    // `runsOn` picks a machine: place-edge runs no machine workload.
    if (!isPlaceCard(card) || card.id === PLACE_EDGE_ID) continue;
    const candidate = describePlace(card, statusOf(card.id));
    if (required.every((need) => candidate.allLabels.includes(need))) matches.push(candidate);
  }
  return matches.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
}

// ── Deterministic app card IDs (matches all existing migrated v2 app cards) ──

const cleanSlug = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");

const fnv1a = (text: string): string => {
  let hash = 0x811c9dc5;
  for (const ch of text) hash = Math.imul(hash ^ ch.charCodeAt(0), 0x01000193) >>> 0;
  return hash.toString(16).padStart(8, "0");
};

/**
 * Derives the deterministic production card ID for a GitHub repo + app key (`app-<slug>-<repoId>[-<key>]-prod`).
 * Matches every migrated v2 card ID so recipes never need raw numeric repo IDs.
 */
export function deriveAppCardId(repoId: string, repo: string, key = "app"): CardId {
  // Same steps as v2 `environmentNames` (worker/deploys.ts), cut and all, so every migrated card id matches.
  const slug = cleanSlug(repo.split("/")[1] ?? repo).slice(0, 20);
  const named = key === "app" ? "prod" : `${key}-prod`;
  const full = cleanSlug(`app-${slug}-${repoId}-${named}`);
  const hashed = key === "app" ? "prod" : `${key}/prod`;
  const resourceId = full.length <= 56 ? full : `app-${slug}-${repoId}-${fnv1a(hashed)}`;
  return resourceId as CardId;
}

/** Finds an existing card whose runtime config names `repoId` and `appKey`, so repo renames stay pinned to the card. */
export function findCardByRepoKey(graph: Graph, repoId: string, key: string): CardId | null {
  for (const card of graph.cards.values()) {
    const config = runtimeConfig(card);
    if (config !== null && config["repoId"] === repoId && config["appKey"] === key) return card.id;
  }
  return null;
}
