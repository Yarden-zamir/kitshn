import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXIT, runCli } from "./cli.ts";
import { MAX_CLIP_BYTES, clipboardCommands, ttlSecondsOf, type LocalClipboard } from "./clip.ts";
import type { CliIo } from "./common.ts";
import { UsageError } from "./common.ts";
import { ask, fakeKitshn, refuse, run, type FakeKitshn, type Recorded, type Reply } from "./testkit.ts";

const STATE = {
  rooms: [{ id: "r-home", name: "Home" }],
  cards: [
    {
      id: "web",
      look: "compose",
      name: "Web",
      roomId: "r-home",
      placeId: "p-box",
      capabilities: { workload: { config: { driver: "compose" } } },
    },
  ],
  places: [
    { placeId: "p-box", name: "box", connected: true, protocol: "v3" },
    { placeId: "p-laptop", name: "Laptop", connected: false, protocol: "v3" },
  ],
};

let server: FakeKitshn | undefined;
let out: string[];
let err: string[];
let bytes: Buffer[];
let local: { text: string; writes: string[] };
beforeEach(() => {
  out = [];
  err = [];
  bytes = [];
  local = { text: "", writes: [] };
});
afterEach(async () => {
  await server?.close();
  server = undefined;
});

const localClipboard: LocalClipboard = {
  read: async () => local.text,
  write: async (text) => void local.writes.push(text),
};

async function cli(argv: readonly string[], answer: (call: Recorded) => Reply, extra: Partial<CliIo> = {}) {
  server = await fakeKitshn((call) => (call.path === "/op/state.read" ? run(STATE) : answer(call)));
  return runCli(argv, {
    env: { KITSHN_SERVER: server.url, KITSHN_TOKEN: "id:secret" },
    cwd: "/",
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    write: (chunk) => void bytes.push(Buffer.from(chunk)),
    localClipboard,
    stdinTTY: true,
    ...extra,
  });
}

const ops = () => (server?.calls ?? []).filter((call) => call.path !== "/op/state.read");
const stdin = (text: string): Partial<CliIo> => ({ stdin: async () => text, stdinTTY: false });
const written = { ok: true, bytes: 0, expiresAt: 0, once: false, slot: "principal" };

describe("kitshn clip", () => {
  it("clips piped stdin as it is, with the default TTL, and never prints the text", async () => {
    const text = "s3cret token\n";
    expect(await cli(["clip"], () => run(written), stdin(text))).toBe(EXIT.ok);
    expect(ops().map((call) => [call.path, call.input])).toEqual([
      ["/op/clipboard.write", { text, ttlSeconds: 120, once: false }],
    ]);
    expect(err).toEqual(["kitshn: clipped 13 bytes to your clipboard (in memory for up to 2m)."]);
    expect([...out, ...err].join("\n")).not.toContain("s3cret");
  });

  it("clips the clipboard of this computer when stdin is a terminal", async () => {
    local.text = "from the os";
    expect(await cli(["clip", "--ttl", "30s", "--once"], () => run(written))).toBe(EXIT.ok);
    expect(ops()[0]?.input).toEqual({ text: "from the os", ttlSeconds: 30, once: true });
    expect(err.at(-1)).toContain("in memory for up to 30s, gone after the first paste");
  });

  it("refuses empty text, an oversized text and a bad TTL before any op", async () => {
    expect(await cli(["clip"], () => run(written), stdin(""))).toBe(EXIT.usage);
    expect(await cli(["clip"], () => run(written))).toBe(EXIT.usage);
    expect(err.at(-1)).toContain("clipboard of this computer is empty");
    expect(await cli(["clip"], () => run(written), stdin("é".repeat(MAX_CLIP_BYTES / 2 + 1)))).toBe(
      EXIT.usage,
    );
    expect(await cli(["clip", "--ttl", "1h"], () => run(written), stdin("x"))).toBe(EXIT.usage);
    expect(ops()).toEqual([]);
  });

  it("sends a machine's place card for --to, and a card id for --card", async () => {
    expect(await cli(["clip", "--to", "laptop", "--json"], () => run(written), stdin("x"))).toBe(EXIT.ok);
    expect(ops()[0]?.input).toMatchObject({ cardId: "p-laptop" });
    expect(JSON.parse(out[0]!)).toEqual(written);
    await server?.close();
    expect(await cli(["clip", "--card", "p-other"], () => run(written), stdin("x"))).toBe(EXIT.ok);
    expect(ops()[0]?.input).toMatchObject({ cardId: "p-other" });
    await server?.close();
    expect(await cli(["clip", "--to", "web"], () => run(written), stdin("x"))).toBe(EXIT.usage);
    expect(err.at(-1)).toContain("not a machine");
  });

  it("clears with --clear and reads no text", async () => {
    expect(
      await cli(["clip", "--clear", "--to", "p-box"], () => run({ ok: true, cleared: true }), stdin("x")),
    ).toBe(EXIT.ok);
    expect(ops().map((call) => [call.path, call.input])).toEqual([
      ["/op/clipboard.clear", { cardId: "p-box" }],
    ]);
    expect(err).toEqual(["kitshn: cleared the clipboard of box (p-box)."]);
    expect(await cli(["clip", "--clear", "--once"], () => run({}))).toBe(EXIT.usage);
  });

  it("prints the /ask link and exits 3 when the machine's clipboard needs approval", async () => {
    expect(await cli(["clip", "--to", "box"], () => ask("ask-1"), stdin("x"))).toBe(EXIT.asked);
    expect(err.at(-1)).toContain("/ask/ask-1");
  });

  it("fails on a refusal", async () => {
    expect(await cli(["clip"], () => refuse("No Wire."), stdin("x"))).toBe(EXIT.failed);
  });
});

