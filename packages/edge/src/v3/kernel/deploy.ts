// Pure v3 deploy orchestration kernel plugin (`deploy.*`):
// - `deploy.preview_ensure` / `deploy.preview_remove`: ephemeral PR preview cards derived from a parent prod card.
// - `deploy.compose_start` / `deploy.job_status`: asynchronous Compose source-bundle deploys on the target machine
//   daemon over `/connect`, avoiding Cloudflare's 100s proxy timeout on long Docker/Rust builds.
import {
  PRIVATE_ROOM_ID,
  cardTarget,
  effectiveAudience,
  type CardId,
  type MemberId,
  type RoomId,
} from "@kitshn/core";
import { Schema } from "effect";
import { CF_APP_KIND, COMPOSE_APP_KIND } from "../../core/kinds.ts";
import type { JobCommand } from "../../../../daemon/src/v3/protocol.ts";
import { JOB_STATES } from "../db/schema.ts";
import * as store from "../db/store.ts";
import { CardIdSchema, PluginError, callOp, onCard, type Plugin } from "../plugins/contract.ts";
import { defaultScriptName } from "../plugins/cf-app.ts";
import { cardTitle, loadGraph } from "./graph.ts";
import type { ConnectBridge } from "./connect.ts";
import type { Broadcast } from "./events.ts";

export const DEPLOY_PLUGIN = "deploy";
export const DEPLOY_BUNDLES_KIND = "deploy-bundles";
export const JOB_OUTPUT_KIND = "job-output";
/** Maximum characters of streaming job output kept in `plugin_kv` per job. */
export const JOB_OUTPUT_MAX_CHARS = 64 * 1024;
/** Maximum source bundle size in bytes (under Cloudflare's 100 MB request body limit). */
export const MAX_BUNDLE_BYTES = 95 * 1024 * 1024;

export interface StoredBundle {
  readonly cardId: CardId;
  readonly placeId: CardId;
  readonly createdAt: number;
}

const Text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096));
const Hostname = Schema.String.check(
  Schema.isPattern(/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/),
);
const Port = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }));
const PrNumber = Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(9_999_999));
const RoomIdSchema = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/));

const newJobNumber = () => Number(crypto.getRandomValues(new BigUint64Array(1))[0]! >> 11n);

const encodeJson = (value: unknown): ArrayBuffer => {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Deterministic preview card id derived from its parent prod card (`app-foo-123-prod` → `app-foo-123-pr-42`). */
export function previewCardId(parentCardId: CardId, pr: number): CardId {
  const suffix = `-pr-${pr}`;
  const base = parentCardId.endsWith("-prod") ? parentCardId.slice(0, -"-prod".length) : parentCardId;
  const candidate = `${base}${suffix}`;
  if (candidate.length > 63 || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/.test(candidate))
    throw new PluginError(
      "invalid",
      `Preview card id ${candidate} exceeds 63 characters or has invalid chars.`,
    );
  return candidate as CardId;
}

/** Safe wire id for a preview card's deployer grant (fits kernel WireId rules). */
function previewWireId(previewId: CardId, memberId: MemberId): string {
  const safeMember = memberId.replace(/[^A-Za-z0-9_.-]+/g, "_").slice(0, 60);
  return `w:${previewId}:deploy:${safeMember}`;
}

export function putBundleRecord(sql: SqlStorage, bundleId: string, record: StoredBundle): void {
  store.putPluginKv(sql, DEPLOY_BUNDLES_KIND, bundleId, encodeJson(record));
}

export function getBundleRecord(sql: SqlStorage, bundleId: string): StoredBundle | null {
  const blob = store.getPluginKv(sql, DEPLOY_BUNDLES_KIND, bundleId);
  if (blob === null) return null;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(blob)) as StoredBundle;
    if (typeof parsed.cardId === "string" && typeof parsed.placeId === "string") return parsed;
    return null;
  } catch {
    return null;
  }
}

export function deleteBundleRecord(sql: SqlStorage, bundleId: string): void {
  store.deletePluginKv(sql, DEPLOY_BUNDLES_KIND, bundleId);
}

export function appendJobOutput(sql: SqlStorage, jobId: string, chunk: string): void {
  if (chunk === "") return;
  const current = readJobOutput(sql, jobId);
  const next = (current + chunk).slice(-JOB_OUTPUT_MAX_CHARS);
  const bytes = new TextEncoder().encode(next);
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  store.putPluginKv(sql, JOB_OUTPUT_KIND, jobId, buffer);
}

