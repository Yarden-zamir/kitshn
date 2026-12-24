// Uploads the files of a staged edge release from this disk, with bounded retries of transient failures.
import { UploadFailed, uploadAll, type UploadPace } from "@kitshn/core/publish";
import { openAsBlob } from "node:fs";
import { join } from "node:path";
import { fail } from "../cli-error.ts";
import { TransientHttpError, type OpAnswer, type OpClient } from "./client.ts";
import { dataOf } from "./common.ts";

export interface SiteUpload extends UploadPace {
  readonly client: OpClient;
  readonly ref: { readonly cardId: string; readonly revision: string };
  readonly folder: string;
  readonly paths: readonly string[];
}

/**
 * Sends one file, or one group of a Worker: null once kitshn has it, or the reason why a repeat can help. Only failures that leave the outcome
 * open repeat: lost transport, HTTP 5xx or 429 without an op answer, and the `internal` op error of a storage failure.
 * The Worker writes each path once (`onlyIf: { etagDoesNotMatch: "*" }`) with the approved SHA-256, so a repeat after a
 * lost reply finds the object and answers the same path. Denials, Asks and invalid or stale releases are final.
 */
export async function uploadOne(
  client: OpClient,
  input: object,
  body: Blob,
  settle = (name: string, answer: OpAnswer): unknown => dataOf(client, name, answer),
  name = "release.upload",
) {
  try {
    const answer = await client.call(name, input, { body });
    if (!answer.ok && "error" in answer && ["internal", "offline"].includes(answer.error.code))
      return `${name}: ${answer.error.message} (${answer.error.code})`;
    settle(name, answer);
    return null;
  } catch (error) {
    if (error instanceof TransientHttpError) return error.message.trim();
    throw error;
  }
}

/** Uploads in parallel (`uploadAll`). Activate only after this resolves. */
export const uploadFiles = (...upload: Parameters<typeof uploadAll>): Promise<void> =>
  uploadAll(...upload).catch((error: unknown) => {
    if (!(error instanceof UploadFailed)) throw error;
    return fail(`${error.message} The previous app stays. Run the deploy again.`);
  });

export const uploadSiteFiles = ({ client, ref, folder, paths, ...pace }: SiteUpload): Promise<void> =>
  // A missing or unreadable file is final.
  uploadFiles(
    paths,
    async (path) => uploadOne(client, { ...ref, path }, await openAsBlob(join(folder, path))),
    pace,
  );
