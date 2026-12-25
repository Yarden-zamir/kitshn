import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { EACH_ASKS } from "@kitshn/core/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXIT, runCli } from "./cli.ts";
import type { CliIo, LocalSignal } from "./common.ts";
import { machineConfigPath, portOf } from "./share.ts";
import { ask, fakeKitshn, refuse, run, type FakeKitshn, type Recorded, type Reply } from "./testkit.ts";

const STATE = {
  rooms: [
    { id: "r-home", name: "Home" },
    { id: "r-demo", name: "Demos" },
  ],
  places: [
    { placeId: "place-1", name: "My Box", connected: true },
    { placeId: "place-2", name: "pi", connected: false },
  ],
  cards: [
    {
      id: "place-1",
      look: "place",
      name: "My Box",
      roomId: "r-home",
      placeId: null,
      capabilities: { place: { config: {} } },
    },
    {
      id: "place-2",
      look: "place",
      name: "pi",
      roomId: "r-home",
      placeId: null,
      capabilities: { place: { config: {} } },
    },
    {
      id: "zone-example_com",
      look: "zone",
      name: "example.com",
      roomId: "r-home",
      placeId: null,
      capabilities: { zone: { config: { name: "example.com" } } },
    },
  ],
  zone: "fallback.org",
};

let server: FakeKitshn | undefined;
let state: object;
let home: string;
let out: string[];
let err: string[];
beforeEach(() => {
  state = STATE;
  home = mkdtempSync(join(tmpdir(), "kitshn-share-"));
  out = [];
  err = [];
});
afterEach(async () => {
  await server?.close();
  server = undefined;
  rmSync(home, { recursive: true, force: true });
});

const env = () => ({ HOME: home, XDG_CONFIG_HOME: join(home, ".config"), LOCALAPPDATA: join(home, "local") });

/** Answers each op of an ephemeral share; `overrides` replace one op's answer. */
const answers =
  (overrides: Record<string, Reply> = {}) =>
  (call: Recorded): Reply =>
    overrides[call.path.slice("/op/".length)] ??
    (call.path === "/op/card.create" ? run({ cardId: "lp-1", changeId: "c1" }) : run({ online: true }));

async function cli(argv: readonly string[], answer: (call: Recorded) => Reply, extra: Partial<CliIo> = {}) {
  server = await fakeKitshn((call) => (call.path === "/op/state.read" ? run(state) : answer(call)));
  return runCli(argv, {
    env: { KITSHN_SERVER: server.url, KITSHN_TOKEN: "id:secret", ...env() },
    cwd: home,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    write: () => {},
    ...extra,
  });
}

const paths = () =>
  (server?.calls ?? []).map((call) => call.path.slice("/op/".length)).filter((name) => name !== "state.read");
const input = (name: string) => server?.calls.find((call) => call.path === `/op/${name}`)?.input;

