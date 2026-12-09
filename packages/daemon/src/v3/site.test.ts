import { describe, expect, it, onTestFinished } from "vitest";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PluginHost } from "./plugin.ts";
import { currentRelease, resolveSitePath, sitePlugin, siteReleases, siteSocketOf } from "./plugins/site.ts";
import { bunRunner } from "./run.ts";
import { C, owner, tempFolder } from "./testkit.ts";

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
const get = async (data: string, cardId: string, path: string) => {
  const response = await fetch(`http://site${path}`, { unix: siteSocketOf(data, C(cardId)) } as RequestInit);
  return { status: response.status, text: await response.text(), headers: response.headers };
};

describe("the site plugin (a site on a machine)", () => {
  it("serves each release from the current link, swaps it whole, keeps old releases and rolls back", async () => {
    const data = tempFolder();
    const host = new PluginHost([sitePlugin({ data, runner: bunRunner })]);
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
    // The data routes of an Active Site are not on a machine.
    expect((await get(data, "docs", "/_kitshn/sdk.js")).status).toBe(404);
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
  });

  it("lists a folder with autoindex, and refuses a bad bundle or a header that touches cookies, keeping the release", async () => {
    const data = tempFolder();
    const host = new PluginHost([sitePlugin({ data, runner: bunRunner })]);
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
