import { deleteMeta, getMeta } from "../db/store.ts";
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
  stamp: string | null;
  id: string;
  until_ms: number;
  state: "writing" | "live" | "closing" | "draining" | "closed";
  due: number | null;
};
type Bucket = Pick<R2Bucket, "get" | "put">;

export const dirtyPages = (sql: SqlStorage) => getMeta(sql, "pages_dirty") !== null;
export const nextPage = (sql: SqlStorage) =>
  dirtyPages(sql)
    ? 0
    : sql.exec<{ at: number | null }>("SELECT min(due) AS at FROM public_pages WHERE due IS NOT NULL").one()
        .at;

// A write with a lost reply could still name any predecessor. Leave the prune request outstanding.
export const pagesPending = (sql: SqlStorage) =>
  (dirtyPages(sql) && !!sql.exec("SELECT 1 FROM public_pages LIMIT 1").toArray().length) ||
  !!sql.exec("SELECT 1 FROM public_pages WHERE state IN ('writing','closing','draining') LIMIT 1").toArray()
    .length;

export function pageStatus(sql: SqlStorage) {
  return sql
    .exec<{ host: string; state: string }>(
      "SELECT host,state FROM public_pages WHERE state IN ('closing','draining','closed') ORDER BY host",
    )
    .toArray()
    .filter(({ host }) => {
      const answer = resolvePublicHost(sql, host, Date.now());
      return answer.kind !== "public-site" && answer.kind !== "public-file";
    })
    .map(({ host, state }) => ({ host, closed: state === "closed" }));
}

// No await between reading authority and recording the intent, including the first publication.
// The target never goes back to absent. A delayed create cannot win after a close, even across eviction.
function plan(sql: SqlStorage, now: number) {
  const graph = unattendedGraph(sql);
  const owners = planOwners(sql, graph, now + RETRY);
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
    if (!page && old?.state === "closed") {
      if (old.due !== null && old.due <= now) {
        sql.exec("DELETE FROM public_pages WHERE host=?", host);
        changed = true;
      }
      continue;
    }
    if (!page && old?.state === "draining") {
      if (old.due !== null && old.due <= now) {
        sql.exec("UPDATE public_pages SET state='closed',due=? WHERE host=?", now + 60_000, host);
        changed = true;
      }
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
    sql.exec(
      "INSERT OR REPLACE INTO public_pages(host,card,stamp,id,until_ms,state,due) VALUES(?,?,?,?,?,?,?)",
      host,
      page?.card ?? old!.card,
      stamp,
      id,
      endsAt,
      page ? "writing" : "closing",
      now + RETRY,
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
    if (!(await bucket.put(key, body, { onlyIf }))) return;
    if ((await (await bucket.get(key))?.text()) !== body) return;
  }
  const due = page.answer ? Math.min(page.endsAt, Date.now() + DAY) : Date.now() + HOST_TTL_MS;
  sql.exec(
    "UPDATE public_pages SET state=?,due=? WHERE host=? AND id=?",
    page.answer ? "live" : "draining",
    due,
    host,
    page.id,
  );
}

export class PageWriter {
  private running: Promise<void> | undefined;
  sync(storage: DurableObjectStorage, bucket: Bucket, notify: () => void) {
    return (this.running ??= this.run(storage, bucket, notify).finally(() => {
      this.running = undefined;
    }));
  }
  private async run(storage: DurableObjectStorage, bucket: Bucket, notify: () => void) {
    const sql = storage.sql;
    // Bound R2 calls per invocation. Unfinished rows keep a deadline.
    let left = 120;
    while (left > 0 && (nextPage(sql) ?? Infinity) <= Date.now()) {
      const { work, changed, owners } = storage.transactionSync(() => plan(sql, Date.now()));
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
