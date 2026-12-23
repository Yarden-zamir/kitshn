// The store ops of the Worker for one app card, over rows in memory: for a test of the CLI, whose types do not go
// together with those of the Worker (`packages/kitshn/src/v3/own-key.test.ts`).
import {
  EVERYONE_MEMBER_ID,
  KITSHN_ROOM_ID,
  buildGraph,
  type CardId,
  type MemberId,
  type RoomId,
  type WireId,
} from "@kitshn/core";
import type { EnvSchema } from "../../../../kitshn/src/v3/env.ts";
import type { StoreValue } from "../db/store.ts";
import { card } from "../db/testkit.ts";
import { toCard } from "../kernel/graph.ts";
import { NO_REPO_CARD, deriveAppCardId } from "../kernel/placement.ts";
import { createRegistry } from "./registry.ts";
import { valuesPlugins } from "./stores.ts";

/** The card of an app of a repo as `deploy.ensure_card` finds it: by the number of the repo, which only its runs have. */
export const ensuredCard = (repo: { readonly id: string; readonly name: string } | null, key: string) =>
  repo === null ? { refusal: NO_REPO_CARD } : { cardId: deriveAppCardId(repo.id, repo.name, key) as string };

/** Runs an op as the repo that controls the app card `appId`. `stored`, `params`: of its last deploy. */
export function storeOps(appId: string, stored: EnvSchema, params: readonly string[] = []) {
  const rows = new Map<string, StoreValue>();
  const id = (cardId: string, key: string) => `${cardId}/${key}`;
  const app = toCard(
    card(appId, { roomId: "work", capabilities: { workload: { driver: "compose" } as never } }),
  );
  const graph = buildGraph({
    rooms: [
      { id: KITSHN_ROOM_ID, parentRoomId: null, name: "kitshn" },
      { id: "work" as RoomId, parentRoomId: null, name: "work" },
    ],
    cards: [app],
    members: [
      {
        kind: "leaf",
        id: EVERYONE_MEMBER_ID,
        name: "Everyone",
        verifier: "everyone",
        externalId: "everyone",
      },
      { kind: "leaf", id: "repo" as MemberId, name: "repo", verifier: "repo", externalId: "o/shop" },
    ],
    wires: [
      {
        id: "w" as WireId,
        targetKind: "room",
        targetId: "work" as RoomId,
        who: "repo" as MemberId,
        level: "control",
        ops: null,
        needsPasskey: false,
        asks: null,
        endsAt: null,
      },
    ],
  });
  const registry = createRegistry(
    valuesPlugins({
      masterKey: "m".repeat(32),
      rows: {
        get: (cardId, key) => rows.get(id(cardId, key)) ?? null,
        put: (value) => void rows.set(id(value.cardId, value.key), value),
        delete: (cardId, key) => void rows.delete(id(cardId, key)),
        keyKinds: (cardId) => [...rows.values()].filter((row) => row.cardId === cardId),
        keys: (cardId) => [...rows.values()].filter((row) => row.cardId === cardId).map((row) => row.key),
      },
      cards: { get: (cardId) => (cardId === appId ? app : null) },
      graph: () => graph,
      apps: {
        bindings: (cardId) => (cardId === appId ? {} : null),
        setBindings: () => {},
        envOf: () => ({ appKey: "shop", env: stored, previewStores: {}, previews: false, params }),
        isPreview: () => false,
        appCards: () => [appId as CardId],
      },
    }),
  );
  return (name: string, input: unknown) =>
    registry.run(registry.prepare(name, input), {
      caller: { memberId: "repo" as MemberId, preview: false, passkey: false },
      now: 1,
      body: null,
    });
}
