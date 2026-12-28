import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { UPDATE_STABLE_MS, type UpdateMarker, writeMarker } from "../update.ts";
import {
  type UpdateIo,
  type UpdateTarget,
  type WatchIo,
  UpdateWatch,
  nodeUpdateIo,
  selfUpdater,
} from "./update.ts";

const FROM = "aaaaaaaaaaaa";
const TO = "bbbbbbbbbbbb";
const ASSET = "kitshn-linux-x64.gz";
const NEW_BINARY = new TextEncoder().encode("new daemon");

/** A folder of files by path, with renames that can fail, and the calls of the update job. */
function machine(
  options: {
    binary?: string;
    asset?: string;
    failRename?: string;
    /** SHA256SUMS of the release. null: the daemon must not ask for it. */
    sums?: string | null;
    startCheck?: string;
  } = {},
) {
  const asset = options.asset ?? ASSET;
  const files = new Map<string, string>([[options.binary ?? "/k/kitshn", "old daemon"]]);
  const markers: Array<UpdateMarker | null> = [];
  let restarts = 0;
  const packed = gzipSync(NEW_BINARY);
  const digest = createHash("sha256").update(packed).digest("hex");
  const sums = options.sums === undefined ? `${digest}  ${asset}\n` : options.sums;
  const io: UpdateIo = {
    download: async (version, names) => {
      expect(version).toBe(TO);
      expect(names).toEqual(sums === null ? [asset] : ["SHA256SUMS", asset]);
      return { ok: true, files: sums === null ? [packed] : [new TextEncoder().encode(sums), packed] };
    },
    writeBinary: (path, bytes) => void files.set(path, new TextDecoder().decode(bytes)),
    files: {
      rename(from, to) {
        if (from === options.failRename) throw new Error(`EBUSY ${from}`);
        const content = files.get(from);
        if (content === undefined) throw new Error(`ENOENT ${from}`);
        files.delete(from);
        files.set(to, content);
      },
      copy(from, to) {
        const content = files.get(from);
        if (content === undefined) throw new Error(`ENOENT ${from}`);
        files.set(to, content);
      },
      remove: (path) => void files.delete(path),
      version: () => ({ ok: true, version: options.startCheck ?? TO }),
      writeMarker: (marker) => void markers.push(marker),
      removeMarker: () => void markers.push(null),
    },
    restart: () => void restarts++,
    log: () => {},
  };
  return { files, markers, io, digest, restarts: () => restarts };
}

const linux: UpdateTarget = { binary: "/k/kitshn", version: FROM, os: "linux", arch: "x64" };
const idle = () => false;

describe("the update job of daemon v3 (K-612, K-617, K-629)", () => {
  it("swaps in a binary whose checksum matches, keeps the previous one, and restarts", async () => {
    const m = machine();
    const outcome = await selfUpdater(m.io, linux, idle)(TO);
    expect(outcome.ok).toBe(true);
    expect(m.files.get("/k/kitshn")).toBe("new daemon");
    expect(m.files.get("/k/kitshn.old")).toBe("old daemon");
    expect(m.files.has("/k/kitshn.new")).toBe(false);
    expect(m.markers).toMatchObject([{ from: FROM, to: TO, previous: "/k/kitshn.old", state: "pending" }]);
    expect(m.restarts()).toBe(1);
  });

  it("refuses a binary whose checksum does not match and leaves the running one in place", async () => {
    const m = machine({ sums: `${"0".repeat(64)}  ${ASSET}\n` });
    const outcome = await selfUpdater(m.io, linux, idle)(TO);
    expect(outcome).toEqual({ ok: false, output: `${ASSET} of edge-${TO} does not match its SHA256SUMS.` });
    expect([...m.files]).toEqual([["/k/kitshn", "old daemon"]]);
    expect(m.markers).toEqual([]);
    expect(m.restarts()).toBe(0);
  });

  it("installs only the file that kitshn names, whatever the release says of itself", async () => {
    const m = machine({ sums: null });
    const update = selfUpdater(m.io, linux, idle);
    // The release agrees with itself here, so its own checksum would let it in.
    const other = "0".repeat(64);
    expect(await update(TO, undefined, { [ASSET]: other })).toEqual({
      ok: false,
      output: `${ASSET} of edge-${TO} at GitHub is not the file that kitshn names (SHA-256 ${other}), so nothing was installed. This machine goes on with edge-${FROM}. Look who changed that release, then release kitshn again.`,
    });
    expect(await update(TO, undefined, { "kitshn-darwin-arm64.gz": m.digest })).toEqual({
      ok: false,
      output: `kitshn names no checksum of ${ASSET} of edge-${TO}, so nothing was installed.`,
    });
    expect([...m.files]).toEqual([["/k/kitshn", "old daemon"]]);
    expect(m.restarts()).toBe(0);
    expect((await update(TO, undefined, { [ASSET]: m.digest })).ok).toBe(true);
    expect(m.files.get("/k/kitshn")).toBe("new daemon");
  });

  it("keeps the running binary and drops the marker when the rename fails, so a later update can run", async () => {
    const m = machine({ failRename: "/k/kitshn.new" });
    const update = selfUpdater(m.io, linux, idle);
    const outcome = await update(TO);
    expect(outcome.ok).toBe(false);
    expect(outcome.output).toContain("EBUSY");
    expect(m.files.get("/k/kitshn")).toBe("old daemon");
    expect(m.markers.at(-1)).toBeNull();
    expect(m.restarts()).toBe(0);
    expect((await update(TO)).output).not.toContain("Another update");
  });

  it("stages the swap on Windows: the running .exe moves aside under its own name", async () => {
    const m = machine({ binary: "C:/k/kitshn.exe", asset: "kitshn-windows-x64.exe.gz" });
    const windows: UpdateTarget = { binary: "C:/k/kitshn.exe", version: FROM, os: "win32", arch: "x64" };
    expect((await selfUpdater(m.io, windows, idle)(TO)).ok).toBe(true);
    expect(m.files.get("C:/k/kitshn.exe")).toBe("new daemon");
    const previous = [...m.files.keys()].find((path) => path.includes(".old-"));
    expect(previous && m.files.get(previous)).toBe("old daemon");
  });

  it("refuses a binary that fails its start check", async () => {
    const m = machine({ startCheck: "cccccccccccc" });
    const outcome = await selfUpdater(m.io, linux, idle)(TO);
    expect(outcome.output).toContain("start check");
    expect([...m.files]).toEqual([["/k/kitshn", "old daemon"]]);
  });

  it("refuses what it must not install", async () => {
    const m = machine();
    expect((await selfUpdater(m.io, linux, idle)("main")).ok).toBe(false);
    expect((await selfUpdater(m.io, { ...linux, version: "dev" }, idle)(TO)).ok).toBe(false);
    expect(await selfUpdater(m.io, linux, idle)(FROM)).toEqual({ ok: true, output: `Already at ${FROM}.` });
    expect((await selfUpdater(m.io, linux, () => true)(TO)).output).toContain("waits for its confirmation");
    expect(m.restarts()).toBe(0);
  });

  it("refuses a second update while the first one restarts the daemon", async () => {
    const m = machine();
    const update = selfUpdater(m.io, linux, idle);
    expect((await update(TO)).ok).toBe(true);
    expect((await update("cccccccccccc")).output).toBe("Another update of this daemon runs now.");
  });
});