describe("kitshn share <port> with no --card", () => {
  it("shares the port on a temporary card until --ttl ends, opens it to everyone with --public, then deletes it", async () => {
    const waited: number[] = [];
    const before = Date.now();
    const code = await cli(["share", "5173", "--machine", "my box", "--public", "--ttl", "30m"], answers(), {
      sleep: async (ms) => void waited.push(ms),
    });
    expect(code).toBe(EXIT.ok);
    expect(paths()).toEqual(["card.create", "localhost.share", "wire.set", "localhost.stop", "card.delete"]);
    expect(input("card.create")).toEqual({
      name: "localhost:5173 on My Box",
      roomId: "r-home",
      placeId: "place-1",
      capabilities: { workload: { driver: "local-port", hostname: "5173-my-box.example.com" } },
    });
    expect(input("localhost.share")).toEqual({
      cardId: "lp-1",
      hostname: "5173-my-box.example.com",
      port: 5173,
    });
    const wire = input("wire.set") as Record<string, unknown>;
    expect(wire).toMatchObject({
      wireId: null,
      targetKind: "card",
      targetId: "lp-1",
      who: "everyone",
      level: "view",
    });
    expect(wire["endsAt"]).toBeGreaterThanOrEqual(before + 30 * 60_000);
    expect(wire["endsAt"]).toBeLessThanOrEqual(Date.now() + 30 * 60_000);
    expect(input("card.delete")).toEqual({ cardId: "lp-1" });
    expect(waited).toHaveLength(1);
    expect(waited[0]).toBeLessThanOrEqual(30 * 60_000);
    expect(waited[0]).toBeGreaterThan(29 * 60_000);
    expect(out).toEqual(["https://5173-my-box.example.com"]);
    expect(err.join("\n")).toContain("Ctrl-C to stop; expires in 30m");
    expect(err.at(-1)).toBe("kitshn: 30m passed; removing localhost:5173 on My Box (lp-1).");
  });

  const noAsks = () =>
    server!.calls
      .filter(({ path }) => path === "/op/card.create")
      .map(({ headers }) => headers["x-kitshn-no-ask"]);
  const refusedAs = (message: string): Reply => ({
    json: { ok: false, error: { code: "approval", message } },
    status: 403,
  });

  it("asks nobody where each step needs approvals, and names the way that asks once", async () => {
    const argv = ["share", "5173", "--machine", "my box"];
    expect(await cli(argv, answers({ "card.create": refusedAs(EACH_ASKS) }))).toBe(EXIT.failed);
    expect(paths()).toEqual(["card.create"]);
    expect(noAsks()).toEqual(["1"]);
    expect(err.join("\n")).toContain(
      "kitshn share localhost:5173 --card <card> --hostname 5173-my-box.example.com",
    );
  });

  it("ends with the approvals of its address, not with a longer --ttl", async () => {
    const endsAt = Date.now() + 3_600_000;
    const waited: number[] = [];
    const code = await cli(
      ["share", "5173", "--machine", "my box", "--public", "--ttl", "4h"],
      answers({ "localhost.share": { json: { ok: true, data: { online: true, endsAt } } } }),
      { sleep: async (ms) => void waited.push(ms) },
    );
    expect(code).toBe(EXIT.ok);
    expect(input("wire.set")).toMatchObject({ endsAt });
    expect(waited[0]).toBeLessThanOrEqual(3_600_000);
    expect(waited[0]).toBeGreaterThan(3_500_000);
    expect(err.join("\n")).toMatch(/Ctrl-C to stop; closes at .+, as approved\./);
    expect(err.at(-1)).toContain("the approved time passed; removing");
  });

  it("asks one person as before", async () => {
    let creates = 0;
    const answer = (call: Recorded): Reply =>
      call.path === "/op/card.create" && ++creates === 1
        ? refusedAs("This needs an approval, and nobody was asked.")
        : answers()(call);
    const code = await cli(["share", "5173", "--machine", "my box"], answer, { sleep: async () => {} });
    expect(code).toBe(EXIT.ok);
    expect(paths()).toEqual([
      "card.create",
      "card.create",
      "localhost.share",
      "localhost.stop",
      "card.delete",
    ]);
    expect(noAsks()).toEqual(["1", undefined]);
  });

  it("deletes the card on Ctrl-C, with no Wire without --public, and takes --room and --hostname", async () => {
    let signal: ((name: LocalSignal) => void) | null = null;
    const running = cli(
      ["share", "localhost:8080", "--room", "demos", "--hostname", "demo.example.com"],
      answers(),
      {
        sleep: () => new Promise(() => {}),
        onSignal: (handler) => {
          signal = handler;
          return () => {};
        },
      },
    );
    for (let tries = 0; (signal === null || out.length === 0) && tries < 400; tries++)
      await new Promise((done) => setTimeout(done, 5));
    expect(out).toEqual(["https://demo.example.com"]);
    signal!("INT");
    expect(await running).toBe(EXIT.ok);
    expect(paths()).toEqual(["card.create", "localhost.share", "localhost.stop", "card.delete"]);
    expect(input("card.create")).toMatchObject({ roomId: "r-demo", placeId: "place-1" });
  });

  it("deletes the card when the share fails, and stops no exposure that never started", async () => {
    const code = await cli(["share", "5173"], answers({ "localhost.share": refuse("no such plugin") }));
    expect(code).toBe(EXIT.failed);
    expect(paths()).toEqual(["card.create", "localhost.share", "card.delete"]);
    expect(err.join("\n")).toContain("no such plugin");
  });

  it("keeps the card when localhost.share asks for approval", async () => {
    const code = await cli(["share", "5173"], answers({ "localhost.share": ask("a-share") }));
    expect(code).toBe(EXIT.asked);
    expect(paths()).toEqual(["card.create", "localhost.share"]);
    expect(err.join("\n")).toContain("keeping temporary card localhost:5173 on My Box (lp-1)");
  });

  it("names the card to delete by hand when its delete fails", async () => {
    const code = await cli(["share", "5173"], answers({ "card.delete": refuse("nope") }), {
      sleep: async () => {},
    });
    expect(code).toBe(EXIT.failed);
    expect(err.at(-1)).toContain("could not delete localhost:5173 on My Box (lp-1)");
    expect(err.at(-1)).toContain(`kitshn op card.delete '{"cardId":"lp-1"}'`);
  });

  it("takes this machine from machine.json of its daemon, else asks for --machine when two are online", async () => {
    state = { ...STATE, places: STATE.places.map((place) => ({ ...place, connected: true })) };
    expect(await cli(["share", "5173"], answers(), { sleep: async () => {} })).toBe(EXIT.usage);
    expect(err.at(-1)).toContain("--machine");
    expect(paths()).toEqual([]);
    await server?.close();
    const file = machineConfigPath(env());
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ server: "https://k.example.com", machineId: "place-2" }));
    expect(await cli(["share", "5173"], answers(), { sleep: async () => {} })).toBe(EXIT.ok);
    expect(input("card.create")).toMatchObject({
      placeId: "place-2",
      capabilities: { workload: { hostname: "5173-pi.example.com" } },
    });
  });

  it("refuses a --ttl that is no duration or longer than 7d, before any op", async () => {
    for (const ttl of ["soon", "8d"]) {
      expect(await cli(["share", "5173", "--ttl", ttl], answers())).toBe(EXIT.usage);
      expect(paths()).toEqual([]);
      await server?.close();
    }
  });

  it("keeps --card for a port or a file, with no temporary card", async () => {
    expect(
      await cli(["share", "localhost:3000", "--card", "dev", "--hostname", "dev.example.com"], answers()),
    ).toBe(EXIT.ok);
    expect(paths()).toEqual(["localhost.share"]);
  });
});

