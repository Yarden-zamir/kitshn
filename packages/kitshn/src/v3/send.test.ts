import { createHash } from "node:crypto";
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync, ftruncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXIT, runCli } from "./cli.ts";
import {
  ask,
  fakeKitshn,
  fakeMachine,
  refuse,
  run,
  type FakeKitshn,
  type FakeMachine,
  type FakeJob,
  type Recorded,
  type Reply,
} from "./testkit.ts";

const STATE = {
  places: [
    { placeId: "place-1", name: "box", connected: true },
    { placeId: "place-2", name: "Pi", connected: false },
  ],
  cards: [
    {
      id: "web",
      look: "compose",
      placeId: "place-1",
      capabilities: { workload: { config: { driver: "compose" } } },
    },
  ],
  myAsks: [],
  asksToAnswer: [],
  zone: "example.com",
};

let server: FakeKitshn | undefined;
let lines: string[];
let dir: string;
beforeEach(() => {
  lines = [];
  dir = mkdtempSync(join(tmpdir(), "kitshn-send-"));
});
afterEach(async () => {
  await server?.close();
  server = undefined;
  rmSync(dir, { recursive: true, force: true });
});

const op = (name: string) => server?.calls.find((call) => call.path === `/op/${name}`);

async function cli(argv: readonly string[], answer: (call: Recorded) => Reply, machine: FakeMachine | null) {
  server = await fakeKitshn((call) => (call.path === "/op/state.read" ? run(STATE) : answer(call)));
  return runCli(argv, {
    env: { KITSHN_SERVER: server.url, KITSHN_TOKEN: "id:secret" },
    cwd: dir,
    out: (line) => lines.push(line),
    err: (line) => lines.push(line),
    write: () => {},
    ...(machine === null ? {} : { openSocket: machine.open }),
  });
}

/** A machine that keeps the bytes of stdin with credit, and at `close` answers what `end` says. */
function receiver(
  end: (bytes: Buffer, input: Record<string, unknown>) => { stdout?: string; error?: string },
) {
  const got: Buffer[] = [];
  const machine = fakeMachine((input): FakeJob => ({
    frame(session, frame) {
      if (frame.channel === "stdin") {
        got.push(Buffer.from(frame.bytes));
        session.send({ channel: "credit", stream: 0, bytes: frame.bytes.byteLength });
      }
      if (frame.channel === "close") {
        const { stdout, error } = end(Buffer.concat(got), input);
        if (stdout !== undefined) session.send({ channel: "stdout", stream: 0, bytes: Buffer.from(stdout) });
        session.send({
          channel: "exit",
          stream: 0,
          code: error === undefined ? 0 : null,
          signal: null,
          ...(error === undefined ? {} : { error }),
        });
        session.close(1000);
      }
    },
  }));
  return { machine, got: () => Buffer.concat(got) };
}

describe("kitshn send", () => {
  it("streams the file to the machine by name and prints where it landed", async () => {
    const bytes = Buffer.alloc(200_000, 7);
    writeFileSync(join(dir, "photo.jpg"), bytes);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const { machine, got } = receiver((received) => ({
      stdout: `${JSON.stringify({ ok: true, path: "/home/u/Downloads/kitshn-inbox/photo-1.jpg", filename: "photo-1.jpg", bytes: received.byteLength, sha256 })}\n`,
    }));
    const code = await cli(
      ["send", "photo.jpg", "box", "--intent", "photo"],
      (call) => machine.grant(call),
      machine,
    );
    expect(code).toBe(EXIT.ok);
    expect(op("beam.send")?.input).toEqual({
      cardId: "place-1",
      filename: "photo.jpg",
      size: bytes.byteLength,
      sha256,
      key: expect.any(String),
    });
    expect(op("beam.send")?.headers["x-kitshn-intent"]).toBe("photo");
    expect(got().equals(bytes)).toBe(true);
    expect(lines.at(-1)).toBe(
      "Sent photo-1.jpg (200000 bytes) -> box:/home/u/Downloads/kitshn-inbox/photo-1.jpg",
    );
  });

  it("sends under --name, to a machine named by its place card", async () => {
    writeFileSync(join(dir, "a.txt"), "hi");
    const { machine } = receiver((_bytes, input) => ({
      stdout: JSON.stringify({
        ok: true,
        path: `/in/${String(input["filename"])}`,
        filename: input["filename"],
        bytes: 2,
        sha256: "x",
      }),
    }));
    expect(
      await cli(["send", "a.txt", "place-1", "--name", "b.txt"], (call) => machine.grant(call), machine),
    ).toBe(EXIT.ok);
    expect(op("beam.send")?.input).toMatchObject({ cardId: "place-1", filename: "b.txt", size: 2 });
  });

  it("prints the /ask link and exits 3 when the send waits for approval", async () => {
    writeFileSync(join(dir, "a.txt"), "hi");
    expect(await cli(["send", "a.txt", "box"], () => ask("ask-1"), null)).toBe(EXIT.asked);
    expect(lines.join("\n")).toContain("/ask/ask-1");
  });

  it("refuses an offline machine before it calls beam.send", async () => {
    writeFileSync(join(dir, "a.txt"), "hi");
    expect(await cli(["send", "a.txt", "Pi"], () => run(null), null)).toBe(EXIT.failed);
    expect(lines.join("\n")).toContain(
      "Pi is offline: pass --offline to queue the file until it reconnects.",
    );
    expect(op("beam.send")).toBeUndefined();
  });

  it("names an older daemon when the machine offers no beam.send", async () => {
    writeFileSync(join(dir, "a.txt"), "hi");
    expect(await cli(["send", "a.txt", "box"], () => refuse("No op beam.send.", "not-found"), null)).toBe(
      EXIT.failed,
    );
    expect(lines.join("\n")).toContain("box offers no beam.send");
  });

  it("fails with the reason of the machine, such as a SHA-256 mismatch", async () => {
    writeFileSync(join(dir, "a.txt"), "hi");
    const { machine } = receiver(() => ({ error: "the SHA-256 of the bytes is abc, not def" }));
    expect(await cli(["send", "a.txt", "box"], (call) => machine.grant(call), machine)).toBe(EXIT.failed);
    expect(lines.join("\n")).toContain("box did not take a.txt: the SHA-256 of the bytes is abc");
  });

  it("refuses a missing file, a folder, a bad --name, a card that is no machine and an unknown machine", async () => {
    mkdirSync(join(dir, "folder"));
    writeFileSync(join(dir, "a.txt"), "hi");
    const cases: Array<[readonly string[], string]> = [
      [["send", "nope.txt", "box"], "No file at nope.txt"],
      [["send", "folder", "box"], "is a folder"],
      [["send", "a.txt", "box", "--name", "../x"], "name a file, not a path"],
      [["send", "a.txt", "web"], "web is a compose card, not a machine"],
      [["send", "a.txt", "ghost"], "No machine is named ghost"],
      [["send", "a.txt"], "send needs a file and a machine"],
    ];
    for (const [argv, text] of cases) {
      lines = [];
      expect(await cli(argv, () => run(null), null), argv.join(" ")).toBe(EXIT.usage);
      expect(lines.join("\n")).toContain(text);
      await server?.close();
      server = undefined;
    }
    expect(op("beam.send")).toBeUndefined();
  });
});

