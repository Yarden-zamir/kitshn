import { deleteMeta, getMeta, putMeta, holdsMembers } from "../db/store.ts";
import { digest } from "../identity/session.ts";
import { HOST_TTL_MS, pageKey, type Publication } from "../public-page.ts";
import { publicPages, resolvePublicHost } from "./content.ts";
import { planOwners, publishOwners } from "./page-owners.ts";
import { unattendedGraph } from "./unattended.ts";

const DAY = 86_400_000;
const RETRY = 30_000;
type Row = {
  host: string;
  card: string;
  prior: string;
  keep_until: number;
  stamp: string | null;
  id: string;
  until_ms: number;
  state: "writing" | "live" | "closing" | "draining" | "closed";
  due: number | null;
};
type Bucket = Pick<R2Bucket, "get" | "put" | "list">;

export const dirtyPages = (sql: SqlStorage) => getMeta(sql, "pages_dirty") !== null;
const unscanned = (sql: SqlStorage) => getMeta(sql, "pages_known") === null && holdsMembers(sql);
export const nextPage = (sql: SqlStorage) =>
  dirtyPages(sql)
    ? 0
    : sql.exec<{ at: number | null }>("SELECT min(due) AS at FROM public_pages WHERE due IS NOT NULL").one()
        .at;

// Hold only the Cards this host could still name, including earlier owners of a reused address.
// Before the first scan nobody knows what the stored answers name, so every Card waits.
export function pagesPending(sql: SqlStorage, card: string, now: number) {
  if (unscanned(sql)) return true;
  return !!sql
    .exec(
      `SELECT 1 FROM public_pages WHERE
    (card=? AND (state IN ('writing','closing') OR (state='live' AND EXISTS(SELECT 1 FROM meta WHERE key='pages_dirty'))))
    OR ((keep_until>? OR state IN ('writing','closing')) AND ? IN (SELECT value FROM json_each(prior))) LIMIT 1`,
      card,
      now,
      card,
    )
    .toArray().length;
}

export function pageStatus(sql: SqlStorage, visible?: ReadonlySet<string>, now = Date.now()) {
  // A change that no plan has seen yet may have opened an address again for a moment, so nothing is Closed until then.
  const dirty = dirtyPages(sql);
  return sql
    .exec<{ host: string; state: string; card: string }>(
      "SELECT host,state,card FROM public_pages WHERE host!='' AND (? OR state IN ('closing','draining','closed')) ORDER BY host",
      Number(dirty),
    )
    .toArray()
    .filter(({ host, card }) => {
      if (visible && !visible.has(card)) return false;
      const answer = resolvePublicHost(sql, host, now);
      return answer.kind !== "public-site" && answer.kind !== "public-file";
    })
    .map(({ host, state }) => ({ host, closed: state === "closed" && !dirty }));
}

// A state import does not carry local publication rows. Reconcile unseen live answers
// through the same writer. A failed list leaves the scan due for the next alarm.
async function recover(sql: SqlStorage, bucket: Bucket) {
  const prefix = pageKey("");
  let cursor: string | undefined;
  do {
    const result = await bucket.list({ prefix, include: ["customMetadata"], ...(cursor ? { cursor } : {}) });
    for (const object of result.objects) {
      if (object.customMetadata?.closed === "1") continue;
      const host = object.key.slice(prefix.length);
      sql.exec(
        "INSERT OR IGNORE INTO public_pages(host,card,id,until_ms,state,due) VALUES(?,?,?,0,'closing',0)",
        host,
        object.customMetadata?.card ?? "",
        crypto.randomUUID(),
      );
    }
    cursor = result.truncated ? result.cursor : undefined;
  } while (cursor);
  putMeta(sql, "pages_known", "1");
}

