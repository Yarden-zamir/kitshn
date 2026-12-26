// The files of a run, from the checkout into a release, over real HTTP. `Hub` stands in for GitHub: it keeps releases
// and files as GitHub does, also the names that GitHub changes and the half of a broken upload.
import type { Server } from "bun";
import { spawnSync } from "node:child_process";
import {
  closeSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { OpRefused } from "./machine-ops.ts";
import { type PublishOptions, type ReleaseJob, UNFINISHED, releasePublisher } from "./release-files.ts";
import { tempFolder, until } from "./testkit.ts";

const SHA = "a".repeat(40);
const COMMIT = "c".repeat(40);
const TOKEN = "ghs_release";
interface Asset {
  id: number;
  name: string;
  size: number;
  state: "uploaded" | "starter";
}
interface Hub {
  releases: {
    id: number;
    tag_name: string;
    prerelease: boolean;
    target_commitish?: string;
    body?: string;
    /** The time of its commit. */
    created_at?: string;
    assets: Asset[];
  }[];
  /** The tag of the release that GitHub calls the latest. */
  latest: string | null;
  /** The time of the commit of each new release. */
  committed: string;
  /** The tags, with what each names. */
  tags: Record<string, string>;
  /** `<method> <path>` of each call. */
  calls: string[];
  /** Answers a call instead of GitHub, or null. */
  before: (call: string, request: Request) => Response | Promise<Response | null> | null;
}

function gitHub(tls?: { readonly key: string; readonly cert: string }) {
  let next = 1;
  const hub: Hub = {
    releases: [],
    latest: null,
    committed: "2026-12-26T10:00:00Z",
    tags: { v1: SHA },
    calls: [],
    before: () => null,
  };
  const base = "/repos/acme/shop";
  const said = (status: number, message: string) => Response.json({ message }, { status });
  const named = (name: string) => name.replaceAll(/[^\w@+-]+/g, ".").replace(/^\./, "default.");
  const server: Server<undefined> = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    ...(tls && { tls }),
    maxRequestBodySize: 2 ** 40,
    async fetch(request) {
      const url = new URL(request.url);
      const path = decodeURIComponent(url.pathname).replace(base, "");
      const upload = url.searchParams.get("name");
      const call = `${request.method} ${path}${upload === null ? "" : ` ${upload}`}`;
      hub.calls.push(call);
      if (request.headers.get("authorization") !== `Bearer ${TOKEN}`) return said(401, "Bad credentials");
      const first = await hub.before(call, request);
      if (first !== null) return first;
      const view = (release: Hub["releases"][number]) =>
        Response.json({
          ...release,
          html_url: `https://github.com/acme/shop/releases/tag/${release.tag_name}`,
          upload_url: `${server.url.origin}${base}/releases/${release.id}/assets{?name,label}`,
        });
      const tag = path.replace(/^\/(git\/ref\/tags|releases\/tags)\//, "");
      if (path.startsWith("/git/ref/tags/"))
        return hub.tags[tag]
          ? Response.json({ object: { sha: hub.tags[tag], type: hub.tags[tag] === SHA ? "tag" : "commit" } })
          : said(404, "Not Found");
      if (path === `/git/tags/${SHA}`) return Response.json({ object: { sha: COMMIT, type: "commit" } });
      if (path.startsWith("/releases/tags/")) {
        const found = hub.releases.find((each) => each.tag_name === tag);
        return found ? view(found) : said(404, "Not Found");
      }
      if (call === "POST /releases") {
        const made = (await request.json()) as Hub["releases"][number];
        const { tag_name } = made;
        if (hub.releases.some((each) => each.tag_name === tag_name))
          return Response.json(
            { message: "Validation Failed", errors: [{ code: "already_exists" }] },
            { status: 422 },
          );
        hub.releases.push({ ...made, id: next++, created_at: hub.committed, assets: [] });
        return view(hub.releases.at(-1)!);
      }
      if (path === "/releases/latest") {
        const latest = hub.releases.find((each) => each.tag_name === hub.latest);
        return latest ? view(latest) : said(404, "Not Found");
      }
      const whole = hub.releases.find((each) => path === `/releases/${each.id}`);
      if (whole && request.method === "GET") return view(whole);
      if (whole) {
        const { make_latest: latest, ...change } = (await request.json()) as Partial<typeof whole> & {
          make_latest?: string;
        };
        Object.assign(whole, change);
        if (latest === "true" && !whole.prerelease) hub.latest = whole.tag_name;
        return view(whole);
      }
      const release = hub.releases.find((each) => path.startsWith(`/releases/${each.id}/assets`));
      if (release && request.method === "GET") {
        const page = Number(url.searchParams.get("page"));
        const per = Number(url.searchParams.get("per_page"));
        return Response.json(release.assets.slice((page - 1) * per, page * per));
      }
      if (release && upload !== null) {
        if (release.assets.some((each) => each.name === named(upload))) return said(422, "already_exists");
        const asset: Asset = { id: next++, name: named(upload), size: 0, state: "starter" };
        release.assets.push(asset);
        for await (const chunk of request.body!) asset.size += chunk.length;
        if (asset.size !== Number(request.headers.get("content-length"))) return said(400, "Bad length");
        asset.state = "uploaded";
        return Response.json(asset, { status: 201 });
      }
      const id = Number(path.replace("/releases/assets/", ""));
      const holder = hub.releases.find((each) => each.assets.some((asset) => asset.id === id));
      if (!holder) return said(404, "Not Found");
      if (request.method === "DELETE") {
        holder.assets = holder.assets.filter((asset) => asset.id !== id);
        return new Response(null, { status: 204 });
      }
      const name = named(((await request.json()) as { name: string }).name);
      if (holder.assets.some((asset) => asset.name === name && asset.id !== id))
        return said(422, "already_exists");
      const asset = holder.assets.find((each) => each.id === id)!;
      asset.name = name;
      return Response.json(asset);
    },
  });
  onTestFinished(() => void server.stop(true));
  /** `<name> <size>` of each file of the release of `tag`, in the order in which they came. */
  const has = (tag = "v1") =>
    hub.releases.find((each) => each.tag_name === tag)?.assets.map(({ name, size }) => `${name} ${size}`);
  return { hub, api: server.url.origin, has };
}

