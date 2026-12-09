import { createHash, randomUUID } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { dropDrainer } from "./drops.ts";
import { tempFolder } from "./testkit.ts";

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const text = (value: string) => new TextEncoder().encode(value);

/**
 * A kitshn with drops for this machine. It answers the list, the downloads and the acks, and records each request with
 * what the inbox held at that moment, so a test sees that the ack came after the file was in place.
 */
function fakeKitshn(files: Record<string, Uint8Array>, options: { corrupt?: string } = {}) {
  const drops = Object.entries(files).map(([filename, bytes]) => ({
    id: randomUUID(),
    filename,
    size: bytes.byteLength,
    sha256: sha(bytes),
    sender: "ana",
    createdAt: 1,
    expiresAt: 2,
  }));
  const inbox = join(tempFolder(), "inbox");
  const requests: { method: string; path: string; inbox: string[]; headers: Headers }[] = [];
  const pending = new Set<string>(drops.map((drop) => drop.id));
  const listing = () =>
    readdirSync(inbox, { withFileTypes: true }).flatMap((entry) => (entry.isFile() ? [entry.name] : []));
  const fetcher = (async (input: URL | string, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    let held: string[] = [];
    try {
      held = listing().sort();
    } catch {
      // No inbox yet.
    }
    requests.push({ method, path: url.pathname, inbox: held, headers: new Headers(init?.headers) });
    // A wakeup during a pull must not see an answer before the pull that runs ends.
    await new Promise((resolve) => setTimeout(resolve, 5));
    if (url.pathname === "/connect/drops")
      return Response.json({ drops: drops.filter((drop) => pending.has(drop.id)) });
    const id = url.pathname.slice("/connect/drops/".length);
    const drop = drops.find((each) => each.id === id);
    if (drop === undefined || !pending.has(id)) return new Response("no", { status: 404 });
    if (method === "DELETE") {
      pending.delete(id);
      return Response.json({ ok: true });
    }
    const bytes = files[drop.filename]!;
    // The same length with other bytes: only the SHA-256 tells them apart.
    if (drop.filename === options.corrupt) return new Response(new Uint8Array(bytes.byteLength));
    return new Response(bytes);
  }) as typeof fetch;
  const notes: string[] = [];
  const logs: string[] = [];
  const drainer = dropDrainer({
    identity: { server: "https://kit.example.com", clientId: "cid", clientSecret: "secret" },
    inbox,
    swept: Promise.resolve(),
    notify: (title, body) => void notes.push(`${title}: ${body}`),
    log: (line) => void logs.push(line),
    fetch: fetcher,
  });
  return { drops, inbox, requests, pending, notes, logs, drainer, listing };
}

describe("offline drops", () => {
  it("writes each drop into a 0700 inbox, notifies, and acks only after the file is in place", async () => {
    const files = { "photo.jpg": new Uint8Array(70_000).fill(7), "notes.txt": text("hi") };
    const kitshn = fakeKitshn(files);
    kitshn.drainer.ready();
    await kitshn.drainer.idle();
    expect(kitshn.listing().sort()).toEqual(["notes.txt", "photo.jpg"]);
    expect(readFileSync(join(kitshn.inbox, "photo.jpg"))).toEqual(Buffer.from(files["photo.jpg"]));
    if (process.platform !== "win32") expect(statSync(kitshn.inbox).mode & 0o777).toBe(0o700);
    expect(kitshn.pending.size).toBe(0);
    for (const drop of kitshn.drops) {
      const ack = kitshn.requests.find(
        (request) => request.method === "DELETE" && request.path.endsWith(drop.id),
      );
      expect(ack?.inbox).toContain(drop.filename);
    }
    expect(kitshn.requests.every((request) => request.headers.get("cf-access-client-id") === "cid")).toBe(
      true,
    );
    expect(kitshn.notes.sort()).toEqual([
      "kitshn: file received: notes.txt (2 bytes) from ana",
      "kitshn: file received: photo.jpg (70000 bytes) from ana",
    ]);
    expect(kitshn.logs).toContain("offline drop received: notes.txt (2 bytes) from ana");
  });

  it("keeps a drop whose bytes have another SHA-256: no file, no .part, no ack", async () => {
    const kitshn = fakeKitshn(
      { "bad.bin": text("the bytes"), "good.txt": text("ok") },
      { corrupt: "bad.bin" },
    );
    kitshn.drainer.ready();
    await kitshn.drainer.idle();
    expect(readdirSync(kitshn.inbox)).toEqual(["good.txt"]);
    const bad = kitshn.drops.find((drop) => drop.filename === "bad.bin")!;
    expect(kitshn.pending).toEqual(new Set([bad.id]));
    expect(
      kitshn.requests.some((request) => request.method === "DELETE" && request.path.endsWith(bad.id)),
    ).toBe(false);
    expect(kitshn.logs.join("\n")).toContain(
      'offline drop "bad.bin" not taken, kitshn keeps it: the SHA-256',
    );
    expect(kitshn.notes).toHaveLength(1);
  });

  it("refuses an unsafe name that kitshn lists, without a download", async () => {
    const kitshn = fakeKitshn({ ".bashrc": text("x") });
    kitshn.drainer.ready();
    await kitshn.drainer.idle();
    expect(kitshn.requests.map((request) => request.method + " " + request.path)).toEqual([
      "GET /connect/drops",
    ]);
    expect(kitshn.pending.size).toBe(1);
  });

  it("runs one pull at a time: wakeups during a pull make one more pull, never a second download", async () => {
    const kitshn = fakeKitshn({ "a.txt": text("a"), "b.txt": text("b") });
    for (let wakeups = 0; wakeups < 5; wakeups++) kitshn.drainer.ready();
    await kitshn.drainer.idle();
    const downloads = kitshn.requests.filter(
      (request) => request.method === "GET" && request.path !== "/connect/drops",
    );
    expect(downloads).toHaveLength(2);
    expect(kitshn.requests.filter((request) => request.path === "/connect/drops")).toHaveLength(2);
    expect(kitshn.listing().sort()).toEqual(["a.txt", "b.txt"]);
  });

  it("logs a failed list and never throws", async () => {
    const logs: string[] = [];
    const drainer = dropDrainer({
      identity: { server: "https://kit.example.com", clientId: "cid", clientSecret: "secret" },
      inbox: join(tempFolder(), "inbox"),
      swept: Promise.resolve(),
      notify: () => {},
      log: (line) => void logs.push(line),
      fetch: (async () => {
        throw new Error("network down");
      }) as unknown as typeof fetch,
    });
    drainer.ready();
    await drainer.idle();
    expect(logs).toEqual(["offline drops not pulled, the next connection tries again: network down"]);
  });
});