// No await between reading authority and recording the intent, including the first publication.
// The target never goes back to absent. A delayed create cannot win after a close, even across eviction.
function plan(sql: SqlStorage, now: number, answered: ReadonlyMap<string, number>, started: number) {
  // After an eviction nobody knows what this kernel answered before a change that no plan has seen yet. So its last
  // answer counts as given when this object started.
  const unknown = dirtyPages(sql) ? started : 0;
  const graph = unattendedGraph(sql);
  const owners = planOwners(sql, now + RETRY);
  const wanted = publicPages(sql, graph, now);
  const rows = new Map(
    sql
      .exec<Row>("SELECT * FROM public_pages WHERE host!=''")
      .toArray()
      .map((row) => [row.host, row]),
  );
  const work = new Map<string, Publication>();
  let changed = false;
  for (const host of new Set([...rows.keys(), ...wanted.keys()])) {
    const page = wanted.get(host);
    const old = rows.get(host);
    if (!page && (old?.state === "draining" || old?.state === "closed")) {
      const open = (answered.get(host) ?? unknown) + HOST_TTL_MS;
      const due = old.due ?? Infinity;
      if (open > now && (old.state === "closed" || due < open))
        sql.exec("UPDATE public_pages SET state='draining',due=? WHERE host=?", open, host);
      else if (due > now) continue;
      else if (old.state === "closed") sql.exec("DELETE FROM public_pages WHERE host=?", host);
      else sql.exec("UPDATE public_pages SET state='closed',due=? WHERE host=?", now + 60_000, host);
      changed = true;
      continue;
    }
    const stamp = page ? digest(JSON.stringify(page)) : null;
    if (old?.state === "live" && old.stamp === stamp && old.due! > now) continue;
    const retry =
      old &&
      old.stamp === stamp &&
      (old.state === "closing" || (old.state === "writing" && old.until_ms > now));
    const id = retry ? old.id : crypto.randomUUID();
    const endsAt = retry ? old.until_ms : page ? Math.min(now + 2 * DAY, page.until) : 0;
    const prior = new Set<string>(
      old && (old.keep_until > now || old.state === "writing" || old.state === "closing")
        ? JSON.parse(old.prior)
        : [],
    );
    if (old && old.card) prior.add(old.card);
    sql.exec(
      "INSERT OR REPLACE INTO public_pages(host,card,stamp,id,until_ms,state,due,prior) VALUES(?,?,?,?,?,?,?,?)",
      host,
      page?.card ?? old!.card,
      stamp,
      id,
      endsAt,
      page ? "writing" : "closing",
      now + RETRY,
      JSON.stringify([...prior]),
    );
    work.set(host, page ? { id, answer: page.answer, endsAt } : { id, answer: null });
    changed ||= !page || old?.state === "closed" || old?.state === "draining" || old?.state === "closing";
  }
  deleteMeta(sql, "pages_dirty");
  return { work, changed, owners };
}

async function apply(sql: SqlStorage, bucket: Bucket, host: string, page: Publication) {
  const key = pageKey(host);
  const prior = await bucket.get(key);
  const body = JSON.stringify(page);
  if ((await prior?.text()) !== body) {
    if (dirtyPages(sql)) return;
    const onlyIf = prior ? { etagMatches: prior.etag } : { etagDoesNotMatch: "*" };
    const card = sql
      .exec<{ card: string }>("SELECT card FROM public_pages WHERE host=? AND id=?", host, page.id)
      .toArray()[0]?.card;
    if (card === undefined) return;
    if (!(await bucket.put(key, body, { onlyIf, customMetadata: page.answer ? { card } : { closed: "1" } })))
      return;
    if ((await (await bucket.get(key))?.text()) !== body) return;
  }
  const due = page.answer ? Math.min(page.endsAt, Date.now() + DAY) : Date.now() + HOST_TTL_MS;
  sql.exec(
    "UPDATE public_pages SET state=?,due=?,keep_until=? WHERE host=? AND id=?",
    page.answer ? "live" : "draining",
    due,
    Date.now() + HOST_TTL_MS,
    host,
    page.id,
  );
}

export class PageWriter {
  private running: Promise<void> | undefined;
  private readonly started = Date.now();
  /** When the kernel itself last answered a host as public. A Worker may repeat that answer for `HOST_TTL_MS`. */
  readonly answered = new Map<string, number>();
  sync(storage: DurableObjectStorage, bucket: Bucket, notify: () => void) {
    return (this.running ??= this.run(storage, bucket, notify).finally(() => {
      this.running = undefined;
    }));
  }
  private async run(storage: DurableObjectStorage, bucket: Bucket, notify: () => void) {
    const sql = storage.sql;
    // Bound R2 calls per invocation. Unfinished rows keep a deadline.
    let left = 120;
    if (dirtyPages(sql) && unscanned(sql)) await recover(sql, bucket);
    // Each step of this run is due again after its end. So a step that fails slowly never repeats without a pause.
    const end = Date.now() + RETRY;
    while (left > 0 && Date.now() < end && (nextPage(sql) ?? Infinity) <= Date.now()) {
      const { work, changed, owners } = storage.transactionSync(() =>
        plan(sql, Date.now(), this.answered, this.started),
      );
      if (changed) notify();
      if (owners)
        try {
          await publishOwners(sql, bucket, owners);
        } catch (error) {
          console.error("Page owners will retry", error);
        }
      const entries = [...work].sort(([, a], [, b]) => Number(!!a.answer) - Number(!!b.answer));
      for (let i = 0; i < entries.length && left > 0 && !dirtyPages(sql); i += 6) {
        const batch = entries.slice(i, i + Math.min(left, 6));
        left -= batch.length;
        await Promise.all(
          batch.map(async ([host, page]) => {
            try {
              await apply(sql, bucket, host, page);
            } catch (error) {
              console.error("Public page update will retry", error);
            }
          }),
        );
      }
    }
  }
}
