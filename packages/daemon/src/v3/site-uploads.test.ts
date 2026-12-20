import { Database } from "bun:sqlite";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ActiveConfig } from "@kitshn/core/active-site";
import { routeActiveSite, type UploadBucket } from "../../../edge/src/v3/shared/site-router.ts";
import { MachineSiteBackend, machineRuntime } from "./plugins/site-active.ts";
import { C, tempFolder } from "./testkit.ts";

const origin = "https://board.example.com";
const config = { uploads: { enabled: true, maxTotalBytes: 20 } } satisfies ActiveConfig;
const caller = {
  signedIn: true,
  principalId: "ana",
  leafId: "ana",
  name: null,
  kind: "person",
  sets: [],
  level: "use",
  passkeyLevel: "use",
  passkey: false,
} as const;

function site(
  edit: (runtime: ReturnType<typeof machineRuntime>) => ReturnType<typeof machineRuntime> = (r) => r,
  maxTotalBytes = 20,
  folder = tempFolder(),
) {
  const backend = new MachineSiteBackend(folder, C("board"));
  const runtime = edit(machineRuntime(backend));
  let principal = "ana";
  const visit = () => ({
    kind: "site",
    config: { uploads: { ...config.uploads, maxTotalBytes } },
    cardId: C("board"),
    paused: false,
    everyoneLevel: null,
    everyoneUses: false,
    logins: { plain: true, passkey: false },
    caller: { ...caller, principalId: principal, leafId: principal },
  });
  const send = (path: string, init: RequestInit & { headers?: Record<string, string> } = {}) =>
    routeActiveSite(
      new Request(origin + "/_kitshn/" + path, {
        ...init,
        headers: { origin, "x-kitshn-requested": "1", ...Object.fromEntries(new Headers(init.headers)) },
      }),
      visit() as never,
      runtime,
    );
  // A body that ends after `sent` bytes, although it declares `declared`.
  const upload = (path: string, declared: number, sent = declared, headers: Record<string, string> = {}) =>
    send(path, {
      method: "POST",
      headers: { "content-length": String(declared), ...headers },
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(sent).fill(97));
          controller.close();
        },
      }),
      duplex: "half",
    } as RequestInit & { headers: Record<string, string> });
  const prepare = async () => {
    const reply = await send("recovery/prepare", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "upload", name: "" }),
    });
    expect(reply.status).toBe(200);
    return ((await reply.json()) as { id: string }).id;
  };
  const pending = () =>
    backend.data.sql.all<{ object: string; started: number }>("SELECT * FROM site_receipts_uploads");
  const as = (name: string) => {
    principal = name;
  };
  // Start an upload whose body never arrives, as a visitor who stalls on purpose.
  const stall = async (declared: number) =>
    void send("recovery/upload", {
      method: "POST",
      headers: { "content-length": String(declared), "x-kitshn-request-id": await prepare() },
      body: new ReadableStream<Uint8Array>({ pull: () => new Promise(() => {}) }),
      duplex: "half",
    } as RequestInit & { headers: Record<string, string> });
  return { backend, runtime, send, upload, prepare, pending, as, stall };
}

