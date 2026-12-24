import { runInDurableObject } from "cloudflare:test";
import { createHash } from "node:crypto";
import { uploadsPrefix, type ActiveConfig } from "@kitshn/core/active-site";
import { PRIVATE_ROOM_ID } from "@kitshn/core/client";
import { expect } from "vitest";
import { INPUT_HEADER } from "../src/v3/kernel/do.ts";
import type { SiteDO } from "../src/v3/site/do.ts";
import worker from "../src/v3/worker.ts";
import { accessToken } from "./access.ts";
import { DEV_ENV, dev, made, op, v3Env } from "./worker.ts";

/** Calls of `site.upload_add` through the production Worker, and what they leave in the Site and in R2. */

export const UPLOADS = { uploads: { enabled: true } } as ActiveConfig;
export const object = (cardId: string) =>
  v3Env.SITE_DO!.getByName(cardId) as unknown as DurableObjectStub<SiteDO>;
export const sqlOf = <T>(cardId: string, body: (sql: SqlStorage) => T) =>
  runInDurableObject(object(cardId), (_: SiteDO, state) => body(state.storage.sql));
export const bytesOf = (text: string) => new TextEncoder().encode(text);
export const shaOf = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export async function site(name: string, active: ActiveConfig = UPLOADS) {
  await dev("/api/state");
  const host = `${name}.example.com`;
  const cardId = await made(
    "card.create",
    {
      name: "site",
      roomId: PRIVATE_ROOM_ID,
      placeId: null,
      capabilities: { workload: { driver: "site", hostname: host } },
    },
    "cardId",
  );
  await made("site.configure", { cardId, active }, "changeId");
  return { host, cardId };
}

export type Answer = {
  ok: boolean;
  askId?: string;
  data?: Record<string, unknown>;
  error?: { code: string; message: string };
};
export type File = Record<string, unknown> & { cardId: string };
/** The input for `text`, and whatever a test changes about it. */
export const file = (cardId: string, text: string, more: object = {}): File => ({
  cardId,
  id: "one",
  filename: "cat.png",
  contentType: "image/png",
  sizeBytes: bytesOf(text).byteLength,
  sha256: shaOf(bytesOf(text)),
  createdBy: "ana",
  createdAt: 1_700_000_000_000,
  ...more,
});

export async function add(
  input: File,
  body: BodyInit,
  email: string | null = null,
  extra: Record<string, string> = {},
): Promise<Answer> {
  // A header holds ASCII only, so a client writes every other character of the JSON as its escape.
  const json = JSON.stringify(input).replace(
    /[^\x20-\x7e]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
  const headers: Record<string, string> = { [INPUT_HEADER]: json, ...extra };
  if (email !== null) headers["cf-access-jwt-assertion"] = await accessToken("admin-aud", { email });
  const response = await worker.fetch(
    new Request(`${email === null ? "http://localhost" : "https://kit.example.com"}/op/site.upload_add`, {
      method: "POST",
      headers,
      body,
    }),
    email === null ? DEV_ENV : v3Env,
  );
  return (await response.json()) as Answer;
}

/** A body whose bytes the test sends one by one. */
export function slow(length: number) {
  const { readable, writable } = new FixedLengthStream(length);
  const writer = writable.getWriter();
  return { readable, writer };
}

export const objects = async (cardId: string) =>
  (await v3Env.BUCKET!.list({ prefix: uploadsPrefix(cardId) })).objects.map(({ key }) => key);
export const attempts = (cardId: string) =>
  sqlOf(cardId, (sql) => sql.exec("SELECT object, started FROM site_receipts_uploads").toArray());
export const uploads = async (cardId: string) =>
  (await op("site.export", { cardId })).data?.["uploads"] as Record<string, unknown>[];
/** Nothing in the bucket, no row of an upload and no attempt that still holds a place. */
export async function nothingIn(cardId: string) {
  expect(await objects(cardId)).toEqual([]);
  expect(await sqlOf(cardId, (sql) => sql.exec("SELECT id FROM uploads").toArray())).toEqual([]);
  expect(await attempts(cardId)).toEqual([]);
}
export const problem = ({ ok, error }: Answer) => (ok ? "ok" : `${error?.code}: ${error?.message}`);

/** The R2 of the Worker, whose calls a test can break. */
export const r2 = () => Object.getPrototypeOf(v3Env.BUCKET!) as R2Bucket;
