// A page: static files at one address, made by a map drop or `kitshn publish`. One Ask covers the page, its address,
// its files and who can open it. The approver can also allow new versions for a day. That consent stays on the Ask, so
// it adds no Wire: it ends with Revoke, with Lockdown, or once somebody can open the page who could not at approval.
import {
  EVERYONE_MEMBER_ID,
  canonicalJson,
  cardTarget,
  deciding,
  detail,
  effectiveAudience,
  evaluateAnswer,
  isFullGrant,
  line,
  roomTarget,
  said,
  showValue,
  type AskId,
  type AskLine,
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
import { approvalEnds, decodeSpec, type AskSpec, type Proposal } from "./asks.ts";
import { graphForProof, nameOf } from "./graph.ts";
import { approverStillMay, askableVerdict } from "./op.ts";
import { some } from "../plugins/entry-shows.ts";
import { NAMES_SHOWN } from "../plugins/release-shows.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const loginOf = (leaf: { readonly verifier: string; readonly externalId: string }) =>
  leaf.verifier + ":" + leaf.externalId;
/** The login behind a Member now. A Member can be given to another person, so an approval names the login too. */
export const loginOfMember = (graph: Graph, id: MemberId) => {
  const leaf = graph.members.get(id);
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

/** How many can open a page, for the publisher. */
export function audienceOf(graph: Graph, target: Target, now: number) {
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
  };
}

/** Where a page answers: its own addresses, and the library address that a page of kitshn 2 keeps. */
export const pageAddresses = (hostnames: readonly string[], library: string | null = null) => [
  ...hostnames.map((host) => "https://" + host).toSorted(),
  ...(library ? [library] : []),
];

export interface PageRequest {
  readonly name: string;
  readonly cardId: CardId | null;
  readonly requestId: string;
  readonly roomId: RoomId;
  readonly addresses: readonly string[];
  readonly files: readonly SiteArtifactFile[];
  /** The name of the view of kitshn that a new page brings. */
  readonly view?: string | undefined;
  /** The approval of the version that is live now. */
  readonly live?: AskSpec | undefined;
}

/** How many files, for the first screen, and their names and checksum, for Details. */
export function pageFiles(files: readonly SiteArtifactFile[], isView = false): readonly AskLine[] {
  const names = files.map(({ path }) => path);
  const digest = createHash("sha256").update(canonicalJson(files)).digest("hex");
  return [
    // A view says what it does, and how many files that takes decides nothing.
    ...(isView
      ? []
      : [deciding(names.length === 1 ? said`Publishes 1 file.` : said`Publishes ${names.length} files.`)]),
    detail(said`Files: ${some(names, NAMES_SHOWN)}`),
    detail(said`Checksum of the files: ${digest.slice(0, 16)}`),
  ];
}

/**
 * What the approval of a page binds, from the whole map, and what the approver reads, in the names of `shown`. The
 * caller's own words stay in quotes.
 */
export function pageAsk(
  graph: Graph,
  shown: Graph,
  caller: MemberId,
  page: PageRequest,
  now: number,
): Proposal & { readonly publish: NonNullable<AskSpec["publish"]> } {
  const target = page.cardId ? cardTarget(page.cardId) : roomTarget(page.roomId);
  const viewers = viewersOf(graph, target, now);
  const added = page.live?.publish ? newViewers(page.live, viewers) : [];
  const room = showValue(graph.rooms.get(page.roomId)?.name ?? page.roomId);
  const headline =
    page.view === undefined
      ? `${page.cardId ? "New files for the page" : "New page"} ${showValue(page.name)} in ${room}.`
      : `New view: ${showValue(page.view)}`;
  return {
    publish: {
      cardId: page.cardId,
      requestId: page.requestId,
      publisher: loginOfMember(graph, caller) ?? caller,
      addresses: page.addresses,
      viewers: [...viewers.keys()].sort(),
    },
    headline,
    lines: [
      line.change(headline),
      line.change(
        page.addresses.length ? `Address: ${page.addresses.join(", ")}` : "The page has no address.",
      ),
      [...viewers.values()].includes(EVERYONE_MEMBER_ID)
        ? line.open("Anyone on the internet can open it.")
        : line.change(
            viewers.size
              ? `Who can open it: ${namesOf(shown, viewers.values())}.`
              : "Nobody can open it yet.",
          ),
      ...(added.length
        ? [line.change(`New since the live version was approved: ${namesOf(shown, added)}.`)]
        : []),
    ],
    // New files give nobody access. A new page opens to everybody who can open its Room.
    gained: page.cardId ? [] : effectiveAudience(graph, target, now).grants.filter(isFullGrant),
  };
}

export const pageText = (
  name: string,
  addresses: readonly string[],
  update: boolean,
  /** The view of kitshn that the page brings. */
  view?: string,
) =>
  `publish ${update ? "new files to " : ""}the page ${showValue(name)}` +
  (view === undefined ? "" : ` as the view ${showValue(view)}`) +
  (addresses.length ? " at " + addresses.join(", ") : " with no address");

/** The leaves that open the page now and could not at approval. A page that was public hides nobody. */
function newViewers(spec: AskSpec, viewers: ReadonlyMap<string, MemberId>): MemberId[] {
  const before = new Set(spec.publish?.viewers);
  if ([...before].some((login) => login.startsWith("everyone:"))) return [];
  return [...viewers].filter(([login]) => !before.has(login)).map(([, leaf]) => leaf);
}

/** Whether everybody who opens the page now could do so at its approval. */
export const opensToNobodyNew = (spec: AskSpec, viewers: ReadonlyMap<string, MemberId>) =>
  newViewers(spec, viewers).length === 0;

/** The approvals of this publisher for this page, newest first. The index `asks_page` holds only page Asks. */
const approvalsOf = (sql: SqlStorage, caller: MemberId, cardId: CardId) =>
  sql
    .exec<{ id: AskId }>(
      `SELECT id FROM asks WHERE json_extract(spec,'$.publish.cardId')=? AND caller=? AND state='approved'
       ORDER BY created_at DESC, id DESC`,
      cardId,
      caller,
    )
    .toArray()
    .map(({ id }) => id);

/**
 * The approval that covers this release: the one of the page itself for its first files, or a day approval for new
 * versions. The caller must still ask the same approver, and the approver must still hold everything. A staged release
 * brings its approval as `consent`, so its uploads read that one row. As in `reusable`, a day approval and a release
 * that already runs on its approval do not lapse with the approver's passkey login. A one-time approval does.
 */
export function pageConsent(
  sql: SqlStorage,
  graph: Graph,
  caller: { readonly memberId: MemberId; readonly passkey: boolean },
  release: {
    readonly cardId: CardId;
    readonly requestId: string;
    readonly addresses?: readonly string[];
    readonly requirements: readonly Requirement[];
    readonly askable?: readonly Requirement[];
    readonly consent?: store.Ask | null;
  },
  now: number,
): AskId | null {
  const { cardId, requirements } = release;
  const verdict = askableVerdict(
    graph,
    { caller: caller.memberId, passkey: caller.passkey },
    requirements,
    release.askable ?? [],
    now,
  );
  if (verdict.verdict !== "ask") return null;
  const viewers = viewersOf(graph, cardTarget(cardId), now);
  const covers = (ask: store.Ask | null) => {
    if (!ask || ask.caller !== caller.memberId || approvalEnds(ask, release.requestId) <= now) return false;
    const spec = decodeSpec(ask.spec);
    const { answer, publish } = spec;
    if (!answer || publish?.cardId !== cardId) return false;
    const by = answer.by as MemberId;
    const day = answer.until !== undefined && now < answer.until;
    const answerGraph =
      answer.passkey === true && !day && release.consent === undefined
        ? graphForProof(graph, answer.passkeyAt ?? 0, now)
        : graph;
    return (
      publish.publisher === loginOfMember(graph, caller.memberId) &&
      answer.login === loginOfMember(graph, by) &&
      canonicalJson(publish.addresses) === canonicalJson(release.addresses) &&
      (release.consent !== undefined || !newViewers(spec, viewers).length) &&
      verdict.pending.every((entry) => entry.approvers.includes(ask.approver as MemberId)) &&
      // A release that started on this approval goes on.
      (release.consent !== undefined || approverStillMay(graph, ask, spec, now, caller.passkey ? now : 0)) &&
      evaluateAnswer(
        answerGraph,
        {
          approver: by,
          passkey: answer.passkey === true,
          ask: {
            caller: caller.memberId,
            passkey: spec.callerPasskey ?? false,
            approverId: ask.approver as MemberId,
            requirements,
          },
          grant: null,
        },
        now,
      ).verdict === "run"
    );
  };
  if (release.consent !== undefined) return covers(release.consent) ? (release.consent!.id as AskId) : null;
  return approvalsOf(sql, caller.memberId, cardId).find((id) => covers(store.getAsk(sql, id))) ?? null;
}

/**
 * What holds this address for another page, until its request ends or a day passes: `ask` is that request, or null when
 * nobody was asked yet.
 */
export const reservedAddress = (
  sql: SqlStorage,
  host: string,
  own: { readonly caller: MemberId; readonly requestId: string },
  now: number,
): { readonly ask: string | null } | undefined =>
  sql
    .exec<{ ask: string | null }>(
      `SELECT d.ask_id AS ask FROM site_drops d LEFT JOIN asks a ON a.id=d.ask_id
       WHERE d.draft IS NOT NULL AND d.created>? AND json_extract(d.draft,'$.siteDrop.hostname')=?
         AND NOT (d.caller=? AND d.request_id=?)
         AND (d.card_id IS NULL OR EXISTS (SELECT 1 FROM cards WHERE id=d.card_id))
         AND (a.id IS NULL OR (a.state IN ('pending','approved') AND a.expires_at>?))
         ${
           store.identityEnabled(sql)
             ? "AND NOT EXISTS (SELECT 1 FROM request_parents WHERE id=d.ask_id AND closed IS NOT NULL AND closed<>'consumed')"
             : ""
         } LIMIT 1`,
      now - DAY_MS,
      host,
      own.caller,
      own.requestId,
      now,
    )
    .toArray()[0];

/** Lockdown ends every day approval. The published versions stay. */
export const endDayApprovals = (sql: SqlStorage) =>
  sql.exec(
    `UPDATE asks SET spec=json_set(spec,'$.revoked',json('true'))
     WHERE state='approved' AND json_extract(spec,'$.answer.until') IS NOT NULL AND json_extract(spec,'$.revoked') IS NULL`,
  );
