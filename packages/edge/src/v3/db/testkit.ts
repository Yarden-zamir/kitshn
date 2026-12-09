// Card fixtures for tests. `card` makes a card of capabilities; `legacyCard` makes the card that schema 9 makes of a
// card of schema 8 (`kind` and `body`), through the same converter as the in-place migration.
import { PLACE_EDGE_ID, defaultPlaceOf, type JsonObject } from "@kitshn/core";
import { convertLegacyCard, legacyStoreCard } from "./legacy-cards.ts";
import type { Card } from "./store.ts";

export function card(
  id: string,
  more: {
    readonly roomId?: string;
    readonly placeId?: string | null;
    readonly name?: string;
    readonly notes?: string;
    readonly capabilities?: Readonly<Record<string, JsonObject>>;
    readonly links?: Card["links"];
  } = {},
): Card {
  return {
    id,
    roomId: more.roomId ?? "private",
    placeId: more.placeId ?? null,
    name: more.name ?? id,
    icon: null,
    notes: more.notes ?? "",
    links: more.links ?? [],
    tags: [],
    capabilities: Object.fromEntries(
      Object.entries(more.capabilities ?? {}).map(([key, config]) => [
        key,
        { version: 1, config, grantedBy: null },
      ]),
    ),
  };
}

/** The card of Schemas 9 and 10 that a card of schema 8 becomes: an edge workload with no place runs on `place-edge`. */
export const legacyCard = (row: {
  readonly id: string;
  readonly kind: string;
  readonly placeId: string | null;
  readonly roomId: string;
  readonly body: unknown;
}): Card => {
  const converted = legacyStoreCard(row);
  const workload = converted.capabilities.workload?.config;
  return {
    ...converted,
    placeId: converted.placeId ?? defaultPlaceOf(workload === undefined ? {} : { workload }),
  };
};

/** The input of `card.create` for what a card of schema 8 held. */
export function legacyCreate(input: {
  readonly kind: string;
  readonly roomId: string;
  readonly placeId: string | null;
  readonly body: unknown;
}): { name: string; roomId: string; placeId: string | null; capabilities: Record<string, JsonObject> } {
  const converted = convertLegacyCard({ id: "new", ...input });
  return {
    name: converted.name === "new" ? input.kind : converted.name,
    roomId: input.roomId,
    placeId: input.placeId,
    capabilities: Object.fromEntries(converted.capabilities.map((each) => [each.capability, each.config])),
  };
}

/**
 * The input of a kernel op as a test of schema 8 wrote it: `card.create` with a `kind` and a `body` becomes the input
 * with capabilities (`legacyCreate`). Every other input stays as it is.
 */
export function legacyOpInput(name: string, input: unknown): unknown {
  if (name !== "card.create" || typeof input !== "object" || input === null || !("kind" in input))
    return input;
  return legacyCreate(input as Parameters<typeof legacyCreate>[0]);
}

/** The card with one capability set to `config` (null removes it), at the next version. */
export function withCapability(target: Card, key: string, config: JsonObject | null): Card {
  const { [key as never]: before, ...rest } = target.capabilities as Record<
    string,
    Card["capabilities"][never]
  >;
  return {
    ...target,
    capabilities:
      config === null
        ? rest
        : {
            ...rest,
            [key]: { version: (before?.version ?? 0) + 1, config, grantedBy: before?.grantedBy ?? null },
          },
  };
}

/** The built-in place-edge card as schema 10 seeds it, for a graph built outside a Durable Object. */
export const placeEdgeCard = (roomId = "private"): Card =>
  card(PLACE_EDGE_ID, {
    roomId,
    name: "Cloudflare edge",
    capabilities: { place: { kind: "edge", ingress: "tunnel" } },
  });
