// "Back up now", "Restore" and the restore points (docs/v3/architecture.md section 4): `backup.run` and
// `backup.restore` record a `jobs` row and send the job to the daemon of the card's place over `/connect`. The daemon
// runs the backup hook of the card's plugin (capability 7) and answers with `jobResult`, which ends the row
// (connect.ts). `backup.list` reads those rows back. The alarm of the Durable Object starts the daily run (K-1817).
import {
  BY_CALL,
  READS,
  TARGET,
  decides,
  machinePlace,
  said,
  timeText,
  type CardId,
  type Graph,
} from "@kitshn/core";
import { UPLOADS_DIR } from "@kitshn/core/active-site";
import type { StorageKind, StorageParts } from "@kitshn/core/usage";
import { Option, Schema } from "effect";
import type { JobCommand } from "../../../../daemon/src/v3/protocol.ts";
import { JOB_STATES } from "../db/schema.ts";
import * as store from "../db/store.ts";
import {
  CardIdSchema,
  PluginError,
  callOp,
  onCard,
  stillAllowed,
  type OpContext,
  type Plugin,
} from "../plugins/contract.ts";
import { placeOfClient, type ConnectBridge } from "./connect.ts";
import { executionContext, type Broadcast } from "./events.ts";
import { pauseModeOf } from "./op.ts";

export const BACKUP_PLUGIN = "backup";

/** K-1818: the `meta` key of the bytes of the whole R2 bucket, as the last daily measure found them. */
export const BUCKET_BYTES_KEY = "backup_bucket_bytes";
/** The `meta` key of what fills the bucket (`StorageParts`), from the same measure. */
export const BUCKET_PARTS_KEY = "backup_bucket_parts";
/** The caller of the jobs of the daily run; History and diagnostics show it as is. */
export const DAILY_BACKUP_CALLER = "kitshn";

/**
 * K-1814: a backup or restore job lets its machine reach the repository for at most this long, so a row that stays
 * `running` (a lost `jobResult` without a daemon restart) does not keep the repository open.
 */
export const BACKUP_ACCESS_MS = 24 * 60 * 60 * 1000;

export type BackupAccess =
  { readonly ok: true } | { readonly ok: false; readonly status: 403 | 503; readonly message: string };

/**
 * K-1814: whether the machine of the Access service token `clientId` may reach the restic repository `repository`
 * now: backups are on, the repository is a card that runs on that machine, and that machine runs a backup or restore
 * job of the card. Read on each request, so a move or an ended job closes the repository at once.
 */
export function backupAccess(
  sql: SqlStorage,
  graph: Graph,
  enabled: boolean,
  clientId: string,
  repository: string,
  now: number,
): BackupAccess {
  if (!enabled)
    return {
      ok: false,
      status: 503,
      message: "Backups are off on this kitshn: set KITSHN_V3_BACKUP=1 and KITSHN_BACKUP_KEY (K-1815).",
    };
  const place = placeOfClient(graph, clientId);
  if (place === null || place.key === null)
    return { ok: false, status: 403, message: "This service token is no machine of kitshn." };
  const refused = {
    ok: false,
    status: 403,
    message: `The machine ${place.placeId} runs no backup or restore of ${repository} now (K-1814).`,
  } as const;
  if (graph.cards.get(repository as CardId)?.placeId !== place.placeId) return refused;
  const running = sql
    .exec(
      `SELECT 1 FROM jobs WHERE card_id = ? AND place_id = ? AND kind IN ('backup', 'restore')
         AND state = 'running' AND created_at > ? LIMIT 1`,
      repository,
      place.placeId,
      now - BACKUP_ACCESS_MS,
    )
    .toArray();
  return running.length > 0 ? { ok: true } : refused;
}

/** The part of an R2 bucket that the size guard reads. */
export interface BucketLister {
  list(options?: { readonly cursor?: string }): Promise<{
    readonly objects: readonly { readonly key: string; readonly size: number }[];
    readonly truncated: boolean;
    readonly cursor?: string;
  }>;
}

