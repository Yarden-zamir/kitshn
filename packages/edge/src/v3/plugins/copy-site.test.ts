// The script of `docs/user/copy-site.md` that copies a Site, run as it stands there: its own Node process calls the
// real CLI, which calls the operations of the Worker over the storage of `kitshn try`.
import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { CardId, MemberId } from "@kitshn/core/client";
import type { ActiveConfig, SiteSnapshot } from "@kitshn/core/active-site";
import { card } from "../db/testkit.ts";
import { toCard } from "../kernel/graph.ts";
import { PluginError } from "./contract.ts";
import { createRegistry } from "./registry.ts";
import { UPLOAD_PART_BYTES } from "./site-files.ts";
import { sitePlugin, type SiteConfig } from "./site.ts";
import { DiskSiteBackend, SiteData } from "../shared/site-data.ts";
import { routeActiveSite, type UploadBucket } from "../shared/site-router.ts";
import type { EdgeSiteBackend } from "../site/submissions.ts";

const active = {
  kv: true,
  collections: { places: {} },
  uploads: { enabled: true },
} satisfies ActiveConfig;
const guide = readFileSync(join(import.meta.dirname, "../../../../../docs/user/copy-site.md"), "utf8");
const [, script] = /`node copy-site\.mjs old-card new-card`\.\n\n```js\n([\s\S]+?)\n```/.exec(guide) ?? [];
const WRITES = ["site.import", "site.upload_add"];

let root: string;
let url: string;
let calls: string[] = [];
/** Whether the server breaks the connection of this call: `before` the call did anything, or after it. */
let cut: (call: string) => "before" | "after" | null = () => null;

/** The data of a Site in SQLite, as a machine and `kitshn try` keep it. */
class LocalSite extends DiskSiteBackend implements EdgeSiteBackend {
  readonly data: SiteData;
  constructor() {
    super();
    const db = new DatabaseSync(":memory:");
    this.data = new SiteData(
      {
        all: (text, ...params) => db.prepare(text).all(...params) as never,
        iterate: (text, ...params) => db.prepare(text).iterate(...params) as never,
        transaction(body) {
          db.exec("BEGIN");
          try {
            body();
            db.exec("COMMIT");
          } catch (error) {
            db.exec("ROLLBACK");
            throw error;
          }
        },
      },
      () => [],
    );
  }
  live = () => Promise.reject(new Error("No page is open."));
  exportMove: EdgeSiteBackend["exportMove"] = async () => this.data.exportMove();
  stageFile: EdgeSiteBackend["stageFile"] = async (...args) => this.data.stageFile(...args);
  finishFile: EdgeSiteBackend["finishFile"] = async (...args) => this.data.finishFile(...args);
  visitors: EdgeSiteBackend["visitors"] = async (...args) => this.data.visitors(...args);
}
const sites = new Map(["old-card", "new-card", "busy-card"].map((id) => [id, new LocalSite()]));
const files = new Map<string, Uint8Array<ArrayBuffer>>();
const bucket: UploadBucket = {
  async put(key, body) {
    files.set(key, new Uint8Array(await new Response(body).arrayBuffer()));
  },
  async get(key, range) {
    const bytes = files.get(key);
    if (bytes === undefined) return null;
    const part = range === undefined ? bytes : bytes.slice(range.offset, range.offset + range.length);
    return { body: new Response(part).body! };
  },
  async delete(key) {
    files.delete(key);
  },
};

const capabilities = { workload: { driver: "site" }, data: active };
const config: Pick<SiteConfig, "cards" | "backend" | "bucket" | "principalOf"> = {
  cards: { get: (id) => toCard(card(id, { placeId: "place-edge", capabilities })) },
  backend: (id) => sites.get(id)!,
  bucket,
  principalOf: (id) => id,
};
const registry = createRegistry([sitePlugin({ ...config, time: { closed: () => false } } as never)]);

/** `/op/<name>` as the Worker takes it: JSON, or a raw body with its input in a header. */
const server = createServer(async (request, response) => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  const body = Buffer.concat(chunks);
  const header = request.headers["x-kitshn-input"];
  // Another program on the computer can find the port. The CLI always sends an input.
  if (!request.url!.startsWith("/op/") || (header === undefined && body.length === 0))
    return void response.writeHead(404).end();
  const name = request.url!.slice("/op/".length);
  const input = JSON.parse(header === undefined ? body.toString() : String(header)) as object;
  const reply = (status: number, json: unknown) =>
    response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(json));
  // The CLI asks what became of a call whose answer got lost. This server does not know.
  if (name === "command.status") return void request.socket.destroy();
  calls.push(name);
  const broken = cut(`${name} ${JSON.stringify({ ...input, snapshot: undefined })}`);
  if (broken === "before") return void request.socket.destroy();
  try {
    const context = {
      caller: { memberId: "mover" as MemberId, preview: false },
      now: Date.now(),
      body: header === undefined ? null : new Response(body).body,
    };
    const data = await registry.run(registry.prepare(name, input), context);
    if (broken === "after") request.socket.destroy();
    else reply(200, { ok: true, data });
  } catch (error) {
    if (!(error instanceof PluginError)) throw error;
    reply(400, { ok: false, error: { code: error.code, message: error.message } });
  }
});

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "kitshn-copy-site-"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  mkdirSync(join(root, "bin"));
  // The only `kitshn` that the script can find is the CLI of this checkout.
  writeFileSync(
    join(root, "bin/kitshn"),
    `#!${process.execPath}\nimport("${join(import.meta.dirname, "../../../../kitshn/src/v3/bin.ts")}");\n`,
  );
  chmodSync(join(root, "bin/kitshn"), 0o755);
  writeFileSync(join(root, "copy-site.mjs"), script ?? "throw new Error('The guide holds no script.');");
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  rmSync(root, { recursive: true, force: true });
});

