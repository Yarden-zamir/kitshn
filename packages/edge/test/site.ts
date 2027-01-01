// A Site with one address, an owner and an agent that may ask the owner, for the tests of releases and approvals.
import { runInDurableObject } from "cloudflare:test";
import { expect } from "vitest";
import { putMember, putRoom, putWire } from "../src/v3/db/store.ts";
import type { AskView } from "./ask-view.ts";
import { syncZoneCards } from "../src/v3/kernel/zones.ts";
import worker, { TEST_IDENTITY_HEADER, TEST_OBJECT_HEADER } from "./v3-kernel-worker.ts";
import { inDb, stub, testEnv, wire } from "./kernel.ts";

export type Identity = { verifier: string; externalId: string };
export const ana = { verifier: "person", externalId: "ana@example.com" };
export const agent = { verifier: "token", externalId: "thread-1" };
export const HOST = "report.example.com";
export type Files = Readonly<Record<string, string>>;

export const call = (object: string, who: Identity, path: string, init: RequestInit = {}) =>
  worker.fetch(
    new Request(`https://kit.example.com${path}`, {
      ...init,
      headers: {
        // These tests are about what somebody asks for.
        ...(path.startsWith("/op/") ? { "x-kitshn-no-ask": "0" } : {}),
        ...Object.fromEntries(new Headers(init.headers)),
        [TEST_OBJECT_HEADER]: object,
        [TEST_IDENTITY_HEADER]: JSON.stringify({ passkeyApp: false, ...who }),
      },
    }),
    testEnv,
  );
export const op = async (object: string, who: Identity, name: string, input: unknown, body?: string) =>
  (await (
    await call(object, who, `/op/${name}`, {
      method: "POST",
      body: body ?? JSON.stringify(input),
      ...(body === undefined ? {} : { headers: { "x-kitshn-input": JSON.stringify(input) } }),
    })
  ).json()) as {
    ok: boolean;
    data: { cardId: string; revision: string };
    askId?: string;
    error?: { message: string };
  };
export const sha256 = async (text: string) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
export const manifestOf = async (files: Files, more: object = {}) => ({
  key: "report",
  move: false,
  hostnames: [HOST],
  files: await Promise.all(
    Object.entries(files)
      .toSorted(([a], [b]) => (a < b ? -1 : 1))
      .map(async ([path, text]) => ({ path, contentType: "text/html", sha256: await sha256(text) })),
  ),
  ...more,
});
export type Manifest = Awaited<ReturnType<typeof manifestOf>>;

export const PAGE: Files = { "index.html": "one", "old.html": "old", "style.css": "blue" };
/** ana owns kitshn and has the Site Report, with no version yet. The agent may ask her for anything in the Room Team. */
export async function seed() {
  const object = crypto.randomUUID();
  await inDb(object, (sql) => {
    putRoom(sql, { id: "team", parentRoomId: null, name: "Team" });
    putMember(sql, { id: "ana", kind: "leaf", ...ana, body: { name: "Ana" } });
    putMember(sql, { id: "agent", kind: "leaf", ...agent, body: { name: "Agent" } });
    putWire(sql, wire("owner", {}));
    putWire(sql, wire("ask-agent", { targetId: "team", who: "agent", asks: "ana" }));
    syncZoneCards(sql, ["example.com"]);
  });
  await runInDurableObject(stub(object), (instance) => {
    instance.offlineZones = true;
  });
  const { data } = await op(object, ana, "card.create", {
    name: "Report",
    roomId: "team",
    placeId: null,
    capabilities: { workload: { driver: "site", hostname: HOST } },
  });
  return { object, cardId: data.cardId };
}
export type Site = Awaited<ReturnType<typeof seed>>;
export const deploy = (
  { object, cardId }: Site,
  who: Identity,
  manifest: Manifest,
  requestId = crypto.randomUUID(),
) => op(object, who, "release.deploy", { cardId, requestId, manifest });
/** Puts a version live as ana, who needs no approval. */
export async function live(site: Site, files: Files, more: object = {}) {
  const manifest = await manifestOf(files, more);
  const staged = await deploy(site, ana, manifest);
  expect(staged).toMatchObject({ ok: true });
  const ref = { cardId: site.cardId, revision: staged.data.revision };
  for (const [path, text] of Object.entries(files))
    expect(await op(site.object, ana, "release.upload", { ...ref, path }, text)).toMatchObject({ ok: true });
  expect(await op(site.object, ana, "release.activate", { ...ref, manifest })).toMatchObject({ ok: true });
  return ref.revision;
}
export async function pageOf({ object }: Site, askId: string | undefined) {
  expect(askId).toEqual(expect.any(String));
  const view = (await (await call(object, ana, `/api/asks/${askId}`)).json()) as AskView;
  const says = (detail: boolean) =>
    view.decision.lines.filter(({ kind }) => (kind === "detail") === detail).map(({ text }) => text);
  return { view, first: says(false), details: says(true) };
}
export const asks = async (site: Site, files: Files, more: object = {}) =>
  pageOf(site, (await deploy(site, agent, await manifestOf(files, more))).askId);
