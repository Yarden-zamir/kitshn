import { runInDurableObject } from "cloudflare:test";
import { LOCAL_ROUTE_HEADER, type SessionGrant } from "@kitshn/core/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getCard, putCard, putWire } from "../src/v3/db/store.ts";
import { stubAccessCerts } from "./access.ts";
import { wire } from "./kernel.ts";
import { machine } from "./machine.ts";
import { kernel, setPause } from "./worker.ts";

/** The direct route of a Session (#930): who learns where a machine is on its local network, and when. */

const HOME = "198.51.100.7";
const AT = { addresses: ["192.168.7.21"], port: 50_123, certificate: "-----CERT OF THE DAEMON-----" };
const from = (ip: string) => ({ "cf-connecting-ip": ip, [LOCAL_ROUTE_HEADER]: "1" });
let made = 0;

beforeEach(() => stubAccessCerts());
afterEach(() => setPause("off"));

/** A machine at home that takes direct Sessions, and another one that may control it. */
async function home(options: { protocol?: string; at?: typeof AT | null; asks?: true } = {}) {
  const id = `near-${++made}`;
  const target = await machine(id);
  const caller = await machine(`${id}-caller`);
  await runInDurableObject(kernel(), (_, state) =>
    putWire(
      state.storage.sql,
      wire(`${id}-wire`, {
        targetKind: "card",
        targetId: id,
        level: "control",
        who: `${id}-caller`,
        asks: options.asks ? "owner" : null,
      }),
    ),
  );
  const daemon = await target.daemon(options.protocol ?? "4.20.0", from(HOME));
  if (options.at !== null)
    daemon.socket.send(JSON.stringify({ type: "local-network", at: options.at ?? AT }));
  await daemon.until("grants");
  const ask = (ip: string) =>
    caller.op("exec.run", { cardId: id, argv: ["true"], key: "k".repeat(43) }, from(ip));
  const run = async (ip: string) => {
    const answer = await ask(ip);
    expect(answer.ok, JSON.stringify(answer)).toBe(true);
    return (answer as unknown as { data: SessionGrant }).data;
  };
  const state = async (ip: string) => {
    const answer = await caller.op("state.read", { _passive: true }, from(ip));
    const { places } = (answer as unknown as { data: { places: Record<string, unknown>[] } }).data;
    return {
      route: places.find((place) => place["placeId"] === id)?.["localRoute"],
      text: JSON.stringify(answer),
    };
  };
  return { id, target, caller, daemon, ask, run, state };
}

/** Everything that the object stores, as text. */
const stored = () =>
  runInDurableObject(kernel(), (_, state) => {
    const { sql } = state.storage;
    const tables = [
      ...sql.exec<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE '_cf%'",
      ),
    ];
    const decoder = new TextDecoder();
    return tables
      .flatMap(({ name }) => [...sql.exec(`SELECT * FROM "${name}"`)])
      .map((row) =>
        JSON.stringify(row, (_key, value: unknown) =>
          value instanceof ArrayBuffer ? decoder.decode(value) : value,
        ),
      )
      .join("\n");
  });

/** Whether the port stands there as a value. Its five digits alone can also be a part of a time or of a random ID. */
const namesPort = (text: string) => new RegExp(`(?<![\\w.-])${AT.port}(?![\\w-])`).test(text);

