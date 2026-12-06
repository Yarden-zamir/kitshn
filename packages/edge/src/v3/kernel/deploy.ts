// Pure v3 deploy orchestration kernel plugin (`deploy.*`):
// - `deploy.ensure_card`: resolves (and on the first deploy creates) the prod card of a repo app, with an Ask when
//   the caller lacks the Room or machine.
// - `deploy.preview_ensure` / `deploy.preview_remove`: ephemeral PR preview cards derived from a parent prod card.
// - `deploy.compose_start` / `deploy.job_status`: asynchronous Compose source-bundle deploys on the target machine
//   daemon over `/connect`, avoiding Cloudflare's 100s proxy timeout on long Docker/Rust builds.
import {
  PLACE_KIND,
  KITSHN_ROOM_ID,
  PRIVATE_ROOM_ID,
  cardTarget,
  effectiveAudience,
  evaluateRule,
  roomTarget,
  targetKey,
  type CardId,
  type Graph,
  type MemberId,
  type Requirement,
  type RoomId,
} from "@kitshn/core";
import { Schema } from "effect";
import { CF_APP_KIND, COMPOSE_APP_KIND } from "../shared/kinds.ts";
import type { JobCommand } from "../../../../daemon/src/v3/protocol.ts";
import { RecipeActions, type RecipeAction } from "../../../../kitshn/src/v3/recipe.ts";
import { JOB_STATES } from "../db/schema.ts";
import * as store from "../db/store.ts";
import { holdsTopRoom } from "./state.ts";
import { CardIdSchema, PluginError, callOp, onCard, type Plugin } from "../plugins/contract.ts";
import { defaultScriptName } from "../plugins/cf-app.ts";
import { callerRepo, repoRunOf } from "./asks.ts";
import { cardTitle, loadGraph } from "./graph.ts";
import type { ConnectBridge } from "./connect.ts";
import type { Broadcast } from "./events.ts";
import { deleteCardSiteMeta } from "./site-meta.ts";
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

/**
 * Plan #401, section 5: a deploy defines the Actions of its card. A Compose Action (with `service`) runs inside the
 * project's containers, which the deploy controls already. A host Action runs on the machine itself, so only a caller
 * who controls the machine defines one. Known limit: a passkey Wire on the machine does not count here, as a deploy
 * comes from the CLI or a workflow; revisit if a host Action needs a passkey owner.
 */
export function checkHostActions(
  graph: Graph,
  caller: { readonly memberId: MemberId; readonly passkey: boolean },
  placeId: CardId,
  actions: Readonly<Record<string, RecipeAction>> | undefined,
  now: number,
): void {
  const host = Object.entries(actions ?? {}).filter(([, action]) => action.service === undefined);
  if (host.length === 0) return;
  // A1: a host Action runs a command on the machine, so it needs what `exec.run` needs there: `exec.run` or full
  // control. A Wire for deploys only, such as `deploy.compose_start`, is not enough.
  const requirements: Requirement[] = [{ ...cardTarget(placeId), level: "control", op: "exec.run" }];
  const request = { caller: caller.memberId, passkey: caller.passkey, requirements };
  if (evaluateRule(graph, request, now).verdict !== "run")
    throw new PluginError(
      "refused",
      `The Actions ${host.map(([name]) => name).join(", ")} run on the host, so they need exec.run on the machine ${placeId}. Give them a service, or deploy as a member who may run commands on the machine.`,
    );
}

