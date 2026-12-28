// K-1813: the restic REST protocol (v1 and v2 lists) over the R2 binding, below `backups/<repository>/`. The Worker
// serves it on `/connect/backups/<repository>/<restic path>` after K-1814 allowed the machine (worker.ts). The key
// layout is the one of kitshn 2, so the repositories that it wrote stay readable.

/** restic asks for this list format, and reads the list as v2 only when the answer has this type. */
export const RESTIC_V2 = "application/vnd.x.restic.rest.v2";

/** The folders of a repository; `config` is the one file outside them. */
const RESTIC_TYPES: ReadonlySet<string> = new Set(["data", "keys", "locks", "snapshots", "index"]);
/** restic names every file but `config` by the SHA-256 of its content, in hex. */
const OBJECT_NAME = /^[0-9a-f]{64}$/;

/**
 * K-1813: the largest restic upload. restic writes packs of about 32 MiB (`PACK_MIB`); the limit stays under the
 * 100 MB request body limit of Cloudflare.
 */
export const RESTIC_BODY_LIMIT_BYTES = 95 * 1000 ** 2;

/** The part of an R2 bucket that the restic protocol uses. */
export type ResticBucket = Pick<R2Bucket, "head" | "get" | "put" | "delete" | "list">;

/** The R2 key of one restic file, the R2 prefix of one restic folder, or the repository itself. */
export type ResticTarget =
  | { readonly kind: "repository" }
  | { readonly kind: "file"; readonly key: string }
  | { readonly kind: "folder"; readonly prefix: string };

/**
 * The target of a restic path (the part after `/connect/backups/<repository>`), or null for any path outside the
 * protocol. `repository` must already be a card id: it has no `/` and no `.`, so no path leaves its prefix.
 */
export function resticTarget(repository: string, path: string): ResticTarget | null {
  if (path === "" || path === "/") return { kind: "repository" };
  if (!path.startsWith("/")) return null;
  const base = `backups/${repository}/`;
  // A folder list ends with `/` (`/data/`); every other empty part is a path outside the protocol.
  const parts = path.slice(1).split("/");
  if (parts.at(-1) === "" && parts.length === 2) parts.pop();
  if (parts.length === 1 && parts[0] === "config") return { kind: "file", key: `${base}config` };
  const [type = "", name] = parts;
  if (!RESTIC_TYPES.has(type)) return null;
  if (parts.length === 1) return { kind: "folder", prefix: `${base}${type}/` };
  if (parts.length === 2 && name !== undefined && OBJECT_NAME.test(name))
    return { kind: "file", key: `${base}${type}/${name}` };
  return null;
}

/** `bytes=<start>-<end>` or `bytes=<start>-`; null for any other form, which restic does not send. */
export function parseRange(header: string): { offset: number; length?: number } | null {
  if (!header.startsWith("bytes=")) return null;
  const [start = "", end = "", ...more] = header.slice("bytes=".length).split("-");
  if (more.length > 0) return null;
  const offset = Number(start);
  if (start === "" || !Number.isSafeInteger(offset) || offset < 0) return null;
  if (end === "") return { offset };
  const last = Number(end);
  if (!Number.isSafeInteger(last) || last < offset) return null;
  return { offset, length: last - offset + 1 };
}

const plain = (body: string, status: number, headers: HeadersInit = {}) => {
  const answer = new Response(body, { status, headers });
  answer.headers.set("content-type", "text/plain; charset=utf-8");
  return answer;
};

async function list(bucket: ResticBucket, prefix: string, request: Request): Promise<Response> {
  const files: { name: string; size: number }[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix, ...(cursor === undefined ? {} : { cursor }) });
    for (const object of page.objects) {
      const name = object.key.slice(prefix.length);
      if (!name.includes("/")) files.push({ name, size: object.size });
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor !== undefined);
  return request.headers.get("accept")?.includes(RESTIC_V2)
    ? Response.json(files, { headers: { "content-type": RESTIC_V2 } })
    : Response.json(
        files.map((file) => file.name),
        { headers: { "content-type": "application/vnd.x.restic.rest.v1" } },
      );
}

