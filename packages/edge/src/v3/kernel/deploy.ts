// Pure v3 deploy orchestration kernel plugin (`deploy.*`):
// - `deploy.ensure_card`: resolves (and on the first deploy creates) the prod card of a repo app, with an Ask when
//   the caller lacks the Room or machine.
// - `deploy.preview_ensure` / `deploy.preview_remove`: ephemeral PR preview cards derived from a parent prod card.
// - `deploy.start`: a deploy of a source bundle on the machine of a card. It answers the Pass of a Session to the
//   `<driver>.deploy_bundle` op of the daemon, and the client streams the bundle over it: no copy rests in kitshn or R2,
//   no size cap of a request applies, and an offline machine fails at once. `deploy.job_status` reads a Job's output.
import {
  hasFullControl,
  DEPLOY_SET_NAME,
  RunOnTargetSchema,
  EVERYONE_MEMBER_ID,
  KITSHN_ROOM_ID,
  PLACE_EDGE_ID,
  previewLink,
  PRIVATE_ROOM_ID,
  jsonSchemaProblem,
  type ApprovedRoom,
  type ApprovedWire,
  callerLeaves,
  cardTarget,
  effectiveAudience,
  evaluateRule,
  hasCapability,
  linksOf,
  type ChangeId,
  holdsGrant,
  getLeaf,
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
  composeOps,
  execOps,
  redeployCommand,
  isPlaceCard,
  machinePlace,
  type Card,
  type RunOnTarget,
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
import type { PluginReport } from "../../../../daemon/src/v3/protocol.ts";
import {
  COMPOSE_PROXIES_MAX,
  RecipeActions,
  RecipePreviewLimits,
  normalizePreviewLimits,
  Suggest,
  validateRecipe,
} from "../../../../kitshn/src/v3/recipe.ts";
import { DeployContext, RecipeSnapshot, StoredRecipe } from "../../../../kitshn/src/v3/context.ts";
import { RecipeList } from "../shared/reads.ts";
import { KERNEL_NAMESPACES } from "@kitshn/core";
import { sqlCfKv, sqlValues, sqlWorkerScriptOwners } from "../plugins/sql.ts";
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
import {
  CardIdSchema,
  PluginError,
  callOp,
  onCard,
  type OpContext,
  type Plugin,
  type PluginCaller,
} from "../plugins/contract.ts";
import { defaultScriptName, validateWorkerScript } from "../plugins/cf-app.ts";
import { PROXY_CALL_OP } from "../plugins/proxy.ts";
import { callerRepo, repoRunOf } from "./asks.ts";
import { cardTitle, loadGraph } from "./graph.ts";
import type { ConnectBridge } from "./connect.ts";
import type { Broadcast } from "./events.ts";
import { deleteCardSiteMeta } from "./site-meta.ts";
import { trackSiteCard } from "./site-retention.ts";
import { actionsOf } from "./exec.ts";
import { checkActions, definerHolds, stampActions } from "./schedules.ts";
import type { ReservedTargets } from "./http-action.ts";
import type { StoreEnv } from "./passes.ts";
import { PAUSED_MESSAGE, canClosedPrTearDown, gateDeployEnsure, pauseModeOf, spendApproval } from "./op.ts";
import {
  deriveAppCardId,
  findCardByRepoKey,
  matchingPlaces,
  runOnText,
  type PlaceCandidate,
  type PlaceRuntimeInfo,
} from "./placement.ts";

export const DEPLOY_PLUGIN = "deploy";
export const JOB_OUTPUT_KIND = "job-output";
/** Maximum characters of streaming job output kept in `plugin_kv` per job. */
export const JOB_OUTPUT_MAX_CHARS = 64 * 1024;
export interface JobOutputState {
  readonly offset: number;
  readonly text: string;
}

const Text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096));
const Hostname = Schema.String.check(
  Schema.isPattern(/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/),
);
const PrNumber = Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(9_999_999));
/** The key of one app of a repo, as `AppKey` of the kitshn recipe (packages/kitshn/src/v3/recipe.ts). */
const AppKey = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,31}$/));

const encodeJson = (value: unknown): ArrayBuffer => {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
};

/**
 * K-2111: the apps of a recipe with no `subscriptions`. They hold handler commands, op inputs and secret card ids that
 * only their subscriber reads, so a stored recipe keeps none and a reader of the card sees none (the subscriptions
 * themselves live in `subscriptions.*`).
 */
