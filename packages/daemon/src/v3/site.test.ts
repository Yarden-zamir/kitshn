import { checkTable } from "../../../edge/test/site-conformance.ts";
import { jobSpecHash } from "@kitshn/core/client";
import { OLD_ASSET_MS } from "@kitshn/core/paths";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  existsSync,
  lutimesSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from "jose";
import { AccessTable, GrantTable } from "./grants.ts";
import { PluginHost } from "./plugin.ts";
import {
  SITE_KEEP_RELEASES,
  currentRelease,
  releaseBefore,
  resolveSitePath,
  siteFolderOf,
  sitePlugin,
  siteReleases,
  siteSocketOf,
  type SitePluginOptions,
} from "./plugins/site.ts";
import { C, owner, tempFolder } from "./testkit.ts";

/** The site plugin with an empty grant table, as for a static site. */
const staticSite = (data: string, more: Partial<SitePluginOptions> = {}) =>
  sitePlugin({ data, grants: new GrantTable(), access: new AccessTable(), ...more });

/** A tar.gz of `files`, packed by tar as the CLI packs a site. */
async function bundle(files: Record<string, string>): Promise<Uint8Array> {
  const folder = tempFolder();
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(folder, path, ".."), { recursive: true });
    writeFileSync(join(folder, path), text);
  }
  const tar = Bun.spawn(["tar", "-czf", "-", "-C", folder, "."], { stdout: "pipe" });
  return new Uint8Array(await new Response(tar.stdout).arrayBuffer());
}

/** One `site.deploy_bundle` Session: the header line, then the bundle. */
async function deploy(host: PluginHost, cardId: string, input: unknown, bytes: Uint8Array) {
  const route = host.session("site.deploy_bundle");
  if (route.kind !== "builtIn") throw new Error("site.deploy_bundle is no built-in Session op");
  const out: string[] = [];
  const status = await route.open(
    { cardId: C(cardId), caller: owner, input },
    {
      write: async (chunk) => void out.push(new TextDecoder().decode(chunk)),
      stdin: (async function* () {
        yield new TextEncoder().encode('{"env":{}}\n');
        yield bytes;
      })(),
      signal: new AbortController().signal,
    },
  );
  return { status, out: out.join("") };
}

/** A GET of the site over its Unix socket. */
const get = async (data: string, cardId: string, path: string, accept = "text/html") => {
  const response = await fetch(`http://site${path}`, {
    unix: siteSocketOf(data, C(cardId)),
    headers: { accept },
  } as RequestInit);
  return { status: response.status, text: await response.text(), headers: response.headers };
};