export function readJobOutput(sql: SqlStorage, jobId: string): string {
  const blob = store.getPluginKv(sql, JOB_OUTPUT_KIND, jobId);
  return blob === null ? "" : new TextDecoder().decode(blob);
}

export interface DeployPluginConfig {
  readonly sql: SqlStorage;
  readonly bridge: Pick<ConnectBridge, "sendJob"> | null;
  readonly publish: (events: readonly Broadcast[]) => void;
  /** Schedules Cloudflare reconciliation after a card/wire mutation. */
  readonly scheduleReconcile: () => Promise<void>;
}

export function deployPlugin(config: DeployPluginConfig): Plugin {
  const { sql, bridge, publish } = config;

  function checkPrMatch(pr: number, caller: { readonly preview: boolean; readonly oidcPr?: number | null }) {
    const tokenPr = caller.oidcPr ?? null;
    if (caller.preview && tokenPr !== null && tokenPr !== pr)
      throw new PluginError("refused", `This pull request run (#${tokenPr}) cannot touch preview pr-${pr}.`);
  }

  return {
    kind: DEPLOY_PLUGIN,
    ops: {
      preview_ensure: callOp({
        input: Schema.Struct({
          cardId: CardIdSchema,
          pr: PrNumber,
          hostname: Hostname,
          public: Schema.Boolean,
          roomId: Schema.optionalKey(Schema.NullOr(RoomIdSchema)),
        }),
        output: Schema.Struct({ cardId: CardIdSchema }),
        ...onCard("control"),
        async run(context, input) {
          checkPrMatch(input.pr, context.caller);
          const parent = store.getCard(sql, input.cardId);
          if (parent === null) throw new PluginError("not-found", `No card ${input.cardId}.`);
          const previewId = previewCardId(input.cardId, input.pr);
          const kind = parent.kind === "site.static" ? CF_APP_KIND : parent.kind;
          const existing = store.getCard(sql, previewId);
          const hasRoom = (id: string) => store.getRoom(sql, id) !== null;
          const roomId: RoomId =
            existing !== null
              ? (existing.roomId as RoomId)
              : input.public
                ? hasRoom("circle:everyone")
                  ? ("circle:everyone" as RoomId)
                  : PRIVATE_ROOM_ID
                : input.roomId && hasRoom(input.roomId)
                  ? (input.roomId as RoomId)
                  : hasRoom("circle:owner")
                    ? ("circle:owner" as RoomId)
                    : PRIVATE_ROOM_ID;
          const graph = loadGraph(sql);
          const parentCard = graph.cards.get(input.cardId);
          const parentName = parentCard ? cardTitle(parentCard) : input.cardId;
          const title = `${parentName} pr-${input.pr}`;
          const prevBody = existing !== null && isRecord(existing.body) ? existing.body : {};
          const body: store.Json = {
            ...prevBody,
            name: title,
            title,
            status: "online",
            address: input.hostname,
            hostnames: [input.hostname],
            previewOf: input.cardId,
            pr: input.pr,
            ...(kind === CF_APP_KIND ? { script: defaultScriptName(previewId) } : {}),
            ...(kind === COMPOSE_APP_KIND ? { project: previewId } : {}),
          } as store.Json;
          store.putCard(sql, {
            id: previewId,
            kind,
            placeId: parent.placeId,
            roomId,
            public: input.public,
            body,
          });
          // Ensure the calling member holds `control` on the preview card so subsequent deploy/teardown ops pass the one rule.
          const after = loadGraph(sql);
          const audience = effectiveAudience(after, cardTarget(previewId), context.now);
          const alreadyControls = audience.grants.some(
            (grant) =>
              grant.leafId === context.caller.memberId &&
              grant.level === "control" &&
              grant.ops === null &&
              grant.asks === null,
          );
          if (!alreadyControls) {
            store.putWire(sql, {
              id: previewWireId(previewId, context.caller.memberId),
              targetKind: "card",
              targetId: previewId,
              who: context.caller.memberId,
              level: "control",
              ops: null,
              needsPasskey: false,
              asks: null,
              endsAt: null,
            });
          }
          publish([{ event: { type: "graph.changed", changeId: null }, to: "all" }]);
          await config.scheduleReconcile();
          return { cardId: previewId };
        },
      }),
      preview_remove: callOp({
        input: Schema.Struct({
          cardId: CardIdSchema,
          pr: PrNumber,
        }),
        output: Schema.Struct({ removed: Schema.Boolean, cardId: CardIdSchema }),
        ...onCard("control"),
        async run(context, input) {
          checkPrMatch(input.pr, context.caller);
          const previewId = previewCardId(input.cardId, input.pr);
          const existing = store.getCard(sql, previewId);
          if (existing === null) return { removed: false, cardId: previewId };
          const previewOf = isRecord(existing.body) ? existing.body["previewOf"] : undefined;
          const matchesParent = previewOf === input.cardId || previewId.endsWith(`-pr-${input.pr}`);
          if (previewId === input.cardId || !matchesParent)
            throw new PluginError("refused", `${previewId} is not a preview of ${input.cardId}.`);
          store.deleteCard(sql, previewId);
          publish([{ event: { type: "graph.changed", changeId: null }, to: "all" }]);
          await config.scheduleReconcile();
          return { removed: true, cardId: previewId };
        },
      }),
      compose_start: callOp({
        input: Schema.Struct({
          cardId: CardIdSchema,
          bundleId: Text,
          file: Text,
          hostnames: Schema.Array(Hostname).check(Schema.isMinLength(1), Schema.isMaxLength(5)),
          port: Schema.NullOr(Port),
          environment: Text,
          recipeKey: Text,
          env: Schema.Record(Schema.String, Schema.String),
          dump: Schema.NullOr(
            Schema.Struct({ service: Text, command: Schema.Array(Text).check(Schema.isMinLength(1)) }),
          ),
        }),
        output: Schema.Struct({ jobId: Schema.String, machine: Schema.String }),
        ...onCard("control"),
        async run(context, input) {
          if (bridge === null) throw new PluginError("offline", "This kitshn takes no daemon connections.");
          const card = store.getCard(sql, input.cardId);
          if (card === null) throw new PluginError("not-found", `No card ${input.cardId}.`);
          if (card.placeId === null)
            throw new PluginError("invalid", `Card ${input.cardId} runs on no machine.`);
          const bundle = getBundleRecord(sql, input.bundleId);
          if (bundle === null || bundle.cardId !== input.cardId || bundle.placeId !== card.placeId)
            throw new PluginError("invalid", `Bundle ${input.bundleId} does not belong to ${input.cardId}.`);

          // Update card hostnames/address so reconciler & claimedHostnames cover every hostname (including extra zones).
          const prevBody = isRecord(card.body) ? card.body : {};
          const nextBody: store.Json = {
            ...prevBody,
            address: input.hostnames[0]!,
            hostnames: [...input.hostnames],
            project: input.cardId,
            status: "online",
          } as store.Json;
          if (JSON.stringify(prevBody) !== JSON.stringify(nextBody)) {
            store.putCard(sql, { ...card, body: nextBody });
            publish([{ event: { type: "graph.changed", changeId: null }, to: "all" }]);
          }

          const id = newJobNumber();
          const command: JobCommand = {
            kind: "compose-deploy",
            cardId: input.cardId,
            bundleId: input.bundleId,
            file: input.file,
            hostnames: [...input.hostnames],
            port: input.port,
            environment: input.environment,
            recipeKey: input.recipeKey,
            env: input.env,
            dump: input.dump,
          };
          if (!bridge.sendJob(card.placeId as CardId, id, command))
            throw new PluginError(
              "offline",
              `The machine ${card.placeId} is not connected. Try again when it is online.`,
            );
          const job: store.Job = {
            id: String(id),
            placeId: card.placeId,
            cardId: input.cardId,
            kind: "deploy",
            caller: context.caller.memberId,
            state: "running",
            progress: { bundleId: input.bundleId },
            summary: null,
            createdAt: context.now,
          };
          store.putJob(sql, job);
          publish([
            {
              event: {
                type: "job.updated",
                jobId: job.id,
                state: "running",
                cardId: input.cardId,
                kind: "deploy",
                progress: null,
              },
              to: "all",
            },
          ]);
          const graph = loadGraph(sql);
          const placeCard = graph.cards.get(card.placeId as CardId);
          return { jobId: job.id, machine: placeCard ? cardTitle(placeCard) : card.placeId };
        },
      }),
      job_status: callOp({
        input: Schema.Struct({
          cardId: CardIdSchema,
          jobId: Text,
        }),
        output: Schema.Struct({
          state: Schema.Literals(JOB_STATES),
          output: Schema.String,
        }),
        ...onCard("use"),
        async run(_context, input) {
          const job = store.getJob(sql, input.jobId);
          if (job === null || job.cardId !== input.cardId)
            throw new PluginError("not-found", `No job ${input.jobId} for ${input.cardId}.`);
          const streamed = readJobOutput(sql, input.jobId);
          const output = streamed !== "" ? streamed : (job.summary ?? "");
          return { state: job.state, output };
        },
      }),
    },
  };
}
