import type { AskedApp } from "./first-deploy.ts";
import type { Part } from "../requests/authority.ts";
import {
  deployOperations,
  EVERYONE_MEMBER_ID,
  isJsonObject,
  mapOperations,
  operationSet,
} from "@kitshn/core";
import type { OpInput, OpName, CardId, MemberId, Requirement } from "@kitshn/core";
import { storageKey } from "../db/cost.ts";
import { getMember, identityEnabled } from "../db/store.ts";
import type { Identity, Instead } from "../requests/planning.ts";
import type { AskSpec, Classified } from "./asks.ts";
import type { Caller } from "./op.ts";
import type { Run } from "./run-restarts.ts";
import type { TimeChange } from "../plugins/site-time.ts";
import type { StandingEnd } from "./standing.ts";

type LocalName = (typeof mapOperations)[number];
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
  /** The card of a computer that the repository gets in place of a new one. A no takes its claim away (claims.ts). */
  gives?: CardId;
  /** Whom it asks as if a share said so (`asIf` in requests/planning.ts). */
  instead?: Instead | undefined;
  /** It changes the time of a Site: `timeRests` as the page was written. Each approver verifies for it. */
  time?: { readonly change: TimeChange; readonly rests: string };
}
export type Proved = Pick<Caller, "device" | "lately" | "passkeyAt">;
/** `run`: the workflow run that asks, which kitshn starts again after the approvals. */
export type Projection = {
  identity: Identity;
  /** The Member itself asked. Missing: something that may do less asked for it, or kitshn does not know. */
  asItself?: true;
  review: Described;
  run?: Omit<Run, "attempt">;
  /** The new app whose page names shares (`noteShares`). */
  shares?: string;
  /** A repository that no share serves asks an owner for this app (first-deploy.ts). */
  newApp?: AskedApp;
  /** The key of the new app that it makes for a repository (`appOf`), whoever is asked. Its request ends with the app. */
  makes?: string;
  /** Its verification opens every share of this login that takes a passkey, for as long as a passkey login counts. */
  window?: true;
  /** Which stored values a read got: their version, and a digest of their sources (`OpBase.readsValues`). */
  values?: string;
  /** Why the caller asks, in its own words. */
  intent?: string;
  /** The view through which the caller asked (`through-view.ts`). */
  view?: MemberId;
  /** The person at the page confirmed it when they asked, for this view, or for a share of their own (`page-yes.ts`). */
  said?: MemberId;
  /** The share of that view asks this Member first. The caller alone would need no approval. */
  forView?: MemberId;
  /** The command that the last approval starts. Without it, the caller sends its call again. */
  start?: {
    op: string;
    input: unknown;
    provenBy: string;
    /** Whoever was deleted and comes back is somebody else (`memberGeneration`). Missing: from an older kitshn. */
    generation?: string | null;
  };
  /** The passkey of whoever asked, as it counted when they asked. It counts for this call alone, with their login. */
  proved?: Proved;
  /** What a share by a call made, as the call answers it. */
  made?: object;
  /** The Job that the request started. */
  job?: string;
  /** What proved the caller when they asked (`provenBy`): another computer is somebody else. */
  provenBy?: string;
  /** The login that used the approvals. Where they took a verification, no other login goes on with them. */
  usedBy?: string;
  /** When a look inside is over (looks.ts). */
  until?: number;
  /** `ports.open_door`: the IP address that the port is open for. */
  from?: string;
  /** kitshn closed what ran on that look, or the files of a copy (`COPY_OP`) need approvals again. */
  ended?: true;
  /** The Actions and subscriptions that run by themselves on its approvals, and how one of them ended (standing.ts). */
  stands?: readonly {
    readonly name: string;
    /** What people approved for this one. What the request holds for another one does not count for it. An old one has none. */
    readonly needs?: readonly string[];
    /** How the request named a need, where that differs (`StandingNeeds`). */
    readonly askedAs?: Readonly<Record<string, string>>;
    /** The shares and people that this one rests on. Missing: nobody looked since it began, so all of them count. */
    readonly part?: Part;
    readonly ended?: StandingEnd;
    readonly dropped?: number;
  }[];
  /** The recipe that the request changes. A newer one of the same caller takes its place. */
  recipe?: RecipePart;
  /** Why the request ended, in words, where its state does not say it (same-computer.ts). */
  why?: string;
  /** Why it ended before everybody answered (`DeployRequests.end`), where kitshn can say more than that something changed. */
  endedFor?: string;
  /** How all of them ended. */
  standsUntil?: StandingEnd;
  /** Who took the request back before it ran. */
  takenBackBy?: MemberId;
  /** A computer used the join code that the request gave. */
  codeUsed?: true;
};
/** A call that shares, by an agent or a program. Its last approval makes the share. */
const SHARES = operationSet("wire.share", "wire.set", "wire.delete");
export const isShareCall = (name: string) => SHARES.has(name);
/** Its files stay readable on its approvals for a day (`copied`). */
export const COPY_OP = "site.export";
/** The part of a recipe that a call sets: a deploy of one app says nothing about the others. */
export interface RecipePart {
  readonly key: string;
  readonly names: readonly string[];
}
export const isDeploy = (name: string) => deployOperations.some((op) => op === name);
const EDITOR_SHARES = operationSet("wire.set", "wire.delete");
/** The editor of the map shares with a review of its own, and changes the verification settings. */
export const isSharing = (name: string) => name === "identity.trust" || EDITOR_SHARES.has(name);

