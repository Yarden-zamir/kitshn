// Both ways of a Session against each other (`Session.open`, #930): who wins, how often the Pass is used, and what stays.
import { afterEach, expect, it, vi } from "vitest";
import { sessionKey, Session, type OpenSocket, type SocketEvents } from "./session.ts";
import { type SessionGrant } from "@kitshn/core/client";
const grant = {
  jobId: "fixture" as SessionGrant["jobId"],
  placeId: "box" as SessionGrant["placeId"],
  pass: "fixture",
  direct: "ws://127.0.0.1:32100/session?pass=fixture",
  local: { name: "one.local.invalid", certificate: "fixture", addresses: ["127.0.0.1"], port: 32101 },
} satisfies Pick<SessionGrant, "jobId" | "placeId" | "pass" | "direct" | "local">;
type Behavior = "silent" | "refuse" | "success" | "slow" | "close" | "stall";
afterEach(() => vi.useRealTimers());
async function race(local: Behavior, tunnel: Behavior, time = 4000, hungProbe = false, opening = false) {
  const key = await sessionKey();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  let asked = false;
  let result = "pending";
  const proofs: string[] = [],
    opened: string[] = [],
    active = new Map<string, SocketEvents>();
  const socket: OpenSocket = (_url, _headers, events, direct) => {
    const id = direct ? "local" : "tunnel",
      how = direct ? local : tunnel;
    opened.push(id);
    active.set(id, events);
    function close() {
      if (active.delete(id)) events.closed(1006, "");
    }
    if (how !== "silent")
      setTimeout(
        () => {
          if (!active.has(id)) return;
          if (how === "refuse") {
            events.failed(id + " refused");
            close();
            return;
          }
          asked = true;
          events.text(JSON.stringify({ type: "nonce", nonce: "fixture" }));
          if (how === "close") close();
        },
        how === "slow" ? 300 : 5,
      );
    return {
      send(data) {
        if (typeof data !== "string" || !active.has(id)) return;
        proofs.push(id);
        if (how !== "stall") events.text(JSON.stringify({ type: "ready" }));
      },
      close,
    };
  };
  const promise = Session.open(
    { ...grant, opening },
    key,
    { kind: "direct", headers: {} },
    socket,
    async (f) => (hungProbe ? new Promise<never>(() => {}) : { text: f ?? "no reason", later: false }),
  ).then(
    (s) => {
      result = s.local ? "local" : "tunnel";
      s.close();
    },
    (e) => {
      result = e.message;
    },
  );
  await vi.advanceTimersByTimeAsync(Math.min(time, 1000));
  // The proof takes real time, which the fake clock would skip, and a busy computer needs more of it.
  for (const end = performance.now() + 4000; performance.now() < end;) {
    if (!asked || proofs.length > 0 || result !== "pending") break;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  await vi.advanceTimersByTimeAsync(Math.max(time - 1000, 0));
  for (let i = 0; i < 20 && result === "pending"; i++)
    await new Promise<void>((resolve) => setImmediate(resolve));
  const outcome = { local, tunnel, result, opened, proofs, active: active.size, timers: vi.getTimerCount() };
  for (const events of active.values()) events.closed(1006, "");
  if (result !== "pending") await promise;
  return outcome;
}
it.each([
  ["slow", "success", "tunnel"],
  ["success", "slow", "local"],
  ["silent", "success", "tunnel"],
  ["success", "silent", "local"],
  ["refuse", "success", "tunnel"],
  ["slow", "refuse", "local"],
  ["refuse", "refuse", "tunnel refused"],
  ["silent", "refuse", "tunnel refused"],
  ["slow", "silent", "local"],
  ["close", "success", "1006"],
  ["silent", "close", "1006"],
] as const)("%s direct and %s tunnel", async (a, b, want) => {
  const r = await race(a, b);
  expect(r.result).toContain(want);
  expect(r.proofs.length).toBeLessThanOrEqual(1);
  expect(r).toMatchObject({ active: 0, timers: 0 });
});
it.each([
  ["stall", "success"],
  ["silent", "stall"],
  ["silent", "silent"],
] as const)("bounds silence for %s + %s", async (a, b) => {
  const r = await race(a, b, 120000);
  expect(r.result, JSON.stringify(r)).toContain("did not answer in 35 s");
  expect(r).toMatchObject({ active: 0, timers: 0 });
});
it.each([
  ["success", "local"],
  ["slow", "local"],
  ["refuse", "still makes the address"],
  ["silent", "still makes the address"],
] as const)("never asks for an address that kitshn still makes: %s direct", async (local, want) => {
  const r = await race(local, "success", 4000, false, true);
  expect(r.result).toContain(want);
  expect(r).toMatchObject({ opened: ["local"], active: 0, timers: 0 });
});
it("cancels the fallback timer if direct wins after tunnel failure", async () => {
  const r = await race("slow", "refuse", 400);
  expect(r.result).toBe("local");
  expect(r.timers).toBe(0);
});
it("Node uses only the tunnel even when given an explicit local address", async () => {
  expect(process.versions.bun).toBeUndefined();
  const urls: string[] = [];
  class StandIn extends EventTarget {
    constructor(url: string) {
      super();
      urls.push(url);
      queueMicrotask(() =>
        this.dispatchEvent(new MessageEvent("message", { data: '{"type":"nonce","nonce":"fixture"}' })),
      );
    }
    send() {
      this.dispatchEvent(new MessageEvent("message", { data: '{"type":"ready"}' }));
    }
    close() {
      this.dispatchEvent(new CloseEvent("close", { code: 1000 }));
    }
  }
  vi.stubGlobal("WebSocket", StandIn);
  try {
    const s = await Session.open(grant, await sessionKey(), { kind: "direct", headers: {} });
    s.close();
    expect(urls).toEqual([grant.direct]);
    expect(s.local).toBe(false);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("says that the machine did not answer after 35 s, and not before", async () => {
  expect((await race("silent", "silent", 34_900)).result).toBe("pending");
  const r = await race("stall", "success", 35_100);
  expect(r).toMatchObject({
    result: "the machine did not answer in 35 s.",
    proofs: ["local"],
    active: 0,
    timers: 0,
  });
  // The Pass went out with the proof, so the tunnel never gets it too.
  expect(r.opened).toEqual(["local"]);
});

it("bounds a stalled explanation after the tunnel refused", async () => {
  const r = await race("silent", "refuse", 120000, true);
  expect(r.result).toContain("did not answer in 35 s");
  expect(r).toMatchObject({ active: 0, timers: 0 });
});

it("keeps the reason when the login of the tunnel fails", async () => {
  const route = {
    kind: "relay",
    server: "https://kit.example.com",
    credentials: () => Promise.reject(new Error("your login ended")),
  } as const;
  const { local: _local, ...tunnel } = grant;
  await expect(Session.open(tunnel, await sessionKey(), route)).rejects.toThrow("your login ended");
});