export interface BackupConfig {
  /** K-1815: the Worker secret `KITSHN_BACKUP_KEY`, from which each card's repository password comes. */
  readonly key: string;
  readonly sql: SqlStorage;
  readonly bridge: Pick<ConnectBridge, "sendJob" | "connected">;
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

/** One run that a restore can use, or a backup that failed or still runs. */
const RestorePoint = Schema.Struct({
  runId: RunId,
  /** `before-restore`: the state from before a restore, which undoes that restore (K-1820). */
  kind: Schema.Literals(["backup", "before-restore"]),
  at: Schema.Number,
  /** The bytes that the run read; null until the daemon reports the run. */
  sizeBytes: Schema.NullOr(Schema.Number),
  state: Schema.Literals(JOB_STATES),
  summary: Schema.NullOr(Schema.String),
});
type RestorePoint = typeof RestorePoint.Type;

/** The `progress` of a backup or restore job: its run ids, and the backup report of the daemon once it ended. */
const JobProgress = Schema.Struct({
  runId: Schema.String,
  beforeRunId: Schema.optionalKey(Schema.String),
  snapshotId: Schema.optionalKey(Schema.String),
  sizeBytes: Schema.optionalKey(Schema.Number),
  kept: Schema.optionalKey(Schema.Array(Schema.String)),
});
const decodeProgress = Schema.decodeUnknownOption(JobProgress);

/**
 * The restore points of a card, newest first. A succeeded run that the newest report no longer keeps is gone from
 * the repository (K-1817 retention), so it is left out. Job retention keeps the newest successful
 * backup of each card. Other monthly runs can outlive their Job and disappear from this list.
 */
export function restorePoints(sql: SqlStorage, cardId: CardId): RestorePoint[] {
  const runs = store
    .jobsOfCard(sql, cardId, ["backup", "restore"])
    .flatMap((job): { point: RestorePoint; kept: readonly string[] | undefined }[] => {
      const progress = decodeProgress(job.progress);
      if (Option.isNone(progress)) return [];
      const { runId, beforeRunId, snapshotId, sizeBytes = null, kept } = progress.value;
      const base = { at: job.createdAt, sizeBytes, summary: job.summary };
      if (job.kind === "backup")
        return [{ point: { ...base, runId: runId as CardId, kind: "backup", state: job.state }, kept }];
      // The run from before a restore exists once the daemon reported it, also when the restore itself failed.
      if (beforeRunId === undefined || snapshotId === undefined) return [];
      const point = {
        ...base,
        runId: beforeRunId as CardId,
        kind: "before-restore",
        state: "succeeded",
      } as const;
      return [{ point, kept }];
    });
  const newestKept = runs.find((run) => run.point.state === "succeeded" && run.kept !== undefined)?.kept;
  const keptRuns = newestKept === undefined ? null : new Set<string>(newestKept);
  return runs
    .map((run) => run.point)
    .filter((point) => point.state !== "succeeded" || keptRuns === null || keptRuns.has(point.runId));
}

const STORAGE_KINDS: Readonly<Record<string, StorageKind>> = {
  "site-releases": "sites",
  "site-files": "sites",
  files: "files",
  backups: "backups",
};
const STORED_CARDS = 20;

/** K-1818: the bytes of every object of the bucket, and what fills it by kind and by card (`<prefix>/<cardId>/…`). */
export async function measureBucket(
  bucket: BucketLister,
): Promise<StorageParts & { readonly bytes: number }> {
  let bytes = 0;
  let uploads = 0;
  const kinds: Partial<Record<StorageKind, number>> = {};
  const cards = new Map<string, number>();
  let cursor: string | undefined;
  do {
    const page = await bucket.list(cursor === undefined ? {} : { cursor });
    for (const { key, size } of page.objects) {
      bytes += size;
      const [prefix = "", cardId, folder] = key.split("/");
      if (prefix === "files" && `${folder}/` === UPLOADS_DIR) uploads += size;
      const kind = Object.hasOwn(STORAGE_KINDS, prefix) ? STORAGE_KINDS[prefix]! : "other";
      kinds[kind] = (kinds[kind] ?? 0) + size;
      if (kind !== "other" && cardId) cards.set(cardId, (cards.get(cardId) ?? 0) + size);
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor !== undefined);
  const largest = [...cards].sort((a, b) => b[1] - a[1]).slice(0, STORED_CARDS);
  return { bytes, uploads, kinds, cards: largest.map(([id, size]) => ({ id, bytes: size })) };
}

/**
 * K-1817: the cards of the daily run: Compose apps on a machine, without PR previews. Known limit: other plugins with
 * a backup hook (such as `ports` with a world folder) back up only on "Back up now"; revisit when `PluginReport`
 * names which workload drivers have a backup hook.
 */
const BACKUP_CARDS = `SELECT c.id FROM cards c JOIN card_capabilities w ON w.card_id = c.id AND w.capability = 'workload'
  WHERE json_extract(w.config, '$.driver') = 'compose' AND c.place_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM card_links l WHERE l.from_card_id = c.id AND l.relation = 'preview_of')`;

/** Scheduling needs one match. Only the daily run enumerates and sorts all matches. */
export const hasDailyBackupCards = (sql: SqlStorage): boolean =>
  sql.exec<{ eligible: number }>(`SELECT EXISTS(${BACKUP_CARDS}) AS eligible`).one().eligible === 1;

export const dailyBackupCards = (sql: SqlStorage): CardId[] =>
  sql
    .exec<{ id: string }>(`${BACKUP_CARDS} ORDER BY c.id`)
    .toArray()
    .map((row) => row.id as CardId);

export interface Backups {
  readonly plugin: Plugin;
  /**
   * K-1817, K-1818: the daily run, which its row of `action_schedules` starts at 03:00 UTC (`BACKUP_SCHEDULE`):
   * starts one backup for each card of `dailyBackupCards`. Returns the cards whose job started. The scheduler skips the run of a paused day. A card whose machine is offline logs and waits for the next
   * day.
   */
  daily(now: number): Promise<readonly CardId[]>;
}

export function backups(config: BackupConfig): Backups {
  const { sql, bridge, publish } = config;

  const offline = (cardId: CardId) =>
    new PluginError("offline", `The machine of ${cardId} is not connected. Try again when it is online.`);
  function placeFor(cardId: CardId): CardId {
    const card = store.getCard(sql, cardId);
    if (card === null) throw new PluginError("not-found", `No card ${cardId}.`);
    const placeId = machinePlace(card);
    if (placeId === null) throw new PluginError("invalid", `Card ${cardId} runs on no machine.`);
    return placeId;
  }
  /** Nobody is asked for a Job that no machine takes now. */
  const beforeAsk = ({ cardId }: { readonly cardId: CardId }, _member: string, asks: boolean) => {
    if (asks && !bridge.connected(placeFor(cardId))) throw offline(cardId);
  };

  /**
   * Sends one job to the place of `cardId` and records its row, with the run ids in `progress` so a later restore
   * finds them. Nothing is written when the machine is offline or kitshn is paused.
   */
  async function dispatch(
    caller: string,
    cause: store.JobCause | undefined,
    commandId: string | undefined,
    now: number,
    cardId: CardId,
    kind: "backup" | "restore",
    runs: { readonly [key: string]: string },
    command: (password: string) => JobCommand,
    context?: OpContext,
  ): Promise<string> {
    const password = await backupPassword(config.key, cardId);
    if (context) stillAllowed(context);
    // From here on synchronous: the row exists before any `jobResult` of the daemon can arrive.
    // K-1504: checked again after the await, so a pause that came meanwhile still stops the job.
    if (pauseModeOf(sql) !== "off") throw new PluginError("paused", "kitshn is paused.");
    const placeId = placeFor(cardId);
    const id = newJobNumber();
    if (!bridge.sendJob(placeId, id, command(password))) throw offline(cardId);
    const job: store.Job = {
      id: String(id),
      // The machine itself for a machine card, whose own `placeId` is null.
      placeId,
      cardId,
      kind,
      caller,
      state: "running",
      progress: {
        ...runs,
        // `createdAt` of the daily run is its start, and a card can come much later (`endForgotten`).
        sentAt: Date.now(),
        ...executionContext(
          sql,
          {
            ...(cause === undefined ? {} : { cause }),
            ...(commandId === undefined ? {} : { commandId }),
          },
          caller === DAILY_BACKUP_CALLER ? "schedule" : undefined,
        ),
      },
      summary: null,
      createdAt: now,
    };
    store.putJob(sql, job);
    // K-2106: a backup that a recipe callback starts is part of its chain, so the loop guard sees it.
    if (cause !== undefined) store.putJobCause(sql, job.id, cause);
    publish([
      {
        event: { type: "job.updated", jobId: job.id, state: "running", cardId, kind, progress: null },
        to: { job },
      },
    ]);
    return job.id;
  }

  async function backup(
    caller: string,
    cause: store.JobCause | undefined,
    now: number,
    cardId: CardId,
    commandId?: string,
    context?: OpContext,
  ) {
    const runId = crypto.randomUUID() as CardId;
    const jobId = await dispatch(
      caller,
      cause,
      commandId,
      now,
      cardId,
      "backup",
      { runId },
      (password) => ({
        kind: "backup",
        cardId,
        runId,
        password,
        // K-1818: the daemon refuses at 8 GB, from the size that the last daily measure found. The files of visitors do
        // not count, so strangers who fill a Site cannot stop the backups of every app.
        bucketBytes:
          Number(store.getMeta(sql, BUCKET_BYTES_KEY) ?? 0) -
          ((JSON.parse(store.getMeta(sql, BUCKET_PARTS_KEY) ?? "{}") as Partial<StorageParts>).uploads ?? 0),
        // K-1817: prune once a week, on Sundays (UTC).
        prune: new Date(now).getUTCDay() === 0,
      }),
      context,
    );
    return { jobId, runId };
  }

  async function daily(now: number): Promise<readonly CardId[]> {
    if (pauseModeOf(sql) !== "off") {
      console.warn("v3 daily backups: kitshn is paused, so the run of today is skipped (K-1504).");
      return [];
    }
    const started: CardId[] = [];
    for (const cardId of dailyBackupCards(sql)) {
      try {
        await backup(DAILY_BACKUP_CALLER, undefined, now, cardId);
        started.push(cardId);
      } catch (error) {
        console.warn(`v3 daily backups: ${cardId} did not start`, error);
      }
    }
    return started;
  }

  const plugin: Plugin = {
    kind: BACKUP_PLUGIN,
    ops: {
      run: callOp({
        description:
          "Start an encrypted backup of a card's data on its machine. Answers the job and run ids.",
        input: Schema.Struct({ cardId: CardIdSchema }),
        output: Started,
        ...onCard("control"),
        shows: { cardId: TARGET },
        after: BY_CALL,
        beforeAsk,
        run: (context, input) =>
          backup(
            context.caller.memberId,
            context.caller.cause,
            context.now,
            input.cardId,
            context.caller.commandId,
            context,
          ),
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
        shows: {
          cardId: TARGET,
          runId: decides("Backup of", (id: string, { cardId }: { readonly cardId: string }, names) => {
            const at = names.backupTime(cardId, id);
            return at === null
              ? said`a time that kitshn does not know (${id})`
              : said`${timeText(at)} (${id})`;
          }),
          paths: decides.line((paths: readonly string[]) => [
            said`Replaces what is there now at: ${paths}`,
            said`First kitshn keeps what is there now as another backup.`,
          ]),
        },
        after: BY_CALL,
        beforeAsk(input, memberId, asks) {
          beforeAsk(input, memberId, asks);
          const point = restorePoints(sql, input.cardId).find(({ runId }) => runId === input.runId);
          if (asks && point && point.state !== "succeeded")
            throw new PluginError(
              "invalid",
              `The backup ${input.runId} did not succeed, so it restores nothing.`,
            );
        },
        async run(context, input) {
          // K-1820: the daemon first keeps the current state as this run, so the restore can be undone.
          const beforeRunId = crypto.randomUUID() as CardId;
          const runs = { runId: input.runId, beforeRunId };
          const jobId = await dispatch(
            context.caller.memberId,
            context.caller.cause,
            context.caller.commandId,
            context.now,
            input.cardId,
            "restore",
            runs,
            (password) => ({
              kind: "restore",
              cardId: input.cardId,
              runId: input.runId,
              beforeRunId,
              password,
              paths: input.paths,
            }),
            context,
          );
          return { jobId, runId: beforeRunId };
        },
      }),
      // `use`, not `control`: the list shows when runs happened and how big they are, never their contents.
      list: callOp({
        description: "List the backup restore points of a card, newest first.",
        input: Schema.Struct({ cardId: CardIdSchema }),
        output: Schema.Struct({ points: Schema.Array(RestorePoint) }),
        ...onCard("use"),
        read: "rule",
        shows: { cardId: TARGET },
        after: READS,
        async run(_context, input) {
          if (store.getCard(sql, input.cardId) === null)
            throw new PluginError("not-found", `No card ${input.cardId}.`);
          return { points: restorePoints(sql, input.cardId) };
        },
      }),
    },
  };
  return { plugin, daily };
}
