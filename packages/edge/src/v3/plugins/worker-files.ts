// The files of a Worker on their way to Cloudflare, which keeps each one under a name that its sender chooses and never
// compares the two (`deploys/worker-files`). So kitshn makes the name from what the file holds, and lets no other bytes
// pass under it. A file passes in pieces and never lies in memory as a whole.
import { createHash, createHmac, randomUUID } from "node:crypto";
import { contentType } from "@kitshn/core/media";
import { Schema } from "effect";

const LIMIT = 25 * 1024 * 1024;
const contents = {
  sha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  size: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(LIMIT)),
};
export const WorkerFiles = Schema.Array(
  Schema.Struct({ path: Schema.String.check(Schema.isPattern(/^\/[^\0-\x1f]{0,499}$/)), ...contents }),
).check(Schema.isMinLength(1), Schema.isMaxLength(20_000));
/** The line before the bytes of each file in an upload. */
const Head = Schema.fromJsonString(
  Schema.Struct({ ...contents, type: Schema.String.check(Schema.isPattern(/^[ -~]{1,200}$/)) }),
);
type Head = typeof Head.Type;

/** Nobody can guess it, so no file that reached Cloudflare in another way has the name of an approved one. */
const nameOf = (key: Uint8Array, { sha256, type }: Pick<Head, "sha256" | "type">) =>
  createHmac("sha256", key).update(`worker-file\n${sha256}\n${type}`).digest("hex").slice(0, 32);

/** What Cloudflare needs to know of the files, and the path of each name that it asks for. */
export function manifestOf(key: Uint8Array, files: typeof WorkerFiles.Type) {
  const paths = new Map<string, string>();
  const manifest = Object.fromEntries(
    files.map(({ path, sha256, size }) => {
      const hash = nameOf(key, { sha256, type: contentType(path) });
      paths.set(hash, path);
      return [path, { hash, size }];
    }),
  );
  return { manifest, paths };
}

/** The upload as Cloudflare takes it. It breaks off at a file that is not the one that its line names. */
export function checkedUpload(key: Uint8Array, body: ReadableStream<Uint8Array>) {
  const boundary = randomUUID();
  const pieces = parts(key, body, boundary);
  let wrong = false;
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: new ReadableStream<Uint8Array>({
      async pull(controller) {
        const { done, value } = await pieces.next().catch((error: unknown) => {
          wrong = true;
          throw error;
        });
        if (done) controller.close();
        else controller.enqueue(Buffer.from(value));
      },
      cancel: () => void pieces.return(undefined),
    }),
    wrong: () => wrong,
  };
}

async function* parts(key: Uint8Array, body: ReadableStream<Uint8Array>, boundary: string) {
  const reader = body.getReader();
  let held: Uint8Array = new Uint8Array(0);
  const more = async () => {
    const { done, value } = await reader.read();
    if (!done) held = held.length === 0 ? value : Buffer.concat([held, value]);
    return !done;
  };
  while (held.length > 0 || (await more())) {
    let end: number;
    while ((end = held.indexOf(10)) < 0)
      if (held.length > 1000 || !(await more())) throw new Error("wrong file");
    const head = Schema.decodeUnknownSync(Head)(Buffer.from(held.subarray(0, end)).toString());
    held = held.subarray(end + 1);
    const name = nameOf(key, head);
    yield `--${boundary}\r\ncontent-disposition: form-data; name="${name}"; filename="${name}"\r\ncontent-type: ${head.type}\r\n\r\n`;
    const hash = createHash("sha256");
    let rest: Uint8Array = new Uint8Array(0);
    for (let left = head.size; left > 0;) {
      if (held.length === 0 && !(await more())) throw new Error("wrong file");
      const piece = held.subarray(0, left);
      held = held.subarray(piece.length);
      left -= piece.length;
      hash.update(piece);
      const ready = Buffer.concat([rest, piece]);
      const whole = left === 0 ? ready.length : ready.length - (ready.length % 3);
      rest = ready.subarray(whole);
      if (whole > 0) yield ready.toString("base64", 0, whole);
    }
    if (hash.digest("hex") !== head.sha256) throw new Error("wrong file");
    yield "\r\n";
  }
  yield `--${boundary}--\r\n`;
}
