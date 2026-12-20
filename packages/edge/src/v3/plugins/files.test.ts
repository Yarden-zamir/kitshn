import { describe, expect, it } from "vitest";
import { filesPlugin, SitePublications, type Bucket } from "./files.ts";
import { createRegistry } from "./registry.ts";
import { callPlugin, cardId, cardsOf, pluginCard } from "./testkit.ts";
import { world, FakeCloudflare, ZONE, EDGE_SCRIPT } from "../reconcile/testkit.ts";
import { exposuresOf } from "../kernel/cloudflare.ts";

it("invalidates an empty prefix check while concurrent Site publications finish", async () => {
  const { bucket } = fakeBucket();
  const sites = new SitePublications();
  const id = cardId("docs");
  const before = await sites.check(bucket, id);
  expect(before()).toBe(true);
  const pending = Promise.withResolvers<void>();
  const first = sites.publish(id, () => pending.promise);
  await sites.publish(id, async () => {});
  expect(before()).toBe(false);
  expect((await sites.check(bucket, id))()).toBe(false);
  pending.resolve();
  await first;
  expect((await sites.check(bucket, id))()).toBe(true);
  expect((await sites.check(null, id))()).toBe(false);
});

/** A fake R2 bucket that reads each stream to its end, as R2 does. */
function fakeBucket() {
  const objects = new Map<string, { text: string; contentType: string }>();
  const bucket: Bucket = {
    async put(key, body, options) {
      objects.set(key, {
        text: await new Response(body).text(),
        contentType: options.httpMetadata.contentType,
      });
      return null;
    },
    async delete(keys) {
      for (const key of typeof keys === "string" ? [keys] : keys) objects.delete(key);
    },
    // One object per page, so the delete walks the cursor.
    async list({ prefix, cursor }) {
      const keys = [...objects.keys()].filter((key) => key.startsWith(prefix)).sort();
      const start = cursor === undefined ? 0 : Number(cursor);
      const truncated = start + 1 < keys.length;
      return {
        objects: keys.slice(start, start + 1).map((key) => ({ key })),
        truncated,
        ...(truncated ? { cursor: String(start + 1) } : {}),
      };
    },
  };
  return { objects, bucket };
}

const cards = cardsOf(
  { id: "f1", kind: "file", body: { hostname: null, name: "report.pdf" } },
  { id: "s1", kind: "site", body: { hostname: "docs.example.com" } },
);
const body = (text: string) => new Response(text).body!;

