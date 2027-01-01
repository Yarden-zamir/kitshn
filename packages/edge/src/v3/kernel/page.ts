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
  isFullGrant,
  line,
  roomTarget,
  said,
  showValue,
  type AskLine,
  type CardId,
  type Graph,
  type MemberId,
  type RoomId,
  type SiteArtifactFile,
  type Target,
} from "@kitshn/core";
import { createHash } from "node:crypto";
import { type AskSpec, type Proposal } from "./asks.ts";
import { people, told } from "./crowd.ts";
import { memberText } from "./graph.ts";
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

function openedBy(graph: Graph, leaves: Iterable<MemberId>, says: (who: string) => string) {
  const them = people(graph, membersOf(graph, leaves), (id) => memberText(graph, id).text);
  return told(says(them.text), [them]);
}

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
      ...([...viewers.values()].includes(EVERYONE_MEMBER_ID)
        ? [line.open("Anyone on the internet can open it.")]
        : viewers.size === 0
          ? [line.change("Nobody can open it yet.")]
          : openedBy(shown, viewers.values(), (who) => `Who can open it: ${who}.`)),
      ...(added.length === 0
        ? []
        : openedBy(shown, added, (who) => `New since the live version was approved: ${who}.`)),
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
      `SELECT d.ask_id AS ask FROM site_drops d
       WHERE d.draft IS NOT NULL AND d.created>? AND json_extract(d.draft,'$.siteDrop.hostname')=?
         AND NOT (d.caller=? AND d.request_id=?)
         AND (d.card_id IS NULL OR EXISTS (SELECT 1 FROM cards WHERE id=d.card_id))
         AND (d.ask_id IS NULL OR EXISTS
           (SELECT 1 FROM request_parents WHERE id=d.ask_id AND (closed IS NULL OR closed='consumed')))
       LIMIT 1`,
      now - DAY_MS,
      host,
      own.caller,
      own.requestId,
    )
    .toArray()[0];
