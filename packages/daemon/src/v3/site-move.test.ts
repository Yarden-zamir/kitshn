import { SITE_FILE_MD5, uploadKey } from "@kitshn/core/active-site";
import { jobSpecHash } from "@kitshn/core/client";
import { snapshotDigest } from "@kitshn/edge/site-data";
import { mock } from "bun:test";
import { createHash } from "node:crypto";
import * as disk from "node:fs";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AccessTable, GrantTable, type PlacedGrants } from "./grants.ts";
import { PluginHost } from "./plugin.ts";
import { MachineSiteBackend, siteDataOf } from "./plugins/site-active.ts";
import { siteFolderOf, sitePlugin, siteSocketOf } from "./plugins/site.ts";
import type { SiteCalls } from "./site-calls.ts";
import { C, owner, tempFolder } from "./testkit.ts";

/** A live Site comes to this machine (#912): its files, its last rows, and what stays of a move that did not finish. */

const id = C("board");
const CONFIG = {
  kv: true,
  uploads: { enabled: true, read: "view" },
  collections: { notes: { rules: { read: "view", create: "view", update: "view", delete: "view" } } },
};
const DAY = 24 * 60 * 60 * 1000;
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const revisionOf = (n: number) => `2026122400000000${n}-${String(n).repeat(22)}`;

/** The Site at Cloudflare: the same data code on another disk. */
function cloud() {
  const { data } = new MachineSiteBackend(tempFolder(), id);
  const files = new Map<string, string>();
  return {
    data,
    files,
    note(text: string) {
      data.importSite({
        version: 1,
        rows: [
          ...data.exportSite()!.rows,
          {
            collection: "notes",
            id: text,
            data: { text, "2": 1, "1": "é\u2028" },
            version: 3,
            createdBy: "ana",
            createdAt: 5,
            updatedAt: 6,
          },
        ],
      });
    },
    file(name: string, text: string) {
      files.set(name, text);
      const upload = {
        id: name,
        filename: `${name} ü.txt`,
        contentType: "text/plain",
        sizeBytes: Buffer.byteLength(text),
      };
      data.recordUpload({
        ...upload,
        r2Key: uploadKey(id, name, upload.filename),
        createdBy: null,
        createdAt: 1,
      });
    },
    digest: () => snapshotDigest(data.exportMove()!),
  };
}

