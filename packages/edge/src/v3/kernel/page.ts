// A page: static files at one address, made by a map drop or `kitshn publish`. One Ask covers the page, its address,
// its files and who can open it. The approver can also allow new versions for a day. That consent stays on the Ask, so
// it adds no Wire: it ends with Revoke, with Lockdown, or once somebody can open the page who could not at approval.
import {
  EVERYONE_MEMBER_ID,
  canonicalJson,
  cardTarget,
  effectiveAudience,
  evaluateAnswer,
  isFullGrant,
  roomTarget,
  showValue,
  type AskId,
  type CardId,
  type Graph,
  type MemberId,
  type Requirement,
  type RoomId,
  type SiteArtifactFile,
  type Target,
} from "@kitshn/core";
import { createHash } from "node:crypto";
import * as store from "../db/store.ts";
import { decodeSpec, type AskSpec } from "./asks.ts";
import { nameOf } from "./graph.ts";
import { askableVerdict } from "./op.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const loginOf = (leaf: { readonly verifier: string; readonly externalId: string }) =>
  leaf.verifier + ":" + leaf.externalId;
const publisherOf = (graph: Graph, caller: MemberId) => {
  const leaf = graph.members.get(caller);
  return leaf?.kind === "leaf" ? loginOf(leaf) : null;
};

/** Every login that can open the target now, with its leaf. An Ask or a grant of single ops opens nothing. */
export function viewersOf(graph: Graph, target: Target, now: number): Map<string, MemberId> {
  return new Map(
    effectiveAudience(graph, target, now)
      .grants.filter(isFullGrant)
      .map((grant) => [loginOf(grant), grant.leafId]),
  );
}

/** The Members behind some logins: two logins of one identity are one person. */
function membersOf(graph: Graph, leaves: Iterable<MemberId>): MemberId[] {
  const identities = [...graph.members.values()].flatMap((member) =>
    member.kind === "identity" ? member.leafIds.map((leaf) => [leaf, member.id] as const) : [],
  );
  const owner = new Map(identities);
  return [...new Set([...leaves].map((leaf) => owner.get(leaf) ?? leaf))];
}

const listed = (items: readonly string[], limit: number) =>
  items.length > limit
    ? items.slice(0, limit).join(", ") + ` and ${items.length - limit} more`
    : items.join(", ");
const namesOf = (graph: Graph, leaves: Iterable<MemberId>) =>
  listed(
    membersOf(graph, leaves)
      .map((id) => showValue(nameOf(graph, id)))
      .sort(),
    20,
  );

/** Who can open a page, for the publisher. Names only where the caller may read them. */
export function audienceOf(graph: Graph, target: Target, now: number, named: boolean) {
  const leaves = [...viewersOf(graph, target, now).values()];
  const people = membersOf(
    graph,
    leaves.filter((id) => {
      const leaf = graph.members.get(id);
      return leaf?.kind === "leaf" && leaf.verifier === "person";
    }),
  );
  return {
    everyone: leaves.includes(EVERYONE_MEMBER_ID),
    people: people.length,
    ...(named ? { names: people.map((id) => nameOf(graph, id)).sort() } : {}),
  };
}

export interface PageRequest {
  readonly name: string;
  readonly cardId: CardId | null;
  readonly requestId: string;
  readonly roomId: RoomId;
  readonly hostnames: readonly string[];
  readonly files: readonly SiteArtifactFile[];
}

/** What the approval of a page binds and what the approver reads. The caller's own words stay in quotes. */
export function pageAsk(
  sql: SqlStorage,
  graph: Graph,
  caller: MemberId,
  page: PageRequest,
  now: number,
): { readonly publish: NonNullable<AskSpec["publish"]>; readonly effects: string[] } {
  const viewers = viewersOf(graph, page.cardId ? cardTarget(page.cardId) : roomTarget(page.roomId), now);
  const last = page.cardId
    ? approvals(sql, caller, page.cardId).find(({ spec }) => spec.usedAt !== null)
    : null;
  const added = last ? newViewers(last.spec, viewers) : [];
  const digest = createHash("sha256").update(canonicalJson(page.files)).digest("hex");
  const room = showValue(graph.rooms.get(page.roomId)?.name ?? page.roomId);
  return {
    publish: {
      cardId: page.cardId,
      requestId: page.requestId,
      publisher: publisherOf(graph, caller) ?? caller,
      hostnames: page.hostnames.toSorted(),
      viewers: [...viewers.keys()].sort(),
    },
    effects: [
      `${page.cardId ? "New files for the page" : "New page"} ${showValue(page.name)} in ${room}.`,
      page.hostnames.length
        ? `Address: ${page.hostnames.map((host) => "https://" + host).join(", ")}`
        : "The page has no address.",
      [...viewers.values()].includes(EVERYONE_MEMBER_ID)
        ? "Anyone on the internet can open it."
        : viewers.size
          ? `Who can open it: ${namesOf(graph, viewers.values())}.`
          : "Nobody can open it yet.",
      ...(added.length ? [`Not at the last approval: ${namesOf(graph, added)}. They can open it now.`] : []),
      `${page.files.length} ${page.files.length === 1 ? "file" : "files"}: ${listed(
        page.files.map((file) => showValue(file.path)),
        20,
      )}. Digest ${digest.slice(0, 16)}.`,
    ],
  };
}

