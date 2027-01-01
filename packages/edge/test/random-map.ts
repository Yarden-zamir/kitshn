// Random maps in a real database, for the tests that compare what kitshn decides on them.
import {
  AT_PAGE,
  EVERYONE_MEMBER_ID,
  type GraphInput,
  KERNEL_SETS,
  KITSHN_ROOM_ID,
  normalizeWireRequirements,
  PRIVATE_ROOM_ID,
  type WireRequirement,
} from "@kitshn/core";
import { RANDOM_NOW } from "../../core/src/testkit.ts";
import * as store from "../src/v3/db/store.ts";
import { card as cardWith } from "../src/v3/db/testkit.ts";
import { Sessions } from "../src/v3/identity/session.ts";
import { deployRequests } from "../src/v3/kernel/operation-requests.ts";
import { HOUR, ids, isSite, loginRow, NOW, opensSite, OPS, type Rng } from "./gives.ts";

/** Writes this random map into the database, in the place of the one before. */
export function seed(sql: SqlStorage, input: GraphInput, rng: Rng, several: boolean) {
  for (const table of ["changes", "asks", "wires", "member_edges"]) sql.exec(`DELETE FROM ${table}`);
  sql.exec("UPDATE cards SET place_id=NULL WHERE id<>'place-edge'");
  sql.exec("UPDATE cards SET room_id=?", PRIVATE_ROOM_ID);
  sql.exec("DELETE FROM cards WHERE id<>'place-edge'");
  sql.exec(`DELETE FROM members WHERE id<>'everyone' AND id NOT LIKE '%:%'`);
  sql.exec(`DELETE FROM rooms WHERE parent_room_id IS NOT NULL`);
  sql.exec(`DELETE FROM rooms WHERE id NOT IN (?,?)`, KITSHN_ROOM_ID, PRIVATE_ROOM_ID);
  for (const room of input.rooms)
    if (room.id !== KITSHN_ROOM_ID && room.id !== PRIVATE_ROOM_ID) store.putRoom(sql, room as never);
  for (const card of input.cards)
    store.putCard(sql, {
      ...card,
      ...(card.placeId !== null && card.placeId !== undefined
        ? { capabilities: cardWith("x", { capabilities: { workload: { driver: "compose" } } }).capabilities }
        : {}),
      ...(card.placeId === null && !("place" in card.capabilities) && rng.chance(0.5)
        ? {
            placeId: "place-edge",
            capabilities: cardWith("x", { capabilities: { workload: { driver: "site" } } }).capabilities,
          }
        : {}),
    } as never);
  store.putMember(sql, {
    id: "owner",
    kind: "leaf",
    verifier: "person",
    externalId: "owner@example.com",
    body: { name: "owner" },
  });
  for (const member of input.members) {
    if (member.id === EVERYONE_MEMBER_ID) continue;
    const { id, kind, name } = member;
    const taken = new Set(ids(sql, "members").map((each) => loginRow(sql, each)?.externalId));
    store.putMember(
      sql,
      member.kind === "leaf"
        ? {
            id,
            kind: "leaf",
            verifier: member.verifier,
            externalId: taken.has(member.externalId) ? id : member.externalId,
            body: { name },
          }
        : ({ id, kind, body: { name } } as never),
    );
  }
  for (const member of input.members)
    for (const id of member.kind === "leaf" ? [] : member.kind === "set" ? member.memberIds : member.leafIds)
      store.addMemberEdge(sql, member.id, id);
  const top = { targetKind: "room", targetId: KITSHN_ROOM_ID, level: "control", ops: null } as const;
  store.putWire(sql, { ...top, id: "admin", who: "owner", needsPasskey: false, asks: null, endsAt: null });
  const people = input.members
    .filter((each) => each.kind === "leaf" && each.verifier === "person")
    .map(({ id }) => id);
  const wires = [...input.wires];
  // Whoever takes part has a share that reaches some change. Else almost every call is refused.
  for (const { id } of input.members.filter(
    (each) => each.kind === "leaf" && (each.verifier === "person" || each.verifier === "token"),
  ))
    for (const n of [0, 1])
      wires.push({
        ...(n === 0 || rng.chance(0.3) ? top : { targetKind: "room", targetId: rng.pick(input.rooms).id }),
        id: `part-${id}-${n}`,
        who: id,
        level: "control",
        // One that covers the change, and one that covers what it reaches: more or less of it, for longer or shorter.
        ops: rng.chance(n === 0 ? 0.1 : 0.5) ? null : [rng.pick(OPS), rng.pick(OPS), rng.pick(OPS)],
        needsPasskey: rng.chance(n === 0 ? 0.15 : 0.4),
        asks: null,
        endsAt: rng.chance(0.5) ? null : RANDOM_NOW + 100,
      } as never);
  for (const wire of wires) {
    if (wire.targetId === PRIVATE_ROOM_ID) continue;
    const approver = input.members.find(({ id }) => id === wire.asks);
    const bad = approver?.kind === "leaf" && approver.verifier !== "person";
    const row = {
      ...wire,
      who: rng.chance(0.1) ? KERNEL_SETS.people.id : wire.who,
      ops: wire.ops && [...new Set(wire.ops.map(() => rng.pick(OPS)))],
      asks: bad ? null : wire.asks,
      endsAt: wire.endsAt === null || wire.endsAt < RANDOM_NOW ? null : NOW + HOUR * rng.int(1, 5),
    };
    if (several && rng.chance(0.3)) {
      const requirements = [
        { kind: "approval", memberId: "owner", self: rng.chance(0.7) },
        ...(people.length > 0
          ? [{ kind: "approval", memberId: rng.pick(people), self: rng.chance(0.7) }]
          : []),
      ] as WireRequirement[];
      const { asks: _, needsPasskey: __, self: ___, ...scope } = row;
      store.insertExtendedWire(sql, { ...scope, requirements } as never, requirements);
    } else if (row.asks === AT_PAGE) {
      // The column holds only Members, so this one is a row of its own.
      const { asks: _, needsPasskey: __, self: ___, ...scope } = row;
      store.insertExtendedWire(sql, scope as never, normalizeWireRequirements(row));
    } else store.putWire(sql, row as never);
  }
  // Somebody may run commands on each machine.
  for (const { id } of input.cards.filter(({ capabilities }) => "place" in capabilities))
    store.putWire(sql, {
      id: `on-${id}`,
      who: rng.pick(people),
      targetKind: "card",
      targetId: id,
      level: "control",
      ops: rng.chance(0.5)
        ? null
        : [rng.pick(["exec.*", "exec.run", "exec.ssh", "exec.forward", "events.run", "app.run.other"])],
      needsPasskey: false,
      asks: null,
      endsAt: null,
    } as never);
  if (input.cards.some(({ id }) => isSite(store.getCard(sql, id)!)))
    store.putWire(sql, { id: "anyone", who: KERNEL_SETS.signedIn.id, ...opensSite({ rng, sql }) } as never);
}

/** As a kitshn with combined approvals serves a call that no login names. */
export const combinedFor = (storage: DurableObjectStorage) => {
  const sessions = new Sessions(storage, {
    installation: "home",
    origin: "https://kit.example.com",
    issuer: "https://team.example.com",
    adminAudience: "admin",
    passkeyAudience: "step",
    keys: () => Promise.reject(new Error("Nobody signs in here.")),
    person: () => null,
    trustVersion: () => "1",
    passkeyPolicyConfirmed: () => true,
  } as never);
  return deployRequests({ sessions, stillValid: () => true, stage: () => undefined });
};