function machine(source: ReturnType<typeof cloud>, data = tempFolder()) {
  const grants = new GrantTable();
  const asked: string[] = [];
  /** What kitshn answers instead for a file. */
  const answers = new Map<string, () => Response | Promise<Response>>();
  const calls = {
    async moving(_cardId, _revision, file) {
      asked.push(file?.id ?? "rows");
      const other = answers.get(file?.id ?? "rows");
      if (other) return other();
      if (file === undefined) return Response.json(source.data.exportMove());
      // As kitshn: the present file of this ID has to be the one that the machine means.
      if (source.data.getUpload(file.id)?.r2Key !== file.r2Key) throw new Error("kitshn answered HTTP 404");
      const text = source.files.get(file.id)!;
      return new Response(text, {
        headers: { [SITE_FILE_MD5]: createHash("md5").update(text).digest("hex") },
      });
    },
  } as Partial<SiteCalls> as SiteCalls;
  const plugin = sitePlugin({ data, grants, access: new AccessTable(), calls });
  const host = new PluginHost([plugin]);
  const call = (op: string, input: object) =>
    host.call(op, { cardId: id, caller: owner, input }) as Promise<any>;
  /** kitshn says that the Site is here. */
  const place = (here = true) =>
    grants.replace(
      here
        ? [
            {
              cardId: id,
              public: true,
              rows: [],
              activeSite: {
                config: CONFIG,
                everyoneLevel: "view",
                paused: false,
                logins: { plain: false, passkey: false },
              },
            } as unknown as PlacedGrants,
          ]
        : [],
      String(here),
    );
  async function stage(revision: string) {
    const folder = tempFolder();
    writeFileSync(join(folder, "index.html"), revision);
    const tar = Bun.spawn(["tar", "-czf", "-", "-C", folder, "."], { stdout: "pipe" });
    const bytes = new Uint8Array(await new Response(tar.stdout).arrayBuffer());
    const release = {
      revision,
      artifactDigest: await jobSpecHash([{ path: "index.html", sha256: sha256(revision) }]),
      manifestDigest: sha256("manifest"),
    };
    const route = host.session("site.deploy_bundle");
    if (route.kind !== "builtIn") throw new Error("no built-in Session op");
    let said = "";
    const done = await route.open(
      { cardId: id, caller: owner, input: { hostnames: ["board.example.com"], release } },
      {
        write: async (bytes) => void (said += new TextDecoder().decode(bytes)),
        stdin: (async function* () {
          yield new TextEncoder().encode('{"env":{}}\n');
          yield bytes;
        })(),
        signal: new AbortController().signal,
      },
    );
    expect(done.code, said).toBe(0);
    return release;
  }
  /** The whole handover, as `release.activate` asks for it. */
  async function take(revision: string) {
    expect(await call("site.take", { revision })).toEqual({ left: 0 });
    const digest = source.digest();
    expect(await call("site.take", { revision, digest })).toEqual({ digest });
  }
  const page = async (path: string) => {
    const init = { headers: { host: "board.example.com" }, unix: siteSocketOf(data, id) } as RequestInit;
    const answer = await fetch(`http://site/${path}`, init);
    return { status: answer.status, text: await answer.text() };
  };
  const notes = async () =>
    JSON.parse((await page("_kitshn/data/notes")).text)
      .rows.map((row: { data: { text: string } }) => row.data.text)
      .sort();
  const folder = siteFolderOf(data, id);
  return { data, folder, grants, asked, answers, plugin, host, call, place, stage, take, page, notes };
}
/** As if nothing had touched what waits there for so long. */
const age = (folder: string, ms: number) => {
  const then = new Date(Date.now() - ms);
  for (const place of ["incoming", "moving"].map((name) => join(folder, name)))
    if (existsSync(place)) for (const each of readdirSync(place)) utimesSync(join(place, each), then, then);
};

