import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { NO_COPIES_HEADER } from "@kitshn/core/client";
import { copiesRoot, copyKeeper } from "./copies.ts";
import { copiesIn, copyFolder, keepCopy, missingCopies } from "./copy-files.ts";
import { tempFolder } from "./testkit.ts";

const ONE = "11111111-1111-4111-8111-111111111111";
const TWO = "22222222-2222-4222-8222-222222222222";
const posix = process.platform !== "win32";

const text = (value: string) => new TextEncoder().encode(value);
/** The copy of a day of December. */
const nameOf = (day: number, reason = "daily") =>
  `2026-12-${String(day).padStart(2, "0")}T03-00-00-000Z-${reason}.json`;
const offer = (name: string, body: Uint8Array = text(`the copy ${name}`)) => ({
  name,
  bytes: body.byteLength,
  sha256: createHash("sha256").update(body).digest("hex"),
  body,
});
async function* chunks(...parts: readonly (Uint8Array | Error)[]) {
  for (const part of parts) {
    if (part instanceof Error) throw part;
    yield part;
  }
}
const put = (folder: string, copy: ReturnType<typeof offer>) => keepCopy(folder, copy, chunks(copy.body));
const failure = (code: string) => Object.assign(new Error(code), { code });
const names = (folder: string) => readdirSync(folder).sort();

describe("the files of the copies", () => {
  it("leave every copy whole when a download stops, the disk is full or a byte changed", async () => {
    const folder = await copyFolder(join(tempFolder(), "copies"), ONE);
    const first = offer(nameOf(1));
    await put(folder, first);
    const next = offer(nameOf(2), text("0123456789"));
    for (const [body, reason] of [
      [chunks(text("01234"), new Error("the connection closed")), /connection closed/],
      [chunks(text("01234")), /5 of the 10 bytes/],
      [chunks(text("01234"), failure("ENOSPC")), /ENOSPC/],
      [chunks(text("0123456780")), /SHA-256/],
      [chunks(text("0123456789"), text("x")), /more than the 10 bytes/],
    ] as const) {
      await expect(keepCopy(folder, next, body)).rejects.toThrow(reason);
      expect(names(folder)).toEqual([first.name]);
    }
    expect(readFileSync(join(folder, first.name))).toEqual(Buffer.from(first.body));
    await put(folder, next);
    expect(readFileSync(join(folder, next.name), "utf8")).toBe("0123456789");
  });

  it("remove what a stop in the middle left, and nothing else", async () => {
    const root = join(tempFolder(), "copies");
    const folder = await copyFolder(root, ONE);
    await put(folder, offer(nameOf(1)));
    writeFileSync(join(folder, `.${TWO}.part`), "half");
    writeFileSync(join(folder, "notes.txt"), "mine");
    // Half a file never counts as a copy.
    expect((await copiesIn(folder)).map(({ name }) => name)).toEqual([nameOf(1)]);
    await copyFolder(root, ONE);
    expect(names(folder)).toEqual([nameOf(1), "notes.txt"]);
  });

  it("keep the newest 14 of one installation by the time in the name, and touch no other", async () => {
    const root = join(tempFolder(), "copies");
    const other = await copyFolder(root, TWO);
    for (const day of [1, 2]) await put(other, offer(nameOf(day)));
    const folder = await copyFolder(root, ONE);
    writeFileSync(join(folder, "notes.txt"), "mine");
    for (let day = 2; day <= 15; day++) await put(folder, offer(nameOf(day)));
    expect(await copiesIn(folder)).toHaveLength(14);
    // It fails, so the oldest stays.
    await expect(keepCopy(folder, offer(nameOf(16)), chunks(failure("ENOSPC")))).rejects.toThrow();
    expect(existsSync(join(folder, nameOf(2)))).toBe(true);
    await put(folder, offer(nameOf(16)));
    const days = (await copiesIn(folder)).map(({ name }) => Number(name.slice(8, 10)));
    expect(days).toEqual([16, 15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3]);
    expect(existsSync(join(folder, "notes.txt"))).toBe(true);
    expect(names(other)).toEqual([nameOf(1), nameOf(2)]);
  });

  it("keep each night of two weeks when somebody makes 20 copies in a minute", async () => {
    const folder = await copyFolder(join(tempFolder(), "copies"), ONE);
    for (let day = 1; day <= 14; day++) await put(folder, offer(nameOf(day)));
    const byHand = Array.from(
      { length: 20 },
      (_, i) => `2026-12-14T09-00-${String(i * 3).padStart(2, "0")}-000Z-asked.json`,
    );
    // Also while they only are on offer: none of the nights comes again, and none of the first six by hand comes at all.
    const offered = [...Array.from({ length: 14 }, (_, i) => nameOf(i + 1)), ...byHand].map((name) =>
      offer(name),
    );
    const newest = byHand.slice(6).toReversed();
    expect((await missingCopies(folder, offered)).map(({ name }) => name)).toEqual(newest);
    for (const name of byHand) await put(folder, offer(name));
    const nights = Array.from({ length: 13 }, (_, i) => nameOf(13 - i));
    expect((await copiesIn(folder)).map(({ name }) => name)).toEqual([...newest, ...nights]);
  });

  it("lie in a folder of this user only, and never behind a link or outside", async () => {
    const root = join(tempFolder(), "copies");
    for (const installation of ["..", "", `../${ONE}`, `${ONE}/..`, "first"])
      await expect(copyFolder(root, installation)).rejects.toThrow("no valid installation");
    const folder = await copyFolder(root, ONE);
    for (const name of ["../x.json", `../${nameOf(1)}`, ".json", `${nameOf(1)}/x`])
      await expect(put(folder, offer(name))).rejects.toThrow("no valid copy");
    expect(names(folder)).toEqual([]);
    if (!posix) return;
    chmodSync(folder, 0o755);
    await copyFolder(root, ONE);
    await put(folder, offer(nameOf(1)));
    for (const [path, mode] of [
      [root, 0o700],
      [folder, 0o700],
      [join(folder, nameOf(1)), 0o600],
    ] as const)
      expect(statSync(path).mode & 0o777).toBe(mode);
    const elsewhere = tempFolder();
    symlinkSync(elsewhere, join(root, TWO));
    await expect(copyFolder(root, TWO)).rejects.toThrow("is no folder");
    const linked = join(tempFolder(), "copies");
    symlinkSync(elsewhere, linked);
    await expect(copyFolder(linked, ONE)).rejects.toThrow("is no folder");
    expect(names(elsewhere)).toEqual([]);
  });

  it("lie beside the data of the daemon, so deleting that data keeps them", () => {
    expect(copiesRoot(join("/home/ana/.local/share", "kitshn"))).toBe(
      join("/home/ana/.local/share", "kitshn-copies"),
    );
  });
});

