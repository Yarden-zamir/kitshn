import { describe, expect, it } from "vitest";
import { filesPlugin, type Bucket } from "./files.ts";
import { createRegistry } from "./registry.ts";
import { callPlugin, cardId, cardsOf, pluginCard } from "./testkit.ts";
import { world, FakeCloudflare, ZONE, EDGE_SCRIPT } from "../reconcile/testkit.ts";
import { exposuresOf } from "../kernel/cloudflare.ts";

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
  {
    id: "f1",
    name: "report.pdf",
    capabilities: { workload: { driver: "site", file: "report.pdf", hostname: null } },
  },
  { id: "s1", capabilities: { workload: { driver: "site", hostname: "docs.example.com" } } },
);
const body = (text: string) => new Response(text).body!;

describe("files", () => {
  it("keeps configured R2 apex addresses and skips reserved and outside names", () => {
    const registry = createRegistry([filesPlugin({ bucket: fakeBucket().bucket, cards })]);
    const graph = world([], {
      site: {
        workload: {
          driver: "site",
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
  it("deletes nothing of a Site with a release, and still empties a share that has one", async () => {
    const { bucket, objects } = fakeBucket();
    await bucket.put("files/s1/index.html", body("old"), { httpMetadata: { contentType: "text/html" } });
    await bucket.put("files/f1/report.pdf", body("old"), { httpMetadata: { contentType: "a/b" } });
    const files = filesPlugin({ bucket, cards, revision: () => "rev-1" });
    for (const path of [null, "index.html"])
      await expect(callPlugin(files, "files.delete", { cardId: "s1", path })).rejects.toMatchObject({
        code: "invalid",
      });
    await callPlugin(files, "files.delete", { cardId: "f1", path: null });
    expect([...objects.keys()]).toEqual(["files/s1/index.html"]);
  });

  it("deletes one path, or every object of the card across pages", async () => {
    const { objects, bucket } = fakeBucket();
    const files = filesPlugin({ bucket, cards });
    for (const key of ["s1/a.html", "s1/b.html", "s1/c.html", "s1/_uploads/x", "f1/report.pdf"])
      await bucket.put("files/" + key, body(key), { httpMetadata: { contentType: "text/html" } });
    for (const path of ["../f1/report.pdf", "/abs", "a//b", "a\\b", "", "_uploads/x"])
      await expect(callPlugin(files, "files.delete", { cardId: "s1", path })).rejects.toMatchObject({
        code: "invalid",
      });
    await expect(
      callPlugin(files, "files.delete", { cardId: "f1", path: "report.pdf" }),
    ).rejects.toMatchObject({ code: "invalid" });
    await callPlugin(files, "files.delete", { cardId: "s1", path: "a.html" });
    expect([...objects.keys()]).toEqual([
      "files/s1/b.html",
      "files/s1/c.html",
      "files/s1/_uploads/x",
      "files/f1/report.pdf",
    ]);
    await callPlugin(files, "files.delete", { cardId: "s1", path: null });
    expect([...objects.keys()]).toEqual(["files/s1/_uploads/x", "files/f1/report.pdf"]);
  });

  it("leaves a site on a machine to its daemon: no delete, no R2 exposure", async () => {
    const onMachine = cardsOf({
      id: "m1",
      placeId: "vps",
      capabilities: { workload: { driver: "site", hostname: "m.example.com" } },
    });
    const files = filesPlugin({ bucket: fakeBucket().bucket, cards: onMachine });
    await expect(callPlugin(files, "files.delete", { cardId: "m1", path: null })).rejects.toMatchObject({
      code: "invalid",
    });
    const registry = createRegistry([files]);
    expect(
      registry.exposuresOf(
        pluginCard({
          id: cardId("m1"),
          placeId: "vps",
          capabilities: { workload: { driver: "site", hostname: "m.example.com" } },
        }),
      ),
    ).toEqual([]);
  });

  it("exposes a site with a hostname as an r2 exposure of its prefix", () => {
    const registry = createRegistry([filesPlugin({ bucket: fakeBucket().bucket, cards })]);
    expect(
      registry.exposuresOf(
        pluginCard({
          id: cardId("s1"),
          capabilities: { workload: { driver: "site", hostname: "docs.example.com" } },
        }),
      ),
    ).toEqual([
      { hostname: "docs.example.com", target: { kind: "r2", prefix: "files/s1/" }, offlineFallback: false },
    ]);
    expect(
      registry.exposuresOf(
        pluginCard({ id: cardId("f1"), capabilities: { workload: { driver: "site", hostname: null } } }),
      ),
    ).toEqual([]);
  });

  it("opens the address of an app with its first release, and of any other Site at once", () => {
    const exposed = (revision: string | null, app: object) =>
      createRegistry([
        filesPlugin({ bucket: fakeBucket().bucket, cards, revision: () => revision }),
      ]).exposuresOf(
        pluginCard({
          id: cardId("s1"),
          capabilities: { workload: { driver: "site", hostname: "docs.example.com", ...app } },
        }),
      );
    const app = { appKey: "web" };
    expect(exposed("", app)).toEqual([]);
    expect(exposed("", {})).toMatchObject([{ target: { prefix: "files/s1/" } }]);
    expect(exposed(null, app)).toMatchObject([{ target: { prefix: "files/s1/" } }]);
    expect(exposed("rev-1", app)).toMatchObject([{ target: { prefix: "site-releases/s1/rev-1/" } }]);
  });

  it("takes a DNS name in any case as a hostname, never a path, port or scheme (K-415)", () => {
    const registry = createRegistry([filesPlugin({ bucket: fakeBucket().bucket, cards })]);
    const exposed = (hostname: string) =>
      registry.exposuresOf(
        pluginCard({ id: cardId("s1"), capabilities: { workload: { driver: "site", hostname } } }),
      );
    expect(exposed("Docs.Example.com")).toHaveLength(1);
    for (const bad of [
      "app.example.com/_kitshn/login/passkey",
      "app.example.com:8443",
      "https://app.example.com",
    ])
      expect(() => exposed(bad), bad).toThrow();
  });
});