/** The `actions` of a deploy input: missing keeps the Actions of the card, `{}` removes them. */
export const DeployActions = Schema.Struct({ actions: Schema.optionalKey(RecipeActions) });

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
  /** Validates that `cardId` may claim every hostname (zone, reserved hosts, no conflict with other cards). */
  readonly validateHostnames?: (cardId: CardId, hostnames: readonly string[]) => void;
  /** Deletes an R2 bundle when a compose job fails to dispatch. */
  readonly onBundleDone?: (bundleId: string) => void;
}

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

  /** The Room of a new app card: the asked Room, else everyone for a public app, else Deployments, owner, Private. */
  function targetRoom(graph: Graph, room: string | null | undefined, isPublic: boolean): RoomId {
    // The top Room holds no cards, so a recipe `room` never names it, even when it reads `kitshn`.
    const rooms = [...graph.rooms.values()].filter((each) => each.id !== KITSHN_ROOM_ID);
    if (room !== undefined && room !== null) {
      const wanted = room.toLowerCase();
      const found =
        rooms.find((each) => each.id === room) ?? rooms.find((each) => each.name.toLowerCase() === wanted);
      if (found === undefined) throw new PluginError("invalid", `No Room ${room}.`);
      return found.id;
    }
    const everyone = "circle:everyone" as RoomId;
    if (isPublic && graph.rooms.has(everyone)) return everyone;
    const deployments = rooms.find((each) => each.name === "Deployments");
    if (deployments !== undefined) return deployments.id;
    const owner = "circle:owner" as RoomId;
    return graph.rooms.has(owner) ? owner : PRIVATE_ROOM_ID;
  }

  return {
    kind: DEPLOY_PLUGIN,
    ops: {
      ensure_card: callOp({
        description:
          "Find or create the app card of a deploy, by app key and hostnames. Creating a card can need approval to place it on a machine.",
        input: Schema.Struct({
          key: AppKey,
          kind: Schema.Literals([COMPOSE_APP_KIND, CF_APP_KIND]),
          hostnames: Schema.Array(Hostname).check(Schema.isMaxLength(5)),
          cardId: Schema.optionalKey(Schema.NullOr(CardIdSchema)),
          runsOn: Schema.optionalKey(Schema.Array(Text).check(Schema.isMaxLength(20))),
          room: Schema.optionalKey(Schema.NullOr(Text)),
          public: Schema.optionalKey(Schema.Boolean),
        }),
        output: Schema.Struct({
          cardId: CardIdSchema,
          created: Schema.Boolean,
          placeId: Schema.NullOr(CardIdSchema),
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
                now,
              });
            }
            return { cardId, created: false, placeId: (existing.placeId as CardId | null) ?? null };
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
          const isPublic = input.public === true;
          const roomId = targetRoom(graph, input.room, isPublic);
          const roomNeed = control(roomTarget(roomId));
          const roomName = graph.rooms.get(roomId)?.name ?? roomId;
          // The first hostname is the address of the card, so the order stays; the Ask text sorts them.
          const hostnames = [...new Set(input.hostnames.map((host) => host.toLowerCase()))];
          const runsOn = [
            ...new Set((input.runsOn ?? ["docker"]).map((label) => label.toLowerCase())),
          ].sort();
          // The Ask text is also its argsHash: it names everything that the new card gets, so an approval covers
          // exactly this card and a call with other hostnames, visibility or Room makes a new Ask.
          const what = input.kind === CF_APP_KIND ? "Worker app" : "Compose app";
          const where =
            input.kind === CF_APP_KIND ? "" : ` on a machine with ${["deploy", ...runsOn].join(", ")}`;
          const text =
            `${ENSURE_OP} ${cardId}: create ${what} "${input.key}" in Room ${roomName} (${roomId})${where}, ` +
            `${isPublic ? "public" : "not public"}, hostnames: ${hostnames.toSorted().join(", ") || "none"}`;
          let placeId: CardId | null = null;
          if (input.kind === CF_APP_KIND) {
            await gateDeployEnsure(storage, caller.memberId, {
              askKey: await config.askKey(),
              op: ENSURE_OP,
              text,
              requirements: [roomNeed],
              ...(repoRun === undefined ? {} : { repoRun }),
              now,
            });
          } else {
            const candidates = matchingPlaces(graph, runsOn, config.machineStatus);
            const verdictOn = (place: PlaceCandidate) =>
              runs(graph, caller.memberId, control(cardTarget(place.id)), now).verdict;
            const runnable = candidates.filter((place) => verdictOn(place) === "run");
            const direct = runnable.find((place) => place.online) ?? runnable[0] ?? null;
            const roomRuns = runs(graph, caller.memberId, roomNeed, now).verdict === "run";
            const requirements: Requirement[] = [roomNeed];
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
              placeCriteria: { runsOn },
              ...(repoRun === undefined ? {} : { repoRun }),
              now,
            });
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
          if (targetRoom(current, input.room, isPublic) !== roomId)
            throw new PluginError(
              "invalid",
              `The Room of ${cardId} changed meanwhile. Run the deploy again.`,
            );
          if (placeId !== null && current.cards.get(placeId)?.kind !== PLACE_KIND)
            throw new PluginError("invalid", `The chosen machine ${placeId} is not a machine.`);
          config.validateHostnames?.(cardId, hostnames);
          const repoName = repo === null ? null : (repo.split("/")[1] ?? repo);
          const title =
            repoName === null ? input.key : input.key === "app" ? repoName : `${repoName} ${input.key}`;
          const body: store.Json = {
            name: title,
            title,
            status: "online",
            appKey: input.key,
            hostnames,
            ...(hostnames[0] === undefined ? {} : { address: hostnames[0] }),
            ...(caller.oidcRepoId ? { repoId: caller.oidcRepoId } : {}),
            ...(input.kind === CF_APP_KIND ? { script: defaultScriptName(cardId) } : { project: cardId }),
          } as store.Json;
          storage.transactionSync(() => {
            store.putCard(sql, {
              id: cardId,
              kind: input.kind,
              placeId,
              roomId,
              public: isPublic,
              body,
            });
            // The deployer controls its new card, so later deploys pass the one rule with no Ask.
            store.putWire(sql, {
              id: previewWireId(cardId, caller.memberId),
              targetKind: "card",
              targetId: cardId,
              who: caller.memberId,
              level: "control",
              ops: null,
              needsPasskey: false,
              asks: null,
              endsAt: null,
            });
          });
          publish([{ event: { type: "graph.changed", changeId: null }, to: "all" }]);
          await config.scheduleReconcile();
          return { cardId, created: true, placeId };
        },
      }),
      preview_ensure: callOp({
        description: "Create or update the pull request preview card of an app card, on its own hostname.",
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
          if (existing !== null) {
            const existingParent = isRecord(existing.body) ? existing.body["previewOf"] : undefined;
            if (existingParent !== input.cardId)
              throw new PluginError("refused", `${previewId} is not a preview of ${input.cardId}.`);
          }
          const graph = loadGraph(sql);
          // The check names this op, so a Wire with `ops: ["*"]` on the top Room passes it.
          const isAdmin = holdsTopRoom(
            graph,
            context.caller.memberId,
            `${DEPLOY_PLUGIN}.preview_ensure`,
            context.now,
          );
          const parentRoom = graph.rooms.get(parent.roomId as RoomId);
          const parentIsPublic = parent.public || parentRoom?.public === true;
          if (input.public && !parentIsPublic && !isAdmin)
            throw new PluginError(
              "refused",
              `Cannot make preview ${previewId} public because ${input.cardId} is not public.`,
            );
          config.validateHostnames?.(previewId, [input.hostname]);
          const hasRoom = (id: string) => store.getRoom(sql, id) !== null;
          let targetRoomId: RoomId;
          if (existing !== null) {
            targetRoomId = existing.roomId as RoomId;
          } else if (input.public) {
            targetRoomId = hasRoom("circle:everyone") ? ("circle:everyone" as RoomId) : PRIVATE_ROOM_ID;
          } else if (input.roomId && hasRoom(input.roomId)) {
            const requested = input.roomId as RoomId;
            if (requested === KITSHN_ROOM_ID)
              throw new PluginError("invalid", "The kitshn Room holds no cards.");
            const allowedRoom =
              requested === (parent.roomId as RoomId) ||
              requested === PRIVATE_ROOM_ID ||
              requested === ("circle:owner" as RoomId) ||
              isAdmin ||
              effectiveAudience(graph, roomTarget(requested), context.now).grants.some(
                (grant) =>
                  grant.leafId === context.caller.memberId &&
                  grant.level === "control" &&
                  grant.ops === null &&
                  grant.asks === null,
              );
            if (!allowedRoom)
              throw new PluginError(
                "refused",
                `Caller cannot place preview ${previewId} in room ${requested}.`,
              );
            targetRoomId = requested;
          } else {
            targetRoomId = hasRoom("circle:owner") ? ("circle:owner" as RoomId) : PRIVATE_ROOM_ID;
          }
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
            ...(context.caller.oidcHeadRef ? { headRef: context.caller.oidcHeadRef } : {}),
            ...(kind === CF_APP_KIND ? { script: defaultScriptName(previewId) } : {}),
            ...(kind === COMPOSE_APP_KIND ? { project: previewId } : {}),
          } as store.Json;
          store.putCard(sql, {
            id: previewId,
            kind,
            placeId: parent.placeId,
            roomId: targetRoomId,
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
              if (existing !== null && !canClosedPrTearDown(context.caller, existing.body))
                throw new PluginError(
                  "refused",
                  `This closed pull request run (${context.caller.oidcHeadRef}) cannot remove preview pr-${input.pr}.`,
                );
            }
          }
          if (existing === null) return { removed: false, cardId: previewId };
          const previewOf = isRecord(existing.body) ? existing.body["previewOf"] : undefined;
          if (previewId === input.cardId || previewOf !== input.cardId)
            throw new PluginError("refused", `${previewId} is not a preview of ${input.cardId}.`);
          // Delete every Wire targeting the preview card before deleting the card so loadGraph never sees a dangling Wire.
          const graph = loadGraph(sql);
          for (const wire of graph.wiresOn.get(targetKey(cardTarget(previewId))) ?? [])
            store.deleteWire(sql, wire.id);
          store.deleteCard(sql, previewId);
          deleteCardSiteMeta(sql, previewId);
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
           * The Actions of the recipe (plan #401, section 5), which the deploy writes to the `actions` key of the card
           * body; `{}` removes them. Missing: the card keeps the Actions that it has.
           */
          actions: Schema.optionalKey(RecipeActions),
        }),
        output: Schema.Struct({ jobId: Schema.String, machine: Schema.String }),
        ...onCard("control"),
        async run(context, input) {
          if (bridge === null) throw new PluginError("offline", "This kitshn takes no daemon connections.");
          const card = store.getCard(sql, input.cardId);
          if (card === null) throw new PluginError("not-found", `No card ${input.cardId}.`);
          if (card.placeId === null)
            throw new PluginError("invalid", `Card ${input.cardId} runs on no machine.`);
          config.validateHostnames?.(input.cardId, input.hostnames);
          checkHostActions(
            loadGraph(sql),
            { memberId: context.caller.memberId, passkey: context.caller.passkey ?? false },
            card.placeId as CardId,
            input.actions,
            context.now,
          );
          const bundle = getBundleRecord(sql, input.bundleId);
          if (bundle === null || bundle.cardId !== input.cardId || bundle.placeId !== card.placeId)
            throw new PluginError("invalid", `Bundle ${input.bundleId} does not belong to ${input.cardId}.`);
          if (bundle.consumed === true)
            throw new PluginError("invalid", `Bundle ${input.bundleId} was already used.`);
          putBundleRecord(sql, input.bundleId, { ...bundle, consumed: true });

          // Update card hostnames/address so reconciler & claimedHostnames cover every hostname (including extra zones).
          const prevBody = isRecord(card.body) ? card.body : {};
          const nextBody: store.Json = {
            ...prevBody,
            address: input.hostnames[0]!,
            hostnames: [...input.hostnames],
            project: input.cardId,
            status: "online",
            ...(input.actions === undefined ? {} : { actions: input.actions }),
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
              to: "all",
            },
          ]);
          const graph = loadGraph(sql);
          const placeCard = graph.cards.get(card.placeId as CardId);
          return { jobId: job.id, machine: placeCard ? cardTitle(placeCard) : card.placeId };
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
    },
  };
}