export const pageText = (name: string, hostnames: readonly string[], update: boolean) =>
  `publish ${update ? "new files to " : ""}the page ${showValue(name)}` +
  (hostnames.length ? " at " + hostnames.map((host) => "https://" + host).join(", ") : " with no address");

/** The leaves that open the page now and could not at approval. A page that was public hides nobody. */
function newViewers(spec: AskSpec, viewers: ReadonlyMap<string, MemberId>): MemberId[] {
  const before = new Set(spec.publish?.viewers);
  if ([...before].some((login) => login.startsWith("everyone:"))) return [];
  return [...viewers].filter(([login]) => !before.has(login)).map(([, leaf]) => leaf);
}

/** The approvals of this publisher for this page that nobody withdrew, newest first. */
function approvals(sql: SqlStorage, caller: MemberId, cardId: CardId) {
  return sql
    .exec<{ id: string }>(
      `SELECT id FROM asks WHERE caller=? AND state='approved' AND shape IN ('card.create','release.deploy')
       AND json_extract(spec,'$.publish.cardId')=? ORDER BY created_at DESC, rowid DESC`,
      caller,
      cardId,
    )
    .toArray()
    .flatMap(({ id }) => {
      const ask = store.getAsk(sql, id);
      return ask ? [{ ask, spec: decodeSpec(ask.spec) }] : [];
    });
}

export const dayUntil = (now: number) => now + DAY_MS;

/**
 * The approval that already covers this release: the one of the page itself for its first files, or a day approval for
 * new versions. The caller must still ask the same approver, and the approver must still hold everything.
 */
export function pageConsent(
  sql: SqlStorage,
  graph: Graph,
  caller: { readonly memberId: MemberId; readonly passkey: boolean },
  release: {
    readonly cardId: CardId;
    readonly requestId: string;
    readonly hostnames: readonly string[];
    readonly requirements: readonly Requirement[];
    readonly askable: readonly Requirement[];
  },
  now: number,
): AskId | null {
  const verdict = askableVerdict(
    graph,
    { caller: caller.memberId, passkey: caller.passkey },
    release.requirements,
    release.askable,
    now,
  );
  if (verdict.verdict !== "ask") return null;
  const viewers = viewersOf(graph, cardTarget(release.cardId), now);
  for (const { ask, spec } of approvals(sql, caller.memberId, release.cardId)) {
    const { answer, publish } = spec;
    if (!answer || !publish || spec.revoked || spec.superseded) continue;
    const first = spec.op === "card.create" && publish.requestId === release.requestId && ask.expiresAt > now;
    if (!first && !(answer.until !== undefined && now < answer.until)) continue;
    if (
      publish.publisher === publisherOf(graph, caller.memberId) &&
      canonicalJson(publish.hostnames) === canonicalJson(release.hostnames.toSorted()) &&
      !newViewers(spec, viewers).length &&
      graph.members.has(answer.by as MemberId) &&
      verdict.pending.every((entry) => entry.approvers.includes(ask.approver as MemberId)) &&
      evaluateAnswer(
        graph,
        {
          approver: answer.by as MemberId,
          passkey: answer.passkey === true,
          ask: {
            caller: caller.memberId,
            approverId: ask.approver as MemberId,
            requirements: release.requirements,
          },
          grant: null,
        },
        now,
      ).verdict === "run"
    )
      return ask.id as AskId;
  }
  return null;
}

/** A page card that another page is about to take the address of, until its Ask ends or a day passes. */
export const reservedAddress = (
  sql: SqlStorage,
  host: string,
  own: { readonly caller: MemberId; readonly requestId: string },
  now: number,
) =>
  sql
    .exec(
      `SELECT 1 FROM site_drops d LEFT JOIN asks a ON a.id=d.ask_id
       WHERE d.draft IS NOT NULL AND d.created>? AND json_extract(d.draft,'$.siteDrop.hostname')=?
         AND NOT (d.caller=? AND d.request_id=?)
         AND (a.id IS NULL OR (a.state IN ('pending','approved') AND a.expires_at>?)) LIMIT 1`,
      now - DAY_MS,
      host,
      own.caller,
      own.requestId,
      now,
    )
    .toArray().length > 0;

/** Lockdown ends every day approval. The published versions stay. */
export const endDayApprovals = (sql: SqlStorage) =>
  sql.exec(
    `UPDATE asks SET spec=json_set(spec,'$.revoked',json('true'))
     WHERE state='approved' AND json_extract(spec,'$.answer.until') IS NOT NULL AND json_extract(spec,'$.revoked') IS NULL`,
  );