describe("a live Site that comes to this machine", () => {
  it("serves its rows and files from the moment that kitshn says that it is here", async () => {
    const site = cloud();
    site.note("one");
    site.file("a", "first file");
    const box = machine(site);
    const release = await box.stage(revisionOf(1));
    expect(await box.call("site.take", { revision: release.revision })).toEqual({ left: 0 });
    // Between the files and the last rows: one more row and file, and one file less.
    site.note("two");
    site.file("b", "second");
    site.file("gone", "personal");
    await box.call("site.take", { revision: release.revision });
    site.data.sql.all("DELETE FROM uploads WHERE id='gone'");
    box.asked.length = 0;
    const digest = site.digest();
    expect(await box.call("site.take", { revision: release.revision, digest })).toEqual({ digest });
    expect(box.asked).toEqual(["rows"]);
    await box.call("site.activate_release", release);
    expect(existsSync(siteDataOf(box.folder))).toBe(false);

    box.place();
    expect(await box.notes()).toEqual(["one", "two"]);
    expect(await box.page("_kitshn/uploads/a")).toEqual({ status: 200, text: "first file" });
    expect(await box.page("_kitshn/uploads/b")).toEqual({ status: 200, text: "second" });
    expect(readdirSync(join(siteDataOf(box.folder), "uploads")).sort()).toEqual(["a", "b"]);
    box.plugin.drain();
    expect(readdirSync(box.folder).filter((name) => ["incoming", "moving"].includes(name))).toEqual([]);
    // A late or repeated switch changes nothing any more.
    new MachineSiteBackend(siteDataOf(box.folder), id).data.importSite({ version: 1, rows: [] });
    await box.call("site.activate_release", release);
    expect(await box.notes()).toEqual([]);
  });

  it("keeps its data when a second release and a rollback come before any visitor", async () => {
    const site = cloud();
    site.note("one");
    site.file("a", "first file");
    const box = machine(site);
    const first = await box.stage(revisionOf(1));
    await box.take(first.revision);
    await box.call("site.activate_release", first);
    const second = await box.stage(revisionOf(2));
    // kitshn did not say yet that the Site is here, so nobody knows whose data this is.
    const early = "Try again in a moment";
    await expect(box.call("site.activate_release", second)).rejects.toThrow(early);
    box.place();
    // At once, and not with the first visitor.
    expect(existsSync(join(siteDataOf(box.folder), "site.db"))).toBe(true);
    await box.call("site.activate_release", second);
    expect((await box.page("")).text).toBe(second.revision);
    expect(await box.notes()).toEqual(["one"]);
    await box.call("site.rollback", {});
    expect((await box.page("")).text).toBe(first.revision);
    expect(await box.notes()).toEqual(["one"]);
    expect((await box.page("_kitshn/uploads/a")).text).toBe("first file");
  });

  it("does not roll back to a failed move before its own data is in its place", async () => {
    const site = cloud();
    site.note("old");
    const box = machine(site);
    const failed = await box.stage(revisionOf(1));
    await box.take(failed.revision);
    await box.call("site.activate_release", failed);
    site.note("new");
    const moved = await box.stage(revisionOf(2));
    await box.take(moved.revision);
    await box.call("site.release_ready", moved);
    await box.call("site.activate_release", moved);
    await expect(box.call("site.rollback", { release: failed.revision })).rejects.toThrow("in a moment");
    box.place();
    await box.call("site.rollback", { release: failed.revision });
    expect(await box.notes()).toEqual(["new", "old"]);
  });

  it("refuses a file or rows that did not arrive whole, and gets only those again", async () => {
    const site = cloud();
    site.note("one");
    site.file("a", "first file");
    site.file("b", "second");
    const box = machine(site);
    const { revision } = await box.stage(revisionOf(1));
    const md5 = createHash("md5").update("second").digest("hex");
    for (const [why, answer] of Object.entries({
      "another file": () => new Response("secand", { headers: { [SITE_FILE_MD5]: md5 } }),
      "half a file": () => new Response("sec", { headers: { [SITE_FILE_MD5]: md5 } }),
      "no checksum": () => new Response("second"),
      "kitshn is away": () => Promise.reject(new Error("no connection")),
    })) {
      box.answers.set("b", answer);
      await expect(box.call("site.take", { revision }), why).rejects.toThrow();
    }
    box.answers.clear();
    box.asked.length = 0;
    expect(await box.call("site.take", { revision })).toEqual({ left: 0 });
    expect(box.asked).toEqual(["rows", "b"]);

    await expect(box.call("site.take", { revision, digest: "0".repeat(64) })).rejects.toThrow("not the same");
    expect(existsSync(join(box.folder, "incoming", revision, "site.db"))).toBe(false);
    const digest = site.digest();
    site.note("later");
    await expect(box.call("site.take", { revision, digest })).rejects.toThrow("not the same");
    await box.take(revision);
  });

  it("answers after a while how many files are left, and goes on", async () => {
    const site = cloud();
    site.file("a", "first file");
    site.file("b", "second");
    const box = machine(site);
    const { revision } = await box.stage(revisionOf(1));
    const other = await box.stage(revisionOf(2));
    let send!: () => void;
    const waits = new Promise<void>((resolve) => (send = resolve));
    const real = Bun.sleep;
    Bun.sleep = (() => real(200)) as typeof Bun.sleep;
    /** Asks until the answer names this many files. A busy computer can need more than one wait for a file. */
    const takes = async (revision: string, left: number) => {
      const end = performance.now() + 10_000;
      let answer = await box.call("site.take", { revision });
      while ((answer as { left: number }).left !== left && performance.now() < end)
        answer = await box.call("site.take", { revision });
      expect(answer).toEqual({ left });
    };
    try {
      box.answers.set("b", async () => {
        await waits;
        return new Response("second", {
          headers: { [SITE_FILE_MD5]: createHash("md5").update("second").digest("hex") },
        });
      });
      await takes(revision, 1);
      await takes(revision, 1);
      expect(box.asked).toEqual(["rows", "a", "b"]);
      // Another release has a copy of its own.
      await takes(other.revision, 1);
      expect(box.asked).toEqual(["rows", "a", "b", "rows", "a", "b"]);
      box.plugin.drain();
      send();
      await takes(revision, 0);
    } finally {
      Bun.sleep = real;
    }
  });
});