it("answers a request of another program without an error", async () => {
  for (const [path, method] of [
    ["/", "GET"],
    ["/op/site.export", "GET"],
    ["/op/site.export", "POST"],
  ] as const)
    expect((await fetch(url + path, { method })).status).toBe(404);
});

async function copy(from: string, to: string) {
  const env = {
    PATH: join(root, "bin"),
    HOME: root,
    TMPDIR: root,
    NODE_COMPILE_CACHE: join(root, "cache"),
    KITSHN_SERVER: url,
    KITSHN_TOKEN: "mover:secret",
  };
  calls = [];
  const done = await promisify(execFile)(process.execPath, [join(root, "copy-site.mjs"), from, to], {
    env,
  }).then(
    ({ stdout }) => ({ code: 0, out: stdout }),
    (error: { code: number; stderr: string }) => ({ code: error.code, out: error.stderr }),
  );
  return { ...done, names: calls };
}
const exported = async (id: string): Promise<SiteSnapshot> => (await sites.get(id)!.exportSite())!;
/** What the page of the Site gets under this address. */
async function page(cardId: string, path: string) {
  const visit = {
    kind: "site",
    cardId: cardId as CardId,
    config: active,
    paused: false,
    everyoneUses: false,
    everyoneLevel: "view",
    logins: { plain: false, passkey: false },
    caller: {
      signedIn: false,
      principalId: null,
      leafId: "everyone",
      kind: "everyone",
      sets: [],
      level: "view",
    },
  };
  const runtime = { login: null, backend: () => sites.get(cardId)!, bucket, unavailable: "" };
  const request = new Request(`https://site.example.com${path}`);
  const response = await routeActiveSite(request, visit as never, runtime as never);
  expect(response.status).toBe(200);
  return Buffer.from(await response.arrayBuffer());
}

/** Puts a file into the old Site, as its author sent it a while ago. */
async function seed(id: string, filename: string, bytes: Uint8Array, createdBy: string | null, at: number) {
  const { data } = sites.get("old-card")!;
  const r2Key = `files/old-card/_uploads/${id}/${filename}`;
  const contentType = "image/png";
  await bucket.put(r2Key, new Response(bytes.slice()).body!, { contentType, length: bytes.length });
  const upload = { id, r2Key, filename, contentType, sizeBytes: bytes.length, createdBy, createdAt: at };
  expect(data.recordUpload(upload)).toBe("ok");
}

it("copies a Site with its files, although every call fails once, and a further run changes nothing", async () => {
  const big = new Uint8Array(UPLOAD_PART_BYTES + 5).map((_, n) => n % 251);
  await seed("small", "wall.png", new TextEncoder().encode("wall"), "ana", 1000);
  await seed("big", "tower.png", big, null, 2000);
  const row = { collection: "places", version: 3, createdBy: "ana", createdAt: 1500, updatedAt: 1600 };
  const { data } = sites.get("old-card")!;
  data.importSite({
    version: 1,
    kv: [{ scope: "shared", key: "title", value: "Wände", version: 2, updatedAt: 1700, updatedBy: "bob" }],
    rows: ["small", "big"].map((id) => ({
      ...row,
      id: `at-${id}`,
      data: { picture: `/_kitshn/uploads/${id}` },
    })),
  });
  const source = await exported("old-card");

  // Each call loses its connection the first time: a write once it is done, a read before. Then the script runs again.
  const seen = new Set<string>();
  cut = (call) => {
    if (seen.has(call)) return null;
    seen.add(call);
    return WRITES.some((name) => call.startsWith(name)) ? "after" : "before";
  };
  let runs = 0;
  let last: Awaited<ReturnType<typeof copy>>;
  do last = await copy("old-card", "new-card");
  while (last.code !== 0 && ++runs < 20);
  // Two exports, the import, three parts and two files.
  expect([last.code, seen.size, runs]).toEqual([0, 8, 8]);
  expect(last.out).toBe(
    ["kv: 1", "rows: 2", "uploads: 2"]
      .map((part) => `${part} in old-card, ${part.split(" ")[1]} in new-card\n`)
      .join(""),
  );

  expect(await exported("new-card")).toEqual(source);
  expect(await exported("old-card")).toEqual(source);
  for (const { data: fields } of source.rows) {
    const path = fields["picture"] as string;
    expect(Buffer.compare(await page("new-card", path), await page("old-card", path))).toBe(0);
  }
  expect(files.size).toBe(4);
  const attempts = "SELECT object FROM site_receipts_uploads";
  expect(sites.get("new-card")!.data.sql.all(attempts)).toEqual([]);

  // A finished copy only looks: it sends no write at all.
  const again = await copy("old-card", "new-card");
  expect(again).toEqual({ code: 0, out: last.out, names: Array(3).fill("site.export") });
  expect(await exported("new-card")).toEqual(source);
}, 120_000);

it("stops before a Site that holds other data", async () => {
  cut = () => null;
  const { data } = sites.get("busy-card")!;
  const kv = [{ scope: "shared", key: "title", value: "Mine", version: 1, updatedAt: 1, updatedBy: null }];
  data.importSite({ version: 1, kv });
  const before = await exported("busy-card");
  const refused = await copy("old-card", "busy-card");
  expect(refused.code).toBe(1);
  expect(refused.out).toContain("busy-card already holds other keys or rows.");
  expect(refused.names).toEqual(["site.export", "site.export"]);
  expect(await exported("busy-card")).toEqual(before);
}, 60_000);