async function read(bucket: ResticBucket, key: string, request: Request): Promise<Response> {
  const header = request.headers.get("range");
  const range = header === null ? null : parseRange(header);
  if (header !== null && range === null)
    return plain("kitshn reads only bytes=<start>-<end> and bytes=<start>-.", 416);
  // restic refuses a body whose Content-Length is not the length it asked for. no-transform keeps the Cloudflare
  // edge from compressing the body, which would drop the length.
  const headers = new Headers({
    "cache-control": "no-transform",
    "content-type": "application/octet-stream",
  });
  if (range === null || range.offset === 0) {
    // restic asks for `bytes=0-` to read a whole file, and treats 416 as a permanent error; like Go's
    // http.ServeContent (rest-server), answer 200 with Content-Length: 0 for any range on an empty file.
    const object = await bucket.get(key, range?.length === undefined ? {} : { range });
    if (object === null) return plain("Not found.", 404);
    if (object.size === 0) {
      headers.set("content-length", "0");
      return new Response(null, { status: 200, headers });
    }
    const length = range?.length === undefined ? object.size : Math.min(range.length, object.size);
    headers.set("content-length", String(length));
    if (range === null) return new Response(object.body, { headers });
    headers.set("content-range", `bytes 0-${Math.max(length - 1, 0)}/${object.size}`);
    return new Response(object.body, { status: 206, headers });
  }
  const head = await bucket.head(key);
  if (head === null) return plain("Not found.", 404);
  if (head.size === 0) {
    headers.set("content-length", "0");
    return new Response(null, { status: 200, headers });
  }
  if (range.offset >= head.size) {
    headers.set("content-range", `bytes */${head.size}`);
    return plain("The range starts after the end of the file.", 416, headers);
  }
  const length = Math.min(range.length ?? head.size, head.size - range.offset);
  const object = await bucket.get(key, { range: { offset: range.offset, length } });
  if (object === null) return plain("Not found.", 404);
  headers.set("content-length", String(length));
  headers.set("content-range", `bytes ${range.offset}-${range.offset + length - 1}/${head.size}`);
  return new Response(object.body, { status: 206, headers });
}

/**
 * R2 keeps a file only with the content that its name says, so a second upload changes nothing. `config` has no such
 * name: the first one stays.
 */
async function write(bucket: ResticBucket, key: string, request: Request): Promise<Response> {
  const header = request.headers.get("content-length");
  const size = Number(header);
  if (header === null || request.body === null || !Number.isSafeInteger(size) || size < 0)
    return plain("Send the file with a Content-Length.", 411);
  if (size > RESTIC_BODY_LIMIT_BYTES)
    return plain(`kitshn takes restic files of at most ${RESTIC_BODY_LIMIT_BYTES} bytes.`, 413);
  const name = key.split("/").at(-1)!;
  const named = OBJECT_NAME.test(name);
  if (!named && (await bucket.head(key)) !== null) return plain("This repository has a config already.", 403);
  // A stream of a fixed length lets R2 take the body as it comes, so the Worker holds no pack in memory.
  const { readable, writable } = new FixedLengthStream(size);
  try {
    await Promise.all([
      bucket.put(key, readable, named ? { sha256: name } : { onlyIf: new Headers({ "if-none-match": "*" }) }),
      request.body.pipeTo(writable),
    ]);
  } catch (error) {
    return plain(`The file did not reach R2: ${String(error)}`, 400);
  }
  return new Response(null, { status: 200 });
}

/** K-1813: one restic request on the repository `repository` (a card id). */
export async function serveRestic(
  bucket: ResticBucket,
  repository: string,
  path: string,
  request: Request,
): Promise<Response> {
  const target = resticTarget(repository, path);
  if (target === null) return plain("Not a restic path.", 404);
  const { method } = request;
  // `restic init` asks the server to make the repository (`POST /?create=true`); R2 needs no folders.
  if (target.kind === "repository")
    return method === "POST" ? new Response(null, { status: 200 }) : plain("Use POST.", 405);
  if (target.kind === "folder")
    return method === "GET" ? list(bucket, target.prefix, request) : plain("Use GET.", 405);
  switch (method) {
    case "HEAD": {
      const head = await bucket.head(target.key);
      return head === null
        ? new Response(null, { status: 404 })
        : new Response(null, { headers: { "content-length": String(head.size) } });
    }
    case "GET":
      return read(bucket, target.key, request);
    case "POST":
      return write(bucket, target.key, request);
    case "DELETE":
      await bucket.delete(target.key);
      return new Response(null, { status: 200 });
    default:
      return plain("Not a restic method.", 405);
  }
}
