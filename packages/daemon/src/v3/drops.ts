// Offline drops (`files.drop_offline` of the edge): files that wait in kitshn for this machine while it was offline.
// On each accepted connection to a Worker of protocol 4.2, and on each `drops.ready`, the daemon lists its drops at
// `/connect/drops` with its own service token, writes each one into the inbox of `beam.send` (plugins/beam.ts) with
// the same checks, and acks it only after the file sits there, synced, under its name. A failure only logs: the drop
// stays in kitshn until its expiry, and the next connection or wakeup tries it again.
import { rmSync } from "node:fs";
import { Schema } from "effect";
import { DROPS_PATH, MAX_BEAM_BYTES, beamNameProblem, type PendingDrop } from "kitshn/beam";
import type { MachineIdentity } from "./connect.ts";
import {
  BEAM_CLOSE_WAIT_MS,
  BEAM_IDLE_TIMEOUT_MS,
  inboxFolder,
  partPath,
  place,
  receive,
  type Notify,
} from "./plugins/beam.ts";
import { errorText } from "./run.ts";

const Drop = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[0-9a-f-]{36}$/)),
  filename: Schema.String,
  // The Worker checks the size of a drop. A file that it queued under an older, larger limit still arrives.
  size: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: MAX_BEAM_BYTES })),
  sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
  sender: Schema.String,
  createdAt: Schema.Number,
  expiresAt: Schema.Number,
});
const decodeList = Schema.decodeUnknownSync(Schema.Struct({ drops: Schema.Array(Schema.Unknown) }));
const decodeDrop = Schema.decodeUnknownSync(Drop);

/** The sender as a notification shows it: one short line with no control characters. */
const CONTROL_OR_BIDI = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Bidi_Control}]/gu;
const senderText = (sender: string) => sender.replace(CONTROL_OR_BIDI, "?").slice(0, 120);

export interface DropDrainOptions {
  readonly identity: Pick<MachineIdentity, "server" | "clientId" | "clientSecret">;
  /** The inbox of `beam.send` (`inboxOf`). */
  readonly inbox: string;
  /** The startup `sweepStaleParts` of the inbox: no `.part` file of a drop starts before it ends. */
  readonly swept: Promise<unknown>;
  readonly notify: Notify;
  readonly log: (text: string) => void;
  readonly fetch?: typeof fetch;
  readonly idleTimeoutMs?: number;
}

export interface DropDrainer {
  /** Pulls the pending drops now, or once more after the pull that runs. Never throws. */
  ready(): void;
  /** Resolves when no pull runs. */
  idle(): Promise<void>;
}

export function dropDrainer(options: DropDrainOptions): DropDrainer {
  const { identity, log } = options;
  const fetcher = options.fetch ?? fetch;
  const idleTimeoutMs = options.idleTimeoutMs ?? BEAM_IDLE_TIMEOUT_MS;
  const headers = {
    "CF-Access-Client-Id": identity.clientId,
    "CF-Access-Client-Secret": identity.clientSecret,
  };
  const url = (dropId?: string) =>
    new URL(
      dropId === undefined ? DROPS_PATH : `${DROPS_PATH}/${encodeURIComponent(dropId)}`,
      identity.server,
    );

  const CONTROL_TIMEOUT_MS = 30_000;

  async function list(): Promise<unknown[]> {
    const response = await fetcher(url(), {
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(CONTROL_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`kitshn answered HTTP ${response.status} to the list of drops`);
    return [...decodeList(await response.json()).drops];
  }

  /** Writes one drop into the inbox, then acks it. */
  async function take(drop: PendingDrop): Promise<void> {
    const problem = beamNameProblem(drop.filename);
    if (problem !== null) throw new Error(problem);
    const inbox = await inboxFolder(options.inbox);
    const part = partPath(inbox);
    const abort = new AbortController();
    let placed: { readonly filename: string };
    try {
      const headerTimer = setTimeout(() => abort.abort(), CONTROL_TIMEOUT_MS);
      let response: Response;
      try {
        response = await fetcher(url(drop.id), { headers, redirect: "manual", signal: abort.signal });
      } finally {
        clearTimeout(headerTimer);
      }
      if (!response.ok || response.body === null)
        throw new Error(`kitshn answered HTTP ${response.status} to the download`);
      await receive(part, response.body, drop.size, idleTimeoutMs, BEAM_CLOSE_WAIT_MS, drop.sha256);
      placed = place(inbox, part, drop.filename);
    } finally {
      abort.abort();
      rmSync(part, { force: true });
    }
    // Known limit: a lost ack leaves the drop in kitshn, so the next pull places a second copy (`<name>-1`).
    const acked = await fetcher(url(drop.id), {
      method: "DELETE",
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(CONTROL_TIMEOUT_MS),
    });
    if (!acked.ok)
      log(
        `offline drop ${placed.filename} is in the inbox, but kitshn answered HTTP ${acked.status} to its ack`,
      );
    const sender = senderText(drop.sender);
    log(`offline drop received: ${placed.filename} (${drop.size} bytes) from ${sender}`);
    options.notify("kitshn: file received", `${placed.filename} (${drop.size} bytes) from ${sender}`);
  }

  async function drain(): Promise<void> {
    const drops = await list();
    await options.swept;
    for (const raw of drops) {
      let drop: PendingDrop;
      try {
        drop = decodeDrop(raw);
      } catch (error) {
        log(`kitshn listed an offline drop that this daemon cannot read: ${errorText(error)}`);
        continue;
      }
      try {
        await take(drop);
      } catch (error) {
        log(`offline drop ${JSON.stringify(drop.filename)} not taken, kitshn keeps it: ${errorText(error)}`);
      }
    }
  }

  let running: Promise<void> | null = null;
  let again = false;
  async function run(): Promise<void> {
    for (;;) {
      again = false;
      try {
        await drain();
      } catch (error) {
        log(`offline drops not pulled, the next connection tries again: ${errorText(error)}`);
      }
      // Checked and cleared with no await in between, so a wakeup during the pull is never lost.
      if (!again) {
        running = null;
        return;
      }
    }
  }

  return {
    ready() {
      if (running !== null) again = true;
      else running = run();
    },
    idle: () => running ?? Promise.resolve(),
  };
}
