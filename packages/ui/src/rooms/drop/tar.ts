// A Compose source bundle in the browser: a POSIX ustar archive (PAX headers for long or non-ASCII paths), gzipped by
// the native `CompressionStream`. The archive is a Blob of parts, so no file is copied into one big buffer.

/**
 * The largest bundle that a drop packs. The Session of `deploy.start` takes any size; the page holds the gzipped bundle
 * in memory, so it stops here. Known limit: revisit if a drop needs more; `kitshn deploy` streams from disk.
 */
export const MAX_BUNDLE_BYTES = 512 * 1024 * 1024;

export interface TarEntry {
  readonly path: string;
  readonly data: Blob | string;
}

export class BundleTooLarge extends Error {}

const BLOCK = 512;
const encoder = new TextEncoder();

function writeText(header: Uint8Array, offset: number, length: number, text: string) {
  header.set(encoder.encode(text).subarray(0, length), offset);
}

/** An octal field: zero-padded digits and a NUL. */
const octal = (value: number, length: number) => `${value.toString(8).padStart(length - 1, "0")}\0`;

function header(name: string, size: number, type: "0" | "x", mtime: number): Uint8Array<ArrayBuffer> {
  const block = new Uint8Array(BLOCK);
  writeText(block, 0, 100, name);
  // Known limit: the browser File API has no POSIX mode, so every file is 0644. A script that needs `+x` runs only
  // after a `RUN chmod +x` in its Dockerfile; revisit if the File API ever exposes the execute bit.
  writeText(block, 100, 8, octal(0o644, 8));
  writeText(block, 108, 8, octal(0, 8));
  writeText(block, 116, 8, octal(0, 8));
  writeText(block, 124, 12, octal(size, 12));
  writeText(block, 136, 12, octal(mtime, 12));
  writeText(block, 148, 8, "        ");
  writeText(block, 156, 1, type);
  writeText(block, 257, 6, "ustar\0");
  writeText(block, 263, 2, "00");
  let sum = 0;
  for (const byte of block) sum += byte;
  writeText(block, 148, 8, `${sum.toString(8).padStart(6, "0")}\0 `);
  return block;
}

/** One PAX record, `<length> <key>=<value>\n`, whose length counts its own digits. */
function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  const bodyLength = encoder.encode(body).length;
  let length = bodyLength + 1;
  while (length !== bodyLength + String(length).length) length = bodyLength + String(length).length;
  return `${length}${body}`;
}

const padding = (size: number) => new Uint8Array((BLOCK - (size % BLOCK)) % BLOCK);

const isPlainName = (path: string) =>
  encoder.encode(path).length <= 100 && [...path].every((c) => c < "\u0080");

/** A path that stays inside the bundle: relative, with no empty, `.` or `..` segment. */
const isInside = (path: string) =>
  path !== "" &&
  !path.startsWith("/") &&
  !path.split("/").some((part) => part === "" || part === "." || part === "..");

/**
 * The tar of `entries`. Throws `BundleTooLarge` before it reads a byte when the files pass `limit`, and refuses a path
 * that would leave the bundle (the machine checks again when it unpacks).
 */
export function tarBlob(entries: readonly TarEntry[], limit = MAX_BUNDLE_BYTES, now = Date.now()): Blob {
  const outside = entries.find((entry) => !isInside(entry.path));
  if (outside !== undefined) throw new Error(`${JSON.stringify(outside.path)} cannot be a path in a bundle.`);
  const blobs = entries.map((entry) => ({
    path: entry.path,
    blob: typeof entry.data === "string" ? new Blob([entry.data]) : entry.data,
  }));
  const total = blobs.reduce((sum, { blob }) => sum + blob.size, 0);
  if (total > limit)
    throw new BundleTooLarge(
      `The files add up to ${Math.ceil(total / 1024 / 1024)} MB; a bundle takes at most ${Math.floor(limit / 1024 / 1024)} MB. Leave out build output and data, or deploy with kitshn deploy.`,
    );
  const mtime = Math.floor(now / 1000);
  const parts: BlobPart[] = [];
  for (const { path, blob } of blobs) {
    if (!isPlainName(path)) {
      const pax = encoder.encode(paxRecord("path", path));
      parts.push(header("PaxHeader", pax.length, "x", mtime), pax, padding(pax.length));
    }
    const name = isPlainName(path) ? path : path.slice(0, 100).replace(/[^\x20-\x7e]/g, "_");
    parts.push(header(name, blob.size, "0", mtime), blob, padding(blob.size));
  }
  parts.push(new Uint8Array(BLOCK * 2));
  return new Blob(parts);
}

/** The gzip of a tar of `entries`, checked against `limit` before and after compression. */
export async function tarGzip(entries: readonly TarEntry[], limit = MAX_BUNDLE_BYTES): Promise<Blob> {
  const tar = tarBlob(entries, limit);
  const gzip = await new Response(tar.stream().pipeThrough(new CompressionStream("gzip"))).blob();
  if (gzip.size > limit)
    throw new BundleTooLarge(
      `The bundle is ${Math.ceil(gzip.size / 1024 / 1024)} MB gzipped; the cap is ${Math.floor(limit / 1024 / 1024)} MB.`,
    );
  return new Blob([gzip], { type: "application/gzip" });
}

/** The first port of an `EXPOSE` line of a Dockerfile, or null. */
export function extractExposePort(dockerfileText: string): number | null {
  for (const raw of dockerfileText.split(/\r?\n/)) {
    const [instruction, ...args] = raw.trim().split(/\s+/);
    if (instruction?.toUpperCase() !== "EXPOSE") continue;
    for (const arg of args) {
      const port = Number(arg.split("/")[0]);
      if (Number.isInteger(port) && port > 0 && port < 65536) return port;
    }
  }
  return null;
}

/**
 * A minimal `compose.yml` for a folder with only a `Dockerfile`. With a port, the app listens there on loopback and
 * kitshn forwards to it; without one, it must serve HTTP on `$KITSHN_DEFAULT_SOCKET` (K-607), so the socket folder is
 * mounted. Known limit: the host port is the container port, so two dropped apps on one machine that listen on the
 * same port collide; the person changes the port in the dialog. Revisit when the machine hands out free host ports.
 */
export function synthesizeComposeYml(port: number | null): string {
  const wiring =
    port === null
      ? [
          "    environment:",
          "      KITSHN_DEFAULT_SOCKET: ${KITSHN_DEFAULT_SOCKET}",
          "    volumes:",
          "      - ${KITSHN_SOCKET_DIR}:${KITSHN_SOCKET_DIR}",
        ]
      : ["    ports:", `      - "127.0.0.1:${port}:${port}"`];
  return ["services:", "  app:", "    build: .", "    restart: unless-stopped", ...wiring, ""].join("\n");
}
