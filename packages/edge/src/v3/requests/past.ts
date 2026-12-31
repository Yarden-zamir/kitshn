// What stays of a request of several people after the days in which its call can still come back (`RECEIPT_TTL`): what its
// page and its row in History show, for as long as History keeps a change (`pruneHistory`). It has no binding, answer,
// nonce or input, and nothing that starts something reads it. Its row in `request_history` stays where it is.
import type { RequestState, RequestView } from "@kitshn/core";
import { getCard, getMember } from "../db/store.ts";
import type { Sessions } from "../identity/session.ts";
import type { Review, StartedBy } from "./authority.ts";
import { audienceOf, joinAudience, listRequest } from "./history-index.ts";

/** The page of a request that ended. It names Members and targets by ID, so each reader gets the names of their own map. */
export interface PastPage extends Pick<
  RequestView,
  | "op"
  | "target"
  | "text"
  | "effects"
  | "decision"
  | "command"
  | "intent"
  | "ran"
  | "why"
  | "code"
  | "disowned"
  | "endedByPause"
> {
  readonly caller: string;
  /** What stands where an address belongs, where its form does not say so (`plainAddresses`). */
  readonly typed?: readonly string[];
  readonly state: RequestState;
  readonly rows: readonly Pick<
    RequestView["rows"][number],
    "id" | "kind" | "label" | "answered" | "without"
  >[];
  readonly startedBy?: StartedBy;
  /** Whether the caller also decided something, so that they read all of the page. */
  readonly callerDecides: boolean;
  /** What they read then (`FrozenAsk.asker`). */
  readonly asker?: Pick<Review, "effects" | "decision">;
  readonly takenBackBy?: string;
  /** The Job that it started. While kitshn keeps it, it says how the request ran. */
  readonly job?: string;
}
interface Reader {
  readonly member: string;
  /** Who had the Member then. The next one is somebody else. */
  readonly person: string;
  /** They asked or answered. Any other reader could have, and reads it only while they see what it was about. */
  readonly took?: true;
}
type Kept = PastPage & {
  readonly readers: readonly Reader[];
  /** Where a new app was to go, for as long as there is none. */
  readonly room?: string;
};

/** What a page says is for whoever decides. The caller reads what they sent, as in a request to one person. */
export const withoutLines = ({
  things: _things,
  shared: _shared,
  view: _view,
  ...decision
}: NonNullable<PastPage["decision"]>) => ({
  ...decision,
  headline: null,
  lines: [],
  access: null,
});

/** What a page says after the answers so far. Somebody who said once took away what only a yes for good gives. */
export function shownNow({
  effects,
  decision,
  forGood = [],
  rows,
}: Pick<Review, "effects" | "decision" | "forGood" | "rows">): Pick<Review, "effects" | "decision"> {
  if (!rows.some(({ answer }) => answer?.without)) return { effects, ...(decision ? { decision } : {}) };
  // Nobody can choose any more, so the page does not say what each button does.
  const gone = new Set(forGood);
  for (const { text, kind } of decision?.lines ?? []) if (kind === "choice") gone.add(text);
  const stays = (text: string) => !gone.has(text);
  const { view: _view, ...rest } = decision ?? {};
  return {
    effects: effects.filter(stays),
    ...(decision
      ? {
          decision: { ...(rest as typeof decision), lines: decision.lines.filter(({ text }) => stays(text)) },
        }
      : {}),
  };
}

function personOf(s: Sessions, member: string): string | null {
  const row = getMember(s.sql, member);
  if (row?.kind !== "leaf") return null;
  return row.verifier === "person" ? s.holder(member) : `${row.verifier}:${row.externalId}`;
}

export function keepPast(
  s: Sessions,
  {
    id,
    expiresAt,
    audience,
    room,
  }: { id: string; expiresAt: number; audience?: string | undefined; room?: string | undefined },
  page: PastPage,
  readers: readonly { readonly member: string; readonly took: boolean }[],
  closedAt: number,
) {
  const kept: Kept = {
    ...page,
    ...(room === undefined ? {} : { room }),
    readers: readers.flatMap(({ member, took }) => {
      const person = personOf(s, member);
      return person === null ? [] : [{ member, person, ...(took ? { took } : {}) }];
    }),
  };
  const members = kept.readers.map(({ member }) => member);
  const listed = audience ?? audienceOf(members);
  // First, so that the trigger of `request_parents` leaves the row in History.
  s.sql.exec(
    "INSERT INTO past_requests VALUES(?,?,?,?,?)",
    id,
    listed,
    expiresAt,
    closedAt,
    JSON.stringify(kept),
  );
  // Somebody can have left the group that was asked, or will.
  if (audience !== undefined) for (const member of members) joinAudience(s.sql, member, audience);
  else {
    // A request of an older kitshn was listed for everybody.
    const [was] = s.sql
      .exec<{ failed: number }>(
        "DELETE FROM request_history WHERE audience='' AND expires_at=? AND id=? RETURNING failed",
        expiresAt,
        id,
      )
      .toArray();
    listRequest(s.sql, { id, expiresAt, audience: listed, failed: was?.failed === 1 }, members);
  }
}

/** The page for this Member. `sees`: whether they still see its target. */
export function pastPage(
  s: Sessions,
  id: string,
  member: string,
  sees: (target: string) => boolean,
): (PastPage & { readonly expiresAt: number }) | null {
  const [row] = s.sql
    .exec<{ page: string; expires_at: number }>("SELECT page, expires_at FROM past_requests WHERE id=?", id)
    .toArray();
  if (!row) return null;
  const { readers, room, ...page } = JSON.parse(row.page) as Kept;
  const reader = readers.find((each) => each.member === member);
  if (!reader || reader.person !== personOf(s, member)) return null;
  const made = room === undefined || getCard(s.sql, page.target.slice("card:".length)) !== null;
  return reader.took || sees(made ? page.target : room) ? { ...page, expiresAt: row.expires_at } : null;
}

export const disownPast = (sql: SqlStorage, id: string) =>
  sql.exec("UPDATE past_requests SET page=json_set(page,'$.disowned',json('true')) WHERE id=?", id);
