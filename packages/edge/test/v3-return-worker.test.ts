import { runInDurableObject } from "cloudflare:test";
import { KITSHN_ROOM_ID } from "@kitshn/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as store from "../src/v3/db/store.ts";
import { awaitsResume, forgetGraph, putReturned } from "../src/v3/kernel/closed.ts";
import type { ImportStatus } from "../src/v3/kernel/return.ts";
import worker, { type V3Env } from "../src/v3/worker.ts";
import { stubAccessCerts } from "./access.ts";
import { machine } from "./machine.ts";
import { dev, kernel, v3Env } from "./worker.ts";

/** The production Worker while kitshn waits for its copy, and a machine that connects before Resume. */

beforeEach(stubAccessCerts);
afterEach(() => vi.restoreAllMocks());

it("answers nobody while kitshn waits for its copy, on every host and path", async () => {
  let status: ImportStatus = { state: "failed", code: "seal" };
  let asked = 0;
  const env: V3Env = {
    ...v3Env,
    KITSHN_IMPORT: "{}",
    KITSHN: {
      getByName: () =>
        new Proxy(
          {},
          {
            get: (_, name) => async () => {
              if (name === "importStatus") return (asked++, status);
              throw new Error(`The Worker called ${String(name)}.`);
            },
          },
        ),
    } as unknown as V3Env["KITSHN"],
  };
  const get = (url: string, init: RequestInit = {}) => worker.fetch(new Request(url, init), env);
  for (const [url, init] of [
    ["https://kit.example.com/", {}],
    ["https://kit.example.com/api/state", {}],
    ["https://kit.example.com/op/state.read", { method: "POST", body: "{}" }],
    ["https://kit.example.com/op/passkey/pause.set", { method: "POST", body: "{}" }],
    ["https://kit.example.com/public/op/state.read", { method: "POST", body: "{}" }],
    ["https://kit.example.com/deploy/op/state.read", { method: "POST", body: "{}" }],
    ["https://kit.example.com/connect", { headers: { upgrade: "websocket" } }],
    ["https://kit.example.com/connect/drops", {}],
    ["https://kit.example.com/session?pass=x", {}],
    ["https://kit.example.com/device/machines", {}],
    ["https://kit.example.com/join/exchange", { method: "POST", body: "{}" }],
    ["https://kit.example.com/join/hooks/actions/a/b", { method: "POST" }],
    ["https://kit.example.com/join/hooks/github", { method: "POST" }],
    ["https://kit.example.com/ask/x", {}],
    ["https://pages.example.com/x", {}],
    ["https://shop.example.com/", {}],
  ] as const) {
    const answer = await get(url, init);
    expect(answer.status, url).toBe(503);
    expect(await answer.text(), url).toContain("waits for its copy");
  }
  const said = await get("https://kit.example.com/join/import-status");
  expect(await said.json()).toEqual(status);
  // The way to it on another host is no answer of kitshn.
  expect((await get("https://shop.example.com/join/import-status")).status).toBe(503);

  status = { state: "done", code: null };
  expect((await get("https://kit.example.com/join/version")).status).toBe(200);
  const before = asked;
  expect((await get("https://kit.example.com/join/version")).status).toBe(200);
  expect(asked).toBe(before);
});

it("asks the kernel nothing without a request of the installer", async () => {
  const importStatus = vi.fn();
  const env = {
    ...v3Env,
    KITSHN: { getByName: () => ({ importStatus }) } as unknown as V3Env["KITSHN"],
  };
  expect((await worker.fetch(new Request("https://kit.example.com/join/version"), env)).status).toBe(200);
  expect(importStatus).not.toHaveBeenCalled();
});

it("lets a machine connect before Resume, tells it that only the named owner has access, and takes no call of it", async () => {
  await dev("/api/state");
  const box = await machine("returned-box");
  const owner = await runInDurableObject(kernel(), (instance, { storage: { sql } }) => {
    const add = (id: string) => {
      store.putMember(sql, {
        id,
        kind: "leaf",
        verifier: "person",
        externalId: `${id}@example.com`,
        body: { name: id },
      });
      store.putWire(sql, {
        id: `w-${id}`,
        targetKind: "room",
        targetId: KITSHN_ROOM_ID,
        who: id,
        level: "control",
        ops: null,
        needsPasskey: false,
        asks: null,
        endsAt: null,
      });
    };
    add("named");
    add("other");
    putReturned(sql, {
      madeAt: 1,
      returnedAt: 2,
      seal: "a".repeat(64),
      filesGone: true,
      address: "",
      sameAccount: true,
      checked: true,
      before: null,
      ownKeys: false,
      combinedApprovals: "off",
      owners: [{ id: "named", wire: null, was: "person" }],
      named: ["named@example.com"],
      leftovers: { closed: [], done: true },
      sitesChecked: true,
      resumedAt: null,
      settled: false,
    });
    store.putMeta(sql, "pause_mode", "lockdown");
    forgetGraph(sql);
    Object.assign(instance, { returned: awaitsResume(sql) });
    return "named";
  });
  const daemon = await box.daemon("4.8.0");
  const grants = await daemon.until("grants");
  expect(JSON.stringify(grants)).toContain(`${owner}@example.com`);
  expect(JSON.stringify(grants)).not.toContain("other@example.com");
  expect(JSON.stringify(grants)).not.toContain("owner@example.com");
  daemon.socket.close();
  const call = await box.send("/op/state.read", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  expect(call.status).toBe(403);
  expect(await call.text()).toContain("the installer named");
  expect((await box.send("/connect/drops")).status).toBeLessThan(500);
});
