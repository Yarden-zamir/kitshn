import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { checkedUpload, manifestOf } from "./worker-files.ts";

const KEY = new Uint8Array(32);
const MB = 1024 * 1024;
const TYPE = "text/html; charset=utf-8";
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const head = (bytes: Uint8Array, more: object = {}) =>
  Buffer.from(JSON.stringify({ sha256: sha(bytes), size: bytes.length, type: TYPE, ...more }) + "\n");
/** The body in pieces of `size`, so a line and a file can end anywhere in a piece. */
const inPieces = (all: Uint8Array, size: number) => {
  let at = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (at >= all.length) return controller.close();
      controller.enqueue(all.subarray(at, (at += size)));
    },
  });
};
const text = (body: ReadableStream<Uint8Array>) => new Response(body).text();

describe("the files of a Worker on their way to Cloudflare", () => {
  it.each([1, 2, 3, 7, 64, 100_000])("passes each file whole, in pieces of %i", async (size) => {
    const files = [0, 1, 2, 3, 500].map((length) => Buffer.from("é".repeat(length)));
    const all = Buffer.concat(files.flatMap((bytes) => [head(bytes), bytes]));
    const upload = checkedUpload(KEY, inPieces(all, size));
    const form = await new Response(await text(upload.body), {
      headers: { "content-type": upload.contentType },
    }).formData();
    const { manifest } = manifestOf(
      KEY,
      files.map((bytes, index) => ({ path: `/${index}.html`, sha256: sha(bytes), size: bytes.length })),
    );
    for (const [index, bytes] of files.entries()) {
      const part = form.get(manifest[`/${index}.html`]!.hash) as File;
      expect(part.type).toBe(TYPE);
      expect(Buffer.from(await part.text(), "base64")).toEqual(bytes);
    }
  });

  it.each([
    ["other bytes", Buffer.concat([head(Buffer.from("one")), Buffer.from("two")])],
    ["too few bytes", Buffer.concat([head(Buffer.from("one")), Buffer.from("on")])],
    [
      "a size that is not the size of the file",
      Buffer.concat([head(Buffer.from("one"), { size: 2 }), Buffer.from("one")]),
    ],
    [
      "a type that adds a line",
      Buffer.concat([head(Buffer.from("one"), { type: "a\r\nb" }), Buffer.from("one")]),
    ],
    ["no line before the file", Buffer.from("x".repeat(5000))],
  ])("breaks off at %s, before Cloudflare has the end", async (_, all) => {
    const upload = checkedUpload(KEY, inPieces(all, 2));
    const seen: string[] = [];
    const reading = (async () => {
      for await (const piece of upload.body) seen.push(Buffer.from(piece).toString());
    })();
    await expect(reading).rejects.toThrow();
    expect(upload.wrong()).toBe(true);
    expect(seen.join("")).not.toContain("--\r\n");
  });

  it("holds only small parts of several files of 25 MB that pass at once", async () => {
    const bytes = Buffer.alloc(25 * MB, 7);
    const line = head(bytes);
    let ahead = 0;
    let most = 0;
    await Promise.all(
      Array.from({ length: 6 }, async () => {
        let given = 0;
        let taken = 0;
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (given === 0) controller.enqueue(line);
            if (given >= bytes.length) return controller.close();
            const piece = bytes.subarray(given, given + 65_536);
            given += piece.length;
            ahead += piece.length;
            most = Math.max(most, ahead);
            controller.enqueue(piece);
          },
        });
        for await (const piece of checkedUpload(KEY, body).body) {
          const plain = piece.length > 1000 ? (piece.length * 3) / 4 : 0;
          taken += plain;
          ahead -= plain;
        }
        expect(taken).toBeGreaterThan(bytes.length - 1000);
      }),
    );
    expect(most).toBeLessThan(2 * MB);
  });
});
