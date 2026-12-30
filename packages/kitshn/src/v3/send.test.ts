import { createHash } from "node:crypto";
import { copyEndpoint, COPY_COMMAND } from "./send.ts";
import {
  existsSync,
  statSync,
  utimesSync,
  readdirSync,
  readFileSync,
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  rmSync,
  writeFileSync,
  ftruncateSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
    expect(lines.at(-1)).toBe("Sent photo-1.jpg (200 KB) -> box:/home/u/Downloads/kitshn-inbox/photo-1.jpg");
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
    expect(lines.at(-1)).toBe("Queued a.txt (8 B) for Pi (expires in 2d, drop drop-1)");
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

  it("refuses a file over 100 MB, a --ttl out of 1h to 14d, --ttl without --offline and --offline elsewhere", async () => {
    writeFileSync(join(dir, "a.txt"), "hi");
    const big = openSync(join(dir, "big.bin"), "w");
    ftruncateSync(big, 100_000_001);
    closeSync(big);
    const cases: Array<[readonly string[], string]> = [
      [["send", "big.bin", "box", "--offline"], "send --offline takes at most 100 MB"],
      [["send", "a.txt", "box", "--offline", "--ttl", "30m"], "takes 1h to 14d."],
      [["send", "a.txt", "box", "--offline", "--ttl", "15d"], "takes 1h to 14d."],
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

describe("regular-file copy checkpoints", () => {
  const bytes = Buffer.alloc(150_007, 71);
  const hash = (value: Buffer) => createHash("sha256").update(value).digest("hex");
  const message = (value: unknown) => Buffer.from(JSON.stringify(value));
  const meta = (source: Buffer) => message({ sha256: hash(source), size: source.length, mode: 0o644 });
  const binding = "b".repeat(64);
  const destination = () => join(dir, "out", "file");
  const stage = () => join(dir, "out", ".kitshn-cp-v1");
  const part = () => join(stage(), readdirSync(stage())[0]!);
  beforeEach(() => {
    mkdirSync(join(dir, "out"));
    writeFileSync(destination(), "old");
    writeFileSync(join(dir, "file"), bytes);
  });

  async function attempt(
    cut: number | null,
    options: {
      source?: Buffer;
      binding?: string;
      corrupt?: boolean;
      /** Names the destination as `cp` does. */
      to?: string;
      change?: () => void;
      quietMs?: number;
    } = {},
  ) {
    const source = options.source ?? bytes;
    let offset = -1;
    let description = true;
    let start = -1;
    let sent = 0;
    const frames: Uint8Array[] = [];
    async function* input() {
      yield meta(source);
      yield* frames;
      options.change?.();
      if (cut !== null) throw new Error("interrupted");
    }
    await copyEndpoint(
      [
        COPY_COMMAND,
        options.to === undefined ? "write" : "write-to",
        options.to ?? "out",
        "file",
        options.binding ?? binding,
      ],
      dir,
      input(),
      async (request) => {
        offset = JSON.parse(Buffer.from(request).toString()).offset;
        async function* prefix() {
          yield request;
        }
        await copyEndpoint(
          [COPY_COMMAND, "read", "file"],
          dir,
          prefix(),
          async (chunk) => {
            if (description) {
              description = false;
              return;
            }
            if (start === -1) {
              start = JSON.parse(Buffer.from(chunk).toString()).start;
              frames.push(chunk);
            } else {
              const data = chunk.slice(0, cut === null ? chunk.length : Math.max(0, cut - start - sent));
              if (data.length) frames.push(options.corrupt ? Buffer.alloc(data.length, 0) : data);
              sent += data.length;
            }
          },
          () => {},
        );
      },
      () => {},
      options.quietMs,
    );
    return { offset, start, sent };
  }
  it.each([0, 13_011, bytes.length])(
    "keeps the old destination across a cut at %i and transmits only the suffix",
    async (cut) => {
      await expect(attempt(cut)).rejects.toThrow("interrupted");
      expect(readFileSync(destination(), "utf8")).toBe("old");
      expect(readFileSync(part()).equals(bytes.subarray(0, cut))).toBe(true);
      expect(await attempt(null)).toEqual({ offset: cut, start: cut, sent: bytes.length - cut });
      expect(hash(readFileSync(destination()))).toBe(hash(bytes));
      expect(readdirSync(stage())).toEqual([]);
      const inode = statSync(destination()).ino;
      expect((await attempt(null)).sent).toBe(0);
      expect(statSync(destination()).ino).toBe(inode);
    },
  );
  it("puts a file where cp does: into a folder that is there, else at this path", async () => {
    await attempt(null, { to: "out" });
    expect(hash(readFileSync(destination()))).toBe(hash(bytes));
    const named = join(dir, "new", "b.txt");
    await expect(attempt(85, { to: "new/b.txt" })).rejects.toThrow("interrupted");
    expect(existsSync(named)).toBe(false);
    // The next try finds the partial file, and one after a lost reply finds the whole one.
    expect(await attempt(null, { to: "new/b.txt" })).toMatchObject({ offset: 85 });
    expect((await attempt(null, { to: "new/b.txt" })).sent).toBe(0);
    expect(hash(readFileSync(named))).toBe(hash(bytes));
    expect(statSync(named).isFile()).toBe(true);
  });
  it("rechecks every repeated partial and starts at zero on damaged or oversized data", async () => {
    for (const cut of [5, 8193, 81002]) {
      await expect(attempt(cut)).rejects.toThrow("interrupted");
      expect(statSync(part()).size).toBe(cut);
    }
    writeFileSync(part(), "corrupt");
    await expect(attempt(45)).rejects.toThrow("interrupted");
    expect(readFileSync(part())).toEqual(bytes.subarray(0, 45));
    writeFileSync(part(), Buffer.alloc(bytes.length + 1));
    expect(await attempt(null)).toEqual({ offset: 0, start: 0, sent: bytes.length });
  });
  it("isolates different source identities, changed source and changed destination", async () => {
    await expect(attempt(85)).rejects.toThrow("interrupted");
    await expect(attempt(99, { binding: "c".repeat(64) })).rejects.toThrow("interrupted");
    expect(readdirSync(stage())).toHaveLength(2);
    const source = Buffer.from(bytes);
    source[bytes.length - 1] = 0;
    writeFileSync(join(dir, "file"), source);
    await expect(attempt(101, { source })).rejects.toThrow("interrupted");
    expect(readdirSync(stage())).toHaveLength(3);
    writeFileSync(destination(), "other");
    expect(await attempt(null, { source })).toMatchObject({ offset: 0, sent: source.length });
    expect(hash(readFileSync(destination()))).toBe(hash(source));
  });
  it("never replaces a destination changed in flight or publishes failed verification", async () => {
    await expect(attempt(null, { corrupt: true })).rejects.toThrow("SHA-256");
    expect(readFileSync(destination(), "utf8")).toBe("old");
    await expect(attempt(null, { change: () => writeFileSync(destination(), "new") })).rejects.toThrow(
      "destination changed",
    );
    expect(readFileSync(destination(), "utf8")).toBe("new");
  });
  it("expires idle work on the next copy and leaves unrelated files alone", async () => {
    await expect(attempt(73)).rejects.toThrow("interrupted");
    utimesSync(part(), 1, 1);
    writeFileSync(join(stage(), "notes"), "mine");
    expect((await attempt(null)).offset).toBe(0);
    expect(readdirSync(stage())).toEqual(["notes"]);
  });
  /** A receiver whose sender gave `sent` bytes and then neither goes on nor closes. `more` sends again. */
  function held(sent: number) {
    const frames: Uint8Array[] = [message({ start: 0 }), bytes.subarray(0, sent)];
    let wake = () => {};
    let over = false;
    async function* input() {
      yield meta(bytes);
      while (!over || frames.length > 0) {
        const next = frames.shift();
        if (next) yield next;
        else await new Promise<void>((done) => (wake = done));
      }
    }
    const ended = copyEndpoint(
      [COPY_COMMAND, "write", "out", "file", binding],
      dir,
      input(),
      async () => {},
      () => {},
    ).then(
      () => "done",
      (error: Error) => error.message,
    );
    return {
      ended,
      more: (next: Uint8Array | null) => {
        if (next) frames.push(next);
        else over = true;
        wake();
      },
    };
  }
  const sizeOfParts = (size: number) =>
    vi.waitFor(() =>
      expect(readdirSync(stage()).some((name) => statSync(join(stage(), name)).size === size)).toBe(true),
    );

  it("takes over the partial file of a copy whose sender went silent", async () => {
    const silent = held(81_002);
    await sizeOfParts(81_002);
    expect(await attempt(null, { quietMs: 100 })).toEqual({
      offset: 81_002,
      start: 81_002,
      sent: bytes.length - 81_002,
    });
    expect(await silent.ended).toBe("A newer copy of the same file took over.");
    expect(hash(readFileSync(destination()))).toBe(hash(bytes));
    expect(readdirSync(stage())).toEqual([]);
  });

  it("never touches a copy that still moves: each of the two writes its own file", async () => {
    const other = held(50_000);
    await sizeOfParts(50_000);
    const feed = setInterval(() => other.more(bytes.subarray(0, 1)), 10);
    const mine = attempt(97, { quietMs: 400 });
    await expect(mine).rejects.toThrow("interrupted");
    clearInterval(feed);
    const sizes = readdirSync(stage()).map((name) => statSync(join(stage(), name)).size);
    expect(sizes).toHaveLength(2);
    expect(Math.min(...sizes)).toBe(97);
    expect(Math.max(...sizes)).toBeGreaterThan(50_000);
    other.more(null);
    // Its extra bytes make it a wrong file, so it fails its own check and replaces nothing.
    expect(await other.ended).toContain("mismatch");
    expect(readFileSync(destination(), "utf8")).toBe("old");
  });

  it("stops a changed source before sending any suffix", async () => {
    const frames: Uint8Array[] = [];
    async function* reply() {
      writeFileSync(join(dir, "file"), "changed");
      yield message({ offset: 0, prefix: hash(Buffer.alloc(0)) });
    }
    await expect(
      copyEndpoint(
        [COPY_COMMAND, "read", "file"],
        dir,
        reply(),
        async (data) => {
          frames.push(data);
        },
        () => {},
      ),
    ).rejects.toThrow("source changed");
    expect(frames).toHaveLength(1);
  });
});