describe("a move that did not finish", () => {
  it("leaves nothing here after a day, also when the machine was off then", async () => {
    const site = cloud();
    site.note("private");
    const box = machine(site);
    const release = await box.stage(revisionOf(1));
    await box.take(release.revision);
    await box.call("site.activate_release", release);
    box.plugin.drain();
    age(box.folder, DAY - 60_000);
    box.plugin.drain();
    expect(existsSync(box.folder)).toBe(true);
    age(box.folder, DAY + 60_000);
    // Without a word from kitshn nobody knows whether the Site came here.
    box.grants.authority = () => false;
    box.plugin.drain();
    await Bun.sleep(20);
    expect(existsSync(box.folder)).toBe(true);
    // A daemon that starts a day later.
    const later = sitePlugin({ data: box.data, grants: new GrantTable(), access: new AccessTable() });
    later.drain();
    await Bun.sleep(20);
    expect(existsSync(box.folder)).toBe(false);
  });

  it("does not take anything from a Site that is here", async () => {
    const site = cloud();
    site.note("mine");
    const box = machine(site);
    const release = await box.stage(revisionOf(1));
    await box.take(release.revision);
    await box.call("site.activate_release", release);
    age(box.folder, 2 * DAY);
    box.place();
    box.plugin.drain();
    expect(await box.notes()).toEqual(["mine"]);
    // Deleted on the map: Undo can bring it back, so its data stays.
    box.place(false);
    box.plugin.drain();
    expect(existsSync(join(siteDataOf(box.folder), "site.db"))).toBe(true);
  });

  it("neither loses nor mixes files with the next move", async () => {
    const site = cloud();
    site.note("one");
    site.file("a", "first file");
    const box = machine(site);
    const first = await box.stage(revisionOf(1));
    await box.take(first.revision);
    await box.call("site.activate_release", first);
    // The Site goes on at Cloudflare: another row, and the file is another one now.
    site.note("two");
    site.data.sql.all("DELETE FROM uploads");
    site.file("a", "another file");
    const second = await box.stage(revisionOf(2));
    await box.call("site.take", { revision: second.revision });
    age(box.folder, DAY + 60_000);
    const now = new Date();
    utimesSync(join(box.folder, "moving", second.revision), now, now);
    box.plugin.drain();
    await box.take(second.revision);
    await box.call("site.activate_release", second);
    box.place();
    box.plugin.drain();
    expect(await box.notes()).toEqual(["one", "two"]);
    expect((await box.page("_kitshn/uploads/a")).text).toBe("another file");
    expect(existsSync(join(box.folder, "incoming"))).toBe(false);
  });
});

