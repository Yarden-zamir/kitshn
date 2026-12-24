import { identityMapOperations as localNames, isJsonObject, type OpInput, type OpName } from "@kitshn/core";
import type { CardId, AskLine, MemberId, Requirement } from "@kitshn/core";
import { getMember } from "../db/store.ts";
import type { Identity } from "../requests/planning.ts";
import type { Caller } from "./op.ts";
import type { Run } from "./run-restarts.ts";

type LocalName = (typeof localNames)[number];
export const supportsOperation = (name: string) => localNames.some((op) => op === name);
export const isLocalCall = (call: { op: OpName; input: unknown }): call is LocalCall =>
  supportsOperation(call.op);
export type LocalCall = { [K in LocalName]: { op: K; input: OpInput<K> } }[LocalName];
/** A deploy to a Site that exists already: what it says, what it needs, and the state that it replaces (`siteState`). */
export type SiteDeploy = {
  op: "release.deploy";
  input: {
    cardId: CardId;
    before: string;
    text: string;
    lines: readonly AskLine[];
    requirements: readonly Requirement[];
    /** Who reads the lines, what the lines read by name, and the answers (`heardAs`). */
    names: { readers: readonly MemberId[]; asked: readonly string[]; heard: string };
  };
};
/** `run`: the workflow run that asks, which kitshn starts again after the approvals. */
export type Projection = { identity: Identity; review: LocalCall | SiteDeploy; run?: Omit<Run, "attempt"> };
/** The requests that this kernel keeps. `supportsOperation` names those that it also runs. */
export const keepsRequest = (name: string) => supportsOperation(name) || name === "release.deploy";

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
