// The files of a Worker, which kitshn passes on to Cloudflare (K-805).
import { createHash } from "node:crypto";
import { lstatSync, openAsBlob, readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { contentType } from "@kitshn/core/media";
import { isHiddenName } from "@kitshn/core/paths";
import { UploadFailed, uploadAll } from "@kitshn/core/publish";
import { fail } from "./cli-error.ts";
import { headersWarnings, redirectsWarnings } from "./headers.ts";
import type { OpClient } from "./v3/client.ts";
import { uploadOne } from "./v3/site-upload.ts";

/**
 * The files of a static site. It skips dotfiles and dot folders (.git holds the checkout token) and does
 * not follow symlinks, so nothing outside the output folder is published.
 */
const files = (dir: string): Array<string> =>
  readdirSync(dir).flatMap((name) => {
    if (isHiddenName(name)) return [];
    const path = join(dir, name);
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) return [];
    return stat.isDirectory() ? files(path) : [path];
  });

const contentsOf = (path: string) => {
  const bytes = readFileSync(path);
  return { sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length };
};

/** What the deploy of a Worker says about its folder. Cloudflare reads `_headers` and `_redirects` and serves neither. */
export function workerFiles(folder: string) {
  const rules = { _headers: headersWarnings, _redirects: redirectsWarnings };
  const found: Partial<Record<keyof typeof rules, string>> = {};
  const list = files(folder).flatMap((path) => {
    const name = relative(folder, path).split("\\").join("/");
    if (!(name in rules)) return [{ path: `/${name}`, ...contentsOf(path) }];
    const text = readFileSync(path, "utf8");
    found[name as keyof typeof rules] = text;
    for (const warning of rules[name as keyof typeof rules](text)) console.log(`kitshn: warning: ${warning}`);
    console.log(`kitshn: the site sets its own ${name.slice(1)} with ${name}.`);
    return [];
  });
  if (list.length === 0) fail(`the folder ${folder} is empty.`);
  const { _headers: headers, _redirects: redirects } = found;
  return {
    files: list.toSorted((a, b) => (a.path < b.path ? -1 : 1)),
    ...(headers === undefined ? {} : { headers }),
    ...(redirects === undefined ? {} : { redirects }),
  };
}

/** Sends the groups that kitshn named, each as one body: a line about each file, then its bytes from the disk. */
export async function sendWorkerFiles(
  client: OpClient,
  cardId: string,
  folder: string,
  groups: readonly (readonly string[])[],
  sleep: (ms: number) => Promise<void>,
  note: (line: string) => void,
) {
  const count = groups.flat().length;
  note(`uploading ${count === 1 ? "1 file" : `${count} files`}.`);
  const named = new Map(groups.map((group) => [group[0]!, group]));
  await uploadAll(
    [...named.keys()],
    async (first) => {
      const parts: (string | Blob)[] = [];
      for (const path of named.get(first)!) {
        const file = join(folder, path);
        const head = { ...contentsOf(file), type: contentType(path) };
        parts.push(JSON.stringify(head) + "\n", await openAsBlob(file));
      }
      return uploadOne(client, { cardId }, new Blob(parts), undefined, "cf-app.assets_upload");
    },
    { sleep, note },
  ).catch((error: unknown) => {
    if (!(error instanceof UploadFailed)) throw error;
    return fail(`${error.message} The previous version stays live. Run the deploy again.`);
  });
}
