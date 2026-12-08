// WP1.4: the v3 tables as the input of @kitshn/core, so `validateGraph`, K-105 and the audience engine read them.
import {
  type CardId,
  type GraphInput,
  type Level,
  type MemberId,
  type RoomId,
  VERIFIERS,
  type Verifier,
  type WireId,
} from "@kitshn/core/client";
import { listRooms } from "../db/store.ts";

const asVerifier = (value: string): Verifier => {
  const verifier = VERIFIERS.find((each) => each === value);
  if (verifier === undefined) throw new Error(`member verifier "${value}" is not a @kitshn/core verifier`);
  return verifier;
};

/** The v3 tables as the input of @kitshn/core, so `validateGraph` and the audience engine read them. */
export function readV3GraphInput(sql: SqlStorage): GraphInput {
  type MemberRow = {
    id: string;
    kind: string;
    verifier: string | null;
    external_id: string | null;
    /** 1 on a `set` row that is an identity (schema 6). */
    identity: number;
    body: string;
  };
  const edges = sql
    .exec<{ set_id: string; member_id: string }>("SELECT set_id, member_id FROM member_edges")
    .toArray();
  const nameOf = (body: string) => {
    const parsed = JSON.parse(body) as { name?: unknown };
    return typeof parsed.name === "string" ? parsed.name : "";
  };
  return {
    rooms: listRooms(sql).map((room) => ({
      ...room,
      id: room.id as RoomId,
      parentRoomId: room.parentRoomId as RoomId | null,
    })),
    cards: sql
      .exec<{
        id: string;
        kind: string;
        place_id: string | null;
        room_id: string;
        body: string;
      }>("SELECT * FROM cards ORDER BY id")
      .toArray()
      .map((row) => ({
        id: row.id as CardId,
        kind: row.kind,
        placeId: row.place_id as CardId | null,
        roomId: row.room_id as RoomId,
        body: JSON.parse(row.body) as unknown,
      })),
    members: sql
      .exec<MemberRow>("SELECT * FROM members ORDER BY id")
      .toArray()
      .map((row) => {
        const id = row.id as MemberId;
        const children = () =>
          edges.filter((edge) => edge.set_id === row.id).map((edge) => edge.member_id as MemberId);
        if (row.kind === "set" && row.identity === 1)
          return { kind: "identity" as const, id, name: nameOf(row.body), leafIds: children() };
        if (row.kind === "set")
          return { kind: "set" as const, id, name: nameOf(row.body), memberIds: children() };
        if (row.verifier === null || row.external_id === null)
          throw new Error(`member ${row.id} has a bad shape`);
        return {
          kind: "leaf" as const,
          id,
          name: nameOf(row.body),
          verifier: asVerifier(row.verifier),
          externalId: row.external_id,
        };
      }),
    wires: sql
      .exec<{
        id: string;
        target_kind: string;
        target_id: string;
        who: string;
        level: Level;
        ops: string | null;
        needs_passkey: number;
        asks: string | null;
        ends_at: number | null;
      }>("SELECT * FROM wires ORDER BY id")
      .toArray()
      .map((row) => ({
        ...(row.target_kind === "room"
          ? { targetKind: "room" as const, targetId: row.target_id as RoomId }
          : { targetKind: "card" as const, targetId: row.target_id as CardId }),
        id: row.id as WireId,
        who: row.who as MemberId,
        level: row.level,
        ops: row.ops === null ? null : (JSON.parse(row.ops) as string[]),
        needsPasskey: row.needs_passkey === 1,
        asks: row.asks as MemberId | null,
        endsAt: row.ends_at,
      })),
  };
}
