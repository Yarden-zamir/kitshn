// The files of a Worker, which kitshn passes on to Cloudflare (K-805).
import { createHash } from "node:crypto";
import { openAsBlob, readFileSync } from "node:fs";
import { join } from "node:path";
import { contentType } from "@kitshn/core/media";
import type { UploadPace } from "@kitshn/core/publish";
import { fail } from "./cli-error.ts";
import { headersWarnings, redirectsWarnings } from "./headers.ts";
import type { OpClient } from "./v3/client.ts";
import { siteFiles } from "./v3/site-output.ts";
import { uploadFiles, uploadOne } from "./v3/site-upload.ts";

export interface WorkerFile {
  readonly path: string;
  readonly sha256: string;
  readonly size: number;
}

/** What the deploy of a Worker says about its folder. Cloudflare reads `_headers` and `_redirects` and serves neither. */
export function workerFiles(folder: string) {
  const all = siteFiles(folder);
  const rules = (name: string, warningsOf: (text: string) => readonly string[]) => {
    if (!all.includes(name)) return {};
    const text = readFileSync(join(folder, name), "utf8");
    if (text.length > 100_000) fail(`${name} is larger than 100 KB.`);
    for (const warning of warningsOf(text)) console.log(`kitshn: warning: ${warning}`);
    console.log(`kitshn: the site sets its own ${name.slice(1)} with ${name}.`);
    return { [name.slice(1)]: text };
  };
  const given = { ...rules("_headers", headersWarnings), ...rules("_redirects", redirectsWarnings) };
  const files = all.filter((path) => path !== "_headers" && path !== "_redirects");
  if (files.length === 0) fail(`the folder ${folder} is empty.`);
  const planned = files.map((path): WorkerFile => {
    const bytes = readFileSync(join(folder, path));
    return { path: `/${path}`, sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length };
  });
  return { files: planned, ...given };
}

/**
 * Sends the groups that kitshn named, each as one body: the line of the plan about each file, then its bytes from the
 * disk. So kitshn finds a file that changed after the plan.
 */
export function sendWorkerFiles(
  client: OpClient,
  cardId: string,
  folder: string,
  files: readonly WorkerFile[],
  groups: readonly (readonly string[])[],
  pace: UploadPace,
) {
  pace.note?.(`Files to upload: ${groups.flat().length}`);
  const named = new Map(groups.map((group) => [group[0]!, group]));
  const planned = new Map(files.map((file) => [file.path, file]));
  const send = async (first: string) => {
    const parts: (string | Blob)[] = [];
    for (const path of named.get(first)!) {
      const { sha256, size } = planned.get(path)!;
      parts.push(
        JSON.stringify({ sha256, size, type: contentType(path) }) + "\n",
        await openAsBlob(join(folder, path)),
      );
    }
    return uploadOne(client, { cardId }, new Blob(parts), undefined, "cf-app.assets_upload");
  };
  return uploadFiles([...named.keys()], send, pace);
}
