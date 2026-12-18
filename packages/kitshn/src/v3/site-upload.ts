// Uploads the files of a staged edge Site release in parallel, with bounded retries of transient failures.
import type { OpError } from "@kitshn/core/client";
import { openAsBlob } from "node:fs";
import { join } from "node:path";
import { errorText, fail } from "../cli-error.ts";
import { TransientHttpError, type OpAnswer, type OpClient } from "./client.ts";
import { dataOf } from "./common.ts";

/** Uploads in flight at once. Each holds one file open, so this also bounds open files. */
export const SITE_UPLOAD_CONCURRENCY = 8;
/** Attempts of one file, including the first. */
export const SITE_UPLOAD_ATTEMPTS = 4;
const backoffMs = (attempt: number) => 250 * 4 ** (attempt - 1);

export interface SiteUpload {
  readonly client: OpClient;
  readonly ref: { readonly cardId: string; readonly revision: string };
  readonly folder: string;
  readonly paths: readonly string[];
  readonly sleep: (ms: number) => Promise<void>;
  /** Progress for a person: one line per retry. */
  readonly note: (line: string) => void;
  readonly concurrency?: number;
}

/**
 * Repeat only failures that leave the outcome open and can only write the same object again: lost transport, HTTP
 * 5xx or 429 without an op answer, and the `internal` op error of a storage failure. The Worker writes each path once
 * (`onlyIf: { etagDoesNotMatch: "*" }`) with the approved SHA-256, so a repeat after a lost reply finds the object and
 * answers the same path. Denials, Asks, invalid or stale releases and cancellation are final.
 */
function transient(error: unknown): boolean {
  if (error instanceof TransientHttpError) return true;
  // fetch of Bun and Node throws a TypeError when the connection fails. An abort is a DOMException.
  return error instanceof TypeError;
}

const retryableAnswer = (answer: OpAnswer): answer is { readonly ok: false; readonly error: OpError } =>
  !answer.ok && "error" in answer && answer.error.code === "internal";

/**
 * Uploads `paths` with at most `concurrency` calls in flight. The first final failure stops new uploads and retries.
 * The calls in flight end before it is thrown, so nothing writes after the deploy reports. Activate only after this
 * resolves.
 */
export async function uploadSiteFiles(upload: SiteUpload): Promise<void> {
  const { client, ref, folder, paths, sleep, note } = upload;
  let next = 0;
  let failure: { readonly error: unknown } | null = null;

  const uploadOne = async (path: string) => {
    for (let attempt = 1; ; attempt++) {
      // A missing or unreadable file is final. Open it only for this call, so open files stay bounded.
      const body = await openAsBlob(join(folder, path));
      let reason: string;
      try {
        const answer = await client.call("release.upload", { ...ref, path }, { body });
        if (!retryableAnswer(answer)) {
          dataOf(client, "release.upload", answer);
          return;
        }
        reason = `release.upload: ${answer.error.message} (${answer.error.code})`;
      } catch (error) {
        if (!transient(error)) throw error;
        reason = error instanceof TransientHttpError ? error.message.trim() : errorText(error);
      }
      if (failure !== null) return;
      if (attempt >= SITE_UPLOAD_ATTEMPTS)
        return fail(
          `release.upload of ${path} failed after ${attempt} attempts (${reason}). The previous app stays. Run the deploy again.`,
        );
      const delay = backoffMs(attempt);
      note(
        `release.upload of ${path} failed (${reason}). Retry ${attempt + 1} of ${SITE_UPLOAD_ATTEMPTS} in ${delay} ms.`,
      );
      await sleep(delay);
      if (failure !== null) return;
    }
  };

  const worker = async () => {
    while (failure === null && next < paths.length) {
      const path = paths[next++]!;
      try {
        await uploadOne(path);
      } catch (error) {
        failure ??= { error };
      }
    }
  };
  const width = Math.max(1, Math.min(upload.concurrency ?? SITE_UPLOAD_CONCURRENCY, paths.length));
  await Promise.all(Array.from({ length: width }, worker));
  if (failure !== null) throw (failure as { readonly error: unknown }).error;
}