function world(
  built: Record<string, string>,
  options: PublishOptions = {},
  tls?: Parameters<typeof gitHub>[0],
) {
  const github = gitHub(tls);
  const folder = tempFolder();
  for (const [path, text] of Object.entries(built)) {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), text);
  }
  const publish = releasePublisher({ api: github.api, retryMs: [1, 1], ...options });
  const tokens: number[] = [];
  const said: string[] = [];
  const run = (files: string[], job: Partial<ReleaseJob> = {}) =>
    publish({
      folder,
      files,
      tag: "v1",
      commit: COMMIT,
      token: async () => {
        tokens.push(Date.now());
        return {
          fullName: "acme/shop",
          token: TOKEN,
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          defaultBranch: "main",
        };
      },
      holds: async () => true,
      signal: new AbortController().signal,
      says: (line) => said.push(line),
      ...job,
    });
  return { ...github, folder, run, tokens, said };
}
const url = "https://github.com/acme/shop/releases/tag/v1";
const uploads = (hub: Hub) =>
  hub.calls.flatMap((call) => /^POST .*assets kitshn-upload-(.*)$/.exec(call)?.[1] ?? []);

describe("the files of a run", () => {
  it("tell the log of the run when they go up and when all are there", async () => {
    const { run, said } = world({ "a.zip": "a", "b.zip": "b" });
    await run(["*.zip"]);
    await run(["a.zip"]);
    expect(said).toEqual([
      "kitshn puts 2 files into the release of v1.",
      "The release has all 2 files.",
      "kitshn puts 1 file into the release of v1.",
      "The release has the file.",
    ]);
    expect(await run(["*.dmg"])).toMatchObject({ problem: expect.any(String) });
    expect(said).toHaveLength(4);
  });

  it("go into a new release in the order of the list, and no file has its name before it is whole", async () => {
    const { hub, run, has, tokens } = world({
      "release/b.zip": "zip",
      "release/a.zip": "zipp",
      "release/app.dmg": "dmg",
      "release/feed.yml": "x",
      "other.txt": "no",
    });
    hub.before = (call) => {
      // Whoever reads the feed finds all that it names.
      if (call.endsWith("feed.yml")) expect(has()).toEqual(["app.dmg 3", "a.zip 4", "b.zip 3"]);
      return null;
    };
    expect(await run(["release/*.dmg", "release/*.zip", "release/feed.yml"])).toEqual({
      url,
      files: [
        { name: "app.dmg", size: 3 },
        { name: "a.zip", size: 4 },
        { name: "b.zip", size: 3 },
        { name: "feed.yml", size: 1 },
      ],
    });
    expect(uploads(hub)).toEqual(["app.dmg", "a.zip", "b.zip", "feed.yml"]);
    expect(has()).toEqual(["app.dmg 3", "a.zip 4", "b.zip 3", "feed.yml 1"]);
    // GitHub makes a tag that went meanwhile again, and then it names the commit that was built.
    expect(hub.releases).toMatchObject([{ tag_name: "v1", prerelease: false, target_commitish: COMMIT }]);
    expect(tokens).toHaveLength(1);
  });

  it("make a pre-release for a tag with a hyphen", async () => {
    const { hub, run } = world({ "app.dmg": "dmg" });
    hub.tags["nightly/v1.2.0-nightly"] = SHA;
    expect(await run(["app.dmg"], { tag: "nightly/v1.2.0-nightly" })).toMatchObject({
      files: [{ name: "app.dmg" }],
    });
    expect(hub.releases).toMatchObject([{ tag_name: "nightly/v1.2.0-nightly", prerelease: true }]);
  });

  describe("with prerelease", () => {
    const [OLD, NEW] = ["fork-v0.19.1-43.0-1111111", "fork-v0.19.1-44.0-abc1234"];
    const built = (files: Record<string, string> = { "app.dmg": "dmg", "feed.yml": "x" }) => {
      const made = world(files);
      Object.assign(made.hub.tags, { [OLD]: SHA, [NEW]: SHA });
      return {
        ...made,
        publish: (job: Partial<ReleaseJob>) => made.run(["*.dmg", "*.yml"], { tag: NEW, ...job }),
      };
    };
    const states = (hub: Hub) =>
      hub.releases.map(({ tag_name, prerelease, body = "" }) => [tag_name, prerelease, body]);

    it.each([
      [undefined, true],
      [true, true],
      [false, false],
    ])("%s: a tag with a hyphen gets a release with prerelease %s", async (prerelease, expected) => {
      const { hub, publish } = built();
      expect(await publish(prerelease === undefined ? {} : { prerelease })).toMatchObject({
        files: [{}, {}],
      });
      expect(states(hub)).toEqual([[NEW, expected, ""]]);
      expect(hub.latest).toBe(expected ? null : NEW);
    });

    it("true: makes a pre-release also for a tag without a hyphen", async () => {
      const { hub, publish } = built();
      await publish({ tag: "v1", prerelease: true });
      expect(states(hub)).toEqual([["v1", true, ""]]);
    });

    it("false: nobody finds a normal release before all files are there", async () => {
      const { hub, publish, said } = built();
      const seen: unknown[] = [];
      hub.before = (call) => {
        if (call.startsWith("POST /releases/")) seen.push(states(hub));
        return null;
      };
      await publish({ tag: "v1", prerelease: false });
      expect(seen).toEqual([[["v1", true, UNFINISHED]], [["v1", true, UNFINISHED]]]);
      expect(states(hub)).toEqual([["v1", false, ""]]);
      expect(hub.calls.at(-1)).toMatch(/^PATCH \/releases\/\d+$/);
      expect(said.at(-1)).toBe("It is the latest release now.");
    });

    it("false: takes the place of the latest release, also of one that a workflow marked so", async () => {
      const { hub, publish } = built();
      const before = { id: 900, tag_name: OLD, prerelease: false, assets: [] };
      hub.releases = [{ ...before, created_at: "2026-12-25T10:00:00Z" }];
      hub.latest = OLD;
      await publish({ prerelease: false });
      expect(hub.latest).toBe(NEW);
    });

    it("false: an older tag that ends last becomes normal, but not the latest", async () => {
      const { hub, publish, said } = built();
      await publish({ prerelease: false });
      hub.committed = "2026-12-25T10:00:00Z";
      await publish({ tag: OLD, prerelease: false });
      expect(states(hub)).toEqual([
        [NEW, false, ""],
        [OLD, false, ""],
      ]);
      expect(hub.latest).toBe(NEW);
      expect(said.at(-1)).toBe("It is a normal release now. A newer one stays the latest.");
      // The versions of another thing in the same repo do not count.
      await publish({ tag: "v1", prerelease: false });
      expect(hub.latest).toBe("v1");
    });

    it("false: the next try ends the release after a break, on any machine", async () => {
      const { hub, publish } = built();
      const lease = new AbortController();
      hub.before = (call) => {
        if (call !== "GET /releases/latest") return null;
        lease.abort();
        return Response.json({ message: "Server Error" }, { status: 502 });
      };
      await expect(publish({ prerelease: false, signal: lease.signal })).rejects.toThrow();
      expect(states(hub)).toEqual([[NEW, true, UNFINISHED]]);
      // Somebody writes its notes meanwhile.
      hub.releases[0]!.body += "\n\nWhat is new";
      hub.before = () => null;
      expect(await publish({ prerelease: false })).toMatchObject({ files: [{}, {}] });
      expect(states(hub)).toEqual([[NEW, false, "What is new"]]);
      expect(hub.latest).toBe(NEW);
    });

    it("false: a lost answer to the last step changes nothing more", async () => {
      const { hub, publish } = built();
      let lost = false;
      hub.before = async (call, request) => {
        if (lost || !/^PATCH \/releases\/\d+$/.test(call)) return null;
        lost = true;
        const { make_latest: _latest, ...change } = (await request.json()) as Record<string, unknown>;
        Object.assign(hub.releases[0]!, change);
        return Response.json({ message: "Server Error" }, { status: 502 });
      };
      expect(await publish({ prerelease: false })).toMatchObject({ files: [{}, {}] });
      expect(states(hub)).toEqual([[NEW, false, ""]]);
      expect(hub.calls.filter((call) => /^PATCH \/releases\/\d+$/.test(call))).toHaveLength(1);
    });

    it("false: says so when GitHub does not take the last step", async () => {
      const { hub, publish } = built();
      hub.before = (call) =>
        /^PATCH \/releases\/\d+$/.test(call) ? Response.json({ message: "No" }, { status: 403 }) : null;
      expect(await publish({ prerelease: false })).toEqual({
        problem: "The build passed, but GitHub did not take the change to a normal release: HTTP 403 No.",
      });
    });

    it.each([true, false])("leaves a release of somebody else as it is, a pre-release: %s", async (state) => {
      for (const prerelease of [undefined, true, false]) {
        const { hub, publish, has } = built();
        hub.releases = [{ id: 900, tag_name: NEW, prerelease: state, body: "By hand", assets: [] }];
        await publish(prerelease === undefined ? {} : { prerelease });
        expect(states(hub)).toEqual([[NEW, state, "By hand"]]);
        expect(has(NEW)).toHaveLength(2);
        expect(hub.latest).toBeNull();
      }
    });
  });

  it("replace a file only once the new one is there, and clear what a broken try left", async () => {
    const { hub, run, has } = world({ "My App.dmg": "newer", "feed.yml": "y" });
    const old = (id: number, name: string): Asset => ({ id, name, size: 9, state: "uploaded" });
    hub.releases = [
      {
        id: 900,
        tag_name: "v1",
        prerelease: false,
        assets: [
          old(901, "My.App.dmg"),
          { ...old(902, "kitshn-upload-My.App.dmg"), state: "starter" },
          old(903, "kitshn-upload-linux.zip"),
          old(904, "notes.txt"),
        ],
      },
    ];
    hub.before = (call) => {
      if (call.startsWith("POST")) expect(has()).toContain("My.App.dmg 9");
      return null;
    };
    // GitHub wrote the name in its own way, and that is the name that a person finds there.
    expect(await run(["*.dmg"])).toEqual({ url, files: [{ name: "My.App.dmg", size: 5 }] });
    // Another run may be uploading its own file right now.
    expect(has()).toEqual(["kitshn-upload-linux.zip 9", "notes.txt 9", "My.App.dmg 5"]);
    // The old file goes last.
    expect(hub.calls.findLast((call) => !call.startsWith("GET"))).toBe("DELETE /releases/assets/901");
  });

  /** A release with an old `app.dmg`, and the names in it after each change of a name. */
  const replacing = (options: PublishOptions = {}) => {
    const made = world({ "app.dmg": "new" }, options);
    const assets: Asset[] = [{ id: 901, name: "app.dmg", size: 9, state: "uploaded" }];
    made.hub.releases = [{ id: 900, tag_name: "v1", prerelease: false, assets }];
    return made;
  };
  const renames = (hub: Hub) => hub.calls.filter((call) => call.startsWith("PATCH")).length;

  it("give the old file its name back when GitHub refuses the new one", async () => {
    const { hub, run, has } = replacing({ retryMs: [] });
    hub.before = (call) =>
      call.startsWith("PATCH") && !call.endsWith("/901")
        ? Response.json({ message: "Server Error" }, { status: 502 })
        : null;
    expect(await run(["app.dmg"])).toEqual({
      problem: "The build passed, but GitHub did not take app.dmg: HTTP 502 Server Error.",
    });
    expect(has()).toEqual(["app.dmg 9", "kitshn-upload-app.dmg 3"]);
    // The next run clears that up.
    hub.before = () => null;
    expect(await run(["app.dmg"])).toMatchObject({ url });
    expect(has()).toEqual(["app.dmg 3"]);
  });

  it("give the old file its name back also when the run stops between the two names", async () => {
    const { hub, run, has } = replacing();
    const lease = new AbortController();
    hub.before = async (call) => {
      if (!call.startsWith("PATCH") || call.endsWith("/901")) return null;
      lease.abort();
      return Response.json({ message: "Server Error" }, { status: 502 });
    };
    await expect(run(["app.dmg"], { signal: lease.signal })).rejects.toThrow();
    await until(() => has()?.includes("app.dmg 9") === true, "the old name");
    const after = hub.calls.length;
    await Bun.sleep(50);
    expect(hub.calls).toHaveLength(after);
  });

  it("clear an old file that a crash left, and take a new name whose answer got lost", async () => {
    const { hub, run, has } = replacing();
    hub.releases[0]!.assets[0]!.name = "kitshn-old-app.dmg";
    hub.before = (call) => {
      if (renames(hub) !== 1 || !call.startsWith("PATCH")) return null;
      hub.releases[0]!.assets.find((each) => each.name === "kitshn-upload-app.dmg")!.name = "app.dmg";
      return Response.json({ message: "Server Error" }, { status: 502 });
    };
    expect(await run(["app.dmg"])).toEqual({ url, files: [{ name: "app.dmg", size: 3 }] });
    expect(has()).toEqual(["app.dmg 3"]);
    expect(renames(hub)).toBe(1);
  });

  it("have the name that GitHub gave them", async () => {
    const { hub, run } = world({ "app.dmg": "dmg" });
    hub.before = (call) =>
      call.startsWith("PATCH") ? Response.json({ id: 1, name: "app-by-github.dmg", size: 3 }) : null;
    expect(await run(["app.dmg"])).toMatchObject({ files: [{ name: "app-by-github.dmg" }] });
  });

  it("wait as long as GitHub asks", async () => {
    const { hub, run } = world({ "app.dmg": "dmg" }, { retryMs: [1] });
    const at: number[] = [];
    hub.before = (call) => {
      if (call !== "POST /releases" || at.push(Date.now()) > 1) return null;
      return Response.json({ message: "Slow down" }, { status: 403, headers: { "retry-after": "1" } });
    };
    expect(await run(["app.dmg"])).toMatchObject({ url });
    expect(at[1]! - at[0]!).toBeGreaterThan(950);
  });

  it("never name their token in a problem", async () => {
    const { hub, run } = world({ "app.dmg": "dmg" });
    hub.before = (call) =>
      call === "POST /releases"
        ? Response.json({ message: `no rights for Bearer ${TOKEN}` }, { status: 403 })
        : null;
    const { problem } = (await run(["app.dmg"])) as { problem: string };
    expect(problem).toContain("no rights for Bearer");
    expect(problem).not.toContain(TOKEN);
    hub.before = () => null;
    let asked = 0;
    const holds = async () => {
      if (++asked === 1) return true;
      throw new OpRefused(`refused with ${TOKEN}`, "refused", 403);
    };
    const lost = await run(["app.dmg"], { holds }).catch((error: Error) => error.message);
    expect(lost).toContain("refused with");
    expect(lost).not.toContain(TOKEN);
  });

  it("find the old file also behind a hundred others", async () => {
    const { hub, run, has } = world({ "app.dmg": "new" });
    const assets = Array.from({ length: 150 }, (_, i): Asset => ({
      id: 1000 + i,
      name: i === 149 ? "app.dmg" : `f${i}`,
      size: 1,
      state: "uploaded",
    }));
    hub.releases = [{ id: 900, tag_name: "v1", prerelease: false, assets }];
    expect(await run(["app.dmg"])).toMatchObject({ url });
    expect(has()?.filter((each) => each.startsWith("app.dmg"))).toEqual(["app.dmg 3"]);
  });

  it("go into the release that somebody else makes at the same moment", async () => {
    const { hub, run, has } = world({ "app.dmg": "dmg" });
    hub.before = (call) => {
      if (call === "POST /releases" && hub.releases.length === 0)
        hub.releases.push({ id: 900, tag_name: "v1", prerelease: true, assets: [] });
      return null;
    };
    expect(await run(["app.dmg"])).toMatchObject({ url });
    expect(hub.releases).toHaveLength(1);
    expect(has()).toEqual(["app.dmg 3"]);
  });

  it("get through two faults of GitHub, and say what it did not take after a third", async () => {
    const faults = (many: number) => {
      const made = world({ "app.dmg": "dmg", "feed.yml": "x" });
      let left = many;
      made.hub.before = async (call, request) => {
        if (!call.endsWith("kitshn-upload-app.dmg") || left-- <= 0) return null;
        // The half of an upload stays there and holds its name.
        made.hub.releases[0]!.assets.push({
          id: 500 + left,
          name: "kitshn-upload-app.dmg",
          size: 1,
          state: "starter",
        });
        await request.arrayBuffer();
        return Response.json({ message: "Server Error" }, { status: 502 });
      };
      return made;
    };
    const two = faults(2);
    expect(await two.run(["app.dmg", "feed.yml"])).toMatchObject({ url });
    expect(two.has()).toEqual(["app.dmg 3", "feed.yml 1"]);
    const three = faults(3);
    expect(await three.run(["app.dmg", "feed.yml"])).toEqual({
      problem: "The build passed, but GitHub did not take app.dmg: HTTP 502 Server Error.",
    });
    // The feed would name a file that is not there.
    expect(uploads(three.hub)).toEqual(["app.dmg", "app.dmg", "app.dmg"]);
  });

  it("are not tried again after a refusal, and its words are in the answer", async () => {
    const { hub, run } = world({ "app.dmg": "dmg" });
    hub.before = (call) =>
      call === "POST /releases"
        ? Response.json({ message: "Resource not accessible by integration" }, { status: 403 })
        : null;
    expect(await run(["app.dmg"])).toEqual({
      problem:
        "The build passed, but GitHub did not take the release: HTTP 403 Resource not accessible by integration.",
    });
    expect(hub.calls.filter((call) => call === "POST /releases")).toHaveLength(1);
    const none = world({ "app.dmg": "dmg" });
    const token = () => Promise.reject(new OpRefused("no installation has this repo", "refused", 403));
    expect(await none.run(["app.dmg"], { token })).toEqual({
      problem: "The build passed, but kitshn got no token for its release: no installation has this repo.",
    });
    expect(none.hub.calls).toEqual([]);
  });

  it("stop at once when the run goes to another machine between two files", async () => {
    const { hub, run, has } = world({ "app.dmg": "dmg", "app.zip": "zip" });
    let asked = 0;
    // Before the release, before app.dmg, before its name. Then the lease is gone.
    await expect(run(["app.dmg", "app.zip"], { holds: async () => ++asked <= 3 })).rejects.toThrow(
      "another machine has the run",
    );
    expect(has()).toEqual(["app.dmg 3"]);
    expect(uploads(hub)).toEqual(["app.dmg"]);
  });

  it("stop in the middle of an upload, and never take the real name after that", async () => {
    const { hub, run, has } = world({ "app.dmg": "dmg" });
    const lease = new AbortController();
    hub.before = async (call) => {
      if (!call.includes("kitshn-upload-")) return null;
      lease.abort();
      await Bun.sleep(20);
      return null;
    };
    await expect(run(["app.dmg"], { signal: lease.signal })).rejects.toThrow();
    const after = hub.calls.length;
    await Bun.sleep(50);
    expect(hub.calls).toHaveLength(after);
    expect(has()?.filter((each) => each.startsWith("app.dmg"))).toEqual([]);
  });

  it("wait while kitshn does not say who holds the run", async () => {
    const { run, has } = world({ "app.dmg": "dmg" });
    let asked = 0;
    const holds = async () => {
      if (++asked < 4) throw new Error("no connection");
      return true;
    };
    expect(await run(["app.dmg"], { holds })).toMatchObject({ url });
    expect(has()).toEqual(["app.dmg 3"]);
  });

  it("end an upload that does not move", async () => {
    const { hub, run } = world({ "app.dmg": "dmg" }, { idleMs: 50, retryMs: [] });
    hub.before = async (call) => {
      if (call.includes("kitshn-upload-")) await Bun.sleep(400);
      return null;
    };
    expect(await run(["app.dmg"])).toEqual({
      problem: "The build passed, but GitHub did not take app.dmg: nothing moved for 0.05 s.",
    });
  });

  it("go into the release of a tag that names the commit itself", async () => {
    const { hub, run } = world({ "app.dmg": "dmg" });
    hub.tags["v1"] = COMMIT;
    expect(await run(["app.dmg"])).toMatchObject({ url });
  });

  it("never go into the release of a tag that is gone or names another commit", async () => {
    for (const [now, why] of [
      ["b".repeat(40), "names another commit now"],
      [undefined, "is gone"],
    ] as const) {
      const { hub, run } = world({ "app.dmg": "dmg" });
      if (now === undefined) delete hub.tags["v1"];
      else hub.tags["v1"] = now;
      expect(await run(["app.dmg"])).toEqual({
        problem: `The build passed, but the tag v1 ${why}, so nothing went into its release.`,
      });
      expect(hub.releases).toEqual([]);
    }
  });

  it("are refused before any call when one is missing, twice there or outside the checkout", async () => {
    const outside = join(tempFolder(), "secret");
    writeFileSync(outside, "s");
    const { hub, run, folder } = world({
      "app.dmg": "dmg",
      "one/feed.yml": "1",
      "two/feed.yml": "2",
      "folder.zip/x": "",
      "My App.zip": "1",
      "My.App.zip": "2",
      "kitshn-upload-x.txt": "",
      "kitshn-old-x.txt": "",
    });
    symlinkSync(outside, join(folder, "linked.zip"));
    symlinkSync("/nowhere", join(folder, "broken.zip"));
    symlinkSync("app.dmg", join(folder, "same.dmg"));
    for (const [files, why] of [
      [["app.dmg", "release/*.dmg"], "release/*.dmg found no file"],
      [["folder.zip"], "folder.zip found no file"],
      [["*/feed.yml"], "two files are called feed.yml in a release, which has no folders"],
      [["My*.zip"], "two files are called My.App.zip in a release, which has no folders"],
      [["*upload-x.txt"], "kitshn-upload-x.txt has a name that kitshn uses itself"],
      [["*old-x.txt"], "kitshn-old-x.txt has a name that kitshn uses itself"],
      [["linked.zip"], "linked.zip is a link that leaves the checkout"],
      [["broken.zip"], "broken.zip found no file"],
    ] as const)
      expect(await run([...files])).toEqual({ problem: `The build passed, but ${why}.` });
    expect(hub.calls).toEqual([]);
    // A link inside the checkout is a file like any other, and a file that two patterns find goes once.
    expect(await run(["same.dmg", "*.dmg"])).toMatchObject({
      files: [{ name: "same.dmg" }, { name: "app.dmg" }],
    });
  });

  it("send a big file from the disk, never as a whole in memory", async () => {
    // Over TLS, as GitHub is: there Bun reads the whole of a `Bun.file` body first, and over plain HTTP it does not.
    const keys = tempFolder();
    const [key, cert] = [join(keys, "key"), join(keys, "cert")];
    const made = spawnSync(
      "openssl",
      [
        "req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=127.0.0.1".split(" "),
        ["-keyout", key, "-out", cert],
      ].flat(),
    );
    expect(made.status, String(made.stderr)).toBe(0);
    const trusting = ((input: string, init: RequestInit) =>
      fetch(input, { ...init, tls: { rejectUnauthorized: false } })) as typeof fetch;
    const { run, folder, has } = world(
      {},
      { fetch: trusting },
      { key: readFileSync(key, "utf8"), cert: readFileSync(cert, "utf8") },
    );
    const size = 400 * 1024 * 1024;
    const fd = openSync(join(folder, "big.dmg"), "w");
    ftruncateSync(fd, size);
    closeSync(fd);
    Bun.gc(true);
    const before = process.memoryUsage().rss;
    let most = 0;
    const watch = setInterval(() => (most = Math.max(most, process.memoryUsage().rss - before)), 5);
    onTestFinished(() => clearInterval(watch));
    expect(await run(["big.dmg"])).toMatchObject({ files: [{ name: "big.dmg", size }] });
    expect(has()).toEqual([`big.dmg ${size}`]);
    // The stand-in runs in this process too.
    expect(most).toBeLessThan(size / 2);
  }, 30_000);
});