it("keeps the new bytes of a file that was replaced at Cloudflare under the same ID and name", async () => {
  const site = cloud();
  site.file("a", "first");
  const box = machine(site);
  const release = await box.stage(revisionOf(1));
  const { revision } = release;
  await box.call("site.take", { revision });
  site.data.sql.all("DELETE FROM uploads");
  site.file("a", "other");
  site.data.sql.all("UPDATE uploads SET created_at=2, r2_key=?", uploadKey(id, "other-object", "a ü.txt"));
  await box.take(revision);
  await box.call("site.activate_release", release);
  box.place();
  expect(await box.page("_kitshn/uploads/a")).toEqual({ status: 200, text: "other" });
});

it("keeps the data of the newest try when an older one ends after it", async () => {
  const site = cloud();
  site.note("one");
  const box = machine(site);
  const release = await box.stage(revisionOf(1));
  const { revision } = release;
  await box.call("site.take", { revision });
  const old = Response.json(site.data.exportSite());
  let send!: () => void;
  const wait = new Promise<void>((resolve) => {
    send = resolve;
  });
  let fetched!: () => void;
  const pending = new Promise<void>((resolve) => {
    fetched = resolve;
  });
  box.answers.set("rows", async () => {
    fetched();
    await wait;
    return old;
  });
  const late = box.call("site.take", { revision, digest: site.digest() });
  await pending;
  box.answers.clear();
  // Kernel gave the Site back after losing the call. Another visitor writes, then we retry.
  site.note("two");
  await box.take(revision);
  await box.call("site.activate_release", release);
  send();
  await late.catch(() => {});
  box.place();
  expect(await box.notes()).toEqual(["one", "two"]);
});

it("takes nothing over a second time after a crash in the clean-up and a rollback", async () => {
  const site = cloud();
  site.note("old");
  const box = machine(site);
  const failed = await box.stage(revisionOf(1));
  await box.take(failed.revision);
  await box.call("site.activate_release", failed);
  site.note("new");
  const moved = await box.stage(revisionOf(2));
  await box.take(moved.revision);
  await box.call("site.activate_release", moved);
  // Crash at dataOf between renameSync(came, folder) and rmSync(incoming).
  renameSync(join(box.folder, "incoming", moved.revision), siteDataOf(box.folder));
  box.place();
  await box.call("site.rollback", { release: failed.revision });
  expect(await box.notes()).toEqual(["new", "old"]);
});

it("keeps a file that came after an older try began, and leaves no work behind", async () => {
  const site = cloud();
  site.note("one");
  site.file("a", "first file");
  const box = machine(site);
  const release = await box.stage(revisionOf(1));
  const { revision } = release;
  let send!: () => void;
  const waits = new Promise<void>((resolve) => (send = resolve));
  const old = Response.json(site.data.exportMove());
  box.answers.set("rows", async () => (await waits, old));
  const late = box.call("site.take", { revision, digest: site.digest() });
  await Bun.sleep(5);
  box.answers.clear();
  site.file("b", "second");
  await box.take(revision);
  send();
  await expect(late).rejects.toThrow("A newer try");
  expect(readdirSync(join(box.folder, "incoming", revision)).sort()).toEqual(["site.db", "uploads"]);
  await box.call("site.activate_release", release);
  box.place();
  for (const [name, text] of site.files) expect((await box.page(`_kitshn/uploads/${name}`)).text).toBe(text);
  // A try that ends when the Site is here already changes nothing.
  await expect(box.call("site.take", { revision, digest: site.digest() })).rejects.toThrow("A newer try");
  box.plugin.drain();
  expect(existsSync(join(box.folder, "incoming"))).toBe(false);
  expect(await box.notes()).toEqual(["one"]);
});

it("goes on after a crash before the data is in its place", async () => {
  const site = cloud();
  site.note("one");
  const box = machine(site);
  const release = await box.stage(revisionOf(1));
  await box.take(release.revision);
  await box.call("site.activate_release", release);
  // Half of the folder is still there, and the data still waits.
  mkdirSync(siteDataOf(box.folder));
  writeFileSync(join(siteDataOf(box.folder), "half"), "");
  box.place();
  expect(existsSync(join(siteDataOf(box.folder), "half"))).toBe(false);
  expect(await box.notes()).toEqual(["one"]);
});

