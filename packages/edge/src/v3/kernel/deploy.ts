// Pure v3 deploy orchestration kernel plugin (`deploy.*`):
// - `deploy.ensure_card`: resolves (and on the first deploy creates) the prod card of a repo app, with an Ask when
//   the caller lacks the Room or machine.
// - `deploy.preview_ensure` / `deploy.preview_remove`: ephemeral PR preview cards derived from a parent prod card.
// - `deploy.compose_start` / `deploy.job_status`: asynchronous Compose source-bundle deploys on the target machine
//   daemon over `/connect`, avoiding Cloudflare's 100s proxy timeout on long Docker/Rust builds.
import {
  hasFullControl,
  EVERYONE_MEMBER_ID,
  KITSHN_ROOM_ID,
  PRIVATE_ROOM_ID,
  jsonSchemaProblem,
  type ApprovedRoom,
  type ApprovedWire,
  callerLeaves,
  cardTarget,
  effectiveAudience,
  evaluateRule,
  holdsGrant,
  leavesOf,
  roomTarget,
  targetKey,
  type CardId,
  type Graph,
  type MemberId,
  type Requirement,
  type RoomId,
  type WireGrant,
  CardDeployStateSchema,
  CommitShaSchema,
  DeployStrategySchema,
  HealthcheckSchema,
  composeOps,
  redeployCommand,
  isPlaceCard,
  workloadDriver,
  capabilityConfig,
  previewOf,
  externalCapability,
  runtimeCapability,
  type CapabilityKey,
  type JsonObject,
} from "@kitshn/core";
import { Option, Schema } from "effect";
import { KITSHN2_PLUGIN, pluginNameProblem } from "@kitshn/core/plugin-names";
import type { JobCommand, PluginReport } from "../../../../daemon/src/v3/protocol.ts";
import {
  RecipeActions,
  RecipePreviewLimits,
  normalizePreviewLimits,
  Suggest,
  validateRecipe,
} from "../../../../kitshn/src/v3/recipe.ts";
import { DeployContext, RecipeSnapshot, StoredRecipe } from "../../../../kitshn/src/v3/context.ts";
import { RecipeList } from "../shared/reads.ts";
import { KERNEL_NAMESPACES } from "@kitshn/core";
import { sqlValues } from "../plugins/sql.ts";
import { Writer } from "./changes.ts";
import { writeDeployedCapability } from "./capability-hooks.ts";
import { commit } from "./op.ts";
import { recipeByCard, recipeByRepo, recipeByRepoId, saveRecipe, RECIPE_KIND } from "./recipes.ts";
import { cardRooms, defaultWires, resolveSuggest, wireGrant, writeRoom, writeWires } from "./suggest.ts";
import type { AskSpec } from "./asks.ts";
import { JOB_STATES } from "../db/schema.ts";
import * as store from "../db/store.ts";
import { holdsTopRoom } from "./state.ts";
import type { HostClaim, HostClaimant } from "./zones.ts";
import { CardIdSchema, PluginError, callOp, onCard, type Plugin } from "../plugins/contract.ts";
import { defaultScriptName } from "../plugins/cf-app.ts";
import { callerRepo, repoRunOf } from "./asks.ts";
import { cardTitle, loadGraph } from "./graph.ts";
import type { ConnectBridge } from "./connect.ts";
import { jobAudience, type Broadcast } from "./events.ts";
import { deleteCardSiteMeta } from "./site-meta.ts";
import { trackSiteCard } from "./site-retention.ts";
import { checkActions, stampActions } from "./schedules.ts";
import { PAUSED_MESSAGE, canClosedPrTearDown, gateDeployEnsure, pauseModeOf } from "./op.ts";
import {
  deriveAppCardId,
  findCardByRepoKey,
  matchingPlaces,
  type PlaceCandidate,
  type PlaceRuntimeInfo,
} from "./placement.ts";

export const DEPLOY_PLUGIN = "deploy";
export const DEPLOY_BUNDLES_KIND = "deploy-bundles";
export const JOB_OUTPUT_KIND = "job-output";
/** Maximum characters of streaming job output kept in `plugin_kv` per job. */
export const JOB_OUTPUT_MAX_CHARS = 64 * 1024;
/** Maximum source bundle size in bytes (under Cloudflare's 100 MB request body limit). */
export const MAX_BUNDLE_BYTES = 95 * 1024 * 1024;

/** Maximum age of an unclaimed or stale R2 compose bundle before the DO alarm sweeps it (1 hour). */
export const BUNDLE_TTL_MS = 60 * 60 * 1000;

export interface StoredBundle {
  readonly cardId: CardId;
  readonly placeId: CardId;
  readonly createdAt: number;
  readonly consumed?: boolean;
}

export interface JobOutputState {
  readonly offset: number;
  readonly text: string;
}

const Text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096));
const Hostname = Schema.String.check(
  Schema.isPattern(/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/),
);
const Port = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }));
const PrNumber = Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(9_999_999));
/** The key of one app of a repo, as `AppKey` of the kitshn recipe (packages/kitshn/src/v3/recipe.ts). */
const AppKey = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,31}$/));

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

/** Safe wire id for a deployer grant on a preview or new app card (fits kernel WireId rules). */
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

/** Deletes expired bundle records older than `maxAgeMs` and returns their bundle IDs for R2 cleanup. */
export function sweepExpiredBundles(sql: SqlStorage, now: number, maxAgeMs = BUNDLE_TTL_MS): string[] {
  const rows = sql
    .exec<{ scope_key: string; blob: ArrayBuffer }>(
      "SELECT scope_key, blob FROM plugin_kv WHERE plugin_kind = ?",
      DEPLOY_BUNDLES_KIND,
    )
    .toArray();
  const expired: string[] = [];
  for (const row of rows) {
    let createdAt = 0;
    try {
      const parsed = JSON.parse(new TextDecoder().decode(row.blob)) as Partial<StoredBundle>;
      if (typeof parsed.createdAt === "number") createdAt = parsed.createdAt;
    } catch {
      createdAt = 0;
    }
    if (now - createdAt >= maxAgeMs) {
      store.deletePluginKv(sql, DEPLOY_BUNDLES_KIND, row.scope_key);
      expired.push(row.scope_key);
    }
  }
  return expired;
}

export function readJobOutputState(sql: SqlStorage, jobId: string): JobOutputState {
  const blob = store.getPluginKv(sql, JOB_OUTPUT_KIND, jobId);
  if (blob === null) return { offset: 0, text: "" };
  const raw = new TextDecoder().decode(blob);
  try {
    const parsed = JSON.parse(raw) as Partial<JobOutputState>;
    if (typeof parsed.offset === "number" && typeof parsed.text === "string")
      return { offset: parsed.offset, text: parsed.text };
  } catch {
    // Legacy plain-text row written before offset tracking.
  }
  return { offset: raw.length, text: raw };
}