describe("the direct route of a Session", () => {
  it("tells a caller with a Pass where the machine is, with a name that only this call has", async () => {
    const { daemon, run } = await home();
    const [first, second] = [await run(HOME), await run(HOME)];
    expect(first.local).toMatchObject(AT);
    expect(second.local!.name).not.toBe(first.local!.name);
    // The machine expects exactly these two.
    expect(await daemon.until("local-expect", 2)).toBeDefined();
    expect(
      daemon.messages.filter(({ type }) => type === "local-expect").map((message) => message["name"]),
    ).toEqual([first.local!.name, second.local!.name]);
    expect(first.local!.name).toMatch(/^[0-9a-f]{32}\.local\.invalid$/);
  });

  it("tells it behind a VPN or over the other IP family too, because only the caller knows its networks", async () => {
    const { run, state } = await home();
    for (const ip of ["203.0.113.9", "2001:db8:1:2::9"]) {
      expect((await state(ip)).route).toBe("ready");
      expect((await run(ip)).local).toMatchObject(AT);
    }
  });

  it("gives a browser or an older CLI no address, and opens no port for them", async () => {
    const { id, caller, daemon } = await home();
    const input = { cardId: id, argv: ["true"], key: "k".repeat(43) };
    const answer = await caller.op("exec.run", input, { "cf-connecting-ip": HOME });
    expect(answer).toMatchObject({ ok: true, data: { kind: "session" } });
    expect(JSON.stringify(answer)).not.toContain(AT.addresses[0]);
    expect(daemon.messages.some(({ type }) => type === "local-expect")).toBe(false);
  });

  it("names no address outside the answer with the Pass: not in the state, not in History, not in storage", async () => {
    const { run, state } = await home();
    const { local } = await run(HOME);
    const read = await state(HOME);
    expect(read.route).toBe("ready");
    const everything = `${read.text}\n${await stored()}`;
    for (const secret of [AT.addresses[0]!, AT.certificate, local!.name])
      expect(everything.includes(secret), secret).toBe(false);
    expect(namesPort(everything)).toBe(false);
    for (const kept of [{ port: AT.port }, { at: `${AT.addresses[0]}:${AT.port}` }, { port: `${AT.port}` }])
      expect(namesPort(JSON.stringify(JSON.stringify(kept))), JSON.stringify(kept)).toBe(true);
    for (const other of [1_798_311_050_123, "a750123f-50123c", "0.50123"])
      expect(namesPort(JSON.stringify(other)), `${other}`).toBe(false);
  });

  it("asks a machine that is switched off for no address, and gives none", async () => {
    const { id, daemon, run, state } = await home();
    await runInDurableObject(kernel(), (_, { storage }) => {
      const card = getCard(storage.sql, id)!;
      const place = card.capabilities.place!;
      putCard(storage.sql, {
        ...card,
        capabilities: {
          ...card.capabilities,
          place: { ...place, config: { ...place.config, localNetwork: "off" } },
        },
      });
    });
    expect((await state(HOME)).route).toBe("off");
    expect((await run(HOME)).local).toBeUndefined();
    expect(daemon.messages.some(({ type }) => type === "local-expect")).toBe(false);
  });

  it("says why there is no direct route: an old daemon, or a machine that names no address", async () => {
    const none = await home({ at: null });
    expect((await none.state(HOME)).route).toBe("none");
    expect((await none.run(HOME)).local).toBeUndefined();
    const old = await home({ at: null, protocol: "4.19.0" });
    expect((await old.state(HOME)).route).toBe("old");
  });

  it("gives no address to somebody who gets no Pass", async () => {
    const { id, target, daemon } = await home();
    const stranger = await machine(`${id}-stranger`);
    const answer = await stranger.op(
      "exec.run",
      { cardId: id, argv: ["true"], key: "k".repeat(43) },
      from(HOME),
    );
    expect(answer.ok).toBe(false);
    expect(JSON.stringify(answer)).not.toContain(AT.addresses[0]);
    expect(daemon.messages.some(({ type }) => type === "local-expect")).toBe(false);
    expect(target.id).toBe(id);
  });

  it.each(["pause", "lockdown"] as const)("gives neither a Pass nor an address during a %s", async (mode) => {
    const { daemon, ask } = await home();
    await setPause(mode);
    const answer = await ask(HOME);
    expect(answer.ok).toBe(false);
    expect(JSON.stringify(answer)).not.toContain(AT.addresses[0]);
    expect(daemon.messages.some(({ type }) => type === "local-expect")).toBe(false);
  });

  it("names no address in a request for approval", async () => {
    const { id, daemon, ask } = await home({ asks: true });
    const answer = await ask(HOME);
    expect(answer).toMatchObject({ ok: false, askId: expect.any(String) });
    expect(daemon.messages.some(({ type }) => type === "local-expect")).toBe(false);
    const all = `${JSON.stringify(answer)}\n${await stored()}`;
    expect(all).toContain(id);
    expect(all).not.toContain(AT.addresses[0]);
  });

  it("gives the old addresses to nobody once the machine named new ones, or took them back", async () => {
    const { daemon, run, state } = await home();
    const say = (at: unknown) => daemon.socket.send(JSON.stringify({ type: "local-network", at }));
    say({ ...AT, addresses: ["10.1.1.4"] });
    await expect.poll(async () => (await run(HOME)).local?.addresses).toEqual(["10.1.1.4"]);
    say(null);
    await expect.poll(async () => (await run(HOME)).local).toBeUndefined();
    expect((await state(HOME)).route).toBe("none");
  });

  it("answers a repeated request ID without the old addresses", async () => {
    const { id, caller, daemon, state } = await home();
    const run = () =>
      caller.op(
        "exec.run",
        { cardId: id, argv: ["true"], key: "k".repeat(43) },
        { ...from(HOME), "x-kitshn-request-id": "repeated-1" },
      );
    const first = await run();
    expect(JSON.stringify(first)).toContain(AT.addresses[0]);
    daemon.socket.send(JSON.stringify({ type: "local-network", at: null }));
    await expect.poll(async () => (await state(HOME)).route).toBe("none");
    const next = await run();
    expect(JSON.stringify(next)).not.toContain(AT.addresses[0]);
    expect(daemon.messages.filter((m) => m.type === "local-expect")).toHaveLength(1);
  });
});
