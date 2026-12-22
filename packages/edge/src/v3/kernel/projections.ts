import { hasSiteSockets } from "@kitshn/core/active-site";
import type { CardId } from "@kitshn/core";
import { readChange } from "./changes.ts";
import * as store from "../db/store.ts";

/** Unknown impact includes Pause, bulk changes and membership edits. Recheck every target in those cases. */
export function projectionImpact(sql: SqlStorage, changeId: string | null) {
  const patch = changeId === null ? null : readChange(sql, Number(changeId))?.patch;
  if (patch == null) return null;
  const sites = new Set<CardId>();
  const previouslyLive = new Set<CardId>();
  let schedules = false;
  let grants = false;
  let cloudflare = false;
  for (const entry of patch) {
    switch (entry.table) {
      case "members":
        return null;
      case "rooms": {
        const current = store.getRoom(sql, entry.id);
        if (!current || !entry.before || current.parentRoomId !== entry.before.parentRoomId) return null;
        break;
      }
      case "wires": {
        cloudflare = true;
        for (const wire of [entry.before, store.recordedWire(sql, entry.id)]) {
          if (!wire) continue;
          if (wire.targetKind === "room") return null;
          sites.add(wire.targetId as CardId);
        }
        grants = true;
        break;
      }
      case "cards": {
        cloudflare = true;
        const current = store.getCard(sql, entry.id);
        if (!current || !entry.before || current.placeId !== entry.before.placeId) return null;
        if (current.roomId !== entry.before.roomId) sites.add(entry.id as CardId);
        grants = true;
        break;
      }
      case "card_capabilities":
        if (entry.capability === "place") return null;
        // Local store metadata and scheduled Actions own no Cloudflare bindings.
        if (entry.capability !== "values_meta" && entry.capability !== "actions") cloudflare = true;
        if (entry.capability === "data" && hasSiteSockets(entry.before?.config))
          previouslyLive.add(entry.cardId as CardId);
        grants = true;
        if (entry.capability === "data" || entry.capability === "workload") sites.add(entry.cardId as CardId);
        if (entry.capability === "actions" || entry.capability === "workload") schedules = true;
        break;
    }
  }
  return { sites, previouslyLive, grants, schedules, ...(cloudflare ? { cloudflare: true } : {}) };
}
