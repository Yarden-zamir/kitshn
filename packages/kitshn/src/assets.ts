// The files of a Worker, which kitshn passes on to Cloudflare (K-805).
import { createHash } from "node:crypto";
import { openAsBlob, readFileSync } from "node:fs";
import { join } from "node:path";
import { contentType } from "@kitshn/core/media";
import type { UploadPace } from "@kitshn/core/publish";
import { fail } from "./cli-error.ts";
import { headersWarnings, redirectsWarnings } from "./headers.ts";
import type { OpClient } from "./v3/client.ts";
import { edgeSiteRulesProblem, siteFiles } from "./v3/site-output.ts";
import { uploadFiles, uploadOne } from "./v3/site-upload.ts";

const contentsOf = (file: string) => {
  const bytes = readFileSync(file);
  return { sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length };
};

/** What the deploy of a Worker says about its folder. Cloudflare reads `_headers` and `_redirects` and serves neither. */
export function workerFiles(folder: string) {
  const all = siteFiles(folder);
  const problem = edgeSiteRulesProblem(folder, all);
  if (problem) fail(problem);
  const rules = (name: string, warningsOf: (text: string) => readonly string[]) => {
    if (!all.includes(name)) return {};
    const text = readFileSync(join(folder, name), "utf8");
    for (const warning of warningsOf(text)) console.log(`kitshn: warning: ${warning}`);
    console.log(`kitshn: the site sets its own ${name.slice(1)} with ${name}.`);
    return { [name.slice(1)]: text };
  };
  const given = { ...rules("_headers", headersWarnings), ...rules("_redirects", redirectsWarnings) };
  const files = all.filter((path) => path !== "_headers" && path !== "_redirects");
  if (files.length === 0) fail(`the folder ${folder} is empty.`);
  return { files: files.map((path) => ({ path: `/${path}`, ...contentsOf(join(folder, path)) })), ...given };
}

/** Sends the groups that kitshn named, each as one body: a line about each file, then its bytes from the disk. */
export function sendWorkerFiles(
  client: OpClient,
  cardId: string,
  folder: string,
  groups: readonly (readonly string[])[],
  pace: UploadPace,
) {
  pace.note?.(`Files to upload: ${groups.flat().length}`);
  const named = new Map(groups.map((group) => [group[0]!, group]));
  const send = async (first: string) => {
    const parts: (string | Blob)[] = [];
    for (const path of named.get(first)!) {
      const file = join(folder, path);
      parts.push(
        JSON.stringify({ ...contentsOf(file), type: contentType(path) }) + "\n",
        await openAsBlob(file),
      );
    }
    return uploadOne(client, { cardId }, new Blob(parts), undefined, "cf-app.assets_upload");
  };
  return uploadFiles([...named.keys()], send, pace);
}
