import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beamNameProblem } from "kitshn/beam";
import { describe, expect, it } from "vitest";
import { PluginHost, type SessionIo } from "../plugin.ts";
import { C, holdTimers, owner, tempFolder, until } from "../testkit.ts";
import { beamPlugin, nameFor, notifyCommand, sweepStaleParts } from "./beam.ts";

const text = (value: string) => new TextEncoder().encode(value);
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** A beam into a fresh inbox, with the notifications and the stdout that it made. */
function beam(inbox = join(tempFolder(), "inbox")) {
  const notes: Array<[string, string]> = [];
  const host = new PluginHost([
    beamPlugin({ inbox, notify: (title, body) => void notes.push([title, body]), log: () => {} }),
  ]);
  const route = host.session("beam.send");
  if (route.kind !== "builtIn") throw new Error("beam is built in");
  const send = async (input: Record<string, unknown>, chunks: readonly Uint8Array[]) => {
    const out: string[] = [];
    const io: SessionIo = {
      write: async (bytes) => void out.push(new TextDecoder().decode(bytes)),
      stdin: (async function* () {
        yield* chunks;
      })(),
      signal: new AbortController().signal,
    };
    const status = await route.open(
      { cardId: C("m1"), caller: owner, input: { cardId: "m1", ...input } },
      io,
    );
    return { status, result: JSON.parse(out.join("")) as Record<string, unknown> };
  };
  return { inbox, notes, send, files: () => readdirSync(inbox).sort() };
}

describe("beamNameProblem", () => {
  it("takes plain file names", () => {
    for (const name of ["photo.jpg", "report final (2).pdf", "日本語.txt", "a".repeat(240)])
      expect(beamNameProblem(name)).toBeNull();
  });

  it("refuses paths, dotfiles, invisible characters, bidi tricks and names that some machine cannot hold", () => {
    for (const name of [
      "",
      ".",
      "..",
      ".env",
      ".hidden",
      ".bashrc",
      " leading.txt",
      "../etc/passwd",
      "a/b",
      "..\\boot.ini",
      "nul\0byte",
      "line\nbreak",
      "evil\u202etxt.exe",
      "zero\u200bwidth.txt",
      "sep\u2028line.txt",
      "lone\ud800surrogate.txt",
      "a".repeat(241),
      "é".repeat(121),
      "what?.txt",
      "trailing.",
      "trailing ",
      "NUL.txt",
      "NUL .txt",
      "com0",
      "com1",
      "CONIN$",
    ])
      expect(beamNameProblem(name), JSON.stringify(name)).not.toBeNull();
  });
});

