import { runInDurableObject } from "cloudflare:test";
import { safeFilename, type ActiveConfig } from "@kitshn/core/active-site";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SAMPLES, jpeg } from "../../core/src/photo-samples.ts";
import worker from "../src/v3/worker.ts";
import { accessToken, stubAccessCerts } from "./access.ts";
import { runAlarm } from "./alarm.ts";
import { UPLOADS, add, bytesOf, file, object, objects, shaOf, site, sqlOf, uploads } from "./site-files.ts";
import { kernel, made, op, person, v3Env, wire } from "./worker.ts";

/** What a visitor uploads through the page of a Site: the place goes out of a photo or video, and the name stays. */

beforeEach(() => stubAccessCerts());
afterEach(() => vi.restoreAllMocks());

const FORMATS = Object.entries(SAMPLES);
const NAME = "תמונה 1.jpg";

/** A page where Ana may upload. */
async function page(name: string, active: ActiveConfig = UPLOADS) {
  const { host, cardId } = await site(name, active);
  const ana = `ana-${name}@example.com`;
  await wire(cardId, await person(ana), "use");
  const aud = `aud-${host}`;
  await runInDurableObject(kernel(), (_, state) => {
    state.storage.sql.exec(
      "INSERT OR IGNORE INTO cf_objects (kind, key, desired, applied) VALUES ('access_app', ?, NULL, ?)",
      `host-app:${host}`,
      JSON.stringify({ id: `app-${host}`, aud }),
    );
  });
  const call = async (path: string, init: RequestInit = {}) =>
    worker.fetch(
      new Request(`https://${host}${path}`, {
        ...init,
        headers: {
          cookie: `__Host-kitshn-login-token=${await accessToken(aud, { email: ana })}`,
          origin: `https://${host}`,
          "x-kitshn-requested": "1",
          ...(init.headers as Record<string, string>),
        },
      }),
      v3Env,
    );
  const upload = async (body: BodyInit, length: number, headers: object = {}, path = "uploads") => {
    const response = await call(`/_kitshn/${path}`, {
      method: "POST",
      body,
      headers: {
        // The first bytes of a file decide what it is, not what the client says.
        "content-type": "text/plain",
        "content-length": String(length),
        "x-kitshn-filename": encodeURIComponent(NAME),
        ...headers,
      },
    });
    return { status: response.status, body: (await response.json()) as Record<string, string> };
  };
  /** What makes an upload the same one when it comes again. */
  const handle = async () => {
    const prepared = await call("/_kitshn/recovery/prepare", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "upload", name: "" }),
    });
    return { "x-kitshn-request-id": ((await prepared.json()) as { id: string }).id };
  };
  const download = async (url: string) => {
    const response = await call(url);
    return { bytes: new Uint8Array(await response.arrayBuffer()), headers: response.headers };
  };
  return { cardId, handle, upload, download };
}

describe("all uploads of a Site together", () => {
  /** The Site holds this many files and bytes already. */
  const holds = (cardId: string, items: number, bytes: number) =>
    sqlOf(cardId, (sql) =>
      sql.exec("INSERT OR REPLACE INTO site_usage (scope, items, bytes) VALUES ('', ?, ?)", items, bytes),
    );
  const GB = 1_000_000_000;

  it("have no limit when the recipe sets none", async () => {
    const { cardId, handle, upload } = await page("sum-none");
    await holds(cardId, 10_000, 20 * GB);
    expect((await upload("abc", 3)).status).toBe(201);
    expect((await upload("abc", 3, await handle(), "recovery/upload")).status).toBe(201);
    expect((await add(file(cardId, "abc"), "abc")).ok).toBe(true);
    expect((await op("site.uploads_stats", { cardId })).data).toEqual({
      count: 10_003,
      totalBytes: 20 * GB + 9,
    });
  });

  it.each([
    ["more than an older version took", 2 * GB],
    ["the most that an older version took", 1024 ** 3],
  ])("keep the limit of the recipe, %s", async (_, maxTotalBytes) => {
    const { cardId, upload } = await page(`sum-${maxTotalBytes}`, {
      uploads: { enabled: true, maxTotalBytes },
    });
    await holds(cardId, 10_000, maxTotalBytes - 3);
    expect((await upload("abcd", 4)).status).toBe(413);
    expect((await upload("abc", 3)).status).toBe(201);
    expect((await upload("a", 1)).status).toBe(413);
    expect(await objects(cardId)).toHaveLength(1);
  });
});

