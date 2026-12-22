import { loadGraph } from "./graph.ts";
import { checkK105, getLeaf } from "@kitshn/core";
import { digest } from "../identity/session.ts";
import { control, replaceControl, type ControlBucket, type Owners } from "../page-control.ts";
import { signedOutAt } from "./content.ts";
import { getMeta, putMeta } from "../db/store.ts";

function pageOwners(sql: SqlStorage): Owners {
  const graph = loadGraph(sql);
  const access = checkK105(graph, Date.now());
  const owners = access.ok
    ? access.owners.map((id) => digest(getLeaf(graph, id).externalId.toLowerCase())).sort()
    : [];
  return { owners, signedOutAt: signedOutAt(sql) };
}

// A pending owner change shares the writer and its retry clock. The empty host can never be a DNS name.
export function planOwners(sql: SqlStorage, due: number) {
  const owners = pageOwners(sql);
  const stamp = digest(JSON.stringify(owners));
  const prior = getMeta(sql, "page_owners");
  const pending = sql
    .exec<{ id: string; stamp: string }>("SELECT id,stamp FROM public_pages WHERE host=''")
    .toArray()[0];
  if (!pending && (prior === stamp || (!prior && !owners.owners.length))) return null;
  const ownersId = pending?.stamp === stamp ? pending.id : crypto.randomUUID();
  sql.exec(
    "INSERT OR REPLACE INTO public_pages(host,card,stamp,id,until_ms,state,due) VALUES('','',?, ?,0,'writing',?)",
    stamp,
    ownersId,
    due,
  );
  return { owners, stamp, ownersId };
}
export async function publishOwners(
  sql: SqlStorage,
  bucket: ControlBucket,
  { owners, stamp, ownersId }: NonNullable<ReturnType<typeof planOwners>>,
) {
  const prior = await control(bucket);
  if (getMeta(sql, "pages_dirty")) return;
  const value = prior?.value;
  // Replacing even an identical list fences an older edit whose reply was lost.
  if (value?.ownersId !== ownersId) {
    if (
      !(await replaceControl(bucket, prior, {
        ...owners,
        ownersId,
        stopped: value?.stopped ?? false,
      }))
    )
      return;
  }
  putMeta(sql, "page_owners", stamp);
  sql.exec("DELETE FROM public_pages WHERE host='' AND stamp=?", stamp);
}