describe("the target of kitshn share", () => {
  it("is a port for 5173 and localhost:5173, else a file", () => {
    expect(portOf("5173")).toBe(5173);
    expect(portOf("localhost:5173")).toBe(5173);
    expect(portOf("clip.mp4")).toBeNull();
    expect(portOf("./5173")).toBeNull();
    expect(() => portOf("70000")).toThrow("names no port");
  });
});

describe("temporary share recovery", () => {
  const cardId = "test-card";
  const askId = "test-ask";
  const hostname = "app.example.com";
  const argv = ["share", "5173", "--room", "team", "--machine", "Laptop", "--hostname", hostname];
  const wait = [...argv, "--wait-for-approval", "5"];
  const approved = () => ({
    askId,
    op: "localhost.share",
    state: "approved",
    job: null,
    used: false,
    expiresAt: Date.now() + 60000,
    answer: { duration: "once" },
    nextAction: { kind: "retryExact" },
  });
  beforeEach(() => {
    state = {
      ...STATE,
      places: [{ placeId: "Laptop", name: "Laptop", connected: true }],
      rooms: [{ id: "team", name: "team" }],
    };
  });
  const setup = (result: Reply) => answers({ "card.create": run({ cardId }), "localhost.share": result });
  it.each([true, false])(
    "keeps the original public Wire deadline after waiting (denied %s)",
    async (denied) => {
      const timers: number[] = [];
      const wires: unknown[] = [];
      const code = await cli(
        [...wait, "--public"],
        (call) => {
          if (call.path === "/op/wire.set") {
            wires.push(call.input);
            return wires.length === 1 ? ask(askId) : run({});
          }
          if (call.path === "/op/ask.read")
            return run({ ...approved(), op: "wire.set", state: denied ? "denied" : "approved" });
          return run({ cardId });
        },
        { sleep: async (ms) => void timers.push(ms) },
      );
      expect(code).toBe(denied ? EXIT.failed : EXIT.ok);
      expect(paths().slice(-2)).toEqual(["localhost.stop", "card.delete"]);
      expect(wires).toHaveLength(denied ? 1 : 2);
      if (!denied) {
        expect(wires[0]).toEqual(wires[1]);
        expect(timers[0]).toBeLessThanOrEqual(3600000);
      } else expect(timers).toEqual([]);
    },
  );
  it("reports a pending Ask without starting a timer or deleting the card", async () => {
    const timers: number[] = [];
    expect(await cli(argv, setup(ask(askId)), { sleep: async (ms) => void timers.push(ms) })).toBe(
      EXIT.asked,
    );
    expect(paths()).toEqual(["card.create", "localhost.share"]);
    expect(err.join("\n")).toContain(`${server!.url}/ask/test-ask`);
    expect(err.join("\n")).toContain("test-card");
    expect(timers).toEqual([]);
  });
  it("resumes exactly once on the same card, shows offline and expires", async () => {
    const timers: number[] = [];
    const inputs: unknown[] = [];
    expect(
      await cli(
        wait,
        (call) => {
          if (call.path === "/op/ask.read") return run(approved());
          if (call.path === "/op/localhost.share") {
            inputs.push(call.input);
            return inputs.length === 1 ? ask(askId) : run({ online: false });
          }
          return run({ cardId });
        },
        { sleep: async (ms) => void timers.push(ms) },
      ),
    ).toBe(EXIT.ok);
    expect(paths()).toEqual([
      "card.create",
      "localhost.share",
      "ask.read",
      "localhost.share",
      "localhost.stop",
      "card.delete",
    ]);
    expect(input("card.create")).toMatchObject({ roomId: "team", placeId: "Laptop" });
    const request = { cardId, hostname, port: 5173 };
    expect(inputs).toEqual([request, request]);
    expect(input("ask.read")).toEqual({ askId });
    expect(input("card.delete")).toEqual({ cardId });
    expect(timers).toEqual([3600000]);
    expect(out).toEqual([`https://${hostname}`]);
    expect(err.join("\n")).toMatch(/5173.*offline/);
  });
  it("compensates denial without replay", async () => {
    expect(
      await cli(wait, (call) =>
        call.path === "/op/ask.read"
          ? run({ ...approved(), state: "denied", nextAction: { kind: "stop" } })
          : setup(ask(askId))(call),
      ),
    ).toBe(EXIT.failed);
    expect(paths()).toEqual(["card.create", "localhost.share", "ask.read", "card.delete"]);
    expect(err.join("\n")).toContain("denied");
  });
  it.each([
    { used: true },
    { askId: "other" },
    { op: "other" },
    { job: "job" },
    { nextAction: null },
    { expiresAt: 1 },
    { answer: { duration: "always" } },
  ])("does not replay or delete on ambiguous approval %j", async (change) => {
    expect(
      await cli(wait, (call) =>
        call.path === "/op/ask.read" ? run({ ...approved(), ...change }) : setup(ask(askId))(call),
      ),
    ).toBe(EXIT.failed);
    expect(paths()).toEqual(["card.create", "localhost.share", "ask.read"]);
    expect(err.join("\n")).toContain("test-card");
  });
  it("keeps evidence when the share reply is lost", async () => {
    expect(await cli(argv, setup({ json: null, status: 502 }))).toBe(EXIT.failed);
    expect(paths()).toEqual(["card.create", "localhost.share"]);
    expect(err.join("\n")).toContain("test-card");
    expect(out).toEqual([]);
  });
  it("retains the card on an explicitly unconfirmed error", async () => {
    expect(
      await cli(
        argv,
        setup({
          json: { ok: false, error: { code: "refused", message: "Unknown outcome", unconfirmed: true } },
        }),
      ),
    ).toBe(EXIT.failed);
    expect(paths()).toEqual(["card.create", "localhost.share"]);
  });
});

it("reports a disconnected share without repeating or deleting it", async () => {
  const code = await cli(["share", "5173"], answers(), {
    fetch: async (url, init) => {
      const response = await fetch(url, init);
      if (url.pathname === "/op/localhost.share") throw new TypeError("connection lost");
      return response;
    },
  });
  expect(code).toBe(EXIT.failed);
  expect(paths()).toEqual(["card.create", "localhost.share"]);
  expect(err.join("\n")).toMatch(/lp-1[\s\S]*connection lost/);
});

it("does not suggest repeating an unconfirmed delete", async () => {
  const code = await cli(["share", "5173"], answers({ "card.delete": { json: null, status: 502 } }), {
    sleep: async () => {},
  });
  expect(code).toBe(EXIT.failed);
  expect(paths()).toEqual([
    "card.create",
    "localhost.share",
    "localhost.stop",
    "card.delete",
    "command.status",
  ]);
  expect(err.at(-1)).toContain("lp-1");
  expect(err.at(-1)).not.toContain("kitshn op card.delete");
});
