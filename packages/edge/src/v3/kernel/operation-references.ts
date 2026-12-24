import { deployOperations, identityMapOperations, isJsonObject, mapOperations, notAsked } from "@kitshn/core";
import type { OpInput, OpName, CardId, MemberId, Requirement } from "@kitshn/core";
import { getMember } from "../db/store.ts";
import type { Identity } from "../requests/planning.ts";
import type { AskSpec, Classified } from "./asks.ts";
import type { Caller } from "./op.ts";
import type { Run } from "./run-restarts.ts";

type LocalName = (typeof mapOperations)[number];
export type DeployName = (typeof deployOperations)[number];
export const supportsOperation = (name: string) => identityMapOperations.some((op) => op === name);
export const isMapOperation = (name: string) => mapOperations.some((op) => op === name);
export const isLocalCall = (call: { op: OpName; input: unknown }): call is LocalCall =>
  isMapOperation(call.op);
export type LocalCall = { [K in LocalName]: { op: K; input: OpInput<K> } }[LocalName];
/** What a request says and rests on, for everybody whom it asks. */
export interface Described {
  op: string;
  /** `names`: what its lines read by name, and the answers (`heardAs`). */
  spec: AskSpec & Classified;
  /** Who reads the lines. */
  readers: readonly MemberId[];
  /** What a deploy replaces (`appState`). */
  app?: { cardId: CardId; before: string };
  /** What the caller lacks, and one of the people who must say yes can give alone (`lends`). */
  lent?: readonly Requirement[];
  /** Where a new app goes. */
  place?: CardId;
}
/** `run`: the workflow run that asks, which kitshn starts again after the approvals. */
export type Projection = {
  identity: Identity;
  review: Described;
  run?: Omit<Run, "attempt">;
  /** Which stored values a read got: their version, and a digest of their sources (`OpBase.readsValues`). */
  values?: string;
};
export const isDeploy = (name: string) => deployOperations.some((op) => op === name);
/** Whether this kernel keeps the requests of an operation. Sharing and the verification settings have a review of their own. */
export const keepsRequest = (name: string) =>
  !notAsked(name) && !["wire.set", "wire.delete", "identity.trust"].includes(name);

export type Asker = Pick<
  Caller,
  "memberId" | "preview" | "oidcRepoId" | "oidcPr" | "oidcEvent" | "oidcHeadRef" | "oidcRunId"
>;
export function projectIdentity(caller: Asker): Identity {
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