describe("the watch of a new daemon (K-629)", () => {
  const NOW = 1_000_000;
  const pending: UpdateMarker = {
    jobId: 0,
    from: FROM,
    to: TO,
    previous: "/k/kitshn.old",
    deadline: NOW + 5 * 60_000,
    starts: 1,
    state: "pending",
  };

  function watchOf(marker: UpdateMarker | null) {
    const calls: Array<string> = [];
    const io: WatchIo = {
      read: () => marker,
      write: (next) => void calls.push(`write ${next.state} ${next.starts}`),
      remove: () => void calls.push("remove"),
      restorePrevious: async () => void calls.push("restore"),
      restart: () => void calls.push("restart"),
      log: () => {},
    };
    const watch = new UpdateWatch(io, TO, () => Date.now());
    watch.start();
    return { watch, calls };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => vi.useRealTimers());

  it("confirms the update once the accepted connection stays up", () => {
    const { watch, calls } = watchOf(pending);
    expect(watch.pending).toBe(true);
    watch.accepted();
    vi.advanceTimersByTime(UPDATE_STABLE_MS);
    expect(calls).toEqual(["remove"]);
    expect(watch.pending).toBe(false);
  });

  it("rolls back when kitshn never accepts the new daemon before the deadline", async () => {
    const { calls } = watchOf(pending);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(calls).toEqual(["restore", "write rolled-back 1", "restart"]);
  });

  it("counts a dropped connection as a failed start, and rolls back after the last one", async () => {
    const { watch, calls } = watchOf(pending);
    watch.accepted();
    watch.dropped();
    watch.accepted();
    watch.dropped();
    await vi.runAllTimersAsync();
    expect(calls).toEqual(["write pending 2", "restore", "write rolled-back 2", "restart"]);
  });

  it("drops the marker of a rollback that brought this daemon back", () => {
    const { watch, calls } = watchOf({ ...pending, state: "rolled-back", reason: "it crashed" });
    expect(calls).toEqual(["remove"]);
    expect(watch.pending).toBe(false);
  });

  it.skipIf(process.platform === "win32")("starts also when that marker cannot be deleted", () => {
    const data = mkdtempSync(join(tmpdir(), "kitshn-update-"));
    onTestFinished(() => {
      chmodSync(data, 0o700);
      rmSync(data, { recursive: true, force: true });
    });
    writeMarker(data, { ...pending, state: "rolled-back", reason: "it crashed" });
    chmodSync(data, 0o500);
    const lines: Array<string> = [];
    new UpdateWatch(nodeUpdateIo(data, "linux", (text) => lines.push(text)).watch, FROM).start();
    expect(lines.at(-1)).toContain("update.json stays");
  });
});

describe("Session admission during routine updates", () => {
  it("touches nothing while a Session that arrived during the download is open, and reopens admission on a failed swap", async () => {
    const m = machine({ failRename: "/k/kitshn.new" });
    let active = 0;
    let reserved = false;
    const written: boolean[] = [];
    const sessions = {
      reserveUpdate: () => (reserved = active === 0),
      releaseUpdate: () => {
        reserved = false;
      },
      installed: () => {
        throw new Error("The swap failed, so a restart still needs the waiting update.");
      },
    };
    const update = selfUpdater(
      {
        ...m.io,
        writeBinary: (...args) => {
          written.push(reserved);
          m.io.writeBinary(...args);
        },
      },
      linux,
      idle,
    );
    active = 1;
    expect((await update(TO, sessions)).ok).toBe(false);
    expect(written).toEqual([]);
    expect(m.markers).toEqual([]);
    active = 0;
    expect(await update(TO, sessions)).toMatchObject({ ok: false, output: expect.stringContaining("EBUSY") });
    expect(written).toEqual([true]);
    expect(reserved).toBe(false);
    expect(m.markers.at(-1)).toBeNull();
    expect(m.restarts()).toBe(0);
  });
});