describe("beam.send", () => {
  it("writes the file into a 0700 inbox, answers one JSON line and notifies", async () => {
    const { inbox, notes, send, files } = beam();
    const bytes = text("hello");
    const { status, result } = await send({ filename: "hi.txt", size: 5, sha256: sha(bytes) }, [bytes]);
    expect(status).toEqual({ code: 0, signal: null });
    expect(result).toEqual({
      ok: true,
      path: join(inbox, "hi.txt"),
      filename: "hi.txt",
      bytes: 5,
      sha256: sha(bytes),
    });
    expect(readFileSync(join(inbox, "hi.txt"), "utf8")).toBe("hello");
    expect(files()).toEqual(["hi.txt"]);
    if (process.platform !== "win32") expect(statSync(inbox).mode & 0o777).toBe(0o700);
    expect(notes).toEqual([["kitshn: file received", `hi.txt (5 bytes) from ${owner.externalId}`]]);
  });

  it("takes an empty file and always notifies on the receiver side", async () => {
    const { notes, send, files } = beam();
    const { result } = await send({ filename: "empty", size: 0 }, []);
    expect(result["bytes"]).toBe(0);
    expect(files()).toEqual(["empty"]);
    expect(notes).toEqual([["kitshn: file received", `empty (0 bytes) from ${owner.externalId}`]]);
  });

  it("gives a taken name the next free -<n>, keeping the extension", async () => {
    const { inbox, send, files } = beam();
    mkdirSync(inbox, { recursive: true });
    writeFileSync(join(inbox, "a.txt"), "old");
    writeFileSync(join(inbox, "a-1.txt"), "old");
    const { result } = await send({ filename: "a.txt", size: 3 }, [text("new")]);
    expect(result["filename"]).toBe("a-2.txt");
    expect(files()).toEqual(["a-1.txt", "a-2.txt", "a.txt"]);
    expect(readFileSync(join(inbox, "a.txt"), "utf8")).toBe("old");
    expect(nameFor(".env", 1)).toBe(".env-1");
    expect(nameFor("x.tar.gz", 3)).toBe("x.tar-3.gz");
  });

  it("refuses a path as a file name before it writes anything", async () => {
    const { inbox, send } = beam();
    await expect(send({ filename: "../escape.txt", size: 1 }, [text("x")])).rejects.toThrow(
      "name a file, not a path",
    );
    expect(() => readdirSync(inbox)).toThrow();
  });

  it("refuses a size over the cap and a sha256 that is no lowercase hex", async () => {
    const { send } = beam();
    await expect(send({ filename: "a", size: 2 * 1024 ** 3 + 1 }, [])).rejects.toThrow();
    await expect(send({ filename: "a", size: 1, sha256: "A".repeat(64) }, [text("x")])).rejects.toThrow();
  });

  it("stops at the first byte past the size, and leaves no .part file", async () => {
    const { send, files } = beam();
    await expect(send({ filename: "a", size: 3 }, [text("ab"), text("cd")])).rejects.toThrow(
      "more than the 3 bytes",
    );
    expect(files()).toEqual([]);
  });

  it("fails a short file and a wrong SHA-256, and leaves no file", async () => {
    const { send, files } = beam();
    await expect(send({ filename: "a", size: 5 }, [text("abc")])).rejects.toThrow("sent 3 of the 5 bytes");
    await expect(send({ filename: "a", size: 3, sha256: sha(text("xyz")) }, [text("abc")])).rejects.toThrow(
      "SHA-256",
    );
    expect(files()).toEqual([]);
  });

  it("drops the .part file when the Session ends in the middle of the file", async () => {
    const { inbox, notes } = beam();
    const host = new PluginHost([beamPlugin({ inbox, notify: () => {}, log: () => {} })]);
    const route = host.session("beam.send");
    if (route.kind !== "builtIn") throw new Error("beam is built in");
    const io: SessionIo = {
      write: async () => {},
      stdin: (async function* () {
        yield text("part");
        throw new Error("the Session closed before the end of the input");
      })(),
      signal: new AbortController().signal,
    };
    await expect(
      route.open({ cardId: C("m1"), caller: owner, input: { filename: "a", size: 10 } }, io),
    ).rejects.toThrow("closed before the end");
    expect(readdirSync(inbox)).toEqual([]);
    expect(notes).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("refuses an inbox that is a symlink", async () => {
    const folder = tempFolder();
    mkdirSync(join(folder, "elsewhere"));
    symlinkSync(join(folder, "elsewhere"), join(folder, "inbox"));
    const { send } = beam(join(folder, "inbox"));
    await expect(send({ filename: "a", size: 1 }, [text("x")])).rejects.toThrow("is a symlink");
    expect(readdirSync(join(folder, "elsewhere"))).toEqual([]);
  });

  it("sweeps stale .part files on startup without touching real files or missing folders", async () => {
    const missing = join(tempFolder(), "does-not-exist");
    expect(await sweepStaleParts(missing)).toBe(0);
    expect(() => readdirSync(missing)).toThrow();

    const inbox = join(tempFolder(), "inbox");
    mkdirSync(inbox, { recursive: true });
    writeFileSync(join(inbox, ".kitshn-beam-old.part"), "stale");
    writeFileSync(join(inbox, "keep.txt"), "ok");
    expect(await sweepStaleParts(inbox)).toBe(1);
    expect(readdirSync(inbox)).toEqual(["keep.txt"]);
  });

  it("enforces concurrent beam limit and post-size close timeout", async () => {
    const closeWait = holdTimers(60);
    const inbox = join(tempFolder(), "inbox");
    const host = new PluginHost([
      beamPlugin({
        inbox,
        notify: () => {},
        log: () => {},
        maxConcurrent: 1,
        closeWaitMs: 60,
      }),
    ]);
    const route = host.session("beam.send");
    if (route.kind !== "builtIn") throw new Error("beam is built in");
    const stallIo: SessionIo = {
      write: async () => {},
      stdin: (async function* () {
        yield text("ab");
        await new Promise(() => {});
      })(),
      signal: new AbortController().signal,
    };
    const first = route.open(
      { cardId: C("m1"), caller: owner, input: { filename: "a.txt", size: 2 } },
      stallIo,
    );
    await until(() => closeWait.armed() === 1, "the wait for the end of the stream");
    // While first beam is active, a second concurrent beam is refused.
    await expect(
      route.open(
        { cardId: C("m1"), caller: owner, input: { filename: "b.txt", size: 1 } },
        {
          write: async () => {},
          stdin: (async function* () {
            yield text("x");
          })(),
          signal: new AbortController().signal,
        },
      ),
    ).rejects.toThrow("at most 1 files");
    // The first beam sent all 2 bytes without closing, so it times out and cleans up .part.
    closeWait.fire();
    await expect(first).rejects.toThrow("did not close the stream");
    expect(readdirSync(inbox)).toEqual([]);
  });

  it("finishes the startup stale-part sweep before writing a new beam", async () => {
    const inbox = join(tempFolder(), "inbox");
    mkdirSync(inbox, { recursive: true });
    writeFileSync(join(inbox, ".kitshn-beam-old.part"), "stale");
    const { send, files } = beam(inbox);
    const { result } = await send({ filename: "fresh.txt", size: 5 }, [text("hello")]);
    expect(result["filename"]).toBe("fresh.txt");
    expect(files()).toEqual(["fresh.txt"]);
    expect(readFileSync(join(inbox, "fresh.txt"), "utf8")).toBe("hello");
  });
});

describe("notifyCommand", () => {
  const hostile = `x" & do shell script "touch /tmp/pwned" & ".txt $(rm -rf ~) <b>`;

  it("passes the text to osascript as arguments, never as script", () => {
    const command = notifyCommand("darwin", "kitshn: file received", hostile)!;
    expect(command.argv.slice(-2)).toEqual(["kitshn: file received", hostile]);
    expect(command.argv.slice(0, -2).join("\n")).not.toContain("pwned");
  });

  it("passes the text to notify-send after --, with markup escaped", () => {
    const command = notifyCommand("linux", "t", hostile)!;
    expect(command.argv.slice(0, 3)).toEqual(["notify-send", "--app-name=kitshn", "--"]);
    expect(command.argv.at(-1)).toBe(
      hostile.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;"),
    );
  });

  it("passes the text to PowerShell in the environment, never in the script", () => {
    const command = notifyCommand("win32", "t", hostile)!;
    expect(command.env).toEqual({ KITSHN_NOTIFY_TITLE: "t", KITSHN_NOTIFY_BODY: hostile });
    expect(command.argv.join(" ")).not.toContain("pwned");
  });

  it("has no command on other platforms", () => {
    expect(notifyCommand("freebsd", "t", "b")).toBeNull();
  });
});