describe("the site plugin (a site on a machine)", () => {
  it("retains a pending shape across restart and ignores a stale matching grant after a reversal", async () => {
    const data = tempFolder(),
      cardId = C("board"),
      grants = new GrantTable();
    const start = Date.now() - 45000;
    const old = {
      cardId,
      public: true,
      rows: [],
      activeSite: {
        config: { collections: { tasks: { rules: { create: "view" } } } },
        everyoneLevel: "view" as const,
        paused: false,
      },
    };
    const shape = { tasks: { fields: { title: { type: "string" } } } };
    grants.replace([old], "first", [], Infinity, start + 5, 10);
    const prepare = (host: PluginHost, before: object, after: object, at: number) =>
      host.call("site.check_shapes", {
        cardId,
        caller: owner,
        input: { siteId: cardId, before, after, policyRevision: 10, startedAt: at, deadline: at + 30000 },
      });
    const original = new PluginHost([staticSite(data, { grants })]);
    expect(await prepare(original, {}, shape, start)).toEqual({ problem: null });
    expect(existsSync(join(siteFolderOf(data, cardId), "data", "site.db"))).toBe(false);
    const host = new PluginHost([staticSite(data, { grants })]);
    const remove = () => host.call("site.remove", { cardId, caller: owner, input: {} });
    onTestFinished(() => void remove());
    await deploy(host, "board", { hostnames: ["board.example.com"] }, await bundle({ "index.html": "ok" }));
    const submit = async () =>
      (
        await fetch("http://site/_kitshn/data/tasks", {
          unix: siteSocketOf(data, cardId),
          method: "POST",
          body: "{}",
          headers: {
            host: "board.example.com",
            "x-forwarded-proto": "https",
            origin: "https://board.example.com",
            "x-kitshn-requested": "1",
            "content-type": "application/json",
          },
        } as RequestInit)
      ).status;
    expect(await submit()).toBe(400);
    expect(await prepare(host, shape, {}, start + 1)).toEqual({ problem: null });
    expect(await submit()).toBe(400);
    grants.replace([old], "after", [], Infinity, start + 1, 11);
    expect(await submit()).toBe(201);
    await remove();
    expect(existsSync(join(siteFolderOf(data, cardId), "pending-shapes.json"))).toBe(false);
  });
  it("stages verified bytes off the live path and recovers the same activation after a lost reply", async () => {
    const data = tempFolder();
    const host = new PluginHost([staticSite(data)]);
    const cardId = C("docs");
    const context = { cardId, caller: owner };
    onTestFinished(() => void host.call("site.remove", { ...context, input: {} }));
    const hostnames = ["docs.example.com"];
    await deploy(host, "docs", { hostnames }, await bundle({ "index.html": "old" }));
    const before = currentRelease(data, cardId);
    expect(
      await host.call("site.check_shapes", {
        ...context,
        input: {
          siteId: cardId,
          before: {},
          after: { tasks: { fields: { title: { type: "string" } } } },
          policyRevision: 1,
          startedAt: Date.now(),
          deadline: Date.now() + 30000,
        },
      }),
    ).toEqual({ problem: null });
    expect(existsSync(join(siteFolderOf(data, cardId), "data", "site.db"))).toBe(false);
    expect(currentRelease(data, cardId)).toBe(before);
    const release = {
      revision: "20270101010101-aaaa",
      manifestDigest: "a".repeat(64),
      artifactDigest: await jobSpecHash([
        { path: "index.html", sha256: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824" },
      ]),
    };
    const input = { hostnames, release, spa: true, previous: before };
    expect(await host.call("site.releases", { ...context, input: {} })).toMatchObject({
      staging: true,
      current: before,
    });
    const stale = await deploy(
      host,
      "docs",
      { ...input, previous: "other" },
      await bundle({ "index.html": "hello" }),
    );
    expect(stale.status.code).toBe(1);
    const ready = () => host.call("site.release_ready", { ...context, input: release });
    await expect(ready()).rejects.toThrow("No matching");
    const invalid = await deploy(host, "docs", input, await bundle({ "index.html": "wrong" }));
    expect(invalid.status.code).toBe(1);
    expect(currentRelease(data, cardId)).toBe(before);
    const staged = await deploy(host, "docs", input, await bundle({ "index.html": "hello" }));
    expect(staged.status.code).toBe(0);
    expect(await ready()).toEqual({ ready: release.revision });
    expect(siteReleases(data, cardId)).toEqual([before!]);
    expect((await get(data, "docs", "/")).text).toBe("old");
    expect((await get(data, "docs", "/other")).status).toBe(404);
    await expect(
      host.call("site.activate_release", {
        ...context,
        input: { ...release, manifestDigest: "f".repeat(64) },
      }),
    ).rejects.toThrow("No matching");
    const act = () => host.call("site.activate_release", { ...context, input: release });
    expect(await act()).toEqual({ ...release, socket: siteSocketOf(data, cardId) });
    expect(await act()).toEqual({ ...release, socket: siteSocketOf(data, cardId) });
    expect((await get(data, "docs", "/other")).text).toBe("hello");
    expect(currentRelease(data, cardId)).toBe(release.revision);
    const cleared = { ...release, revision: "20270101010102-cccc", manifestDigest: "c".repeat(64) };
    const stage = await deploy(
      host,
      "docs",
      { hostnames, release: cleared, previous: release.revision, spa: false },
      await bundle({ "index.html": "hello" }),
    );
    expect(stage.status.code).toBe(0);
    await host.call("site.activate_release", { ...context, input: cleared });
    expect((await get(data, "docs", "/other")).status).toBe(404);
    await host.call("site.rollback", { ...context, input: { release: before } });
    expect((await get(data, "docs", "/other")).status).toBe(404);
    expect((await get(data, "docs", "/")).text).toBe("old");
    await expect(act()).rejects.toThrow("changed");
  });
  it("recovers staged bytes after a daemon restart", async () => {
    const data = tempFolder();
    const cardId = C("docs");
    const release = {
      revision: "20270101010101-bbbb",
      manifestDigest: "a".repeat(64),
      artifactDigest: await jobSpecHash([
        { path: "index.html", sha256: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824" },
      ]),
    };
    const first = new PluginHost([staticSite(data)]);
    const staged = await deploy(
      first,
      "docs",
      { hostnames: ["docs.example.com"], release },
      await bundle({ "index.html": "hello" }),
    );
    expect(staged.status.code).toBe(0);
    expect(first.exposures()).toEqual([]);
    const restored = new PluginHost([staticSite(data)]);
    onTestFinished(() => void restored.call("site.remove", { cardId, caller: owner, input: {} }));
    await restored.call("site.activate_release", { cardId, caller: owner, input: release });
    expect((await get(data, "docs", "/")).text).toBe("hello");
  });

  it("serves the other Sites after a restart when one record cannot be read", async () => {
    const data = tempFolder();
    const host = new PluginHost([staticSite(data)]);
    for (const cardId of ["broken", "docs"])
      await deploy(host, cardId, { hostnames: ["a.example.com"] }, await bundle({ "index.html": cardId }));
    const release = currentRelease(data, C("broken"));
    writeFileSync(
      join(siteFolderOf(data, C("broken")), "metadata", `${release}.bundle.json`),
      '{"cardId":"bro',
    );
    const lines: string[] = [];
    staticSite(data, { log: (line) => lines.push(line) });
    expect((await get(data, "docs", "/")).text).toBe("docs");
    expect(lines).toEqual([expect.stringContaining("cannot read the record of the site broken")]);
  });

  it("serves a separate shell only for document misses and refuses absent shells before switching", async () => {
    const data = tempFolder();
    const host = new PluginHost([staticSite(data)]);
    onTestFinished(() => void host.call("site.remove", { cardId: C("docs"), caller: owner, input: {} }));
    const settings = { hostnames: ["docs.example.com"], spa: { fallback: "shell.html" } };
    const first = await deploy(
      host,
      "docs",
      settings,
      await bundle({ "index.html": "home", "shell.html": "shell", "docs/index.html": "docs" }),
    );
    expect(first.status.code).toBe(0);
    for (const [path, status, text] of [
      ["/", 200, "home"],
      ["/docs", 200, "docs"],
      ["/teams/v1.2?tab=a", 200, "shell"],
      ["/assets/chunk", 404, "Not found."],
      ["/api/sync", 404, "Not found."],
      ["/app.js", 404, "Not found."],
    ] as const)
      for (const accept of ["text/html", "*/*"])
        // A person reads a page where a program reads the short text.
        expect(await get(data, "docs", path, accept)).toMatchObject({
          status,
          text:
            status === 404 && accept === "text/html"
              ? expect.stringContaining("There is no page here")
              : text,
        });
    const failed = await deploy(host, "docs", settings, await bundle({ "index.html": "other" }));
    expect(failed.status.code).not.toBe(0);
    expect(await get(data, "docs", "/deep")).toMatchObject({ status: 200, text: "shell" });
  });

  it("serves each release from the current link, swaps it whole, keeps old releases and rolls back", async () => {
    const data = tempFolder();
    const host = new PluginHost([staticSite(data)]);
    onTestFinished(() => void host.call("site.remove", { cardId: C("docs"), caller: owner, input: {} }));
    const first = await deploy(
      host,
      "docs",
      { hostnames: ["docs.example.com"], spa: true },
      await bundle({ "index.html": "<h1>one</h1>", "a/b.txt": "b" }),
    );
    expect(first.status).toMatchObject({
      code: 0,
      deploy: { strategy: "recreate", previousReleaseTag: null },
    });
    const one = currentRelease(data, C("docs"));
    expect(await get(data, "docs", "/")).toMatchObject({ status: 200, text: "<h1>one</h1>" });
    expect((await get(data, "docs", "/a/b.txt")).text).toBe("b");
    // spa: an unknown path answers the index page; safe headers ride on every answer.
    const spa = await get(data, "docs", "/some/route");
    expect([spa.status, spa.text]).toEqual([200, "<h1>one</h1>"]);
    expect(spa.headers.get("x-content-type-options")).toBe("nosniff");
    // A path never leaves the release.
    expect((await get(data, "docs", "/..%2f..%2fsite.json")).status).toBe(404);
    // A site without the data capability answers no Active Site route and opens no database.
    expect((await get(data, "docs", "/_kitshn/sdk.js")).status).toBe(404);
    expect(existsSync(join(siteFolderOf(data, C("docs")), "data"))).toBe(false);
    expect(host.exposures()).toEqual([
      {
        kind: "tunnel",
        cardId: C("docs"),
        hostname: "docs.example.com",
        service: { kind: "unix", path: siteSocketOf(data, C("docs")) },
      },
    ]);

    const second = await deploy(
      host,
      "docs",
      { hostnames: ["docs.example.com"] },
      await bundle({ "index.html": "two" }),
    );
    expect(second.status).toMatchObject({ code: 0, deploy: { previousReleaseTag: one } });
    expect((await get(data, "docs", "/")).text).toBe("two");
    // No spa any more: an unknown path is 404.
    expect((await get(data, "docs", "/some/route")).status).toBe(404);
    expect(siteReleases(data, C("docs"))).toHaveLength(2);

    expect(await host.call("site.rollback", { cardId: C("docs"), caller: owner, input: {} })).toMatchObject({
      releaseTag: one,
    });
    expect((await get(data, "docs", "/")).text).toBe("<h1>one</h1>");
    const restored = await get(data, "docs", "/some/route");
    expect(restored.text).toBe("<h1>one</h1>");
    expect(restored.headers.get("x-kitshn-release")).toBe(one);
    expect(restored.headers.get("server-timing")).toContain(`kitshn;desc="${one}"`);
  });

  it("gives an open page its scripts of the release before for one day, also after going back", async () => {
    const data = tempFolder();
    const host = new PluginHost([staticSite(data)]);
    const context = { cardId: C("docs"), caller: owner };
    onTestFinished(() => void host.call("site.remove", { ...context, input: {} }));
    const release = async (name: string, more: Record<string, string> = {}, root = "", autoindex = false) => {
      const files = { "index.html": name, [`part-${name}.js`]: name, "same-DiwrgTda.js": name, ...more };
      const packed = Object.fromEntries(Object.entries(files).map(([path, text]) => [root + path, text]));
      const input = { hostnames: ["docs.example.com"], spa: true, root, autoindex };
      expect((await deploy(host, "docs", input, await bundle(packed))).status.code).toBe(0);
      return currentRelease(data, C("docs"))!;
    };
    const load = async (path: string) => {
      const { status, text } = await get(data, "docs", path);
      return status === 200 ? text : status;
    };
    const first = await release(
      "FirstOne",
      {
        "old.html": "old",
        "app.js": "old",
        "a-DiwrgTda.png": "old",
        "page-DiwrgTda.js/index.html": "old",
        "list-DiwrgTda.js/a.txt": "old",
      },
      "dist/",
      true,
    );
    expect(releaseBefore(data, C("docs"))).toBeNull();
    await release("SecondOne");
    expect(await load("/part-FirstOne.js")).toBe("FirstOne");
    expect(await load("/same-DiwrgTda.js")).toBe("SecondOne");
    expect(await load("/old.html")).toBe("SecondOne");
    for (const path of [
      "/app.js",
      "/a-DiwrgTda.png",
      "/part-NeverWas.js",
      "/page-DiwrgTda.js",
      "/list-DiwrgTda.js",
    ])
      expect(await load(path)).toBe(404);

    // The link says since when. A day later its release is still on the disk, and no longer reachable.
    const link = join(siteFolderOf(data, C("docs")), "before");
    const age = (ms: number) => lutimesSync(link, new Date(Date.now() - ms), new Date(Date.now() - ms));
    age(OLD_ASSET_MS - 60_000);
    expect(await load("/part-FirstOne.js")).toBe("FirstOne");
    age(OLD_ASSET_MS);
    expect(await load("/part-FirstOne.js")).toBe(404);

    await release("ThirdOne");
    expect(await load("/part-FirstOne.js")).toBe(404);
    await host.call("site.rollback", { ...context, input: { release: first } });
    expect(await load("/part-ThirdOne.js")).toBe("ThirdOne");
    // The release that this replaces is the oldest one, and stays as one of the three.
    const last = await release("FourthOne");
    expect(await load("/part-FirstOne.js")).toBe("FirstOne");
    expect(siteReleases(data, C("docs"))).toHaveLength(SITE_KEEP_RELEASES);
    expect(siteReleases(data, C("docs"))).toEqual(expect.arrayContaining([first, last]));
  });

  it("lets no cache keep a file without asking, and answers 304 while the release stays", async () => {
    const data = tempFolder();
    const host = new PluginHost([staticSite(data)]);
    onTestFinished(() => void host.call("site.remove", { cardId: C("docs"), caller: owner, input: {} }));
    const release = async (text: string, headers: Record<string, string> = {}) => {
      const input = { hostnames: ["docs.example.com"], headers };
      const files = { "index.html": text, "app.js": text, "same.js": "same" };
      expect((await deploy(host, "docs", input, await bundle(files))).status.code).toBe(0);
    };
    const load = async (path: string, tag?: string | null, method = "GET") => {
      const init = {
        unix: siteSocketOf(data, C("docs")),
        method,
        headers: tag ? { "if-none-match": tag } : {},
      };
      const { status, headers, ...response } = await fetch(`http://site${path}`, init as RequestInit).then(
        async (answer) => ({ status: answer.status, headers: answer.headers, text: await answer.text() }),
      );
      return { status, text: response.text, tag: headers.get("etag"), cache: headers.get("cache-control") };
    };
    await release("one");
    const { tag, ...first } = await load("/app.js");
    expect(first).toEqual({ status: 200, text: "one", cache: "no-cache" });
    expect(tag).toMatch(/^"[a-f0-9]{32}"$/);
    expect((await load("/")).tag).not.toBe(tag);
    expect(await load("/gone.js")).toMatchObject({ status: 404, tag: null, cache: "no-cache" });
    for (const known of [tag, `W/${tag}`, `"other", ${tag}`, "*"])
      for (const method of ["GET", "HEAD"])
        expect(await load("/app.js", known, method)).toEqual({
          status: 304,
          text: "",
          tag,
          cache: "no-cache",
        });
    expect((await load("/app.js", '"other"')).status).toBe(200);

    // The recipe wins, in any letters. A new release has new tags.
    await release("two", { "Cache-Control": "public, max-age=60", "X-Frame-Options": "DENY" });
    expect(await load("/app.js", tag)).toMatchObject({
      status: 200,
      text: "two",
      cache: "public, max-age=60",
    });
    expect((await get(data, "docs", "/")).headers.get("x-frame-options")).toBe("DENY");
  });

  it("lists a folder with autoindex, and refuses a bad bundle or a header that touches cookies, keeping the release", async () => {
    const data = tempFolder();
    const host = new PluginHost([staticSite(data)]);
    onTestFinished(() => void host.call("site.remove", { cardId: C("files"), caller: owner, input: {} }));
    expect(
      (
        await deploy(
          host,
          "files",
          { hostnames: ["f.example.com"], autoindex: true },
          await bundle({ "x/y.txt": "y" }),
        )
      ).status.code,
    ).toBe(0);
    const listing = await get(data, "files", "/x/");
    expect(listing.text).toContain('href="/x/y.txt"');
    const kept = currentRelease(data, C("files"));
    const cookie = await deploy(
      host,
      "files",
      { hostnames: ["f.example.com"], headers: { "Set-Cookie": "a=b" } },
      await bundle({ "index.html": "x" }),
    );
    expect(cookie.status.code).toBe(1);
    expect(cookie.out).toContain("Set-Cookie");
    const broken = await deploy(host, "files", { hostnames: ["f.example.com"] }, new Uint8Array([1, 2, 3]));
    expect(broken.status.code).toBe(1);
    expect(currentRelease(data, C("files"))).toBe(kept);
    expect(siteReleases(data, C("files"))).toEqual([kept!]);
  });

  it("answers the login paths of a private Site that has no feature, and of no public one", async () => {
    const data = tempFolder();
    const grants = new GrantTable();
    const host = new PluginHost([staticSite(data, { grants })]);
    onTestFinished(() => void host.call("site.remove", { cardId: C("docs"), caller: owner, input: {} }));
    await deploy(host, "docs", { hostnames: ["docs.example.com"] }, await bundle({ "index.html": "home" }));
    const at = async (path: string) => {
      const answer = await fetch(`http://site${path}`, {
        unix: siteSocketOf(data, C("docs")),
        redirect: "manual",
        headers: { host: "docs.example.com", "x-forwarded-proto": "https" },
      } as RequestInit);
      return [answer.status, answer.headers.get("location")];
    };
    for (const open of [false, true]) {
      grants.replace([{ cardId: C("docs"), public: open, rows: [] }], String(open));
      const found = async (path: string, location: string) =>
        expect(await at(path), path).toEqual(open ? [404, null] : [302, location]);
      await found("/_kitshn/login?next=/a", "/a");
      await found("/_kitshn/login/passkey?next=/a", "/a");
      await found("/_kitshn/logout", "/cdn-cgi/access/logout");
      await found(
        "/_kitshn/logout?next=/a",
        `/cdn-cgi/access/logout?returnTo=${encodeURIComponent("https://docs.example.com/a")}`,
      );
    }
    expect((await at("/_kitshn/data/notes"))[0]).toBe(404);
  });

  it("serves the Active Site of a site with data from its site.db: state, kv, live and uploads, under the visitor's level", async () => {
    const data = tempFolder();
    const { privateKey, publicKey } = await generateKeyPair("RS256");
    const jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" }] });
    const team = "team.cloudflareaccess.com";
    const access = new AccessTable();
    access.replace(team, [{ cardId: C("board"), audiences: [{ aud: "aud-board", passkey: false }] }]);
    const grants = new GrantTable();
    grants.replace(
      [
        {
          cardId: C("board"),
          public: true,
          rows: [
            {
              leafId: "ann-leaf" as never,
              verifier: "person",
              externalId: "ann@x.io",
              level: "use",
              needsPasskey: false,
            },
          ],
          activeSite: {
            config: {
              state: true,
              kv: true,
              live: true,
              visitorChoices: true,
              uploads: { enabled: true },
              collections: {
                notes: { compoundIndexes: [{ where: ["status", "priority"], sort: "createdAt" }] },
              },
            },
            everyoneLevel: "view",
            paused: false,
          },
        },
      ],
      "h1",
    );
    const host = new PluginHost([staticSite(data, { grants, access, keys: () => jwks })]);
    onTestFinished(() => void host.call("site.remove", { cardId: C("board"), caller: owner, input: {} }));
    await deploy(
      host,
      "board",
      { hostnames: ["board.example.com"] },
      await bundle({ "index.html": "board" }),
    );
    const token = await new SignJWT({ email: "ann@x.io" })
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer(`https://${team}`)
      .setAudience("aud-board")
      .setExpirationTime("5m")
      .sign(privateKey);
    // As cloudflared sends it: the host of the site over HTTPS, and a write from a page of the site itself.
    const site = { host: "board.example.com", "x-forwarded-proto": "https" };
    const write = { ...site, origin: "https://board.example.com", "x-kitshn-requested": "1" };
    const ann = { "cf-access-jwt-assertion": token };
    const call = async (path: string, init: RequestInit = {}) => {
      const response = await fetch(`http://site${path}`, {
        ...init,
        unix: siteSocketOf(data, C("board")),
      } as RequestInit);
      const text = await response.text();
      return {
        status: response.status,
        body: text === "" ? null : (JSON.parse(text) as Record<string, unknown>),
      };
    };
    const put = (path: string, value: unknown, headers: Record<string, string>) =>
      call(path, {
        method: "PUT",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify(value),
      });

    // The first request opens site.db; everyone views, so an anonymous reader sees the empty state.
    expect(await call("/_kitshn/state", { headers: site })).toMatchObject({
      status: 200,
      body: { version: 0 },
    });
    expect(existsSync(join(siteFolderOf(data, C("board")), "data", "site.db"))).toBe(true);
    // Writing needs use: an anonymous visitor signs in, and a write from another page is refused.
    expect((await put("/_kitshn/state", { n: 1 }, write)).status).toBe(401);
    expect((await put("/_kitshn/state", { n: 1 }, { ...site, ...ann })).status).toBe(403);

    await checkTable(
      new WebSocket(`ws+unix://${siteSocketOf(data, C("board"))}:/_kitshn/live?table=${"f".repeat(32)}`, {
        headers: { ...site, origin: "https://board.example.com" },
      } as never),
    );

    // Live: a socket of the site gets the presence, then each write.
    const socket = new WebSocket(`ws+unix://${siteSocketOf(data, C("board"))}:/_kitshn/live`, {
      headers: { ...site, origin: "https://board.example.com" },
    } as never);
    const events: Record<string, unknown>[] = [];
    const seen = (type: string) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const found = () => events.find((event) => event["type"] === type);
        const timer = setTimeout(() => reject(new Error(`no ${type} event`)), 3000);
        const check = () => {
          const event = found();
          if (event === undefined) return;
          clearTimeout(timer);
          resolve(event);
        };
        socket.addEventListener("message", check);
        check();
      });
    socket.addEventListener("message", (event) => events.push(JSON.parse(String(event.data))));
    expect(await seen("presence")).toMatchObject({ anonymous: 1 });

    expect(await put("/_kitshn/state", { n: 1 }, { ...write, ...ann })).toMatchObject({
      status: 200,
      body: { value: { n: 1 }, version: 1, updatedBy: "ann-leaf" },
    });
    expect(await put("/_kitshn/kv/greeting", "hi", { ...write, ...ann })).toMatchObject({ status: 200 });
    expect(await call("/_kitshn/kv/greeting", { headers: site })).toMatchObject({ body: { value: "hi" } });
    expect(await seen("kv")).toMatchObject({ scope: "shared", key: "state", value: { n: 1 } });
    const closed = new Promise<number>((resolve) => (socket.onclose = (event) => resolve(event.code)));
    access.replace(team, [
      { cardId: C("board"), audiences: [{ aud: "aud-board", passkey: false, passkeyAfter: 1 }] },
    ]);
    expect(await closed).toBe(1008);

    // Uploads: the bytes land in the uploads folder of the site, and read back.
    const uploaded = await call("/_kitshn/uploads?filename=note.txt", {
      method: "POST",
      headers: { ...write, ...ann, "content-type": "text/plain", "content-length": "5" },
      body: "hello",
    });
    expect(uploaded).toMatchObject({ status: 201, body: { filename: "note.txt", sizeBytes: 5 } });
    const id = String(uploaded.body!["id"]);
    const file = await fetch(`http://site/_kitshn/uploads/${id}`, {
      headers: site,
      unix: siteSocketOf(data, C("board")),
    } as RequestInit);
    expect(await file.text()).toBe("hello");
    expect(file.headers.get("accept-ranges")).toBe("bytes");
    // Byte ranges come from a slice of the file, and HEAD answers its length with no body.
    const fileWith = (headers: Record<string, string>, method = "GET") =>
      fetch(`http://site/_kitshn/uploads/${id}`, {
        method,
        headers: { ...site, ...headers },
        unix: siteSocketOf(data, C("board")),
      } as RequestInit);
    const part = await fileWith({ range: "bytes=1-2" });
    expect([part.status, part.headers.get("content-range"), await part.text()]).toEqual([
      206,
      "bytes 1-2/5",
      "el",
    ]);
    const suffix = await fileWith({ range: "bytes=-2" });
    expect([suffix.status, await suffix.text()]).toEqual([206, "lo"]);
    const past = await fileWith({ range: "bytes=5-" });
    expect([past.status, past.headers.get("content-range")]).toEqual([416, "bytes */5"]);
    const head = await fileWith({}, "HEAD");
    expect([head.status, head.headers.get("content-length"), head.headers.get("accept-ranges")]).toEqual([
      200,
      "5",
      "bytes",
    ]);
    expect(readdirSync(join(siteFolderOf(data, C("board")), "data", "uploads"))).toEqual([id]);
    // Recovery uses the same authenticated Unix socket, site.db and upload folder as the ordinary routes.
    const db = new Database(join(siteFolderOf(data, C("board")), "data", "site.db"), { readonly: true });
    try {
      expect(
        db.query("SELECT name FROM sqlite_master WHERE type='index' AND name GLOB 'site_compound_*'").all(),
      ).toHaveLength(1);
    } finally {
      db.close();
    }
    const send = async (path: string, value: unknown) =>
      (
        await call("/_kitshn/" + path, {
          method: "POST",
          headers: { ...write, ...ann, "content-type": "application/json" },
          body: JSON.stringify(value),
        })
      ).body!;
    const handle = await send("recovery/prepare", { action: "upload", name: "" });
    const upload = () =>
      call("/_kitshn/recovery/upload", {
        method: "POST",
        headers: { ...write, ...ann, "x-kitshn-request-id": String(handle["id"]) },
        body: "retry me",
      });
    expect((await upload()).status).toBe(201);
    const recovered = (await send("recovery/check", handle))["upload"] as { id: string; url: string };
    expect((await upload()).body).toEqual(recovered);
    const initial = await send("data/notes?id=task", { file: recovered.url });
    const cleanup = () =>
      call("/_kitshn/recovery/cleanup/" + recovered.id, { method: "DELETE", headers: { ...write, ...ann } });
    expect((await cleanup()).status).toBe(409);
    for (const action of ["patch", "delete"]) {
      const row =
        action === "patch"
          ? initial
          : (await call("/_kitshn/data/notes/task", { headers: { ...site, ...ann } })).body!;
      const edit = await send("recovery/prepare", { action, name: "notes" });
      const update = () =>
        call("/_kitshn/recovery/edit/notes/task", {
          method: action.toUpperCase(),
          headers: {
            ...write,
            ...ann,
            "content-type": "application/json",
            "x-kitshn-request-id": String(edit["id"]),
            "if-match": JSON.stringify(row["revision"]),
          },
          ...(action === "patch" ? { body: JSON.stringify({ status: "done" }) } : {}),
        });
      expect((await update()).status).toBe(200);
      const receipt = { status: "committed", id: "task" };
      expect(await send("recovery/check", edit)).toEqual(receipt);
      expect((await update()).body).toEqual(receipt);
    }
    expect((await cleanup()).status).toBe(204);
    expect(await send("recovery/check", handle)).toMatchObject({ status: "removed" });
    expect(readdirSync(join(siteFolderOf(data, C("board")), "data", "uploads"))).toEqual([id]);
    // The backup takes the data folder beside the release.
    expect((await host.backupHook(C("board"))).paths.map((path) => path.name)).toEqual(["site", "data"]);
  });

  it("refuses a bundle with a symlink chain that would reach a folder outside the release", async () => {
    const data = tempFolder();
    const host = new PluginHost([staticSite(data)]);
    onTestFinished(() => void host.call("site.remove", { cardId: C("chain"), caller: owner, input: {} }));
    const folder = tempFolder();
    writeFileSync(join(folder, "index.html"), "ok");
    mkdirSync(join(folder, "d/d/d/d/d"), { recursive: true });
    symlinkSync("../../../../..", join(folder, "d/d/d/d/d/x"));
    symlinkSync("d/d/d/d/d/x/../../../..", join(folder, "up"));
    const tar = Bun.spawn(["tar", "-czf", "-", "-C", folder, "."], { stdout: "pipe" });
    const bytes = new Uint8Array(await new Response(tar.stdout).arrayBuffer());
    const refused = await deploy(host, "chain", { hostnames: ["chain.example.com"] }, bytes);
    expect(refused.status.code).toBe(1);
    expect(refused.out).toContain("symlink");
    expect(currentRelease(data, C("chain"))).toBeNull();
  });

  it("resolves a path only inside its root", () => {
    const root = tempFolder();
    writeFileSync(join(root, "index.html"), "i");
    expect(resolveSitePath(root, "/", { spa: false, autoindex: false })).toEqual({
      file: join(realpathSync(root), "index.html"),
    });
    expect(resolveSitePath(root, "/../../etc/passwd", { spa: false, autoindex: false })).toBeNull();
    expect(resolveSitePath(root, "/%00", { spa: false, autoindex: false })).toBeNull();
  });
});
