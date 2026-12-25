# Copy a Site with its files

A script or an agent can put files into an [Active Site](active-sites.md) and read them back, without a browser. So it can move or copy a whole Site. To take a live Site from Cloudflare to your machine, [add `runsOn`](places.md#move-a-live-site-to-your-machine) instead.

## Put a file in, read a file back

Both calls need `control` and work for Sites on Cloudflare. For 7 days after a Site moved to a machine, `site.export` and `site.upload_read` with `"beforeMove": true` read what Cloudflare still has. To make a new Site from it, add that field to the calls for the old Card in the script below. The second line reads a file of at most 4 MiB.

```sh
kitshn op site.upload_add --body cat.png "$(jq -n --argjson size "$(wc -c < cat.png)" \
  --arg sha "$(shasum -a 256 cat.png | cut -d ' ' -f 1)" \
  '{cardId: "club", id: "cat-1", filename: "cat.png", contentType: "image/png", sizeBytes: $size, sha256: $sha}')"
kitshn op site.upload_read '{"cardId":"club","id":"cat-1"}' | jq -r .base64 | base64 -d > copy.png
```

- `site.upload_add` stores one file. The file is the raw body. The input names the Card, `filename`, `contentType`, `sizeBytes` and `sha256`. It can also name the `id`, the author (`createdBy`) and the time (`createdAt`). Without them, the file gets a new ID, belongs to the caller and dates from now. An approval covers exactly this file. So kitshn changes nothing in it, and a photo keeps the place where it was taken.
- The same `id` again changes nothing and returns the stored upload. If the name, type, size or author differs, the call is refused.
- The size of a file and the size of all files keep their limits. No event and no handler starts.
- If your access needs several approvals, one request covers a whole copy. `site.export` then also returns `files`, with a ticket for each upload in it. Send that as `copy` with `site.upload_read`, and nobody is asked again for a day. A file that came later needs its own request.
- `site.upload_read` returns a file as `base64`, in parts of at most 4 MiB. If `next` is not null, there is more: pass it as the `offset` of the next call.

## Copy the whole Site

Deploy the new Site with the same Active Site settings. During the copy, nobody may change the old Site or use the new one. Then ask for access to both Cards for an hour. Each Card has its own approval link. If a command prints a review first, add its `--confirm` argument and replace `1h` with the exact end in the review. Skip this step if you already hold `control` on both.

```sh
caller=$(kitshn whoami --json | jq -er '.viewer.memberId')
kitshn access grant old-card "$caller" --level control --until 1h --wait-for-approval 600 \
  --op site.export --op site.upload_read
kitshn access grant new-card "$caller" --level control --until 1h --wait-for-approval 600 \
  --op site.export --op site.import --op site.upload_add
```

Save this script as `copy-site.mjs` and run `node copy-site.mjs old-card new-card`.

```js
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

const [from, to] = process.argv.slice(2);
const folder = mkdtempSync(join(tmpdir(), "copy-site-"));
process.on("exit", () => rmSync(folder, { recursive: true }));

function op(name, input, ...flags) {
  const options = { input: JSON.stringify(input), maxBuffer: 2 ** 28, stdio: ["pipe", "pipe", "inherit"] };
  return JSON.parse(execFileSync("kitshn", ["op", name, "--input", "-", ...flags], options));
}
const sameData = (a, b) => isDeepStrictEqual([a.kv, a.rows], [b.kv, b.rows]);
const holds = (site, upload) => site.uploads.some((other) => isDeepStrictEqual(other, upload));

const source = op("site.export", { cardId: from });
const target = op("site.export", { cardId: to });
if (!sameData(source, target)) {
  if (target.kv.length + target.rows.length > 0) throw new Error(`${to} already holds other keys or rows.`);
  const { version, kv, rows } = source;
  op("site.import", { cardId: to, snapshot: { version, kv, rows } });
}

for (const upload of source.uploads) {
  if (holds(target, upload)) continue;
  const parts = [];
  for (let offset = 0; offset !== null; ) {
    // After several approvals, the copy has a ticket for each file, so nobody is asked again.
    const part = op("site.upload_read", { cardId: from, id: upload.id, offset, copy: source.files?.[upload.id] });
    parts.push(Buffer.from(part.base64, "base64"));
    offset = part.next;
  }
  const bytes = Buffer.concat(parts);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const file = join(folder, "file");
  writeFileSync(file, bytes);
  op("site.upload_add", { cardId: to, ...upload, sha256 }, "--body", file);
}

const result = op("site.export", { cardId: to });
for (const part of ["kv", "rows", "uploads"])
  console.log(`${part}: ${source[part].length} in ${from}, ${result[part].length} in ${to}`);
if (!sameData(source, result) || !source.uploads.every((upload) => holds(result, upload)))
  throw new Error("The copy differs from the source.");
```

It can stop at any point. Run it again, and it continues with what is missing. IDs, authors and times stay, so the rows still point to their files. If the new Site already holds other keys or rows, the script stops before it changes anything. For a file that is there already it compares the name, size, author and time, not the bytes.
