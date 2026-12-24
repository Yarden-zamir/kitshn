// Card fixtures for tests.
import { PLACE_EDGE_ID, defaultPlaceOf, type JsonObject } from "@kitshn/core";
import type { Card } from "./store.ts";

/** A card of capabilities, each at version 1. An edge workload with no place runs on `place-edge`, as `card.create` makes it. */
export function card(
  id: string,
  more: {
    readonly roomId?: string;
    readonly placeId?: string | null;
    readonly name?: string;
    readonly notes?: string;
    readonly capabilities?: Readonly<Record<string, JsonObject>>;
    readonly links?: Card["links"];
    /** Who configured the capabilities. */
    readonly grantedBy?: string;
  } = {},
): Card {
  return {
    id,
    roomId: more.roomId ?? "private",
    placeId: more.placeId ?? defaultPlaceOf(more.capabilities ?? {}),
    name: more.name ?? id,
    icon: null,
    notes: more.notes ?? "",
    links: more.links ?? [],
    tags: [],
    capabilities: Object.fromEntries(
      Object.entries(more.capabilities ?? {}).map(([key, config]) => [
        key,
        { version: 1, config, grantedBy: more.grantedBy ?? null },
      ]),
    ),
  };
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

/** The built-in place-edge card as every kitshn has it, for a graph built outside a Durable Object. */
export const placeEdgeCard = (roomId = "private"): Card =>
  card(PLACE_EDGE_ID, {
    roomId,
    name: "Cloudflare edge",
    capabilities: { place: { kind: "edge", ingress: "tunnel" } },
  });