it.skipIf(process.getuid?.() === 0)(
  "has no other try left from the moment that it takes the data over",
  async () => {
    const site = cloud();
    site.note("old");
    const box = machine(site);
    const failed = await box.stage(revisionOf(1));
    await box.take(failed.revision);
    await box.call("site.activate_release", failed);
    site.note("new");
    const moved = await box.stage(revisionOf(2));
    await box.take(moved.revision);
    await box.call("site.activate_release", moved);
    // The first step after the clean-up fails here, as in a crash.
    const locked = join(siteDataOf(box.folder), "locked");
    mkdirSync(join(locked, "in"), { recursive: true });
    chmodSync(locked, 0o500);
    box.place();
    expect(readdirSync(join(box.folder, "incoming"))).toEqual([moved.revision]);
    await expect(box.call("site.rollback", { release: failed.revision })).rejects.toThrow();
    expect(() => box.plugin.drain()).not.toThrow();
    chmodSync(locked, 0o700);
    await box.call("site.rollback", { release: failed.revision });
    expect(await box.notes()).toEqual(["new", "old"]);
  },
);

it("takes nothing of a failed try into the live data and its backups", async () => {
  const site = cloud();
  site.note("old");
  const box = machine(site);
  const release = await box.stage(revisionOf(1));
  const { revision } = release;
  await box.call("site.take", { revision });
  // Crash in takeAll after VACUUM INTO and before the rename and finally.
  const leftover = join(box.folder, "incoming", revision, "try-" + crypto.randomUUID());
  const old = new MachineSiteBackend(leftover, id);
  old.data.importSite({ version: 1, rows: site.data.exportSite()!.rows });
  old.saveTo(join(leftover, "whole.db"));
  old.close();
  site.data.importSite({ version: 1, rows: [] });
  site.note("new");
  await box.take(revision);
  await box.call("site.activate_release", release);
  box.place();
  expect(await box.notes()).toEqual(["new"]);
  expect(readdirSync(siteDataOf(box.folder)).filter((path) => path.startsWith("try-"))).toEqual([]);
});

it("does not bring a deleted file back with a late download", async () => {
  const site = cloud();
  const box = machine(site);
  const release = await box.stage(revisionOf(1));
  const { revision } = release;
  site.file("gone", "old");
  let send!: () => void;
  const wait = new Promise<void>((resolve) => {
    send = resolve;
  });
  let fetched!: () => void;
  const pending = new Promise<void>((resolve) => {
    fetched = resolve;
  });
  box.answers.set("gone", async () => {
    fetched();
    await wait;
    return new Response("old", {
      headers: { [SITE_FILE_MD5]: createHash("md5").update("old").digest("hex") },
    });
  });
  const late = box.call("site.take", { revision, digest: site.digest() });
  await pending;
  site.data.sql.all("DELETE FROM uploads");
  await box.take(revision);
  await box.call("site.activate_release", release);
  send();
  await expect(late).rejects.toThrow("A newer try");
  box.place();
  expect(existsSync(join(siteDataOf(box.folder), "uploads", "gone"))).toBe(false);
});

it("has no part of an older try when the Site comes here during its download", async () => {
  const site = cloud();
  const box = machine(site);
  const release = await box.stage(revisionOf(1));
  const { revision } = release;
  site.file("gone", "old");
  let close!: () => void;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("old"));
      close = () => controller.close();
    },
  });
  box.answers.set(
    "gone",
    () => new Response(body, { headers: { [SITE_FILE_MD5]: createHash("md5").update("old").digest("hex") } }),
  );
  const late = box.call("site.take", { revision, digest: site.digest() }).catch(() => {});
  const waiting = join(box.folder, "moving", revision);
  const attempt = readdirSync(waiting).find((s) => s.startsWith("try-"))!;
  const part = join(waiting, attempt, "part");
  for (let i = 0; i < 100 && Bun.file(part).size !== 3; i++) await Bun.sleep(2);
  expect(Bun.file(part).size).toBe(3);
  site.data.sql.all("DELETE FROM uploads");
  await box.take(revision);
  await box.call("site.activate_release", release);
  box.place();
  close();
  await late;
  expect(existsSync(join(siteDataOf(box.folder), attempt, "part"))).toBe(false);
});

