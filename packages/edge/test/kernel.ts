import { PageWriter } from "../src/v3/kernel/public-pages.ts";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { KITSHN_ROOM_ID } from "@kitshn/core";
import { putMeta, putPluginKv, type Wire } from "../src/v3/db/store.ts";
import { PREVIEW_ADDRESS_KIND } from "../src/v3/kernel/preview-address.ts";
import { ownPages, type TestEnv } from "./v3-kernel-worker.ts";

/** The Durable Object of the kernel tests: each test names its own object. */

export const testEnv = env as unknown as TestEnv;
export const stub = (object: string) => testEnv.KITSHN_V3.getByName(object);
export const inDb = <R>(object: string, body: (sql: SqlStorage) => R) =>
  runInDurableObject(stub(object), (_, state) => body(state.storage.sql));

/** Previews of these cards have the address `<name>-pr-<number>.example.com`, so nobody is asked for it. */
export const usualPreviews = (sql: SqlStorage, names: Readonly<Record<string, string>>) => {
  for (const [cardId, name] of Object.entries(names)) {
    const pattern = new TextEncoder().encode(`${name}-pr-{pr}.example.com`).buffer as ArrayBuffer;
    putPluginKv(sql, PREVIEW_ADDRESS_KIND, cardId, pattern);
  }
};

/** Finish the initial publication after a fixture wrote the graph directly, before measuring an idle alarm. */
export const publishSeed = ({ id, storage }: Pick<DurableObjectState, "id" | "storage">) => {
  // The fixture starts clean, so there is nothing to recover.
  putMeta(storage.sql, "pages_known", "1");
  return new PageWriter().sync(
    storage,
    ownPages((env as unknown as { RELEASE_BUCKET: R2Bucket }).RELEASE_BUCKET, id),
    () => {},
  );
};

/** A Wire of `ana`, who controls all of kitshn, unless `fields` says otherwise. */
export const wire = (id: string, fields: Partial<Wire>): Wire => ({
  id,
  targetKind: "room",
  targetId: KITSHN_ROOM_ID,
  who: "ana",
  level: "control",
  ops: null,
  needsPasskey: false,
  asks: null,
  endsAt: null,
  ...fields,
});