export function appendJobOutput(sql: SqlStorage, jobId: string, chunk: string): void {
  if (chunk === "") return;
  const current = readJobOutputState(sql, jobId);
  const nextOffset = current.offset + chunk.length;
  const nextText = (current.text + chunk).slice(-JOB_OUTPUT_MAX_CHARS);
  store.putPluginKv(sql, JOB_OUTPUT_KIND, jobId, encodeJson({ offset: nextOffset, text: nextText }));
}

export function readJobOutput(sql: SqlStorage, jobId: string, since = 0): { output: string; offset: number } {
  const { offset, text } = readJobOutputState(sql, jobId);
  if (since <= 0) return { output: text, offset };
  const startOffset = offset - text.length;
  if (since >= offset) return { output: "", offset };
  if (since <= startOffset) return { output: text, offset };
  return { output: text.slice(since - startOffset), offset };
}

/** The `actions` of a deploy input: missing keeps the Actions of the card, `{}` removes them. */
export const DeployActions = Schema.Struct({ actions: Schema.optionalKey(RecipeActions) });

/**
 * K-906: the preview fields of a Compose deploy. Production is never limited: a card that is no preview gets neither
 * field, whatever the caller sent. A preview gets its app card as the group, and the cap normalized to bytes.
 */
export function previewDeployOf(
  card: Pick<store.Card, "links"> | null,
  limits: RecipePreviewLimits | undefined,
): { readonly previewGroup?: CardId; readonly previewLimits?: ReturnType<typeof normalizePreviewLimits> } {
  const group = card === null ? null : (previewOf(card) as CardId | null);
  if (group === null || limits === undefined) return {};
  return { previewGroup: group, previewLimits: normalizePreviewLimits(limits) };
}

export interface DeployPluginConfig {
  readonly sql: SqlStorage;
  /** The Durable Object storage, for the One-Rule gate of `deploy.ensure_card` (Asks need `transactionSync`). */
  readonly storage: Pick<DurableObjectStorage, "sql" | "transactionSync">;
  /** K-1714: the key that binds an approval of `deploy.ensure_card` to its call. */
  readonly askKey: () => Promise<Uint8Array<ArrayBuffer>>;
  /** Live daemon status of a machine, for the machine choice of `deploy.ensure_card`. */
  readonly machineStatus: (placeId: CardId) => PlaceRuntimeInfo;
  readonly bridge: Pick<ConnectBridge, "sendJob"> | null;
  readonly publish: (events: readonly Broadcast[]) => void;
  /** Schedules Cloudflare reconciliation after a card/wire mutation. */
  readonly scheduleReconcile: () => Promise<void>;
  /**
   * Validates that `cardId` may claim every hostname (zone, reserved hosts, no conflict with other cards) and, with a
   * claimant, that it holds `use` on the zone card of each new hostname (zones.ts).
   */
  readonly validateHostnames?: (
    cardId: CardId,
    hostnames: readonly string[],
    claimant?: HostClaimant,
  ) => void;
  /** `use` on the zone card of each hostname that the card does not hold yet, for the gate of a first deploy. */
  readonly zoneRequirements?: (claim: HostClaim, op: string) => Requirement[];
  /** Deletes an R2 bundle when a compose job fails to dispatch. */
  readonly onBundleDone?: (bundleId: string) => void;
  /** The zones and the trusted GitHub owners of this kitshn, for `deploy.context`. */
  readonly context?: () => {
    readonly zone: string | null;
    readonly zones: readonly string[];
    readonly trustedOwners: readonly string[];
  };
  /** The plugins that a connected machine reports, for the external plugin schemas of `deploy.context`. */
  readonly machinePlugins?: (placeId: CardId) => readonly PluginReport[];
  /** #384: what `deploy.redeploy` uses. Missing: every redeploy answers the CLI command. */
  readonly redeploy?: {
    /** The production env that the caller may read from the stores, or null when kitshn cannot give every key. */
    readonly env: (
      cardId: CardId,
      caller: { readonly memberId: MemberId; readonly passkey: boolean },
    ) => Promise<Record<string, string> | null>;
    /** Starts the active release again on the machine with `env` (a `rollback` Job). */
    readonly machine: (
      cardId: CardId,
      placeId: CardId,
      caller: { readonly memberId: MemberId; readonly passkey: boolean },
      input: { readonly releaseTag: string; readonly env: Record<string, string> },
    ) => Promise<{ jobId: string; releaseTag: string }>;
    /** Starts the repo's workflow; null when no GitHub App is configured. */
    readonly dispatch: (
      repoId: string,
      branch: string | null,
    ) => Promise<{ repo: string; branch: string; url: string }> | null;
  };
}

/** A stored recipe holds at most this much JSON. */
const RECIPE_MAX_BYTES = 256 * 1024;
const EnvSummary = Schema.Array(
  Schema.Struct({
    key: Schema.String,
    kind: Schema.Literals(["secret", "value", "literal"]),
    optional: Schema.Boolean,
  }),
).check(Schema.isMaxLength(100));