export type Asker = Pick<
  Caller,
  "memberId" | "preview" | "oidcRepoId" | "oidcPr" | "oidcEvent" | "oidcHeadRef" | "oidcRunId"
>;
/** These are about the app and not about one commit, so a newer run uses the yes too. Else a busy repository gets none. */
const OF_ANY_RUN = ["deploy.ensure_card", "subscriptions.replace"];
export function projectIdentity(caller: Asker, op?: string): Identity {
  const { memberId, preview, oidcRepoId, oidcPr, oidcEvent, oidcHeadRef, oidcRunId } = caller;
  return {
    memberId,
    preview,
    plugin: null,
    ...(oidcRepoId !== undefined ? { oidcRepoId } : {}),
    ...(oidcPr !== undefined ? { oidcPr } : {}),
    ...(oidcEvent !== undefined ? { oidcEvent } : {}),
    ...(oidcHeadRef !== undefined ? { oidcHeadRef } : {}),
    ...(oidcRunId !== undefined && !OF_ANY_RUN.includes(op ?? "") ? { oidcRunId } : {}),
  };
}

export function currentIdentity(sql: SqlStorage, identity: Identity) {
  // Whoever did not sign in cannot ask, and a request that one sent has ended.
  if (identity.memberId === EVERYONE_MEMBER_ID) return null;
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

/** Whether several people approve it. An ordinary request has no row here. */
export const isSeveral = (sql: SqlStorage, id: string) =>
  identityEnabled(sql) && operationReference(sql, id) !== null;
export function operationReference(sql: SqlStorage, id: string): Projection | null {
  const kept = reads.get(storageKey(sql));
  const had = kept?.get(id);
  if (had !== undefined) return had;
  const row = sql
    .exec<{ projection: string }>("SELECT projection FROM request_operation_refs WHERE parent=?", id)
    .toArray()[0];
  const projection = row ? (JSON.parse(row.projection) as Projection) : null;
  kept?.set(id, projection);
  return projection;
}
/** The requests that `readOnce` keeps. */
const reads = new WeakMap<SqlStorage, Map<string, Projection | null>>();
/**
 * Reads each request once while `work` runs, for a loop that asks about many functions of the same one: a request with
 * a hundred long commands has a megabyte, and reading it takes milliseconds. `work` never waits, so nothing else runs
 * meanwhile, and it opens no transaction, because a rollback would bring back what a request was.
 */
export function readOnce<T>(sql: SqlStorage, work: () => T extends PromiseLike<unknown> ? never : T): T {
  const key = storageKey(sql);
  if (reads.has(key)) return work();
  reads.set(key, new Map());
  try {
    return work();
  } finally {
    reads.delete(key);
  }
}
/** The only way to change what a request keeps. `set`: the new projection in SQL, with `values` for its `?`. */
export function changeReference(
  sql: SqlStorage,
  id: string,
  set: string,
  ...values: readonly SqlStorageValue[]
): void {
  sql.exec(`UPDATE request_operation_refs SET projection=${set} WHERE parent=?`, ...values, id);
  reads.get(storageKey(sql))?.delete(id);
}