describe("kitshn paste", () => {
  const full = {
    ok: true,
    empty: false,
    text: "line one\nline two",
    bytes: 17,
    createdAt: 1,
    expiresAt: 2,
    once: false,
    from: "ana",
  };

  it("writes the exact text with no newline, and nothing else on stdout", async () => {
    expect(await cli(["paste"], () => run(full))).toBe(EXIT.ok);
    expect(ops()[0]?.input).toEqual({});
    expect(Buffer.concat(bytes).toString("utf8")).toBe("line one\nline two");
    expect(out).toEqual([]);
  });

  it("clears after the read, reads a machine's clipboard, and copies to this computer", async () => {
    expect(await cli(["paste", "--from", "box", "--clear", "-c"], () => run(full))).toBe(EXIT.ok);
    expect(ops()[0]?.input).toEqual({ cardId: "p-box", clear: true });
    expect(local.writes).toEqual(["line one\nline two"]);
    expect(err.at(-1)).toContain("copied 17 bytes");
  });

  it("prints JSON with --json", async () => {
    expect(await cli(["paste", "--json"], () => run(full))).toBe(EXIT.ok);
    expect(JSON.parse(out[0]!)).toEqual(full);
    expect(bytes).toEqual([]);
  });

  it("exits 1 when the clipboard is empty or expired", async () => {
    expect(await cli(["paste"], () => run({ ok: true, empty: true }))).toBe(EXIT.failed);
    expect(err.at(-1)).toContain("empty");
    expect(bytes).toEqual([]);
  });

  it("prints the text before copying so a failing local clipboard tool never loses a --once clip", async () => {
    const failing: LocalClipboard = {
      read: async () => "",
      write: async () => {
        throw new Error("no clipboard tool");
      },
    };
    expect(await cli(["paste", "-c"], () => run(full), { localClipboard: failing })).toBe(EXIT.failed);
    expect(Buffer.concat(bytes).toString("utf8")).toBe("line one\nline two");
  });

  it("refuses the flags of the other command, and clip flags or bare -h on remote commands", async () => {
    expect(await cli(["paste", "--to", "box"], () => run(full))).toBe(EXIT.usage);
    expect(await cli(["clip", "--from", "box"], () => run(written), stdin("x"))).toBe(EXIT.usage);
    expect(await cli(["run", "box", "sh", "-c", "true"], () => run({}))).toBe(EXIT.usage);
    expect(await cli(["run", "box", "df", "-h"], () => run({}))).toBe(EXIT.usage);
    expect(ops()).toEqual([]);
  });
});

describe("ttlSecondsOf", () => {
  it("takes seconds and minutes from 5s to 15m", () => {
    expect([ttlSecondsOf("5s"), ttlSecondsOf("90s"), ttlSecondsOf("2m"), ttlSecondsOf("15m")]).toEqual([
      5, 90, 120, 900,
    ]);
    for (const bad of ["4s", "16m", "1h", "s", "1.5s", "0.09m", "-5s", " 5s", "0x10s", "2"])
      expect(() => ttlSecondsOf(bad), bad).toThrow(UsageError);
  });
});

describe("clipboardCommands", () => {
  it("picks the tools of each platform, Wayland first when it runs", () => {
    expect(clipboardCommands("darwin", {})).toEqual({ read: [["pbpaste"]], write: [["pbcopy"]] });
    const win = clipboardCommands("win32", {});
    expect(win.read[0]?.[0]).toBe("powershell");
    expect(win.read[0]?.at(-1)).toContain("Get-Clipboard -Raw");
    expect(win.write[0]?.at(-1)).toContain("Set-Clipboard");
    expect(clipboardCommands("linux", {}).read.map((command) => command[0])).toEqual(["xclip", "xsel"]);
    const wayland = clipboardCommands("linux", { WAYLAND_DISPLAY: "wayland-0" });
    expect(wayland.read[0]).toEqual(["wl-paste", "--no-newline"]);
    expect(wayland.write.map((command) => command[0])).toEqual(["wl-copy", "xclip", "xsel"]);
  });
});

describe("kitshn --help", () => {
  it("lists clip and paste", async () => {
    expect(
      await runCli(["--help"], {
        env: {},
        cwd: "/",
        out: (line) => out.push(line),
        err: () => {},
        write: () => {},
      }),
    ).toBe(EXIT.ok);
    expect(out.join("\n")).toContain("  clip ");
    expect(out.join("\n")).toContain("  paste ");
  });
});