const withoutSubscriptions = (apps: Readonly<Record<string, unknown>>): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(apps).map(([key, app]) => {
      if (!isRecord(app)) return [key, app];
      const { subscriptions: _subscriptions, ...rest } = app;
      return [key, rest];
    }),
  );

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
 * The `uses` links of a Compose card to the proxy cards of its recipe (`compose({ proxies })`), which its own mesh
 * socket reaches (`withMeshProxies` of connect.ts), as a recorded change; null when they are already so. The deployer
 * must call each proxy itself (`use` with `proxy.call`, no Ask or passkey), so a recipe never hands its app a proxy
 * that its repo cannot call. A preview card gets none, because it runs pull request code. A `uses` link to a card
 * that is no proxy stays: on a card with the `proxy` capability that link names its vault (`proxy.configure`), so
 * such a card names no proxies. `checkOnly` runs the checks and writes nothing.
 */
export function syncProxyLinks(
  storage: Pick<DurableObjectStorage, "sql" | "transactionSync">,
  cardId: CardId,
  proxies: readonly string[],
  caller: { readonly memberId: MemberId; readonly passkey: boolean },
  now: number,
  checkOnly = false,
): ChangeId | null {
  const sql = storage.sql;
  const graph = loadGraph(sql);
  const card = graph.cards.get(cardId);
  if (card === undefined) throw new PluginError("not-found", `No card ${cardId}.`);
  const wanted = previewOf(card) === null ? [...new Set(proxies)].sort() : [];
  if (hasCapability(card, "proxy")) {
    if (wanted.length > 0)
      throw new PluginError(
        "invalid",
        `${cardId} is a proxy card: its uses link names its vault, so its recipe names no proxies.`,
      );
    return null;
  }
  for (const proxyId of wanted) {
    const proxy = graph.cards.get(proxyId as CardId);
    const calls =
      proxy !== undefined &&
      evaluateRule(
        graph,
        {
          caller: caller.memberId,
          passkey: false,
          requirements: [{ ...cardTarget(proxy.id), level: "use", op: PROXY_CALL_OP }],
        },
        now,
      ).verdict === "run";
    // One answer for a card that does not exist and one that the caller may not call, so no id can be probed.
    if (!calls)
      throw new PluginError(
        "refused",
        `You may not call the proxy card ${proxyId} (use with ${PROXY_CALL_OP}, no Ask or passkey), so the app cannot name it in proxies.`,
      );
    if (!hasCapability(proxy, "proxy"))
      throw new PluginError("invalid", `${proxyId} is no proxy card: give it the proxy capability first.`);
  }
  const isProxy = (toCardId: string) => {
    const target = graph.cards.get(toCardId as CardId);
    return target !== undefined && hasCapability(target, "proxy");
  };
  const linked = linksOf(card, "uses")
    .filter((link) => isProxy(link.toCardId))
    .map(
      (link) =>
        `${link.toCardId}:${typeof link.config["grantedBy"] === "string" ? link.config["grantedBy"] : ""}`,
    )
    .sort();
  const desired = wanted.map((toCardId) => `${toCardId}:${caller.memberId}`);
  if (checkOnly || JSON.stringify(linked) === JSON.stringify(desired)) return null;
  return storage.transactionSync(() => {
    const row = store.getCard(sql, cardId);
    if (row === null) throw new PluginError("not-found", `No card ${cardId}.`);
    const writer = new Writer(sql);
    writer.cardRow(cardId, {
      ...row,
      links: [
        ...row.links.filter((link) => !(link.relation === "uses" && isProxy(link.toCardId))),
        ...wanted.map((toCardId) => ({
          relation: "uses" as const,
          toCardId,
          config: { grantedBy: caller.memberId },
        })),
      ],
    });
    return commit(
      sql,
      writer,
      caller.memberId,
      `compose.deploy ${cardId}: proxies ${wanted.join(", ") || "none"}`,
      now,
      null,
    );
  });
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

/** The caller of a daemon op as the daemon sees it: the leaf and what proves it. */
function callerOf(graph: Graph, memberId: MemberId) {
  const leaf = getLeaf(graph, memberId);
  return { leafId: memberId, verifier: leaf.verifier, externalId: leaf.externalId };
}

export interface DeployPluginConfig {
  readonly sql: SqlStorage;
  /** The hosts and zones of kitshn itself, which no `http` Action of a deploy calls. */
  readonly reservedTargets: () => ReservedTargets;
  /** The Durable Object storage, for the One-Rule gate of `deploy.ensure_card` (Asks need `transactionSync`). */
  readonly storage: Pick<DurableObjectStorage, "sql" | "transactionSync">;
  /** K-1714: the key that binds an approval of `deploy.ensure_card` to its call. */
  readonly askKey: () => Promise<Uint8Array<ArrayBuffer>>;
  /** Live daemon status of a machine, for the machine choice of `deploy.ensure_card`. */
  readonly machineStatus: (placeId: CardId) => PlaceRuntimeInfo;
  readonly bridge: Pick<ConnectBridge, "sendJob" | "sessionOp" | "machineCall"> | null;
  /**
   * Deletes the Worker script and KV namespaces of a card that moves from `cf-worker` to a site (`retireWorker` of
   * cf-app.ts). Missing: kitshn has no Cloudflare account, and the move says so.
   */
  readonly retireWorker?: (cardId: CardId, script: string) => Promise<void>;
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
    /**
     * The production env that the caller may read from the stores and its secret keys, or null when kitshn cannot give
     * every key.
     */
    readonly env: (
      cardId: CardId,
      caller: { readonly memberId: MemberId; readonly passkey: boolean },
    ) => Promise<StoreEnv | null>;
    /**
     * Starts the active release again on the machine with the env (a `rollback` Job). `cause`: the event delivery that
     * led to the call, which the Job keeps for the loop guard (K-2106).
     */
    readonly machine: (
      cardId: CardId,
      placeId: CardId,
      caller: {
        readonly memberId: MemberId;
        readonly passkey: boolean;
        readonly commandId?: string;
        readonly cause?: { readonly deliveryId: string; readonly depth: number };
      },
      input: { readonly releaseTag: string } & StoreEnv,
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
  // The passkey of the call counts (K-1723): a Wire that needs one covers a call through `/op/passkey/*`.
  const gateCaller = (caller: PluginCaller) => ({
    memberId: caller.memberId,
    passkey: caller.passkey ?? false,
  });
  const runs = (graph: Graph, caller: PluginCaller, requirement: Requirement, now: number) =>
    evaluateRule(
      graph,
      { caller: caller.memberId, passkey: caller.passkey ?? false, requirements: [requirement] },
      now,
    );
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
    passkey = false,
  ) =>
    evaluateRule(
      graph,
      {
        caller: memberId,
        passkey,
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
    passkey = false,
  ): StoredRecipe | null => {
    if (memberId === EVERYONE_MEMBER_ID) return null;
    const seen = (cardId: string) =>
      graph.cards.has(cardId as CardId) && sees(graph, memberId, cardTarget(cardId as CardId), now, passkey);
    const trim = (snapshot: RecipeSnapshot): RecipeSnapshot => {
      const cards = Object.fromEntries(Object.entries(snapshot.cards).filter(([, cardId]) => seen(cardId)));
      const apps = Object.fromEntries(
        Object.keys(cards).flatMap((key) => {
          const app = snapshot.apps[key];
          if (!isRecord(app)) return [];
          // A recipe stored before K-2111 may still hold `subscriptions`, and `params` holds deploy param names.
          const { suggest: _suggest, subscriptions: _subscriptions, params: _params, ...rest } = app;
          return [[key, rest]];
        }),
      );
      return { ...snapshot, cards, apps };
    };
    const current = trim(stored.current);
    if (Object.keys(current.cards).length === 0) return null;
    return { ...stored, current, previous: stored.previous === null ? null : trim(stored.previous) };
  };

  /**
   * A recipe moved the app of an existing `cf-worker` or `compose` card to `site()`: the card becomes a site on
   * place-edge (or, with `runsOn`, on the machine of its Compose app) and keeps its id, Room, Wires, links and keys.
   * Like a first deploy it needs `control` on the Room of the card besides the card, and also the op that retires the
   * old runtime (`cf-app.teardown` or `compose.remove`) on the card, so a Wire for only `deploy.ensure_card` cannot
   * delete a Worker. A repo moves only a card that it deployed. A repo with an `asks` Wire gets an Ask that names the
   * move and what it deletes for good. kitshn stops the old Compose project before the write and deletes the old
   * Worker script and its KV namespaces after it; the reconciler then routes the hostnames to the site.
   */
  async function moveToSite(
    context: OpContext,
    card: Card,
    from: "cf-worker" | "compose",
    input: {
      readonly key: string;
      readonly hostnames: readonly string[];
      readonly runsOn?: RunOnTarget;
    },
    repoRun: ReturnType<typeof repoRunOf>,
  ) {
    const { caller, now } = context;
    const cardId = card.id;
    const graph = loadGraph(sql);
    // The pull request that switches the recipe to `site()` cannot preview it: the production card moves only on the
    // merge. Check control on the card first so an unauthorized pull request cannot probe card drivers or places.
    if (caller.preview) {
      const hasControl =
        evaluateRule(
          graph,
          {
            caller: caller.memberId,
            passkey: caller.passkey ?? false,
            requirements: [{ ...cardTarget(cardId), level: "control", op: ENSURE_OP }],
          },
          now,
        ).verdict === "run";
      if (!hasControl)
        throw new PluginError("refused", `Refused: needs control on card:${cardId} for ${ENSURE_OP}.`);
      return {
        cardId,
        created: false,
        placeId: card.placeId,
        roomId: null,
        skipped: [],
        pendingMove: {
          from,
          note: `${cardId} still runs a ${from} app: the deploy of the default branch moves it to a site after the merge, so this pull request has no preview`,
        },
      };
    }
    if (caller.memberId === EVERYONE_MEMBER_ID)
      throw new PluginError("refused", `Sign in to move ${cardId} to a site.`);
    if (pauseModeOf(sql) !== "off") throw new PluginError("paused", PAUSED_MESSAGE);
    const workload = capabilityConfig(card, "workload") ?? {};
    // A repo moves only the cards that it deployed, whatever Wires it holds on another repo's card. Migrated kitshn 2
    // cards carry no `workload.repoId` yet, so a repo also matches a card without `repoId` whose deterministic id is
    // its own (`deriveAppCardId`).
    const repo = callerRepo(graph, caller.memberId);
    const ownsCard =
      typeof caller.oidcRepoId === "string" &&
      (workload["repoId"] === caller.oidcRepoId ||
        (workload["repoId"] === undefined &&
          repo !== null &&
          deriveAppCardId(caller.oidcRepoId, repo, input.key) === cardId));
    if (repo !== null && !ownsCard)
      throw new PluginError(
        "refused",
        `${cardId} is not a card that this repo deployed, so it cannot move it.`,
      );
    const previews = [...graph.cards.values()].filter((each) => previewOf(each) === cardId);
    if (previews.length > 0)
      throw new PluginError(
        "invalid",
        `${cardId} has open previews (${previews.map((each) => each.id).join(", ")}) that run its ${from} app. Close their pull requests, or remove those cards, then deploy again.`,
      );
    const fromPlace = (card.placeId as CardId | null) ?? null;
    const placeName = (placeId: CardId | null) => {
      const place = placeId === null ? undefined : graph.cards.get(placeId);
      return place === undefined ? (placeId ?? "no place") : cardTitle(place);
    };
    // Known limit: a site with `runsOn` stays on the machine of its Compose app, so kitshn picks no other machine
    // and moves no Worker onto a machine. Revisit when a move needs a machine choice on /ask.
    let toPlace: CardId = PLACE_EDGE_ID;
    if (input.runsOn !== undefined) {
      const machine = from === "compose" ? (machinePlace(card) as CardId | null) : null;
      const fits =
        machine !== null &&
        matchingPlaces(graph, input.runsOn, config.machineStatus).some((place) => place.id === machine);
      if (machine === null || !fits)
        throw new PluginError(
          "invalid",
          `${cardId} moves to a site on place-edge, or on the machine that runs its Compose app (${placeName(machine)}) when runsOn names it. Remove runsOn, or name that machine.`,
        );
      toPlace = machine;
    }
    const hostnames = [...new Set(input.hostnames.map((host) => host.toLowerCase()))];
    config.validateHostnames?.(cardId, hostnames);
    // Checked before the gate: the name goes into a Cloudflare API path, so it must be a name and this card's own.
    const retired =
      from === "cf-worker"
        ? validateWorkerScript(
            cardId,
            workload["script"] === undefined ? defaultScriptName(cardId) : workload["script"],
            sqlWorkerScriptOwners(sql),
          )
        : typeof workload["project"] === "string"
          ? workload["project"]
          : cardId;
    const what = from === "cf-worker" ? "Worker script" : "Compose project";
    // What the move deletes for good. A Compose project keeps its volumes, so it loses nothing.
    const deletes =
      from === "cf-worker"
        ? [
            ...sqlCfKv(sql)
              .list(cardId)
              .map(({ name }) => `KV namespace ${name}`),
            "any Durable Object data of the Worker",
          ]
        : [];
    const roomId = card.roomId as RoomId;
    const transition = {
      from,
      fromPlaceId: fromPlace,
      toPlaceId: toPlace,
      retire: `${what} ${retired}`,
      deletes,
      hostnames,
    };
    // The text is also the binding: an approval covers exactly this move, in this Room.
    const text =
      `${ENSURE_OP} ${cardId} in Room ${roomId}: move from ${from} on ${placeName(fromPlace)} to site on ${placeName(toPlace)}, ` +
      `retire ${what} ${retired}` +
      (deletes.length === 0 ? "" : `, delete ${deletes.join(", ")} (cannot be undone)`) +
      `, hostnames: ${hostnames.toSorted().join(", ") || "none"}`;
    const zoneNeeds = config.zoneRequirements?.({ cardId, hostnames }, ENSURE_OP) ?? [];
    const retireOp = from === "cf-worker" ? "cf-app.teardown" : "compose.remove";
    const gate = await gateDeployEnsure(storage, gateCaller(caller), {
      askKey: await config.askKey(),
      op: ENSURE_OP,
      text,
      requirements: [
        control(cardTarget(cardId)),
        { ...cardTarget(cardId), level: "control", op: retireOp },
        control(roomTarget(roomId)),
        ...zoneNeeds,
      ],
      askable: zoneNeeds,
      ...(repoRun === undefined ? {} : { repoRun }),
      // `gateDeployEnsure` forwards only `deploy` to the Ask, so the move rides there with no Room or Wire to pick.
      deploy: { roomId, missingRoom: null, wires: [], envSummary: [], transition },
      bind: { transition, roomId },
      ...(caller.noAsk ? { noAsk: true } : {}),
      // Spent with the write below, so a failure before it keeps the approval for the next run.
      deferUse: true,
      now,
    });

    /** The card must still be what the approval named; anything else of it may have changed meanwhile. */
    const current = () => {
      if (pauseModeOf(sql) !== "off") throw new PluginError("paused", PAUSED_MESSAGE);
      const fresh = store.getCard(sql, cardId);
      if (
        fresh === null ||
        workloadDriver(fresh) !== from ||
        fresh.placeId !== fromPlace ||
        fresh.roomId !== roomId
      )
        throw new PluginError("invalid", `Card ${cardId} changed meanwhile. Run the deploy again.`);
      const openPreviews = [...loadGraph(sql).cards.values()].filter((each) => previewOf(each) === cardId);
      if (openPreviews.length > 0)
        throw new PluginError(
          "invalid",
          `${cardId} has open previews (${openPreviews.map((each) => each.id).join(", ")}) that run its ${from} app. Close their pull requests, or remove those cards, then deploy again.`,
        );
      return fresh;
    };
    current();
    const moved: string[] = [];
    // The Compose project stops while the card still names its machine; its volumes stay for the owner to prune.
    if (from === "compose" && fromPlace !== null) {
      try {
        if (bridge === null) throw new PluginError("offline", "This kitshn takes no daemon connections.");
        await bridge.machineCall(fromPlace, cardId, "compose.remove", caller.memberId, { volumes: false });
        moved.push(`stopped the Compose project ${retired} on ${placeName(fromPlace)}; its volumes stay`);
      } catch (error) {
        moved.push(
          `the Compose project ${retired} may still run on ${placeName(fromPlace)} (${error instanceof Error ? error.message : String(error)}): stop it there with docker compose and prune its volumes`,
        );
      }
    }
    // The stop awaited: read the card again, and write only its place and workload, so a rename, a note or another
    // capability that changed meanwhile stays.
    const before = current();
    config.validateHostnames?.(cardId, hostnames);
    const nextRepoId =
      typeof workload["repoId"] === "string"
        ? workload["repoId"]
        : typeof caller.oidcRepoId === "string"
          ? caller.oidcRepoId
          : undefined;
    const next: JsonObject = {
      driver: "site",
      status: "online",
      appKey: typeof workload["appKey"] === "string" ? workload["appKey"] : input.key,
      hostnames,
      ...(hostnames[0] === undefined ? {} : { address: hostnames[0] }),
      ...(nextRepoId === undefined ? {} : { repoId: nextRepoId }),
    };
    storage.transactionSync(() => {
      if (gate.approvalId !== undefined) spendApproval(sql, gate.approvalId, now);
      const writer = new Writer(sql);
      writer.cardRow(cardId, { ...before, placeId: toPlace });
      writer.capability(cardId, "workload", {
        config: next,
        grantedBy: before.capabilities.workload?.grantedBy ?? null,
      });
      commit(sql, writer, caller.memberId, `${ENSURE_OP} ${cardId}: moved from ${from} to site`, now, null);
    });
    publish([{ event: { type: "graph.changed", changeId: null }, to: "all" }]);
    // The reconciler routes the hostnames to the site and drops the Worker routes and the old tunnel ingress.
    await config.scheduleReconcile();
    if (from === "cf-worker") {
      try {
        if (config.retireWorker === undefined) throw new Error("this kitshn has no Cloudflare account");
        await config.retireWorker(cardId, retired);
        moved.push(
          `deleted the Worker script ${retired}${deletes.length > 1 ? ` and ${deletes.slice(0, -1).join(", ")}` : ""}`,
        );
      } catch (error) {
        moved.push(
          `the Worker script ${retired} is still on Cloudflare (${error instanceof Error ? error.message : String(error)}): delete it there`,
        );
      }
    }
    return { cardId, created: false, placeId: toPlace, roomId: null, skipped: [], moved };
  }

  return {
    kind: DEPLOY_PLUGIN,
    ops: {
      ensure_card: callOp({
        description:
          "Find or create the app card of a deploy, by app key and hostnames. Creating a card can need approval to place it on a machine.",
        input: Schema.Struct({
          key: AppKey,
          /**
           * The workload driver of the app: a Compose project on a machine, a Worker on the edge, or a site, on the
           * edge or, with `runsOn`, on a machine.
           */
          driver: Schema.Literals(["compose", "cf-worker", "site"]),
          hostnames: Schema.Array(Hostname).check(Schema.isMaxLength(5)),
          cardId: Schema.optionalKey(Schema.NullOr(CardIdSchema)),
          /** The machines that may run a new card (`RunOnTarget`), always among Deploy machines (K-610). */
          runsOn: Schema.optionalKey(RunOnTargetSchema),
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
          /** A card that moved from `cf-worker` or `compose` to a site: what kitshn did, and what is left to do. */
          moved: Schema.optionalKey(Schema.Array(Schema.String)),
          /**
           * A pull request run of a recipe that moves its card to a site, which only the merge does: the driver that the
           * card still runs, and why the run has no preview.
           */
          pendingMove: Schema.optionalKey(
            Schema.Struct({ from: Schema.Literals(["cf-worker", "compose"]), note: Schema.String }),
          ),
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
          const from = existing === undefined ? null : workloadDriver(existing);
          if (
            existing !== undefined &&
            input.driver === "site" &&
            (from === "cf-worker" || from === "compose")
          )
            return moveToSite(context, existing, from, input, repoRun);
          if (existing !== undefined) {
            const need = control(cardTarget(cardId));
            if (caller.preview) {
              if (runs(graph, caller, need, now).verdict !== "run")
                throw new PluginError("refused", `Refused: needs control on card:${cardId}.`);
            } else {
              await gateDeployEnsure(storage, gateCaller(caller), {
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
          const runsOn = input.runsOn;
          // The Ask text is also its argsHash: it names everything that the new card gets, so an approval covers
          // exactly this card and a call with other hostnames or Room makes a new Ask.
          // A Worker, and a site with no `runsOn`, run on place-edge; the rest on a machine of Deploy machines.
          const onEdge =
            input.driver === "cf-worker" || (input.driver === "site" && input.runsOn === undefined);
          const what = { "cf-worker": "Worker app", site: "site", compose: "Compose app" }[input.driver];
          const where = onEdge
            ? ""
            : ` on a machine of ${DEPLOY_SET_NAME}${runsOn === undefined ? "" : ` for runsOn ${JSON.stringify(runsOn)}`}`;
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
          if (onEdge) {
            const gated = await gateDeployEnsure(storage, gateCaller(caller), {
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
            placeId = PLACE_EDGE_ID;
          } else {
            const candidates = matchingPlaces(graph, runsOn, config.machineStatus);
            const verdictOn = (place: PlaceCandidate) =>
              runs(graph, caller, control(cardTarget(place.id)), now).verdict;
            const runnable = candidates.filter((place) => verdictOn(place) === "run");
            const direct = runnable.find((place) => place.online) ?? runnable[0] ?? null;
            const roomRuns = runs(graph, caller, roomNeed, now).verdict === "run";
            const requirements: Requirement[] = [roomNeed, ...zoneNeeds];
            // The caller already holds the Room: the Ask goes to the approver of a machine, or the call is refused.
            let askedPlace: PlaceCandidate | null = null;
            if (roomRuns && direct === null) {
              askedPlace = candidates.find((place) => verdictOn(place) === "ask") ?? candidates[0] ?? null;
              if (askedPlace === null)
                throw new PluginError(
                  "invalid",
                  `No machine of ${DEPLOY_SET_NAME} is in ${runOnText(runsOn)}. Add one to those sets first.`,
                );
              requirements.push(control(cardTarget(askedPlace.id)));
            }
            // Always through the gate: an unused approval with the approver's machine choice wins over `direct`.
            const gated = await gateDeployEnsure(storage, gateCaller(caller), {
              askKey: await config.askKey(),
              op: ENSURE_OP,
              text,
              requirements,
              askable: zoneNeeds,
              placeCriteria: runsOn === undefined ? {} : { runsOn },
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
                `Refused: needs control on a machine of ${DEPLOY_SET_NAME} in ${runOnText(runsOn)}.`,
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
          const script = input.driver === "cf-worker" ? defaultScriptName(cardId) : null;
          if (script !== null) validateWorkerScript(cardId, script, sqlWorkerScriptOwners(sql));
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
            ...(script === null ? {} : { script }),
            ...(input.driver === "compose" ? { project: cardId } : {}),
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
            const previewScript = driver === "cf-worker" ? defaultScriptName(previewId) : null;
            if (previewScript !== null)
              validateWorkerScript(previewId, previewScript, sqlWorkerScriptOwners(sql));
            const config: JsonObject = {
              ...(previous ?? (typeof type === "string" ? { type } : {})),
              ...(driver === null ? {} : { driver }),
              status: "online",
              address: input.hostname,
              hostnames: [input.hostname],
              ...(previewScript === null ? {} : { script: previewScript }),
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
      start: callOp({
        description:
          'Start a deploy of a source bundle on the machine of the card (a compose app, or a site on a machine). Answers the Pass of a Session: send one JSON line {"env":{...}} and then the tar.gz bundle on its stdin, and read the output; the exit code is the result. Fails at once when the machine is offline.',
        input: Schema.Struct({
          cardId: CardIdSchema,
          /** The thumbprint of the Session key, as every op that answers a Pass takes it. */
          key: Schema.String,
          hostnames: Schema.Array(Hostname).check(Schema.isMinLength(1), Schema.isMaxLength(5)),
          /** The input of the `<driver>.deploy_bundle` op of the daemon, which decodes it (protocol.ts). */
          bundle: Schema.Record(Schema.String, Schema.Unknown),
          /**
           * The Actions of the recipe (K-1781), which the deploy writes to the `actions` capability; `{}` removes them.
           * Missing: the card keeps the Actions that it has.
           */
          actions: Schema.optionalKey(RecipeActions),
          /** K-906: the shared cap of the previews of the app. Only a preview card forwards it. */
          previewLimits: Schema.optionalKey(RecipePreviewLimits),
          /** A Compose app: the proxy cards of its mesh socket (`syncProxyLinks`). Missing leaves the links alone. */
          proxies: Schema.optionalKey(
            Schema.Array(CardIdSchema).check(Schema.isMaxLength(COMPOSE_PROXIES_MAX)),
          ),
        }),
        output: Schema.Struct({ ...execOps["exec.forward"].output.fields, machine: Schema.String }),
        ...onCard("control"),
        // The bundle input names the env keys of the app, never their values: those go over the Session.
        unbound: ["key"],
        async run(context, input) {
          if (bridge === null) throw new PluginError("offline", "This kitshn takes no daemon connections.");
          const { caller } = context;
          const card = store.getCard(sql, input.cardId);
          if (card === null) throw new PluginError("not-found", `No card ${input.cardId}.`);
          const placeId = card.placeId as CardId | null;
          const driver = workloadDriver(card);
          if (placeId === null || placeId === PLACE_EDGE_ID || (driver !== "compose" && driver !== "site"))
            throw new PluginError(
              "invalid",
              `Card ${input.cardId} is no compose app or site on a machine: deploy.start has nothing to run there.`,
            );
          // A pull request run deploys only its own preview card.
          if (caller.preview) {
            const link = previewLink(card);
            const pr = typeof link?.config["pr"] === "number" ? link.config["pr"] : null;
            if (pr === null)
              throw new PluginError(
                "refused",
                `A pull request run deploys only its preview card, not ${input.cardId}.`,
              );
            checkPrMatch(pr, caller);
          }
          config.validateHostnames?.(input.cardId, input.hostnames, {
            memberId: caller.memberId,
            passkey: caller.passkey ?? false,
            op: `${DEPLOY_PLUGIN}.start`,
            now: context.now,
            previewOf: previewOf(card) as CardId | null,
          });
          // Plan #401, section 5: a deploy defines the Actions of its card, with the checks of actions.configure.
          if (input.actions !== undefined)
            checkActions(
              loadGraph(sql),
              { memberId: caller.memberId, passkey: caller.passkey ?? false, preview: caller.preview },
              card,
              input.actions,
              context.now,
              config.reservedTargets(),
            );
          const proxyCaller = { memberId: caller.memberId, passkey: caller.passkey ?? false };
          if (input.proxies !== undefined) {
            if (driver !== "compose") throw new PluginError("invalid", "Only a Compose app names proxies.");
            syncProxyLinks(storage, input.cardId, input.proxies, proxyCaller, context.now, true);
          }
          const op = `${driver}.deploy_bundle`;
          // The preview fields come from the card alone (`previewDeployOf`), never from the caller's bundle.
          const { previewGroup: _group, previewLimits: _limits, ...bundle } = input.bundle;
          // Opens the Session first, so an offline machine fails before anything changes on the card.
          const grant = await bridge.sessionOp(
            placeId,
            input.cardId,
            op,
            { key: input.key },
            {
              memberId: caller.memberId,
              preview: caller.preview,
              passkey: caller.passkey ?? false,
              requirements: [{ ...cardTarget(input.cardId), level: "control", op: `${DEPLOY_PLUGIN}.start` }],
              spec: {
                kind: "op",
                op,
                cardId: input.cardId,
                caller: callerOf(loadGraph(sql), caller.memberId),
                input: {
                  ...bundle,
                  hostnames: [...input.hostnames],
                  ...previewDeployOf(card, input.previewLimits),
                },
              },
              jobKind: "deploy",
              ...(caller.commandId === undefined ? {} : { commandId: caller.commandId }),
              ...(caller.cause === undefined ? {} : { cause: caller.cause }),
            },
          );
          // After the Session opened (the machine is online), before the app starts: its mesh socket finds them.
          const proxiesChanged =
            input.proxies !== undefined &&
            syncProxyLinks(storage, input.cardId, input.proxies, proxyCaller, context.now) !== null;
          // The hostnames and address of the workload, so the reconciler and claimedHostnames cover every hostname
          // (extra zones too). The Actions of the recipe go to the `actions` capability.
          const workloadChanged = writeDeployedCapability(sql, input.cardId, "workload", {
            config: {
              ...capabilityConfig(card, "workload"),
              address: input.hostnames[0]!,
              hostnames: [...input.hostnames],
              ...(driver === "compose" ? { project: input.cardId } : {}),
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
              {
                config: stampActions(
                  input.actions,
                  caller.memberId,
                  actionsOf(card),
                  definerHolds(loadGraph(sql), card, context.now),
                ) as JsonObject,
                grantedBy: null,
              },
              true,
            );
          if (workloadChanged || actionsChanged || proxiesChanged) {
            publish([{ event: { type: "graph.changed", changeId: null }, to: "all" }]);
            // New hostnames need their DNS records and Access apps; the op returns no `graph.changed` event.
            await config.scheduleReconcile();
          }
          const placeCard = loadGraph(sql).cards.get(placeId);
          return {
            ...grant,
            machine: placeCard ? cardTitle(placeCard) : placeId,
          };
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
              const started = await redeploy.machine(
                input.cardId,
                card.placeId as CardId,
                {
                  ...caller,
                  ...(context.caller.commandId === undefined ? {} : { commandId: context.caller.commandId }),
                  ...(context.caller.cause === undefined ? {} : { cause: context.caller.cause }),
                },
                {
                  releaseTag: active.value.activeRelease,
                  ...env,
                },
              );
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
          const passkey = context.caller.passkey;
          const rooms = cardRooms(graph)
            .filter((room) => sees(graph, memberId, roomTarget(room.id), context.now, passkey))
            .map((room) => ({ id: room.id, name: room.name }));
          // The names of the identities and Member sets are part of the map, so a caller that does not see the Room
          // kitshn gets only everyone.
          const members = [
            { id: EVERYONE_MEMBER_ID, name: "everyone" },
            ...(sees(graph, memberId, roomTarget(KITSHN_ROOM_ID), context.now, passkey)
              ? [...graph.members.values()]
                  .filter((member) => member.kind !== "leaf")
                  .map((member) => ({ id: member.id, name: member.name ?? member.id }))
              : []),
          ];
          const values = sqlValues(sql);
          const stores: Record<string, { title: string; secrets: string[]; values: string[] }> = {};
          const plugins: Record<string, { schema: unknown; env: boolean; backup: boolean }> = {};
          for (const card of graph.cards.values()) {
            if (!sees(graph, memberId, cardTarget(card.id), context.now, passkey)) continue;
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
          params: Schema.optionalKey(
            Schema.Array(Schema.String.check(Schema.isPattern(/^[A-Z0-9_]{1,64}$/))).check(
              Schema.isMaxLength(100),
            ),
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
          saveRecipe(sql, repoId, repo, {
            ...input,
            apps: withoutSubscriptions(input.apps),
            at: context.now,
          });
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
            stored === null
              ? null
              : recipeFor(graph, context.caller.memberId, stored, context.now, context.caller.passkey);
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
                stored === null
                  ? null
                  : recipeFor(graph, context.caller.memberId, stored, context.now, context.caller.passkey);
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
