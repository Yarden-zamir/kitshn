// A card of the demo map and the tests, written as the Worker stores it: its capabilities, each at version 1.
import type {
  CapabilityKey,
  Card,
  CardCapabilities,
  CardId,
  CardLink,
  JsonObject,
  RoomId,
} from "@kitshn/core/client";

export interface CardSpec {
  readonly id: string;
  readonly roomId: string;
  /** The name on the map; the id when missing. */
  readonly name?: string;
  readonly placeId?: string | null;
  readonly capabilities?: Partial<Record<CapabilityKey, JsonObject>>;
  readonly links?: readonly CardLink[];
  /** The Member whose grants a capability spends (a proxy key); none when missing. */
  readonly grantedBy?: Partial<Record<CapabilityKey, string>>;
}

export const capabilityCard = (spec: CardSpec): Card => ({
  id: spec.id as CardId,
  roomId: spec.roomId as RoomId,
  placeId: (spec.placeId ?? null) as CardId | null,
  name: spec.name ?? spec.id,
  icon: null,
  notes: "",
  capabilities: Object.fromEntries(
    Object.entries(spec.capabilities ?? {}).map(([key, config]) => [
      key,
      { version: 1, config, grantedBy: spec.grantedBy?.[key as CapabilityKey] ?? null },
    ]),
  ) as CardCapabilities,
  links: spec.links ?? [],
  tags: [],
});