it.skipIf(process.getuid?.() === 0)("names no release while its data cannot come to its place", async () => {
  const site = cloud();
  site.note("one");
  const box = machine(site);
  const release = await box.stage(revisionOf(1));
  await box.take(release.revision);
  await box.call("site.activate_release", release);
  const incoming = join(box.folder, "incoming");
  chmodSync(incoming, 0o500);
  try {
    box.place();
    expect(existsSync(join(incoming, release.revision, "site.db"))).toBe(true);
    expect(existsSync(join(siteDataOf(box.folder), "site.db"))).toBe(false);
    await expect(box.call("site.releases", {})).rejects.toThrow("not in its place yet");
    expect(await box.page("_kitshn/data/notes")).toMatchObject({ status: 503 });
    const status = await box.call("site.releases", {}).catch(() => null);
    expect(status).not.toMatchObject({
      current: release.revision,
      configDigest: await jobSpecHash(CONFIG),
    });
  } finally {
    chmodSync(incoming, 0o700);
    box.plugin.drain();
    expect(await box.notes()).toEqual(["one"]);
  }
});

it("takes the data of now after a disk was full", async () => {
  const site = cloud();
  site.note("one");
  const box = machine(site);
  const release = await box.stage(revisionOf(1));
  const { revision } = release;
  await box.take(revision);
  await box.call("site.activate_release", release);
  site.note("two");
  const save = MachineSiteBackend.prototype.saveTo;
  try {
    MachineSiteBackend.prototype.saveTo = function (path) {
      writeFileSync(path, "partial");
      throw Object.assign(new Error("full disk"), { code: "ENOSPC" });
    };
    await expect(box.call("site.take", { revision, digest: site.digest() })).rejects.toThrow("full disk");
  } finally {
    MachineSiteBackend.prototype.saveTo = save;
  }
  site.note("three");
  await box.take(revision);
  await box.call("site.activate_release", release);
  box.place();
  expect(await box.notes()).toEqual(["one", "three", "two"]);
});

it("takes no other file that has the same ID by then", async () => {
  const site = cloud();
  site.file("a", "first");
  const box = machine(site);
  const release = await box.stage(revisionOf(1));
  const { revision } = release;
  const a = site.data.getUpload("a")!;
  const before = Response.json(site.data.exportMove());
  // The listing names A. While the daemon transfers earlier files the owner goes back
  // to before A, then upload_add reuses the public ID with a different immutable object B.
  box.answers.set("rows", () => {
    site.data.sql.all("DELETE FROM uploads");
    site.data.recordUpload({ ...a, r2Key: uploadKey(id, "b-object", a.filename) });
    site.files.set("a", "other");
    return before;
  });
  // As in serveMove, the file response looks up the current upload by ID and returns its MD5.
  await box.call("site.take", { revision }).catch(() => {});
  expect(box.asked).toContain("a");
  box.answers.clear();
  // Undo the change of time and rerun the same move. Neither R2 object changed.
  site.data.sql.all("DELETE FROM uploads");
  site.data.recordUpload(a);
  site.files.set("a", "first");
  await box.take(revision);
  await box.call("site.activate_release", release);
  box.place();
  expect(await box.page("_kitshn/uploads/a")).toEqual({ status: 200, text: "first" });
});