/** A kitshn that has copies for this machine while `chosen`. */
function fakeKitshn(offered: ReturnType<typeof offer>[], root = join(tempFolder(), "copies")) {
  const state = {
    offered,
    chosen: true,
    blocked: false,
    installation: ONE,
    fail: new Map<string, () => Response>(),
  };
  const requests: { path: string; headers: Headers }[] = [];
  const logs: string[] = [];
  let reports = 0;
  const keeper = copyKeeper({
    identity: { server: "https://kit.example.com", clientId: "cid", clientSecret: "secret" },
    root,
    log: (line) => void logs.push(line),
    onReport: () => void reports++,
    retryMs: 5,
    fetch: (async (input: URL | string, init?: RequestInit) => {
      const { pathname } = new URL(String(input));
      requests.push({ path: pathname, headers: new Headers(init?.headers) });
      await new Promise((resolve) => setTimeout(resolve, 2));
      if (!state.chosen) return new Response("no", { status: 403, headers: { [NO_COPIES_HEADER]: "1" } });
      if (state.blocked) return new Response("Access", { status: 403 });
      if (pathname === "/connect/copies")
        return Response.json({
          installation: state.installation,
          copies: state.offered.map(({ name, bytes, sha256 }) => ({ name, bytes, sha256 })),
        });
      const name = pathname.slice("/connect/copies/".length);
      const copy = state.offered.find((each) => each.name === name);
      return (
        state.fail.get(name)?.() ??
        (copy ? new Response(new Uint8Array(copy.body)) : new Response("no", { status: 404 }))
      );
    }) as typeof fetch,
  });
  const look = async () => {
    keeper.ready();
    await keeper.idle();
  };
  return { state, requests, logs, keeper, look, folder: join(root, ONE), reports: () => reports };
}