export function deployPlugin(config: DeployPluginConfig): Plugin {
  const { sql, storage, bridge, publish } = config;

  function checkPrMatch(pr: number, caller: { readonly preview: boolean; readonly oidcPr?: number | null }) {
    if (!caller.preview) return;
    const tokenPr = caller.oidcPr ?? null;
    if (tokenPr === null)
      throw new PluginError(
        "refused",
        `This pull request run has no pull request number and cannot touch preview pr-${pr}.`,
      );
    if (tokenPr !== pr)
      throw new PluginError("refused", `This pull request run (#${tokenPr}) cannot touch preview pr-${pr}.`);
  }

  const ENSURE_OP = `${DEPLOY_PLUGIN}.ensure_card`;
  const runs = (graph: Graph, memberId: MemberId, requirement: Requirement, now: number) =>
    evaluateRule(graph, { caller: memberId, passkey: false, requirements: [requirement] }, now);
  const control = (target: ReturnType<typeof cardTarget> | ReturnType<typeof roomTarget>): Requirement => ({
    ...target,
    level: "control",
    op: ENSURE_OP,
  });

  /** The Room of a new app card when the recipe suggests none, or one that does not exist: Deployments, else Private. */
  const defaultRoom = (graph: Graph): RoomId =>
    cardRooms(graph).find((each) => each.name === "Deployments")?.id ?? PRIVATE_ROOM_ID;
  const sees = (
    graph: Graph,
    memberId: MemberId,
    target: ReturnType<typeof cardTarget> | ReturnType<typeof roomTarget>,
    now: number,
  ) =>
    evaluateRule(
      graph,
      {
        caller: memberId,
        passkey: false,
        requirements: [{ ...target, level: "view", op: "deploy.context" }],
      },
      now,
    ).verdict === "run";
  /**
   * A stored recipe as the caller may read it: only the apps whose cards it sees, in both snapshots, with no `suggest`
   * (it names people and Rooms that the map owns now). Null when it sees none of the current cards.
   */
  const recipeFor = (
    graph: Graph,
    memberId: MemberId,
    stored: StoredRecipe,
    now: number,
  ): StoredRecipe | null => {
    if (memberId === EVERYONE_MEMBER_ID) return null;
    const seen = (cardId: string) =>
      graph.cards.has(cardId as CardId) && sees(graph, memberId, cardTarget(cardId as CardId), now);
    const trim = (snapshot: RecipeSnapshot): RecipeSnapshot => {
      const cards = Object.fromEntries(Object.entries(snapshot.cards).filter(([, cardId]) => seen(cardId)));
      const apps = Object.fromEntries(
        Object.keys(cards).flatMap((key) => {
          const app = snapshot.apps[key];
          if (!isRecord(app)) return [];
          const { suggest: _suggest, ...rest } = app;
          return [[key, rest]];
        }),
      );
      return { ...snapshot, cards, apps };
    };
    const current = trim(stored.current);
    if (Object.keys(current.cards).length === 0) return null;
    return { ...stored, current, previous: stored.previous === null ? null : trim(stored.previous) };
  };

  return {
    kind: DEPLOY_PLUGIN,
    ops: {
      ensure_card: callOp({
        description:
          "Find or create the app card of a deploy, by app key and hostnames. Creating a card can need approval to place it on a machine.",
        input: Schema.Struct({
          key: AppKey,
          /** The workload driver of the app: a Compose project on a machine, or a Worker on the edge. */
          driver: Schema.Literals(["compose", "cf-worker"]),
          hostnames: Schema.Array(Hostname).check(Schema.isMaxLength(5)),
          cardId: Schema.optionalKey(Schema.NullOr(CardIdSchema)),
          runsOn: Schema.optionalKey(Schema.Array(Text).check(Schema.isMaxLength(20))),
          /** The Room and Wires that the recipe suggests for a new card; only a first deploy reads it. */
          suggest: Schema.optionalKey(Schema.NullOr(Suggest)),
          /** The env keys of the app, which the Ask of a first deploy lists. */
          envSummary: Schema.optionalKey(EnvSummary),
        }),
        output: Schema.Struct({
          cardId: CardIdSchema,
          created: Schema.Boolean,
          placeId: Schema.NullOr(CardIdSchema),
          /** The Room of a new card; null for a card that existed. */
          roomId: Schema.NullOr(Schema.String),
          /** The parts of the suggestion that kitshn did not make, and why. */
          skipped: Schema.Array(Schema.String),
        }),
        level: "control",
        // The handler gates itself with `gateDeployEnsure`: what it needs depends on whether the card exists yet.
        gate: "handler",
        requires: () => [],
        async run(context, input) {
          const { caller, now } = context;
          const graph = loadGraph(sql);
          const repo = callerRepo(graph, caller.memberId);
          const repoRun = repoRunOf(graph, caller);
          let cardId: CardId;
          if (input.cardId !== undefined && input.cardId !== null) cardId = input.cardId;
          else {
            if (!caller.oidcRepoId || repo === null)
              throw new PluginError(
                "invalid",
                "Name a cardId, or call from a GitHub Actions run of the repo.",
              );
            cardId =
              findCardByRepoKey(graph, caller.oidcRepoId, input.key) ??
              deriveAppCardId(caller.oidcRepoId, repo, input.key);
          }

          // Case A: the card exists. A preview run only reads which card it is; it never changes the prod card.
          const existing = graph.cards.get(cardId);
          if (existing !== undefined) {
            const need = control(cardTarget(cardId));
            if (caller.preview) {
              if (runs(graph, caller.memberId, need, now).verdict !== "run")
                throw new PluginError("refused", `Refused: needs control on card:${cardId}.`);
            } else {
              await gateDeployEnsure(storage, caller.memberId, {
                askKey: await config.askKey(),
                op: ENSURE_OP,
                text: `${ENSURE_OP} ${cardId}`,
                requirements: [need],
                ...(repoRun === undefined ? {} : { repoRun }),
                ...(caller.noAsk ? { noAsk: true } : {}),
                now,
              });
            }
            return {
              cardId,
              created: false,
              placeId: (existing.placeId as CardId | null) ?? null,
              roomId: null,
              skipped: [],
            };
          }

          // Case B: the first deploy creates the card.
          if (caller.preview)
            throw new PluginError(
              "refused",
              "Deploy the main branch first to create the app card before opening previews.",
            );
          // Before the gate, so a retry during a pause never uses up a one-time approval.
          const refusePaused = () => {
            if (pauseModeOf(sql) !== "off") throw new PluginError("paused", PAUSED_MESSAGE);
          };
          refusePaused();
          config.validateHostnames?.(cardId, input.hostnames);
          // A suggested Room that does not exist yet never fails the deploy: the Ask offers to create it, and the gate
          // runs on the default Room meanwhile.
          const suggestion = resolveSuggest(graph, input.suggest);
          const roomId = suggestion.roomId ?? defaultRoom(graph);
          const roomNeed = control(roomTarget(roomId));
          const roomName = graph.rooms.get(roomId)?.name ?? roomId;
          const deploy: NonNullable<AskSpec["deploy"]> = {
            roomId,
            missingRoom: suggestion.missingRoom,
            wires: suggestion.wires,
            envSummary: input.envSummary ?? [],
          };
          // The approval binds the whole suggestion, so a recipe that suggests something else asks again.
          const bind = { suggest: input.suggest ?? null };
          // The first hostname is the address of the card, so the order stays; the Ask text sorts them.
          const hostnames = [...new Set(input.hostnames.map((host) => host.toLowerCase()))];
          const runsOn = [
            ...new Set((input.runsOn ?? ["docker"]).map((label) => label.toLowerCase())),
          ].sort();
          // The Ask text is also its argsHash: it names everything that the new card gets, so an approval covers
          // exactly this card and a call with other hostnames or Room makes a new Ask.
          const what = input.driver === "cf-worker" ? "Worker app" : "Compose app";
          const where =
            input.driver === "cf-worker" ? "" : ` on a machine with ${["deploy", ...runsOn].join(", ")}`;
          const suggested =
            suggestion.missingRoom === null && suggestion.wires.length === 0
              ? ""
              : `; suggests${suggestion.missingRoom === null ? "" : ` the new Room "${suggestion.missingRoom}"`}${suggestion.wires.length === 0 ? "" : ` ${suggestion.wires.length} Wire(s)`}`;
          const text =
            `${ENSURE_OP} ${cardId}: create ${what} "${input.key}" in Room ${roomName} (${roomId})${where}, ` +
            `hostnames: ${hostnames.toSorted().join(", ") || "none"}${suggested}`;
          let placeId: CardId | null = null;
          let answer: AskSpec["answer"] = null;
          // A new hostname needs `use` on its zone card: in the same gate, so one Ask covers the whole first deploy.
          const zoneNeeds = config.zoneRequirements?.({ cardId, hostnames }, ENSURE_OP) ?? [];
          if (input.driver === "cf-worker") {
            const gated = await gateDeployEnsure(storage, caller.memberId, {
              askKey: await config.askKey(),
              op: ENSURE_OP,
              text,
              requirements: [roomNeed, ...zoneNeeds],
              askable: zoneNeeds,
              ...(repoRun === undefined ? {} : { repoRun }),
              deploy,
              bind,
              ...(caller.noAsk ? { noAsk: true } : {}),
              now,
            });
            answer = gated.answer;
          } else {
            const candidates = matchingPlaces(graph, runsOn, config.machineStatus);
            const verdictOn = (place: PlaceCandidate) =>
              runs(graph, caller.memberId, control(cardTarget(place.id)), now).verdict;
            const runnable = candidates.filter((place) => verdictOn(place) === "run");
            const direct = runnable.find((place) => place.online) ?? runnable[0] ?? null;
            const roomRuns = runs(graph, caller.memberId, roomNeed, now).verdict === "run";
            const requirements: Requirement[] = [roomNeed, ...zoneNeeds];
            // The caller already holds the Room: the Ask goes to the approver of a machine, or the call is refused.
            let askedPlace: PlaceCandidate | null = null;
            if (roomRuns && direct === null) {
              askedPlace = candidates.find((place) => verdictOn(place) === "ask") ?? candidates[0] ?? null;
              if (askedPlace === null)
                throw new PluginError(
                  "invalid",
                  `No machine has the labels ${["deploy", ...runsOn].join(", ")}. Add them in Machines first.`,
                );
              requirements.push(control(cardTarget(askedPlace.id)));
            }
            // Always through the gate: an unused approval with the approver's machine choice wins over `direct`.
            const gated = await gateDeployEnsure(storage, caller.memberId, {
              askKey: await config.askKey(),
              op: ENSURE_OP,
              text,
              requirements,
              askable: zoneNeeds,
              placeCriteria: { runsOn },
              ...(repoRun === undefined ? {} : { repoRun }),
              deploy,
              bind,
              ...(caller.noAsk ? { noAsk: true } : {}),
              now,
            });
            answer = gated.answer;
            placeId = gated.chosenPlaceId ?? direct?.id ?? askedPlace?.id ?? null;
            if (placeId === null)
              throw new PluginError(
                "refused",
                `Refused: needs control on a machine with the labels ${["deploy", ...runsOn].join(", ")}.`,
              );
          }

          // The gate awaited, so check the current graph again before the write; nothing below awaits until it.
          refusePaused();
          const current = loadGraph(sql);
          if (current.cards.has(cardId))
            throw new PluginError("invalid", `Card ${cardId} was made meanwhile. Run the deploy again.`);
          if (
            answer?.room === undefined &&
            (resolveSuggest(current, input.suggest).roomId ?? defaultRoom(current)) !== roomId
          )
            throw new PluginError(
              "invalid",
              `The Room of ${cardId} changed meanwhile. Run the deploy again.`,
            );
          // What the approver picked wins: `ask.answer` checked it and stored the exact Wires. With no Ask, the caller
          // makes what it may: a new Room or Member only as `room.create` or `member.set` on the Room `kitshn` allow,
          // and a Wire only when it gives no more than the caller holds where the card lands.
          const skipped = suggestion.wires.flatMap((wire) =>
            wire.skipped === null ? [] : [`the Wire for ${wire.label}: ${wire.skipped}`],
          );
          let room: ApprovedRoom | null;
          let wires: ApprovedWire[];
          if (answer !== null) {
            room = answer.room ?? null;
            wires = answer.wires === undefined ? defaultWires(suggestion.wires) : [...answer.wires];
          } else {
            const createsRoom = holdsTopRoom(current, caller.memberId, "room.create", now);
            const createsMember = holdsTopRoom(current, caller.memberId, "member.set", now);
            room = suggestion.missingRoom !== null && createsRoom ? { create: suggestion.missingRoom } : null;
            if (suggestion.missingRoom !== null && !createsRoom)
              skipped.push(
                `the new Room "${suggestion.missingRoom}": it needs control on kitshn, so the card went to ${roomName}`,
              );
            // A new top-level Room inherits the Room kitshn, so a Wire there must fit what the caller holds on kitshn.
            const landsIn = roomTarget(room === null ? roomId : KITSHN_ROOM_ID);
            wires = [];
            for (const view of suggestion.wires) {
              const who: ApprovedWire["who"] | null =
                view.memberId !== null
                  ? { memberId: view.memberId as MemberId }
                  : view.create === null
                    ? null
                    : { create: view.create };
              if (view.skipped !== null || who === null) continue;
              if ("create" in who && !createsMember) {
                skipped.push(`the Wire for ${view.label}: a new Member needs control on kitshn`);
                continue;
              }
              const wire: ApprovedWire = {
                who,
                level: view.level,
                ops: view.ops,
                needsPasskey: view.needsPasskey,
                asks: view.asks as MemberId | null,
                expiresIn: view.expiresIn,
              };
              if (
                !holdsGrant(
                  current,
                  caller.memberId,
                  caller.passkey ?? false,
                  wireGrant(landsIn, wire, now),
                  now,
                )
              ) {
                skipped.push(`the Wire for ${view.label}: it gives more than the deploy holds there`);
                continue;
              }
              wires.push(wire);
            }
          }
          if (
            room !== null &&
            "roomId" in room &&
            room.roomId !== KITSHN_ROOM_ID &&
            !current.rooms.has(room.roomId)
          )
            throw new PluginError(
              "invalid",
              `The approved Room ${room.roomId} was deleted meanwhile. Run the deploy again.`,
            );
          const chosen = placeId === null ? undefined : current.cards.get(placeId);
          if (placeId !== null && (chosen === undefined || !isPlaceCard(chosen)))
            throw new PluginError("invalid", `The chosen machine ${placeId} is not a machine.`);
          config.validateHostnames?.(cardId, hostnames);
          const repoName = repo === null ? null : (repo.split("/")[1] ?? repo);
          const title =
            repoName === null ? input.key : input.key === "app" ? repoName : `${repoName} ${input.key}`;
          const workload: JsonObject = {
            driver: input.driver,
            status: "online",
            appKey: input.key,
            hostnames,
            ...(hostnames[0] === undefined ? {} : { address: hostnames[0] }),
            ...(caller.oidcRepoId ? { repoId: caller.oidcRepoId } : {}),
            ...(input.driver === "cf-worker" ? { script: defaultScriptName(cardId) } : { project: cardId }),
          };
          // One transaction: the new Room, the new Members, the card and its Wires land together, or none does.
          const finalRoomId = storage.transactionSync(() => {
            const writer = new Writer(sql);
            const placed = writeRoom(writer, current, room, roomId);
            writer.card(cardId, {
              id: cardId,
              placeId,
              roomId: placed,
              name: title.slice(0, 120),
              icon: null,
              notes: "",
              links: [],
              tags: [],
              capabilities: { workload: { version: 1, config: workload, grantedBy: null } },
            });
            // The deployer controls its new card, so later deploys pass the one rule with no Ask.
            const deployerWire = previewWireId(cardId, caller.memberId);
            writer.wire(deployerWire, {
              id: deployerWire,
              targetKind: "card",
              targetId: cardId,
              who: caller.memberId,
              level: "control",
              ops: null,
              needsPasskey: false,
              asks: null,
              endsAt: null,
            });
            skipped.push(...writeWires(sql, writer, current, { cardId, wires, now }));
            commit(sql, writer, caller.memberId, `${ENSURE_OP} ${cardId}`, now, null);
            return placed;
          });
          publish([{ event: { type: "graph.changed", changeId: null }, to: "all" }]);
          await config.scheduleReconcile();
          return { cardId, created: true, placeId, roomId: finalRoomId, skipped };
        },
      }),
      preview_ensure: callOp({
        description: "Create or update the pull request preview card of an app card, on its own hostname.",
        input: Schema.Struct({
          cardId: CardIdSchema,
          pr: PrNumber,
          hostname: Hostname,
          /** The Room (name or id) and Wires of a new preview card; default Private. */
          suggest: Schema.optionalKey(Schema.NullOr(Suggest)),
        }),
        output: Schema.Struct({ cardId: CardIdSchema, skipped: Schema.Array(Schema.String) }),
        ...onCard("control"),
        async run(context, input) {
          checkPrMatch(input.pr, context.caller);
          const parent = store.getCard(sql, input.cardId);
          if (parent === null) throw new PluginError("not-found", `No card ${input.cardId}.`);
          const previewId = previewCardId(input.cardId, input.pr);
          // A preview runs what its app runs: the workload of the app, or an imported kitshn 2 static site as a Worker.
          const legacyStatic =
            capabilityConfig(parent, externalCapability(KITSHN2_PLUGIN))?.["type"] === "site.static";
          const runtime: CapabilityKey | null = legacyStatic ? "workload" : runtimeCapability(parent);
          if (runtime === null)
            throw new PluginError("invalid", `Card ${input.cardId} runs nothing to preview.`);
          const driver = legacyStatic ? "cf-worker" : workloadDriver(parent);
          const existing = store.getCard(sql, previewId);
          if (existing !== null) {
            const existingParent = previewOf(existing);
            if (existingParent !== input.cardId)
              throw new PluginError("refused", `${previewId} is not a preview of ${input.cardId}.`);
          }
          config.validateHostnames?.(previewId, [input.hostname], {
            memberId: context.caller.memberId,
            passkey: context.caller.passkey ?? false,
            op: `${DEPLOY_PLUGIN}.preview_ensure`,
            now: context.now,
            previewOf: input.cardId,
          });
          const skipped: string[] = [];
          // One transaction on a graph read inside it: the preview guard checks the graph that the writes land on.
          storage.transactionSync(() => {
            const graph = loadGraph(sql);
            // The check names this op, so a Wire with `ops: ["*"]` on the top Room passes it.
            const isAdmin = holdsTopRoom(
              graph,
              context.caller.memberId,
              `${DEPLOY_PLUGIN}.preview_ensure`,
              context.now,
            );
            // Preview guard: a preview gives everyone at most what its app gives them, unless an admin deploys it.
            const withinApp = (grant: Omit<WireGrant, "targetKind" | "targetId">) =>
              isAdmin ||
              holdsGrant(
                graph,
                EVERYONE_MEMBER_ID,
                false,
                { ...cardTarget(input.cardId), ...grant },
                context.now,
              );
            const roomWithinApp = (roomId: RoomId) =>
              effectiveAudience(graph, roomTarget(roomId), context.now)
                .grants.filter((grant) => grant.leafId === EVERYONE_MEMBER_ID)
                .every((grant) => withinApp(grant));
            const suggestion = existing === null ? resolveSuggest(graph, input.suggest) : null;
            const requested = suggestion?.roomId ?? null;
            if (suggestion?.missingRoom != null)
              skipped.push(`the Room "${suggestion.missingRoom}": a preview creates no Room`);
            let targetRoomId: RoomId;
            if (existing !== null) {
              targetRoomId = existing.roomId as RoomId;
            } else if (requested !== null && !roomWithinApp(requested)) {
              skipped.push(
                `the Room ${graph.rooms.get(requested)?.name ?? requested}: it gives everyone more than the app does`,
              );
              targetRoomId = PRIVATE_ROOM_ID;
            } else if (requested !== null) {
              const allowedRoom =
                requested === (parent.roomId as RoomId) ||
                requested === PRIVATE_ROOM_ID ||
                isAdmin ||
                effectiveAudience(graph, roomTarget(requested), context.now).grants.some(
                  (grant) =>
                    callerLeaves(context.caller.memberId).has(grant.leafId) &&
                    hasFullControl(grant) &&
                    grant.asks === null,
                );
              if (!allowedRoom)
                throw new PluginError(
                  "refused",
                  `Caller cannot place preview ${previewId} in room ${requested}.`,
                );
              targetRoomId = requested;
            } else {
              targetRoomId = PRIVATE_ROOM_ID;
            }
            const parentCard = graph.cards.get(input.cardId);
            const parentName = parentCard ? cardTitle(parentCard) : input.cardId;
            const title = `${parentName} pr-${input.pr}`;
            const previous = existing === null ? null : capabilityConfig(existing, runtime);
            // A new preview takes nothing of its app's config but the `type` of an external runtime: never its
            // hostnames, env bindings or addresses.
            const type = legacyStatic ? undefined : capabilityConfig(parent, runtime)?.["type"];
            const config: JsonObject = {
              ...(previous ?? (typeof type === "string" ? { type } : {})),
              ...(driver === null ? {} : { driver }),
              status: "online",
              address: input.hostname,
              hostnames: [input.hostname],
              ...(driver === "cf-worker" ? { script: defaultScriptName(previewId) } : {}),
              ...(driver === "compose" ? { project: previewId } : {}),
            };
            // The app config of the preview stays apart from its app: release state and drift are its own.
            const { deploy: _deploy, configDrift: _drift, ...fresh } = config;
            store.putCard(sql, {
              id: previewId,
              placeId: parent.placeId,
              roomId: targetRoomId,
              name: title.slice(0, 120),
              icon: null,
              notes: "",
              tags: [],
              links: [
                {
                  relation: "preview_of",
                  toCardId: input.cardId,
                  config: {
                    pr: input.pr,
                    ...(context.caller.oidcHeadRef ? { headRef: context.caller.oidcHeadRef } : {}),
                  },
                },
              ],
              capabilities: {
                [runtime]: {
                  version: (existing?.capabilities[runtime]?.version ?? 0) + 1,
                  config: fresh,
                  grantedBy: null,
                },
              },
            });
            // The caller controls the preview card, so later deploy and teardown ops pass the one rule.
            const after = loadGraph(sql);
            const audience = effectiveAudience(after, cardTarget(previewId), context.now);
            const alreadyControls = audience.grants.some(
              (grant) =>
                callerLeaves(context.caller.memberId).has(grant.leafId) &&
                hasFullControl(grant) &&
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
            if (existing !== null || suggestion === null) return;
            // The Wires of a new preview: only for Members that exist, and to everyone (or a set that holds everyone)
            // only within the preview guard.
            const wires: ApprovedWire[] = [];
            for (const view of suggestion.wires) {
              if (view.skipped !== null || view.create !== null) {
                skipped.push(`the Wire for ${view.label}: ${view.skipped ?? "a preview creates no Member"}`);
                continue;
              }
              for (const wire of defaultWires([view])) {
                const reachesEveryone =
                  "memberId" in wire.who && leavesOf(graph, wire.who.memberId).has(EVERYONE_MEMBER_ID);
                if (reachesEveryone && !withinApp(wireGrant(cardTarget(input.cardId), wire, context.now))) {
                  skipped.push(`the Wire for ${view.label}: it gives everyone more than the app does`);
                  continue;
                }
                wires.push(wire);
              }
            }
            if (wires.length === 0) return;
            const writer = new Writer(sql);
            skipped.push(...writeWires(sql, writer, graph, { cardId: previewId, wires, now: context.now }));
            commit(
              sql,
              writer,
              context.caller.memberId,
              `deploy.preview_ensure ${previewId}`,
              context.now,
              null,
            );
          });
          publish([{ event: { type: "graph.changed", changeId: null }, to: "all" }]);
          await config.scheduleReconcile();
          return { cardId: previewId, skipped };
        },
      }),
      preview_remove: callOp({
        description: "Remove the pull request preview card of an app card.",
        input: Schema.Struct({
          cardId: CardIdSchema,
          pr: PrNumber,
        }),
        output: Schema.Struct({ removed: Schema.Boolean, cardId: CardIdSchema }),
        ...onCard("control"),
        async run(context, input) {
          const previewId = previewCardId(input.cardId, input.pr);
          const existing = store.getCard(sql, previewId);
          if (context.caller.preview) {
            const tokenPr = context.caller.oidcPr ?? null;
            if (tokenPr !== null) {
              checkPrMatch(input.pr, context.caller);
            } else {
              if (context.caller.oidcEvent !== "pull_request" || (context.caller.oidcHeadRef ?? "") === "")
                throw new PluginError(
                  "refused",
                  `This pull request run has no pull request number and cannot touch preview pr-${input.pr}.`,
                );
              if (existing !== null && !canClosedPrTearDown(context.caller, existing))
                throw new PluginError(
                  "refused",
                  `This closed pull request run (${context.caller.oidcHeadRef}) cannot remove preview pr-${input.pr}.`,
                );
            }
          }
          if (existing === null) return { removed: false, cardId: previewId };
          if (previewId === input.cardId || previewOf(existing) !== input.cardId)
            throw new PluginError("refused", `${previewId} is not a preview of ${input.cardId}.`);
          // Delete every Wire targeting the preview card before deleting the card so loadGraph never sees a dangling Wire.
          const graph = loadGraph(sql);
          for (const wire of graph.wiresOn.get(targetKey(cardTarget(previewId))) ?? [])
            store.deleteWire(sql, wire.id);
          store.deleteCard(sql, previewId);
          deleteCardSiteMeta(sql, previewId);
          trackSiteCard(sql, previewId, existing, null, Date.now());
          publish([{ event: { type: "graph.changed", changeId: null }, to: "all" }]);
          await config.scheduleReconcile();
          return { removed: true, cardId: previewId };
        },
      }),
      compose_start: callOp({
        description:
          "Start a Docker Compose deploy of an uploaded source bundle on the machine of the card. Follow the job with deploy.job_status.",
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
          /**
           * The Actions of the recipe (K-1781), which the deploy writes to the `actions` key of the card
           * body; `{}` removes them. Missing: the card keeps the Actions that it has.
           */
          actions: Schema.optionalKey(RecipeActions),
          /** K-906: the shared cap of the previews of the app. Only a preview card forwards it. */
          previewLimits: Schema.optionalKey(RecipePreviewLimits),
          /** #384: how the machine switches to the new release, and the commit that the bundle holds. */
          strategy: Schema.optionalKey(DeployStrategySchema),
          healthcheck: Schema.optionalKey(HealthcheckSchema),
          commit: Schema.optionalKey(CommitShaSchema),
        }),
        output: Schema.Struct({ jobId: Schema.String, machine: Schema.String }),
        ...onCard("control"),
        async run(context, input) {
          if (bridge === null) throw new PluginError("offline", "This kitshn takes no daemon connections.");
          const card = store.getCard(sql, input.cardId);
          if (card === null) throw new PluginError("not-found", `No card ${input.cardId}.`);
          if (card.placeId === null)
            throw new PluginError("invalid", `Card ${input.cardId} runs on no machine.`);
          config.validateHostnames?.(input.cardId, input.hostnames, {
            memberId: context.caller.memberId,
            passkey: context.caller.passkey ?? false,
            op: `${DEPLOY_PLUGIN}.compose_start`,
            now: context.now,
            previewOf: previewOf(card) as CardId | null,
          });
          // Plan #401, section 5: a deploy defines the Actions of its card, with the checks of actions.configure.
          if (input.actions !== undefined)
            checkActions(
              loadGraph(sql),
              {
                memberId: context.caller.memberId,
                passkey: context.caller.passkey ?? false,
                preview: context.caller.preview,
              },
              card,
              input.actions,
              context.now,
            );
          const bundle = getBundleRecord(sql, input.bundleId);
          if (bundle === null || bundle.cardId !== input.cardId || bundle.placeId !== card.placeId)
            throw new PluginError("invalid", `Bundle ${input.bundleId} does not belong to ${input.cardId}.`);
          if (bundle.consumed === true)
            throw new PluginError("invalid", `Bundle ${input.bundleId} was already used.`);
          putBundleRecord(sql, input.bundleId, { ...bundle, consumed: true });

          // Update the hostnames and address of the workload so the reconciler and claimedHostnames cover every hostname
          // (including extra zones). The Actions of the recipe go to the `actions` capability.
          const workloadChanged = writeDeployedCapability(sql, input.cardId, "workload", {
            config: {
              ...capabilityConfig(card, "workload"),
              driver: "compose",
              address: input.hostnames[0]!,
              hostnames: [...input.hostnames],
              project: input.cardId,
              status: "online",
            },
            grantedBy: card.capabilities.workload?.grantedBy ?? null,
          });
          const actionsChanged =
            input.actions !== undefined &&
            writeDeployedCapability(
              sql,
              input.cardId,
              "actions",
              { config: stampActions(input.actions, context.caller.memberId) as JsonObject, grantedBy: null },
              true,
            );
          if (workloadChanged || actionsChanged) {
            publish([{ event: { type: "graph.changed", changeId: null }, to: "all" }]);
            // New hostnames need their DNS records and Access apps; the op returns no `graph.changed` event.
            await config.scheduleReconcile();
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
            ...previewDeployOf(card, input.previewLimits),
            ...(input.strategy === undefined ? {} : { strategy: input.strategy }),
            ...(input.healthcheck === undefined ? {} : { healthcheck: input.healthcheck }),
            ...(input.commit === undefined ? {} : { commit: input.commit }),
          };
          if (!bridge.sendJob(card.placeId as CardId, id, command)) {
            deleteBundleRecord(sql, input.bundleId);
            config.onBundleDone?.(input.bundleId);
            throw new PluginError(
              "offline",
              `The machine ${card.placeId} is not connected. Try again when it is online.`,
            );
          }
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
              to: jobAudience(job),
            },
          ]);
          const graph = loadGraph(sql);
          const placeCard = graph.cards.get(card.placeId as CardId);
          return { jobId: job.id, machine: placeCard ? cardTitle(placeCard) : card.placeId };
        },
      }),
      /**
       * #384: redeploys an app with its current store values. A Compose app whose machine keeps its active release
       * restarts that release with no rebuild; else its GitHub workflow runs; else the caller gets the CLI command.
       */
      redeploy: callOp({
        description: composeOps["deploy.redeploy"].description,
        input: composeOps["deploy.redeploy"].input,
        output: composeOps["deploy.redeploy"].output,
        ...onCard("control"),
        ask: composeOps["deploy.redeploy"].ask,
        async run(context, input) {
          if (context.caller.preview)
            throw new PluginError("refused", "A pull request preview cannot redeploy an app.");
          const card = store.getCard(sql, input.cardId);
          if (card === null) throw new PluginError("not-found", `No card ${input.cardId}.`);
          if (workloadDriver(card) !== "compose" && workloadDriver(card) !== "cf-worker")
            throw new PluginError("invalid", `${input.cardId} is no compose or cf-worker workload.`);
          const body = capabilityConfig(card, "workload") ?? {};
          const stored = recipeByCard(sql, input.cardId);
          const appKey =
            typeof body["appKey"] === "string"
              ? body["appKey"]
              : (Object.entries(stored?.current.cards ?? {}).find(([, id]) => id === input.cardId)?.[0] ??
                null);
          const caller = { memberId: context.caller.memberId, passkey: context.caller.passkey ?? false };
          const active = Schema.decodeUnknownOption(CardDeployStateSchema)(body["deploy"]);
          const redeploy = config.redeploy;
          if (
            redeploy !== undefined &&
            workloadDriver(card) === "compose" &&
            card.placeId !== null &&
            input.rebuild !== true &&
            Option.isSome(active)
          ) {
            const env = await redeploy.env(input.cardId, caller);
            if (env !== null) {
              const started = await redeploy.machine(input.cardId, card.placeId as CardId, caller, {
                releaseTag: active.value.activeRelease,
                env,
              });
              return { mode: "machine" as const, ...started };
            }
          }
          const repoId = body["repoId"];
          if (redeploy !== undefined && typeof repoId === "string") {
            const app = appKey === null ? undefined : stored?.current.apps[appKey];
            const branch =
              isRecord(app) && typeof app["branch"] === "string" ? (app["branch"] as string) : null;
            const dispatched = redeploy.dispatch(repoId, branch);
            if (dispatched !== null) return { mode: "github-dispatch" as const, ...(await dispatched) };
          }
          return { mode: "cli-required" as const, command: redeployCommand(appKey) };
        },
      }),
      job_status: callOp({
        description: "Read the state and output of a deploy job, from the output offset since.",
        input: Schema.Struct({
          cardId: CardIdSchema,
          jobId: Text,
          since: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
        }),
        output: Schema.Struct({
          state: Schema.Literals(JOB_STATES),
          output: Schema.String,
          offset: Schema.Int,
        }),
        ...onCard("use"),
        async run(_context, input) {
          const job = store.getJob(sql, input.jobId);
          if (job === null || job.cardId !== input.cardId)
            throw new PluginError("not-found", `No job ${input.jobId} for ${input.cardId}.`);
          const since = input.since ?? 0;
          const streamed = readJobOutput(sql, input.jobId, since);
          if (streamed.offset > 0)
            return { state: job.state, output: streamed.output, offset: streamed.offset };
          const summary = job.summary ?? "";
          return {
            state: job.state,
            output: since >= summary.length ? "" : summary.slice(since),
            offset: summary.length,
          };
        },
      }),
      context: callOp({
        description:
          "Read what a recipe may use on this kitshn: its zones, the Rooms, identities, Member sets and store keys that the caller sees, external plugin schemas, and the trusted GitHub owners. Never a value.",
        input: Schema.Struct({}),
        output: DeployContext,
        level: "view",
        read: "caller",
        requires: () => [],
        async run(context) {
          const memberId = context.caller.memberId;
          // The zones and the trusted owners describe this kitshn, so a visitor with no login gets none of them.
          if (memberId === EVERYONE_MEMBER_ID)
            throw new PluginError("refused", "Sign in to read what a recipe may use on this kitshn.");
          const graph = loadGraph(sql);
          const facts = config.context?.() ?? { zone: null, zones: [], trustedOwners: [] };
          const rooms = cardRooms(graph)
            .filter((room) => sees(graph, memberId, roomTarget(room.id), context.now))
            .map((room) => ({ id: room.id, name: room.name }));
          // The names of the identities and Member sets are part of the map, so a caller that does not see the Room
          // kitshn gets only everyone.
          const members = [
            { id: EVERYONE_MEMBER_ID, name: "everyone" },
            ...(sees(graph, memberId, roomTarget(KITSHN_ROOM_ID), context.now)
              ? [...graph.members.values()]
                  .filter((member) => member.kind !== "leaf")
                  .map((member) => ({ id: member.id, name: member.name ?? member.id }))
              : []),
          ];
          const values = sqlValues(sql);
          const stores: Record<string, { title: string; secrets: string[]; values: string[] }> = {};
          const plugins: Record<string, { schema: unknown; env: boolean; backup: boolean }> = {};
          for (const card of graph.cards.values()) {
            if (!sees(graph, memberId, cardTarget(card.id), context.now)) continue;
            const keys = values.keys(card.id).filter((key) => !key.startsWith("preview:"));
            if (keys.length > 0)
              stores[card.id] = {
                title: cardTitle(card),
                secrets: keys.filter((key) => values.get(card.id, key)?.encrypted === true),
                values: keys.filter((key) => values.get(card.id, key)?.encrypted === false),
              };
            if (!isPlaceCard(card)) continue;
            for (const report of config.machinePlugins?.(card.id) ?? []) {
              if (!report.external || report.recipe === undefined) continue;
              if (pluginNameProblem(report.plugin, KERNEL_NAMESPACES) !== null) continue;
              const schema = report.recipe.schema ?? null;
              if (schema !== null && jsonSchemaProblem(schema) !== null) continue;
              plugins[report.plugin] ??= {
                schema,
                env: report.recipe.env ?? false,
                backup: report.recipe.backup ?? false,
              };
            }
          }
          return {
            zone: facts.zone,
            zones: [...facts.zones],
            rooms,
            members,
            stores,
            plugins,
            trustedOwners: [...facts.trustedOwners],
          };
        },
      }),
      recipe_save: callOp({
        description:
          "Store the compiled recipe of a production deploy for its GitHub repo, so the map and agents read it without running repo code.",
        input: Schema.Struct({
          source: RecipeSnapshot.fields.source,
          inputs: RecipeSnapshot.fields.inputs,
          apps: RecipeSnapshot.fields.apps,
          cards: Schema.Record(Schema.String, CardIdSchema).check(
            Schema.isMinProperties(1),
            Schema.isMaxProperties(10),
          ),
        }),
        output: Schema.Struct({ repoId: Schema.String, replaced: Schema.Boolean }),
        level: "control",
        requires: (input) =>
          Object.values(input.cards).map((cardId) => ({ ...cardTarget(cardId), level: "control" as const })),
        async run(context, input) {
          // A preview runs code of a pull request, so it never replaces what production declares.
          if (context.caller.preview)
            throw new PluginError("refused", "A pull request preview does not store its recipe.");
          const repoId = context.caller.oidcRepoId ?? null;
          const repo = callerRepo(loadGraph(sql), context.caller.memberId);
          if (repoId === null || repo === null)
            throw new PluginError("invalid", "Only a GitHub Actions deploy of a repo stores its recipe.");
          const issues = validateRecipe(input.apps);
          if (issues.length > 0)
            throw new PluginError(
              "invalid",
              `The recipe has issues: ${issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ")}`,
            );
          if (new TextEncoder().encode(JSON.stringify(input)).byteLength > RECIPE_MAX_BYTES)
            throw new PluginError("invalid", `A stored recipe holds at most ${RECIPE_MAX_BYTES} bytes.`);
          const replaced = recipeByRepoId(sql, repoId) !== null;
          saveRecipe(sql, repoId, repo, { ...input, at: context.now });
          return { repoId, replaced };
        },
      }),
      recipe_read: callOp({
        description:
          "Read the compiled recipe that the last production deploy stored, with the one before it, by card, GitHub repo id or owner/name.",
        input: Schema.Union([
          Schema.Struct({ cardId: CardIdSchema }),
          Schema.Struct({ repoId: Schema.String.check(Schema.isPattern(/^[0-9]{1,20}$/)) }),
          Schema.Struct({ repo: Schema.String.check(Schema.isMinLength(3), Schema.isMaxLength(140)) }),
        ]),
        output: StoredRecipe,
        level: "view",
        read: "caller",
        requires: () => [],
        async run(context, input) {
          const graph = loadGraph(sql);
          const stored =
            "cardId" in input
              ? recipeByCard(sql, input.cardId)
              : "repoId" in input
                ? recipeByRepoId(sql, input.repoId)
                : recipeByRepo(sql, input.repo);
          // A recipe that the caller may not read answers as one that does not exist.
          const visible =
            stored === null ? null : recipeFor(graph, context.caller.memberId, stored, context.now);
          if (visible === null) throw new PluginError("not-found", "No stored recipe.");
          return visible;
        },
      }),
      recipe_list: callOp({
        description: "List the stored compiled recipes whose cards the caller sees.",
        input: Schema.Struct({}),
        output: RecipeList,
        level: "view",
        read: "caller",
        requires: () => [],
        async run(context) {
          const graph = loadGraph(sql);
          const recipes = sql
            .exec<{ scope_key: string }>("SELECT scope_key FROM plugin_kv WHERE plugin_kind = ?", RECIPE_KIND)
            .toArray()
            .flatMap((row) => {
              const stored = recipeByRepoId(sql, row.scope_key);
              const visible =
                stored === null ? null : recipeFor(graph, context.caller.memberId, stored, context.now);
              return visible === null ? [] : [visible];
            })
            .map((stored) => ({
              repoId: stored.repoId,
              repo: stored.repo,
              cards: stored.current.cards,
              commit: stored.current.source.commit,
              sha256: stored.current.source.sha256,
              at: stored.current.at,
            }));
          return { recipes };
        },
      }),
    },
  };
}