/** Lets one operation on the disk fail, or all from one on, as when the daemon stops there. */
const fault = { at: Infinity, stops: false, count: 0, name: "" };
const CHANGES = [
  "mkdirSync",
  "renameSync",
  "rmSync",
  "linkSync",
  "symlinkSync",
  "openSync",
  "fsyncSync",
  "writeFileSync",
  "readdirSync",
] as const;
const real = { ...disk };
void mock.module("node:fs", () => ({
  ...real,
  ...Object.fromEntries(
    CHANGES.map((name) => [
      name,
      (...args: unknown[]) => {
        const now = fault.count++;
        if (now === fault.at || (fault.stops && now > fault.at)) {
          if (now === fault.at) fault.name = `${name} ${String(args[0]).split("/sites/").at(-1)}`;
          throw Object.assign(new Error(`EIO: ${name}`), { code: "EIO" });
        }
        return (real[name] as (...args: unknown[]) => unknown)(...args);
      },
    ]),
  ),
}));

it.each([false, true])(
  "ends with exactly the data of the Site, whatever fails on the disk (daemon stops: %s)",
  async (stops) => {
    let covered = 0;
    for (let at = 0; ; at++) {
      const site = cloud();
      site.note("one");
      site.file("a", "first file");
      site.file("b", "second");
      let box = machine(site);
      const release = await box.stage(revisionOf(1));
      const { revision } = release;
      const off = () => Object.assign(fault, { at: Infinity, stops: false });
      /** A daemon that stopped starts again on the same disk. */
      const again = () => {
        off();
        if (stops) box = machine(site, box.data);
      };
      Object.assign(fault, { at, stops, count: 0, name: "" });
      let switched = false;
      for (let tries = 0; tries < 3 && !switched; tries++)
        try {
          await box.call("site.take", { revision });
          const digest = site.digest();
          expect(await box.call("site.take", { revision, digest })).toEqual({ digest });
          await box.call("site.activate_release", release);
          switched = true;
        } catch {
          // kitshn gives the Site back, and somebody goes on with it there.
          const why = fault.name;
          again();
          fault.name = why;
          site.note(`after try ${tries}`);
          site.data.sql.all("DELETE FROM uploads WHERE id='a'");
        }
      expect(switched, fault.name).toBe(true);
      const wanted = site.data
        .exportSite()!
        .rows.map(({ id }) => id)
        .sort();
      /** What a visitor reads is all of it, or an error that says to try again. */
      const reads = async () => {
        const { status, text } = await box.page("_kitshn/data/notes").catch(() => ({ status: 0, text: "" }));
        if (status === 200)
          expect(
            JSON.parse(text)
              .rows.map((row: { id: string }) => row.id)
              .sort(),
            fault.name,
          ).toEqual(wanted);
        else expect([0, 503], fault.name).toContain(status);
        return status === 200;
      };
      const step = (run: () => void) => {
        try {
          run();
        } catch {
          // The daemon stopped here.
        }
      };
      step(() => box.place());
      await reads();
      step(() => box.plugin.drain());
      await reads();
      const reached = fault.count > at;
      if (stops && reached) {
        again();
        box.place();
      }
      off();
      box.plugin.drain();
      expect(await reads(), fault.name).toBe(true);
      expect(await box.call("site.releases", {})).toMatchObject({ current: revision });
      const live = siteDataOf(box.folder);
      expect(
        readdirSync(live).filter((name) => !/^site\.db(-wal|-shm)?$/.test(name)),
        fault.name,
      ).toEqual(["uploads"]);
      expect(readdirSync(join(live, "uploads")).sort(), fault.name).toEqual(
        site.data
          .exportSite()!
          .uploads.map(({ id }) => id)
          .sort(),
      );
      box.plugin.drain();
      expect(
        readdirSync(box.folder).filter((name) => ["incoming", "moving"].includes(name)),
        fault.name,
      ).toEqual([]);
      if (!reached) break;
      covered++;
    }
    expect(covered).toBeGreaterThan(40);
  },
  60_000,
);