describe("files", () => {
  it("keeps configured R2 apex addresses and skips reserved and outside names", () => {
    const registry = createRegistry([filesPlugin({ bucket: fakeBucket().bucket, cards })]);
    const graph = world([], {
      site: {
        kind: "site",
        body: {
          hostnames: ["pages.example.com", "example.com", "outside.test", "app.example.com", "extra.org"],
        },
      },
    });
    const exposures = exposuresOf(graph, registry, {
      client: new FakeCloudflare(),
      zoneId: ZONE,
      edgeScript: EDGE_SCRIPT,
      tunnelOf: () => null,
      teamName: null,
      zone: "example.com",
      reservedHosts: new Set(["pages.example.com"]),
      extraZones: [{ name: "extra.org", id: "second" }],
    });
    expect(exposures.map(({ hostname, zoneId }) => [hostname, zoneId])).toEqual([
      ["example.com", ZONE],
      ["app.example.com", ZONE],
      ["extra.org", "second"],
    ]);
  });
  it("refuses a second writer and deletion while an imported file slot is in use", async () => {
    const { bucket } = fakeBucket();
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const files = filesPlugin({
      cards,
      bucket: {
        ...bucket,
        async put() {
          started.resolve();
          await gate.promise;
          return { size: 2 };
        },
      },
      library: () => ({
        revision: 0,
        isCurrent: () => true,
        fileName: "report.pdf",
        key: "files/f1/report.pdf.1",
        address: "https://files.example.com/report/report.pdf",
        activate: () => true,
      }),
    });
    const input = { cardId: "f1", path: null, contentType: "application/pdf" };
    const publish = () => callPlugin(files, "files.publish", input, { body: body("v1") });
    const first = publish();
    await started.promise;
    try {
      await expect(publish()).rejects.toMatchObject({ code: "refused" });
      await expect(callPlugin(files, "files.delete", { cardId: "f1", path: null })).rejects.toMatchObject({
        code: "refused",
      });
    } finally {
      gate.resolve();
    }
    await expect(first).resolves.toMatchObject({ key: "files/f1/report.pdf.1" });
  });

  it("streams a publish into R2 under a stable name, and a second publish replaces it in place", async () => {
    const { objects, bucket } = fakeBucket();
    const files = filesPlugin({ bucket, cards });
    const input = { cardId: "f1", path: null, contentType: "application/pdf" };
    expect(await callPlugin(files, "files.publish", input, { body: body("v1") })).toEqual({
      key: "files/f1/report.pdf",
    });
    await callPlugin(files, "files.publish", input, { body: body("v2") });
    expect([...objects]).toEqual([["files/f1/report.pdf", { text: "v2", contentType: "application/pdf" }]]);
  });

  it("protects reserved and published Site revisions from file writes while shares remain mutable", async () => {
    const { bucket, objects } = fakeBucket();
    for (const revision of ["", "rev-1"]) {
      const files = filesPlugin({ bucket, cards, revision: () => revision });
      await expect(
        callPlugin(
          files,
          "files.publish",
          { cardId: "s1", path: "index.html", contentType: "text/html" },
          { body: body("bad") },
        ),
      ).rejects.toMatchObject({ code: "invalid" });
      await expect(callPlugin(files, "files.delete", { cardId: "s1", path: null })).rejects.toMatchObject({
        code: "invalid",
      });
      await callPlugin(
        files,
        "files.publish",
        { cardId: "f1", path: null, contentType: "application/pdf" },
        { body: body("ok") },
      );
    }
    expect([...objects.keys()]).toEqual(["files/f1/report.pdf"]);
  });

  it("publishes site paths, refuses paths that leave the card, and needs a body", async () => {
    const { objects, bucket } = fakeBucket();
    const files = filesPlugin({ bucket, cards });
    const publish = (path: string | null, text: string | null) =>
      callPlugin(
        files,
        "files.publish",
        { cardId: "s1", path, contentType: "text/html" },
        text === null ? {} : { body: body(text) },
      );
    await publish("index.html", "<h1>hi</h1>");
    await publish("a/b.css", "b{}");
    expect([...objects.keys()]).toEqual(["files/s1/index.html", "files/s1/a/b.css"]);
    for (const bad of ["../f1/report.pdf", "/abs", "a//b", "a\\b", ""])
      await expect(publish(bad, "x")).rejects.toMatchObject({ code: "invalid" });
    // The Active Site runtime keeps `/_kitshn/`, so no upload may shadow it.
    for (const reserved of ["_kitshn/sdk.js", "_kitshn/me"])
      await expect(publish(reserved, "x")).rejects.toMatchObject({ code: "invalid" });
    await expect(publish(null, "x")).rejects.toMatchObject({ code: "invalid" });
    await expect(publish("x.html", null)).rejects.toMatchObject({ code: "invalid" });
  });

  it("deletes one path, or every object of the card across pages", async () => {
    const { objects, bucket } = fakeBucket();
    const files = filesPlugin({ bucket, cards });
    for (const path of ["a.html", "b.html", "c.html"])
      await callPlugin(
        files,
        "files.publish",
        { cardId: "s1", path, contentType: "text/html" },
        { body: body(path) },
      );
    await callPlugin(
      files,
      "files.publish",
      { cardId: "f1", path: null, contentType: "a/b" },
      { body: body("f") },
    );
    await callPlugin(files, "files.delete", { cardId: "s1", path: "a.html" });
    expect([...objects.keys()]).toEqual(["files/s1/b.html", "files/s1/c.html", "files/f1/report.pdf"]);
    await callPlugin(files, "files.delete", { cardId: "s1", path: null });
    expect([...objects.keys()]).toEqual(["files/f1/report.pdf"]);
  });

  it("leaves a site on a machine to its daemon: no publish, no R2 exposure", async () => {
    const onMachine = cardsOf({
      id: "m1",
      kind: "site",
      body: { hostname: "m.example.com" },
      placeId: "vps",
    });
    const files = filesPlugin({ bucket: fakeBucket().bucket, cards: onMachine });
    await expect(
      callPlugin(
        files,
        "files.publish",
        { cardId: "m1", path: "a.html", contentType: "text/html" },
        { body: body("a") },
      ),
    ).rejects.toMatchObject({ code: "invalid" });
    const registry = createRegistry([files]);
    expect(
      registry.exposuresOf(
        pluginCard({ id: cardId("m1"), kind: "site", body: { hostname: "m.example.com" }, placeId: "vps" }),
      ),
    ).toEqual([]);
  });

  it("exposes a site with a hostname as an r2 exposure of its prefix", () => {
    const registry = createRegistry([filesPlugin({ bucket: fakeBucket().bucket, cards })]);
    expect(
      registry.exposuresOf(
        pluginCard({ id: cardId("s1"), kind: "site", body: { hostname: "docs.example.com" } }),
      ),
    ).toEqual([
      { hostname: "docs.example.com", target: { kind: "r2", prefix: "files/s1/" }, offlineFallback: false },
    ]);
    expect(
      registry.exposuresOf(pluginCard({ id: cardId("f1"), kind: "file", body: { hostname: null } })),
    ).toEqual([]);
  });

  it("takes a DNS name in any case as a hostname, never a path, port or scheme (K-415)", () => {
    const registry = createRegistry([filesPlugin({ bucket: fakeBucket().bucket, cards })]);
    const exposed = (hostname: string) =>
      registry.exposuresOf(pluginCard({ id: cardId("s1"), kind: "site", body: { hostname } }));
    expect(exposed("Docs.Example.com")).toHaveLength(1);
    for (const bad of [
      "app.example.com/_kitshn/login/passkey",
      "app.example.com:8443",
      "https://app.example.com",
    ])
      expect(() => exposed(bad), bad).toThrow();
  });
});
