import { PRIVATE_ROOM_ID } from "@kitshn/core/client";
import type { ActiveConfig } from "@kitshn/core/active-site";
import type { JsonObject } from "@kitshn/core";
import { runInDurableObject } from "cloudflare:test";
import { expect } from "vitest";
import { type Peer, V3_PROTOCOL } from "../../daemon/src/v3/protocol.ts";
import { putCfObject } from "../src/v3/db/store.ts";
import worker from "../src/v3/worker.ts";
import { accessToken } from "./access.ts";
import type { machine } from "./machine.ts";
import { kernel, made, v3Env } from "./worker.ts";

/** A Site at Cloudflare and the machine that calls it. Access is a stand-in: it signs the login of the service token. */

export const sql = <T>(work: (sql: SqlStorage) => T) =>
  runInDurableObject(kernel(), (_, state) => work(state.storage.sql));

/** The Access application of an address, once Cloudflare confirmed it. */
export const app = (host: string, aud = `aud-${host}`, id = `app-${host}`) =>
  sql((sql) =>
    putCfObject(sql, {
      kind: "access_app",
      key: `host-app:${host}`,
      desired: null,
      error: null,
      retryAt: null,
      applied: { id, aud, body: { domain: host }, revoke: false },
    }),
  );
/** What leads an address to a Worker, once Cloudflare confirmed it: its route and record, or its page Worker. */
export const route = (host: string, script = "kitshn") =>
  sql((sql) => {
    if (host.endsWith(".workers.dev"))
      return putCfObject(sql, {
        kind: "page_worker",
        key: host,
        desired: null,
        error: null,
        retryAt: null,
        applied: { id: "w", aud: "", body: { script: host.split(".")[0]!, service: script }, revoke: false },
      });
    putCfObject(sql, {
      kind: "dns",
      key: host,
      desired: null,
      error: null,
      retryAt: null,
      applied: {
        id: "d",
        aud: "",
        body: {
          zoneId: "zone",
          type: "AAAA",
          name: host,
          content: "100::",
          proxied: true,
          comment: "kitshn",
        },
        revoke: false,
      },
    });
    putCfObject(sql, {
      kind: "worker_route",
      key: host,
      desired: null,
      error: null,
      retryAt: null,
      applied: { id: "r", aud: "", body: { pattern: host + "/*", script, zoneId: "zone" }, revoke: false },
    });
  });
export async function site(
  host: string,
  active: ActiveConfig | null,
  more: JsonObject = {},
  roomId: string = PRIVATE_ROOM_ID,
) {
  const cardId = await made(
    "card.create",
    {
      name: host,
      roomId,
      placeId: null,
      capabilities: { workload: { driver: "site", hostname: host, ...more } },
    },
    "cardId",
  );
  if (active) await made("site.configure", { cardId, active }, "changeId");
  await app(host);
  await route(host);
  return cardId;
}
export const get = (
  host: string,
  path: string,
  headers: Record<string, string> = {},
  init: RequestInit = {},
) => worker.fetch(new Request(`https://${host}${path}`, { redirect: "manual", ...init, headers }), v3Env);
export const jwt = (host: string, clientId: string, changes = {}) =>
  accessToken(`aud-${host}`, { common_name: clientId }, changes);
export const asMachine =
  (host: string, id: string) =>
  async (path: string, init: RequestInit = {}) =>
    get(
      host,
      path,
      {
        ...Object.fromEntries(new Headers(init.headers)),
        "cf-access-jwt-assertion": await jwt(host, `${id}.access`),
      },
      init,
    );
export const write = (host: string, body: unknown, method = "POST"): RequestInit => ({
  method,
  headers: { origin: `https://${host}`, "x-kitshn-requested": "1", "content-type": "application/json" },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
/** A live socket that says whether it closed. */
export async function live(host: string, call: (path: string, init?: RequestInit) => Promise<Response>) {
  const answer = await call("/_kitshn/live", {
    headers: { upgrade: "websocket", origin: `https://${host}` },
  });
  expect(answer.status).toBe(101);
  const socket = answer.webSocket!;
  const state = { closed: false, socket };
  socket.addEventListener("close", () => (state.closed = true));
  socket.accept();
  return state;
}
export const settle = (ms = 400) => new Promise((resolve) => setTimeout(resolve, ms));
/** The reach list that the daemon of a machine gets when it connects now. */
export async function reach(box: Awaited<ReturnType<typeof machine>>) {
  const daemon = await box.daemon(V3_PROTOCOL);
  const message = (await daemon.until("grants")) as unknown as { policy: { peers: Peer[] } };
  daemon.socket.close();
  return message.policy.peers;
}
