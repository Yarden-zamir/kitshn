// "Back up now" and "Restore" (docs/v3/architecture.md section 4): `backup.run` and `backup.restore` record a `jobs`
// row and send the job to the daemon of the card's place over `/connect`. The daemon runs the backup hook of the
// card's plugin (capability 7) and answers with `jobResult`, which ends the row (connect.ts).
import type { CardId } from "@kitshn/core";
import { Schema } from "effect";
import type { JobCommand } from "../../../../daemon/src/v3/protocol.ts";
import * as store from "../db/store.ts";
import {
  CardIdSchema,
  PluginError,
  callOp,
  onCard,
  type OpContext,
  type Plugin,
} from "../plugins/contract.ts";
import type { ConnectBridge } from "./connect.ts";
import type { Broadcast } from "./events.ts";

export const BACKUP_PLUGIN = "backup";

export interface BackupConfig {
  /** K-1815: the Worker secret `KITSHN_BACKUP_KEY`, from which each card's repository password comes. */
  readonly key: string;
  readonly sql: SqlStorage;
  readonly bridge: Pick<ConnectBridge, "sendJob">;
  readonly publish: (events: readonly Broadcast[]) => void;
}

/** K-1815: the repository password of a card: HMAC-SHA-256 of its id under `KITSHN_BACKUP_KEY`, as hex (as in v2). */
export async function backupPassword(secret: string, cardId: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(cardId)));
  return [...mac].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** A job id that fits the `Int` of the daemon's `job` message: 53 random bits. */
const newJobNumber = () => Number(crypto.getRandomValues(new BigUint64Array(1))[0]! >> 11n);

/** A restic run id has the shape of a card id in the daemon protocol. */
const RunId = CardIdSchema;
const Path = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096));
const Started = Schema.Struct({ jobId: Schema.String, runId: RunId });

export function backupPlugin(config: BackupConfig): Plugin {
  const { sql, bridge, publish } = config;

  /**
   * Sends one job to the place of `cardId` and records its row, with the run ids in `progress` so a later restore
   * finds them. Nothing is written when the machine is offline.
   */
  async function dispatch(
    context: OpContext,
    cardId: CardId,
    kind: "backup" | "restore",
    runs: { readonly [key: string]: string },
    command: (password: string) => JobCommand,
  ): Promise<string> {
    const password = await backupPassword(config.key, cardId);
    // From here on synchronous: the row exists before any `jobResult` of the daemon can arrive.
    const card = store.getCard(sql, cardId);
    if (card === null) throw new PluginError("not-found", `No card ${cardId}.`);
    if (card.placeId === null) throw new PluginError("invalid", `Card ${cardId} runs on no machine.`);
    const id = newJobNumber();
    if (!bridge.sendJob(card.placeId as CardId, id, command(password)))
      throw new PluginError(
        "offline",
        `The machine of ${cardId} is not connected. Try again when it is online.`,
      );
    const job: store.Job = {
      id: String(id),
      placeId: card.placeId,
      cardId,
      kind,
      caller: context.caller.memberId,
      state: "running",
      progress: runs,
      summary: null,
      createdAt: context.now,
    };
    store.putJob(sql, job);
    publish([
      {
        event: { type: "job.updated", jobId: job.id, state: "running", cardId, kind, progress: null },
        to: "all",
      },
    ]);
    return job.id;
  }

  return {
    kind: BACKUP_PLUGIN,
    ops: {
      run: callOp({
        description:
          "Start an encrypted backup of a card's data on its machine. Answers the job and run ids.",
        input: Schema.Struct({ cardId: CardIdSchema }),
        output: Started,
        ...onCard("control"),
        async run(context, input) {
          const runId = crypto.randomUUID() as CardId;
          const jobId = await dispatch(context, input.cardId, "backup", { runId }, (password) => ({
            kind: "backup",
            cardId: input.cardId,
            runId,
            password,
            // Known limit: no daily run measures the bucket yet, so the 8 GB guard of K-1818 sees 0. Revisit with
            // the v3 03:00 UTC schedule.
            bucketBytes: 0,
            // K-1817: prune once a week, on Sundays (UTC).
            prune: new Date(context.now).getUTCDay() === 0,
          }));
          return { jobId, runId };
        },
      }),
      restore: callOp({
        description:
          "Restore paths of a card from a backup run. kitshn first keeps the current state as a new run, so a restore can be undone.",
        input: Schema.Struct({
          cardId: CardIdSchema,
          runId: RunId,
          paths: Schema.Array(Path).check(Schema.isMinLength(1), Schema.isMaxLength(100)),
        }),
        output: Started,
        ...onCard("control"),
        async run(context, input) {
          // K-1820: the daemon first keeps the current state as this run, so the restore can be undone.
          const beforeRunId = crypto.randomUUID() as CardId;
          const runs = { runId: input.runId, beforeRunId };
          const jobId = await dispatch(context, input.cardId, "restore", runs, (password) => ({
            kind: "restore",
            cardId: input.cardId,
            runId: input.runId,
            beforeRunId,
            password,
            paths: input.paths,
          }));
          return { jobId, runId: beforeRunId };
        },
      }),
    },
  };
}