describe("recoverable upload attempts", () => {
  it("frees a short attempt at once so its retry and unrelated cleanup proceed", async () => {
    const { backend, send, upload, prepare, pending } = site();
    try {
      const unrelated = (await (await upload("uploads", 2)).json()) as { id: string };
      const handle = await prepare();
      // Stay within the commit rate limit of 30 attempts a minute.
      const now = vi.spyOn(Date, "now");
      for (let n = 0; n < 33; n++) {
        now.mockReturnValue(Date.UTC(2026, 0, 1) + n * 3000);
        expect((await upload("recovery/upload", 9, 5, { "x-kitshn-request-id": handle })).status).toBe(400);
      }
      now.mockRestore();
      expect(pending()).toEqual([]);
      expect((await upload("recovery/upload", 9, 9, { "x-kitshn-request-id": handle })).status).toBe(201);
      expect((await send("uploads/" + unrelated.id, { method: "DELETE" })).status).toBe(204);
    } finally {
      backend.close();
    }
  });

  it("fences earlier unfinished attempts of the same handle when it stages again", async () => {
    let hang = 2;
    const { backend, upload, prepare, pending } = site((runtime) => {
      const bucket = runtime.bucket!;
      return {
        ...runtime,
        bucket: {
          ...bucket,
          // Two requests end without a reply, so their catch never runs.
          put: (key, body, options) => (hang-- > 0 ? new Promise(() => {}) : bucket.put(key, body, options)),
        },
      };
    });
    try {
      const handle = await prepare();
      for (let n = 0; n < 2; n++) void upload("recovery/upload", 9, 9, { "x-kitshn-request-id": handle });
      await expect.poll(() => pending().length).toBe(2);
      // The first sweep removes the first attempt, but the second still holds 9 bytes until this
      // stage fences it. The 12-byte retry fits only after a second sweep.
      expect((await upload("recovery/upload", 12, 12, { "x-kitshn-request-id": handle })).status).toBe(201);
      expect(pending()).toEqual([]);
    } finally {
      backend.close();
    }
  });

  it("keeps the slot of a storage failure until the bucket confirms the object is gone", async () => {
    let fail = true;
    let deletes = true;
    const stored = new Set<string>();
    const { backend, upload, prepare, pending } = site((runtime) => {
      const bucket = runtime.bucket!;
      const flaky: UploadBucket = {
        async put(key, body, options) {
          await bucket.put(key, body, options);
          stored.add(key);
          // The object committed, but the reply was lost.
          if (fail) throw new Error("connection reset");
        },
        get: (key, range) => bucket.get(key, range),
        async delete(key) {
          if (!deletes) throw new Error("bucket down");
          stored.delete(key);
          await bucket.delete(key);
        },
      };
      return { ...runtime, bucket: flaky };
    });
    try {
      const handle = await prepare();
      const attempt = () => upload("recovery/upload", 9, 9, { "x-kitshn-request-id": handle });
      deletes = false;
      expect((await attempt()).status).toBe(502);
      expect(stored.size).toBe(1);
      expect(pending()).toEqual([expect.objectContaining({ started: 0 })]);
      deletes = true;
      expect((await attempt()).status).toBe(502);
      fail = false;
      expect((await attempt()).status).toBe(201);
      expect(stored.size).toBe(1);
      expect(pending()).toEqual([]);
    } finally {
      backend.close();
    }
  });

  it("stores a plain upload while an older backend lacks the cleanup calls", async () => {
    const { backend, upload } = site((runtime) => {
      const current = runtime.backend()!;
      // A Durable Object from the previous version rejects a call it does not implement.
      const older = new Proxy(current, {
        get: (target, name, receiver) =>
          name === "retireUploads"
            ? () => Promise.reject(new TypeError("The RPC receiver does not implement the method."))
            : Reflect.get(target, name, receiver),
      });
      return { ...runtime, backend: () => older };
    });
    try {
      expect((await upload("uploads", 3)).status).toBe(201);
    } finally {
      backend.close();
    }
  });

  it("refuses only the actor that holds its share of receipts, and limits each visitor's commits", async () => {
    const { backend, upload, prepare, as } = site();
    const recoverable = async () =>
      upload("recovery/upload", 1, 1, { "x-kitshn-request-id": await prepare() });
    try {
      expect((await recoverable()).status).toBe(201);
      backend.data.sql.all("UPDATE site_receipts_actors SET items=1000");
      const refused = await recoverable();
      expect([refused.status, await refused.json()]).toMatchObject([
        429,
        { error: { code: "recovery-limit" } },
      ]);
      expect((await upload("uploads", 1)).status).toBe(201);
      as("bob");
      expect((await recoverable()).status).toBe(201);
      const handle = await prepare();
      const statuses = [];
      // Bob has spent one of his 30 commits this minute.
      for (let n = 0; n < 29; n++)
        statuses.push((await upload("recovery/upload", 2, 1, { "x-kitshn-request-id": handle })).status);
      expect(new Set(statuses)).toEqual(new Set([400]));
      expect((await upload("recovery/upload", 1, 1, { "x-kitshn-request-id": handle })).status).toBe(429);
    } finally {
      backend.close();
    }
  });

  it("keeps one visitor's stalled uploads from blocking other visitors and the owner's deletion", async () => {
    const { backend, send, upload, prepare, pending, as, stall } = site(undefined, 1000);
    const now = vi.spyOn(Date, "now");
    try {
      const file = (await (await upload("uploads", 1)).json()) as { id: string };
      as("mallory");
      // Stay within the per-visitor rate limits.
      for (let n = 0; n < 32; n++) {
        now.mockReturnValue(Date.UTC(2026, 0, 1) + n * 4000);
        await stall(1);
      }
      await expect.poll(() => pending().length).toBeGreaterThan(0);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(pending().length).toBeLessThanOrEqual(4);
      as("bob");
      expect((await upload("recovery/upload", 1, 1, { "x-kitshn-request-id": await prepare() })).status).toBe(
        201,
      );
      as("ana");
      expect((await send("uploads/" + file.id, { method: "DELETE" })).status).toBe(204);
    } finally {
      now.mockRestore();
      backend.close();
    }
  });

  it("charges a visitor's stalled bytes to that visitor alone", async () => {
    const { backend, upload, prepare, pending, as, stall } = site(undefined, 200);
    try {
      expect((await upload("uploads", 1)).status).toBe(201);
      as("mallory");
      for (let n = 0; n < 4; n++) await stall(45);
      await expect.poll(() => pending().length).toBe(4);
      expect((await upload("uploads", 30)).status).toBe(413);
      as("bob");
      expect(
        (await upload("recovery/upload", 10, 10, { "x-kitshn-request-id": await prepare() })).status,
      ).toBe(201);
      expect((await upload("uploads", 10)).status).toBe(201);
    } finally {
      backend.close();
    }
  });

  it("keeps the cleanup of a dropped upload alive past the client", async () => {
    const waited: Promise<unknown>[] = [];
    const { backend, send, prepare, pending } = site((runtime) => ({
      ...runtime,
      waitUntil: (work) => void waited.push(work),
    }));
    try {
      const handle = await prepare();
      // The client disconnects after a few bytes, so its body errors.
      const reply = send("recovery/upload", {
        method: "POST",
        headers: { "content-length": "9", "x-kitshn-request-id": handle },
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(3));
            controller.error(new Error("client disconnected"));
          },
        }),
        duplex: "half",
      } as RequestInit & { headers: Record<string, string> });
      expect(waited).toHaveLength(1);
      await Promise.all(waited);
      expect(pending()).toEqual([]);
      await reply;
    } finally {
      backend.close();
    }
  });

  it("opens a staging table made by an earlier build without its newer columns", async () => {
    const folder = tempFolder();
    const old = new Database(join(folder, "site.db"), { create: true });
    old.exec(
      "CREATE TABLE site_receipts_uploads (object TEXT PRIMARY KEY, bytes INTEGER NOT NULL, started INTEGER NOT NULL) WITHOUT ROWID",
    );
    old.close();
    const { backend, upload, prepare } = site(undefined, 20, folder);
    try {
      expect((await upload("recovery/upload", 3, 3, { "x-kitshn-request-id": await prepare() })).status).toBe(
        201,
      );
    } finally {
      backend.close();
    }
  });
});
