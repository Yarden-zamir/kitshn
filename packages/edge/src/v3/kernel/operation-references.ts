import { deployOperations, identityMapOperations as localNames, isJsonObject } from "@kitshn/core";
import type {
  Access,
  Aftermath,
  OpInput,
  OpName,
  CardId,
  AskLine,
  MemberId,
  Requirement,
} from "@kitshn/core";
import { getMember } from "../db/store.ts";
import type { Identity } from "../requests/planning.ts";
import type { Caller } from "./op.ts";
import type { Run } from "./run-restarts.ts";

type LocalName = (typeof localNames)[number];
export const supportsOperation = (name: string) => localNames.some((op) => op === name);
export const isLocalCall = (call: { op: OpName; input: unknown }): call is LocalCall =>
  supportsOperation(call.op);
export type LocalCall = { [K in LocalName]: { op: K; input: OpInput<K> } }[LocalName];
/** A deploy: what it says, what it needs, and the state that it replaces (`appState`). */
interface DeployInput {
  cardId: CardId;
  before: string;
  text: string;
  lines: readonly AskLine[];
  requirements: readonly Requirement[];
  /** Missing: the same call again goes back. */
  after?: Aftermath & { readonly access: Access | null };
  /** The Members who get a share with this call, or a duty in it. Whoever they stand for is what people approve. */
  subjects?: readonly MemberId[];
  /** What the caller lacks, and one of the people who must say yes can give alone (`lends`). */
  lent?: readonly Requirement[];
  /** Where a new app goes. */
  place?: CardId;
  /** Who reads the lines, what the lines read by name, and the answers (`heardAs`). */
  names: { readers: readonly MemberId[]; asked: readonly string[]; heard: string };
}
export type Deploy = {
  [K in (typeof deployOperations)[number]]: { op: K; input: DeployInput };
}[(typeof deployOperations)[number]];
/** `run`: the workflow run that asks, which kitshn starts again after the approvals. */
export type Projection = { identity: Identity; review: LocalCall | Deploy; run?: Omit<Run, "attempt"> };
/** The requests that this kernel keeps. `supportsOperation` names those that it also runs. */
export const isDeploy = (name: string) => deployOperations.some((op) => op === name);
export const deploys = (review: LocalCall | Deploy): review is Deploy => isDeploy(review.op);
export const keepsRequest = (name: string) => supportsOperation(name) || isDeploy(name);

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
