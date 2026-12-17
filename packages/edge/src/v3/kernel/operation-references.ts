import { isJsonObject, type OpInput, type OpName } from "@kitshn/core";
import { getMember } from "../db/store.ts";
import type { Identity } from "../requests/planning.ts";
import type { Caller } from "./op.ts";

// reserve runs before Requests inserts the parent in the same transaction.
export const operationReferenceSchema = `CREATE TABLE request_operation_refs (
  parent TEXT PRIMARY KEY REFERENCES request_parents(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  projection TEXT NOT NULL CHECK(json_valid(projection))
) STRICT`;

const localNames = [
  "room.rename",
  "card.set_tags",
  "card.set_data",
  "card.stage_icon",
] as const satisfies readonly OpName[];
type LocalName = (typeof localNames)[number];
export const supportsOperation = (name: string) => localNames.some((op) => op === name);
export const isLocalCall = (call: { op: OpName; input: unknown }): call is LocalCall =>
  supportsOperation(call.op);
export type LocalCall = { [K in LocalName]: { op: K; input: OpInput<K> } }[LocalName];
export type Projection = { identity: Identity; review: LocalCall };

export function projectIdentity(caller: Caller): Identity {
  const { memberId, preview, oidcRepoId, oidcPr, oidcEvent, oidcHeadRef, oidcRunId } = caller;
  return {
    memberId,
    preview,
    plugin: null,
    ...(oidcRepoId !== undefined ? { oidcRepoId } : {}),
    ...(oidcPr !== undefined ? { oidcPr } : {}),
    ...(oidcEvent !== undefined ? { oidcEvent } : {}),
    ...(oidcHeadRef !== undefined ? { oidcHeadRef } : {}),
    ...(oidcRunId !== undefined ? { oidcRunId } : {}),
  };
}

export function currentIdentity(sql: SqlStorage, identity: Identity) {
  const member = getMember(sql, identity.memberId);
  if (member?.kind !== "leaf" || identity.plugin || identity.preview || identity.cause || identity.siteButton)
    return null;
  if (
    member.verifier === "repo" &&
    (!identity.oidcRepoId || !isJsonObject(member.body) || member.body["repoId"] !== identity.oidcRepoId)
  )
    return null;
  return identity;
}

export function operationReference(sql: SqlStorage, id: string) {
  const row = sql
    .exec<{ projection: string }>("SELECT projection FROM request_operation_refs WHERE parent=?", id)
    .toArray()[0];
  return row ? (JSON.parse(row.projection) as Projection) : null;
}