describe("kitshn send --offline", () => {
  const queued = (call: Recorded) =>
    run({
      ok: true,
      dropId: "drop-1",
      filename: (call.input as Record<string, unknown>)["filename"],
      size: 2,
    });

  it("uploads the bytes with their SHA-256 to files.drop_offline, even for an offline machine", async () => {
    const bytes = Buffer.from("hi there");
    writeFileSync(join(dir, "a.txt"), bytes);
    const code = await cli(["send", "a.txt", "Pi", "--offline", "--ttl", "2d"], queued, null);
    expect(code).toBe(EXIT.ok);
    const call = op("files.drop_offline");
    expect(call?.input).toEqual({
      cardId: "place-2",
      filename: "a.txt",
      size: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      ttlSeconds: 2 * 86_400,
    });
    expect(call?.body.equals(bytes)).toBe(true);
    expect(call?.headers["content-type"]).toBe("application/octet-stream");
    expect(op("beam.send")).toBeUndefined();
    expect(lines.at(-1)).toBe("Queued a.txt (8 bytes) for Pi (expires in 2d, drop drop-1)");
  });

  it("keeps a drop 7 days by default, and exits 3 with the /ask link when it waits for approval", async () => {
    writeFileSync(join(dir, "a.txt"), "hi");
    expect(await cli(["send", "a.txt", "box", "--offline"], queued, null)).toBe(EXIT.ok);
    expect(op("files.drop_offline")?.input).toMatchObject({ ttlSeconds: 7 * 86_400 });
    expect(lines.at(-1)).toContain("(expires in 7d, drop drop-1)");
    await server?.close();
    lines = [];
    expect(await cli(["send", "a.txt", "box", "--offline"], () => ask("ask-9"), null)).toBe(EXIT.asked);
    expect(lines.join("\n")).toContain("/ask/ask-9");
  });

  it("refuses a file over 100 MiB, a --ttl out of 1h to 14d, --ttl without --offline and --offline elsewhere", async () => {
    writeFileSync(join(dir, "a.txt"), "hi");
    const big = openSync(join(dir, "big.bin"), "w");
    ftruncateSync(big, 100 * 1024 * 1024 + 1);
    closeSync(big);
    const cases: Array<[readonly string[], string]> = [
      [["send", "big.bin", "box", "--offline"], "send --offline takes at most 100 MiB"],
      [["send", "a.txt", "box", "--offline", "--ttl", "30m"], "takes 1h to 14d, not 30m"],
      [["send", "a.txt", "box", "--offline", "--ttl", "15d"], "takes 1h to 14d, not 15d"],
      [["send", "a.txt", "box", "--offline", "--ttl", "soon"], "--ttl takes a duration"],
      [["send", "a.txt", "box", "--ttl", "2d"], "--ttl goes with send --offline"],
      [["clip", "--offline"], "--offline goes with send, not clip"],
    ];
    for (const [argv, text] of cases) {
      lines = [];
      expect(await cli(argv, () => run(null), null), argv.join(" ")).toBe(EXIT.usage);
      expect(lines.join("\n")).toContain(text);
      await server?.close();
      server = undefined;
    }
    expect(op("files.drop_offline")).toBeUndefined();
  });
});