describe("a photo or video of a visitor", () => {
  it("comes back without its place, with the same length and every other byte, in each format", async () => {
    const { upload, download } = await page("place-gone");
    for (const [format, make] of FORMATS) {
      const photo = make(false);
      const { status, body } = await upload(photo, photo.length);
      expect([status, body["sizeBytes"]], format).toEqual([201, photo.length]);
      const { bytes } = await download(body["url"]!);
      expect(shaOf(bytes), format).toBe(shaOf(make(true)));
      expect(shaOf(bytes), format).not.toBe(shaOf(photo));
    }
  });

  it("comes back the same from a client that sends one byte at a time", async () => {
    const { upload, download } = await page("place-slow");
    const photo = jpeg(false);
    const { readable, writable } = new FixedLengthStream(photo.length);
    const sent = upload(readable, photo.length);
    const writer = writable.getWriter();
    for (let at = 0; at < photo.length; at++) await writer.write(photo.subarray(at, at + 1));
    await writer.close();
    const { bytes } = await download((await sent).body["url"]!);
    expect(shaOf(bytes)).toBe(shaOf(jpeg(true)));
  });

  it("keeps its place, byte for byte, in a Site that says keepLocation", async () => {
    const { upload, download } = await page("place-kept", { uploads: { enabled: true, keepLocation: true } });
    for (const [format, make] of FORMATS) {
      const photo = make(false);
      const { bytes } = await download((await upload(photo, photo.length)).body["url"]!);
      expect(shaOf(bytes), format).toBe(shaOf(photo));
    }
  });

  it("is stored as it came when it is damaged or no photo", async () => {
    const { upload, download } = await page("place-broken");
    for (const bytes of [jpeg(false).subarray(0, 120), bytesOf("GPSLatitude=52.3731"), Uint8Array.of(0xff)]) {
      const { status, body } = await upload(bytes, bytes.length);
      expect(status).toBe(201);
      expect((await download(body["url"]!)).bytes).toEqual(new Uint8Array(bytes));
    }
  });

  it("is found again when the same upload comes twice, because its digest is that of the bytes that came", async () => {
    const { cardId, handle, upload, download } = await page("place-again");
    const again = await handle();
    const photo = jpeg(false);
    const send = (bytes: Uint8Array<ArrayBuffer>) => upload(bytes, bytes.length, again, "recovery/upload");
    const first = await send(photo);
    expect(first.status).toBe(201);
    expect(await send(photo)).toEqual({ status: 200, body: first.body });
    // What kitshn stored is another file than what came.
    expect((await send(jpeg(true))).status).toBe(409);
    expect(shaOf((await download(first.body["url"]!)).bytes)).toBe(shaOf(jpeg(true)));
    expect(await objects(cardId)).toHaveLength(1);
  });

  it("keeps the bytes that somebody approved when an operation stores it", async () => {
    const { cardId } = await site("place-operation");
    for (const [format, make] of FORMATS) {
      const photo = make(false);
      const input = file(cardId, "", { id: format, sizeBytes: photo.length, sha256: shaOf(photo) });
      expect((await add(input, photo)).ok, format).toBe(true);
      const { data } = await op("site.upload_read", { cardId, id: format });
      expect(shaOf(Buffer.from(data!["base64"] as string, "base64")), format).toBe(shaOf(photo));
    }
  });
});

describe("the name of a file", () => {
  it("comes back in its own letters: in the answer, the list, the download and the event, but not in the key", async () => {
    const { cardId, upload, download } = await page("name-letters");
    const subscriptionId = await made(
      "subscriptions.create",
      {
        on: "site.uploaded",
        where: { subject: cardId },
        handler: { kind: "op", op: "site.kv_set", input: { cardId, key: "seen", value: 1 } },
      },
      "subscriptionId",
    );
    const { body } = await upload(bytesOf("x"), 1, { "content-type": "image/jpeg" });
    expect(body["filename"]).toBe(NAME);
    expect(await uploads(cardId)).toMatchObject([{ filename: NAME }]);
    expect(await objects(cardId)).toEqual([`files/${cardId}/_uploads/${body["id"]}/______1.jpg`]);
    const { headers } = await download(body["url"]!);
    expect(headers.get("content-disposition")).toBe(
      `inline; filename="______1.jpg"; filename*=UTF-8''${encodeURIComponent(NAME)}`,
    );
    await runAlarm(object(cardId));
    const deliveries = (await op("deliveries.list", { subscriptionId })).data?.["deliveries"];
    expect(deliveries).toMatchObject([{ event: { data: { filename: NAME } } }]);
  });

  it("holds nothing that breaks a header, whatever the client sends", async () => {
    const { upload, download } = await page("name-odd");
    for (const [sent, name] of [
      [encodeURIComponent('a"; x="\r\nset-cookie: a=1\u202e.txt'), "a; xset-cookie: a1.txt"],
      ["%ff%", "%ff%"],
      [encodeURIComponent("写".repeat(300) + ".heic"), "写".repeat(65) + ".heic"],
    ]) {
      const { status, body } = await upload(bytesOf("x"), 1, { "x-kitshn-filename": sent });
      expect([status, body["filename"]]).toEqual([201, name]);
      const { headers } = await download(body["url"]!);
      expect(headers.get("set-cookie")).toBeNull();
      expect(headers.get("content-disposition")).toMatch(
        /^inline; filename="[\w.-]+"; filename\*=UTF-8''[\w.%~-]+$/,
      );
    }
  });

  it("finds an upload again that began before an update, when a name had only safe letters", async () => {
    const { handle, upload } = await page("name-again");
    for (const name of [NAME, "O'Brien.jpg", "写".repeat(70) + ".heic"]) {
      const request = await handle();
      const send = (sent: string) =>
        upload(
          bytesOf("x"),
          1,
          { ...request, "x-kitshn-filename": encodeURIComponent(sent) },
          "recovery/upload",
        );
      const { body } = await send(safeFilename(name));
      expect(await send(name), name).toEqual({ status: 200, body });
    }
  });

  it("stays as it is for a file that was stored before", async () => {
    const { cardId, download } = await page("name-old");
    const key = `files/${cardId}/_uploads/old/_____.jpg`;
    await v3Env.BUCKET!.put(key, jpeg(false));
    await sqlOf(cardId, (sql) =>
      sql.exec(
        "INSERT INTO uploads VALUES ('old', ?, '_____.jpg', 'image/jpeg', ?, NULL, 1)",
        key,
        jpeg(false).length,
      ),
    );
    const { bytes, headers } = await download("/_kitshn/uploads/old");
    expect(shaOf(bytes)).toBe(shaOf(jpeg(false)));
    expect(headers.get("content-disposition")).toContain('filename="_____.jpg"');
  });
});
