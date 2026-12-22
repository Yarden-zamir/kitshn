import { checkK105, getLeaf, type Graph } from "@kitshn/core";
import { digest } from "../identity/session.ts";
import { control, replaceControl, type ControlBucket, type Owners } from "../page-control.ts";
import { signedOutAt } from "./content.ts";
import { getMeta, putMeta } from "../db/store.ts";

export function pageOwners(sql: SqlStorage, graph: Graph): Owners {
  const access = checkK105(graph, Date.now());
  const owners = access.ok
    ? access.owners.map((id) => digest(getLeaf(graph, id).externalId.toLowerCase())).sort()
    : [];
  return { owners, signedOutAt: signedOutAt(sql) };
}

// A pending owner change shares the writer and its retry clock. The empty host can never be a DNS name.
export function planOwners(sql: SqlStorage, graph: Graph, due: number) {
  const owners = pageOwners(sql, graph);
  const stamp = digest(JSON.stringify(owners));
  const prior = getMeta(sql, "page_owners");
  const pending = sql.exec("SELECT 1 FROM public_pages WHERE host=''").toArray().length;
  if (!pending && (prior === stamp || (!prior && !owners.owners.length))) return null;
  sql.exec(
    "INSERT OR REPLACE INTO public_pages VALUES('','',?, ?,0,'writing',?)",
    stamp,
    crypto.randomUUID(),
    due,
  );
  return { owners, stamp };
}
export async function publishOwners(
  sql: SqlStorage,
  bucket: ControlBucket,
  { owners, stamp }: NonNullable<ReturnType<typeof planOwners>>,
) {
  const prior = await control(bucket);
  if (getMeta(sql, "pages_dirty")) return;
  const value = prior?.value;
  if (
    !value ||
    value.signedOutAt !== owners.signedOutAt ||
    JSON.stringify(value.owners) !== JSON.stringify(owners.owners)
  ) {
    if (
      !(await replaceControl(bucket, prior, {
        ...owners,
        stopped: value?.stopped ?? false,
        resumed: value?.resumed ?? 0,
      }))
    )
      return;
  }
  putMeta(sql, "page_owners", stamp);
  sql.exec("DELETE FROM public_pages WHERE host='' AND stamp=?", stamp);
}
