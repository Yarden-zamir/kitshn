import { SITE_FILE_MD5, uploadKey } from "@kitshn/core/active-site";
import { jobSpecHash } from "@kitshn/core/client";
import { snapshotDigest } from "@kitshn/edge/site-data";
import { createHash } from "node:crypto";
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

function machine(source: ReturnType<typeof cloud>) {
  const data = tempFolder();
  const grants = new GrantTable();
  const asked: string[] = [];
  /** What kitshn answers instead for a file. */
  const answers = new Map<string, () => Response | Promise<Response>>();
  const calls = {
    async moving(_cardId, _revision, uploadId) {
      asked.push(uploadId ?? "rows");
      const other = answers.get(uploadId ?? "rows");
      if (other) return other();
      if (uploadId === undefined) return Response.json(source.data.exportMove());
      const text = source.files.get(uploadId)!;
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
  for (const each of readdirSync(join(folder, "incoming")))
    utimesSync(join(folder, "incoming", each), new Date(Date.now() - ms), new Date(Date.now() - ms));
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
    expect(existsSync(join(box.folder, "incoming"))).toBe(false);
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
    try {
      box.answers.set("b", async () => {
        await waits;
        return new Response("second", {
          headers: { [SITE_FILE_MD5]: createHash("md5").update("second").digest("hex") },
        });
      });
      expect(await box.call("site.take", { revision })).toEqual({ left: 1 });
      expect(await box.call("site.take", { revision })).toEqual({ left: 1 });
      expect(box.asked).toEqual(["rows", "a", "b"]);
      // Another release has a copy of its own.
      expect(await box.call("site.take", { revision: other.revision })).toEqual({ left: 1 });
      expect(box.asked).toEqual(["rows", "a", "b", "rows", "a", "b"]);
      box.plugin.drain();
      send();
      await real(50);
      expect(await box.call("site.take", { revision })).toEqual({ left: 0 });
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
    utimesSync(join(box.folder, "incoming", second.revision), now, now);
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