describe("the look for copies", () => {
  it("loads with its own login what it lacks, the newest first, and says what is there", async () => {
    const kitshn = fakeKitshn([1, 2, 3].map((day) => offer(nameOf(day))));
    expect(kitshn.keeper.report()).toBeUndefined();
    await kitshn.look();
    expect(kitshn.requests.map(({ path }) => path)).toEqual([
      "/connect/copies",
      ...[3, 2, 1].map((day) => `/connect/copies/${nameOf(day)}`),
    ]);
    expect(kitshn.requests.every(({ headers }) => headers.get("cf-access-client-id") === "cid")).toBe(true);
    expect(kitshn.keeper.report()).toEqual({
      newest: nameOf(3),
      folder: expect.stringContaining(join("copies", ONE)),
      problem: null,
    });
    expect(kitshn.reports()).toBe(1);
    // Nothing new: one question and no download.
    await kitshn.look();
    expect(kitshn.requests).toHaveLength(5);
  });

  it("goes on in the folder after a return, and never puts an older or smaller copy in the place of one", async () => {
    const kitshn = fakeKitshn([]);
    const folder = await copyFolder(join(kitshn.folder, ".."), ONE);
    for (let day = 10; day <= 23; day++) await put(folder, offer(nameOf(day), text(`big copy of ${day}`)));
    kitshn.state.offered = [offer(nameOf(5), text("x")), offer(nameOf(24), text("small"))];
    await kitshn.look();
    const left = (await copiesIn(folder)).map(({ name }) => Number(name.slice(8, 10)));
    expect(left).toEqual([24, 23, 22, 21, 20, 19, 18, 17, 16, 15, 14, 13, 12, 11]);
    expect(readFileSync(join(folder, nameOf(23)), "utf8")).toBe("big copy of 23");
    expect(kitshn.requests.map(({ path }) => path)).not.toContain(`/connect/copies/${nameOf(5)}`);
  });

  it("stops when kitshn has no copies for it, deletes nothing and says nothing more", async () => {
    const kitshn = fakeKitshn([offer(nameOf(1))]);
    await kitshn.look();
    kitshn.state.chosen = false;
    await kitshn.look();
    expect(kitshn.keeper.report()).toBeUndefined();
    expect(names(kitshn.folder)).toEqual([nameOf(1)]);
    // Another kitshn with its own ID gets its own folder.
    Object.assign(kitshn.state, { chosen: true, installation: TWO, offered: [offer(nameOf(2))] });
    await kitshn.look();
    expect(names(join(kitshn.folder, "..", TWO))).toEqual([nameOf(2)]);
    expect(names(kitshn.folder)).toEqual([nameOf(1)]);
  });

  it("says why the newest copy is missing, still takes the others, and tries again by itself", async () => {
    const kitshn = fakeKitshn([1, 2].map((day) => offer(nameOf(day))));
    kitshn.state.fail.set(nameOf(2), () => new Response("no", { status: 503 }));
    await kitshn.look();
    expect(kitshn.keeper.report()).toEqual({
      newest: nameOf(1),
      folder: expect.stringContaining(join("copies", ONE)),
      problem: "download",
    });
    kitshn.state.fail.clear();
    // Only kitshn itself can say that the choice ended.
    kitshn.state.blocked = true;
    await kitshn.look();
    expect(kitshn.keeper.report()).toEqual({ problem: "download" });
    kitshn.state.blocked = false;
    while (kitshn.keeper.report()?.problem !== null) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(names(kitshn.folder)).toEqual([nameOf(1), nameOf(2)]);
  });

  it("loads a damaged copy again, calls it missing until then, and tries again for an older one too", async () => {
    const kitshn = fakeKitshn([1, 2].map((day) => offer(nameOf(day))));
    await kitshn.look();
    const whole = readFileSync(join(kitshn.folder, nameOf(2)), "utf8");
    writeFileSync(join(kitshn.folder, nameOf(2)), whole.replace("copy", "c0py"));
    kitshn.state.fail.set(nameOf(2), () => new Response("no", { status: 503 }));
    await kitshn.look();
    expect(kitshn.keeper.report()).toMatchObject({ newest: nameOf(1), problem: "download" });
    kitshn.state.fail.clear();
    await kitshn.look();
    expect(readFileSync(join(kitshn.folder, nameOf(2)), "utf8")).toBe(whole);
    expect(kitshn.keeper.report()).toMatchObject({ newest: nameOf(2), problem: null });

    writeFileSync(join(kitshn.folder, nameOf(1)), "half");
    kitshn.state.fail.set(nameOf(1), () => new Response("no", { status: 503 }));
    await kitshn.look();
    expect(kitshn.keeper.report()).toMatchObject({ newest: nameOf(2), problem: null });
    kitshn.state.fail.clear();
    while ((await copiesIn(kitshn.folder)).some(({ bytes }) => bytes === 4))
      await new Promise((resolve) => setTimeout(resolve, 5));
    kitshn.state.chosen = false;
  });

  it("names a full disk and a folder that it cannot use", async () => {
    const full = fakeKitshn([1, 2].map((day) => offer(nameOf(day))));
    full.state.fail.set(nameOf(2), () => {
      const body = new ReadableStream({ start: (stream) => stream.error(failure("ENOSPC")) });
      return new Response(body);
    });
    await full.look();
    expect(full.keeper.report()).toMatchObject({ newest: null, problem: "disk-full" });
    expect(names(full.folder)).toEqual([]);
    full.state.chosen = false;
    if (!posix) return;
    const root = join(tempFolder(), "copies");
    symlinkSync(tempFolder(), root);
    const linked = fakeKitshn([offer(nameOf(1))], root);
    await linked.look();
    expect(linked.keeper.report()).toEqual({ problem: "folder" });
    linked.state.chosen = false;
    const taken = join(tempFolder(), "copies");
    mkdirSync(join(taken, ".."), { recursive: true });
    writeFileSync(taken, "a file");
    const file = fakeKitshn([offer(nameOf(1))], taken);
    await file.look();
    expect(file.keeper.report()).toEqual({ problem: "folder" });
    file.state.chosen = false;
  });
});
