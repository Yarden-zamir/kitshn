import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { KITSHN_ROOM_ID } from "@kitshn/core";
import type { Wire } from "../src/v3/db/store.ts";
import type { TestEnv } from "./v3-kernel-worker.ts";

/** The Durable Object of the kernel tests: each test names its own object. */

export const testEnv = env as unknown as TestEnv;
export const stub = (object: string) => testEnv.KITSHN_V3.getByName(object);
export const inDb = <R>(object: string, body: (sql: SqlStorage) => R) =>
  runInDurableObject(stub(object), (_, state) => body(state.storage.sql));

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
