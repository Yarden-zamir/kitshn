// The file of an event (`site.uploaded`). Each attempt gets a fresh copy in a folder of its own, before its handler
// starts. The bytes come straight from kitshn with this machine's own service token, for the attempt that it holds.
// The name comes from a visitor: it only ever names the file inside that folder, and no log holds it.
import { deliveryFilePath, namesUpload } from "@kitshn/core";
import { safeFilename } from "@kitshn/core/active-site";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { beamNameProblem } from "kitshn/beam";
import type { MachineIdentity } from "./connect.ts";
import type { Lease } from "./deliveries.ts";
import { BEAM_CLOSE_WAIT_MS, BEAM_IDLE_TIMEOUT_MS, receive } from "./plugins/beam.ts";
import { errorText } from "./run.ts";

export interface EventFile {
  readonly path: string;
  /** Removes the copy with its folder. Never throws. */
  release(): Promise<void>;
}

export interface EventFiles {
  /** The whole file of this attempt, or null for an event without one. Leaves nothing behind when it throws. */
  take(
    lease: Pick<Lease, "deliveryId" | "attempt" | "event">,
    signal: AbortSignal,
  ): Promise<EventFile | null>;
}

export interface EventFileOptions {
  readonly data: string;
  readonly identity: Pick<MachineIdentity, "server" | "clientId" | "clientSecret">;
  readonly log: (text: string) => void;
  readonly fetch?: typeof fetch;
  readonly idleTimeoutMs?: number;
  /** The file of a Site on this machine, or null: then kitshn has it, or says that it is gone. */
  readonly local?: (siteId: string, uploadId: string) => string | null;
  /** Removes a folder; tests make it fail, as Windows does while a process still holds the file. */
  readonly remove?: (folder: string) => void;
  /** The wait before a copy that stayed is removed again; `SWEEP_MS` when missing. */
  readonly sweepMs?: number;
}

const HEADER_TIMEOUT_MS = 30_000;
/** On Windows a file goes only after the last process that has it open. */
const REMOVE_WAITS_MS = [100, 400, 1500] as const;
/** After these waits a copy that stayed is tried again this often, until it is gone. */
const SWEEP_MS = 10 * 60_000;

/** The name of the copy: what the visitor called the file, as far as every file system takes it. */
export function copyName(filename: string): string {
  const name = safeFilename(filename);
  return beamNameProblem(name) === null ? name : `_${name.replace(/\.+$/, "")}`;
}

/** The message of a file system error holds the path, and so the name: its code says enough. */
const reasonOf = (error: unknown) =>
  typeof (error as { code?: unknown } | null)?.code === "string"
    ? (error as { code: string }).code
    : errorText(error);

export function eventFiles(options: EventFileOptions): EventFiles {
  const { identity, log } = options;
  const fetcher = options.fetch ?? fetch;
  const root = join(options.data, "event-files");
  const active = new Set<string>();
  const remove =
    options.remove ??
    ((folder: string) => {
      // The handler may have taken the rights of the folder away.
      if (process.platform !== "win32") chmodSync(folder, 0o700);
      rmSync(folder, { recursive: true, force: true });
    });

  let next: ReturnType<typeof setTimeout> | undefined;
  /** Runs only while a copy is left, and never keeps the process alive. */
  const sweepLater = () => {
    clearTimeout(next);
    next = setTimeout(sweep, options.sweepMs ?? SWEEP_MS);
    next.unref?.();
  };
  /** Removes what an earlier daemon or a failed removal left. A folder that stays is tried again later. */
  const sweep = () => {
    let names: string[];
    try {
      names = readdirSync(root);
    } catch {
      return;
    }
    for (const name of names) {
      const folder = join(root, name);
      if (active.has(folder)) continue;
      try {
        remove(folder);
      } catch (error) {
        log(`a copy of an uploaded file was not removed, kitshn tries again later: ${reasonOf(error)}`);
        sweepLater();
      }
    }
  };
  // A daemon that was killed during a run left its copy.
  sweep();

  const release = async (folder: string) => {
    let left = false;
    for (const wait of [...REMOVE_WAITS_MS, null]) {
      try {
        remove(folder);
        break;
      } catch (error) {
        if ((error as { code?: unknown }).code === "ENOENT") break;
        if (wait === null) {
          log(`a copy of an uploaded file was not removed, kitshn tries again later: ${reasonOf(error)}`);
          left = true;
        } else await new Promise((resolve) => setTimeout(resolve, wait));
      }
    }
    active.delete(folder);
    if (left) sweepLater();
  };

  async function download(
    lease: Parameters<EventFiles["take"]>[0],
    path: string,
    size: number,
    run: AbortSignal,
  ) {
    const abort = new AbortController();
    const signal = AbortSignal.any([run, abort.signal]);
    try {
      const timer = setTimeout(() => abort.abort(), HEADER_TIMEOUT_MS);
      let response: Response;
      try {
        response = await fetcher(new URL(deliveryFilePath(lease), identity.server), {
          headers: {
            "CF-Access-Client-Id": identity.clientId,
            "CF-Access-Client-Secret": identity.clientSecret,
          },
          redirect: "manual",
          signal,
        });
      } finally {
        clearTimeout(timer);
      }
      if (!response.ok || response.body === null)
        throw new Error(`kitshn answered HTTP ${response.status} to the download of the file`);
      await receive(
        path,
        response.body,
        size,
        options.idleTimeoutMs ?? BEAM_IDLE_TIMEOUT_MS,
        BEAM_CLOSE_WAIT_MS,
      );
    } finally {
      abort.abort();
    }
  }

  return {
    async take(lease, signal) {
      if (!namesUpload(lease.event.type)) return null;
      const { uploadId, filename, sizeBytes } = lease.event.data as {
        uploadId: string;
        filename: string;
        sizeBytes: number;
      };
      sweep();
      let folder: string | null = null;
      try {
        mkdirSync(root, { recursive: true, mode: 0o700 });
        if (process.platform !== "win32") chmodSync(root, 0o700);
        const made = (folder = mkdtempSync(join(root, "f-")));
        active.add(made);
        const path = join(made, copyName(filename));
        const local = options.local?.(lease.event.subject, uploadId) ?? null;
        if (local === null) await download(lease, path, sizeBytes, signal);
        else
          await receive(
            path,
            Bun.file(local).stream(),
            sizeBytes,
            options.idleTimeoutMs ?? BEAM_IDLE_TIMEOUT_MS,
            BEAM_CLOSE_WAIT_MS,
          );
        return { path, release: () => release(made) };
      } catch (error) {
        if (folder !== null) await release(folder);
        throw new Error(reasonOf(error));
      }
    },
  };
}
