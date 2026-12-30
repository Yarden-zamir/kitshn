// Pure v3 deploy orchestration kernel plugin (`deploy.*`):
// - `deploy.ensure_card`: resolves (and on the first deploy creates) the prod card of a repo app, with an Ask when
//   the caller lacks the Room or machine.
// - `deploy.preview_ensure` / `deploy.preview_remove`: ephemeral PR preview cards derived from a parent prod card.
// - `deploy.start`: a deploy of a source bundle on the machine of a card. It answers the Pass of a Session to the
//   `<driver>.deploy_bundle` op of the daemon, and the client streams the bundle over it: no copy rests in kitshn or R2,
//   no size cap of a request applies, and an offline machine fails at once.
import type { ChangeSummary } from "@kitshn/core/history";
import { askAgain, sharesLeftOut } from "./noes.ts";
import { newAppBuilds, releaseLines } from "./builds.ts";
import { publicName } from "./shown-members.ts";
import { openerOf } from "./openers.ts";
import { moveProblem } from "./workload-placement.ts";
import { joinedMachine } from "./gateway-routes.ts";
import {
  asRow,
  RecipeEventsSchema,
  type RecipeEvents,
  hasFullControl,
  DEPLOY_SET_NAME,
  RunOnTargetSchema,
  EVERYONE_MEMBER_ID,
  KITSHN_ROOM_ID,
  PLACE_EDGE_ID,
  previewLink,
  PRIVATE_ROOM_ID,
  jsonSchemaProblem,
  askBinding,
  type AskId,
  type ApprovedRoom,
  type ApprovedWire,
  callerLeaves,
  canonicalJson,
  cardHostnames,
  cardTarget,
  effectiveAudience,
  hasCapability,
  linksOf,
  type ChangeId,
  holdsGrant,
  leavesOf,
  MAX_SUBSCRIPTIONS_PER_MEMBER,
  roomTarget,
  type CardId,
  type Graph,
  type MemberId,
  type Requirement,
  type Target,
  type RoomId,
  type WireGrant,
  CardDeployStateSchema,
  composeOps,
  execOps,
  redeployCommand,
  isPlaceCard,
  machinePlace,
  ownWorkloadIngress,
  workloadIngress,
  workloadDriver,
  capabilityConfig,
  configHostnames,
  showValue,
  type Card,
  deployingRepo,
  previewOf,
  newStarts,
  recipeStartSaid,
  externalCapability,
  runtimeCapability,
  type CapabilityKey,
  type JsonObject,
  COMPOSE_HOST_ACCESS_MAX,
  BY_CALL,
  lost,
  line,
  type Aftermath,
  type AskNames,
  SIGNED_IN_LINE,
  isRecord,
  PLUMBING,
  leftOut,
  TARGET,
  addresses,
  decides,
  details,
  inside,
  parts,
  refusalSentence,
  said,
  withHostnames,
  DEFAULT_DEPLOY_REFS,
  needsProblem,
  viewOfConfig,
  viewRequirements,
  ViewConfigSchema,
} from "@kitshn/core";
import { evaluateRule } from "./acting.ts";
import { MACHINE_VISITORS } from "@kitshn/core/active-site";
import { Option, Schema } from "effect";
import { KITSHN2_PLUGIN, pluginNameProblem } from "@kitshn/core/plugin-names";
import { CARD_BUSY, composeEnvProblem, type PluginReport } from "../../../../daemon/src/v3/protocol.ts";
import {
  COMPOSE_PROXIES_MAX,
  RecipeActions,
  RecipePreviewLimits,
  RecipeSubscription,
  normalizePreviewLimits,
  Suggest,
  validateRecipe,
} from "../../../../kitshn/src/v3/recipe.ts";
import { DeployContext, RecipeSnapshot, StoredRecipe } from "../../../../kitshn/src/v3/context.ts";
import { RecipeList } from "../shared/reads.ts";
import { KERNEL_NAMESPACES } from "@kitshn/core";
import { sqlValues, sqlWorkerScriptOwners } from "../plugins/sql.ts";
import { Writer } from "./changes.ts";
import { setCapability, writeDeployedCapability } from "./capability-hooks.ts";
import {
  askableVerdict,
  commit,
  ordinaryWaits,
  pickApprover,
  askedBefore,
  waitsForApp,
  spendApproval,
  recordApprovalGrants,
} from "./op.ts";
import {
  checkRecipeSize,
  recipeByCard,
  workflowOf,
  recipeByRepo,
  recipeByRepoId,
  saveRecipe,
  RECIPE_KIND,
} from "./recipes.ts";
import {
  approvedWireProblem,
  cardRooms,
  findRoom,
  defaultWires,
  resolveSuggest,
  suggestedWires,
  suggestsSignedIn,
  wireGrant,
  writeRoom,
  writeWires,
} from "./suggest.ts";
import { inheritedAccess, isOpen, type AskSpec } from "./asks.ts";
import { canAnswer, loginsOf } from "./person-gate.ts";
import { digest } from "../identity/session.ts";
import { computerOf } from "./ask-binds.ts";
import { computerOf as clientOf } from "./same-computer.ts";
import { viewLines, viewOffer } from "./card-view.ts";
import { withEvents, type Brought, type BroughtEvent } from "./brought-events.ts";
import { standingName } from "./pubsub.ts";
import { startOf, type Landing, type StartRow } from "./starts.ts";
import { COMPOSE_BUNDLE_OP, openedDeploy } from "./starts.ts";
import * as store from "../db/store.ts";
import {
  bundleOf,
  addressThing,
  bundlePlace,
  bundleThing,
  deployExtras,
  hostAccessIn,
  settledAppLines,
  givenCardLines,
  notUsedLine,
  previewShows,
} from "../plugins/deploy-shows.ts";
import { holdsTopRoom, onTopRoom } from "./state.ts";
import { READ_MAP } from "./top-room.ts";
import { isPerson } from "./person-gate.ts";
import { NEW_DOMAIN, domainNeed } from "./domain-needs.ts";
import { type HostClaim, type HostClaimant, seenZones } from "./zones.ts";
import { cannotAdd, newDomainLines, type InfrastructureManager, within } from "./infrastructure.ts";
import {
  CardIdSchema,
  PluginError,
  callOp,
  onCard,
  stillAllowed,
  type Plugin,
  type PluginCaller,
  type Need,
} from "../plugins/contract.ts";
import { defaultScriptName, validateWorkerScript } from "../plugins/cf-app.ts";
import { ProxyAliasesSchema } from "../plugins/machine-contracts.ts";
import { PROXY_CALL_OP } from "../plugins/proxy.ts";
import { keepApprovals } from "./ask-keep.ts";
import { appWires } from "./app-rights.ts";
import { callerRepo, repoRunOf } from "./asks.ts";
import type { RunsOn } from "./passes.ts";
import { cardTitle, loadGraph, readingGraph, daemonCaller, isProxy, proxyLinks } from "./graph.ts";
import {
  withoutButtons as leavesButtons,
  keepPreview,
  onceWire,
  approvedOnce,
  approvedBefore,
  approvedNote,
  deployWireId,
  previewWires,
} from "./preview-access.ts";
import { addressAsks, keepsItsAddress } from "./preview-address.ts";
import type { ConnectBridge } from "./connect.ts";
import type { Broadcast } from "./events.ts";
import { deleteCardSiteMeta } from "./site-meta.ts";
import { hasPendingRetirement, reserveSite } from "./release-store.ts";
import { reservedSiteId, trackSiteCard } from "./site-retention.ts";
import { actionsOf, endJob, jobEvent } from "./exec.ts";
import {
  CONFIGURE_OP,
  checkSize,
  actionsOfDeploy,
  checkActions,
  definerHolds,
  laterNeeds,
  ofItsApp,
  stampActions,
  standingActions,
  stoppedActions,
} from "./schedules.ts";
import { endedByHand, runsAlone, standsFor } from "./standing.ts";
import { isSeveral, operationReference } from "./operation-references.ts";
import type { Actions } from "./schedules.ts";
import { onApprovals } from "./things.ts";
import { aloneIn, eachEnds, RUNS_STAY, standingLines } from "./standing-page.ts";
import type { ReservedTargets } from "./http-action.ts";
import type { StoreEnv } from "./passes.ts";
import {
  appOf,
  anyOrder,
  endRequests,
  firstDeployText,
  startsNeed,
  newAppVerdict,
  ownerSaidNo,
  type RepoApp,
} from "./first-deploy.ts";
import {
  ClaimSchema,
  claimText,
  claimedByComputer,
  claimedCards,
  claimedName,
  type Claim,
  controllersOf,
  openersOf,
  othersControl,
  wholeCard,
} from "./claims.ts";
import { giveTogether, lender, lends, type DeployRequests, type May } from "./operation-requests.ts";
import {
  AskPendingSignal,
  HiddenDomain,
  OpFailure,
  PAUSED_MESSAGE,
  canClosedPrTearDown,
  gateDeployEnsure,
  pauseModeOf,
  refusal,
} from "./op.ts";
import {
  DeployAppKey,
  NO_REPO_CARD,
  claimedCardId,
  deriveAppCardId,
  findCardByRepoKey,
  addMachineText,
  fittingPlaces,
  runOnText,
  type PlaceCandidate,
  type PlaceRuntimeInfo,
  knownRepo,
} from "./placement.ts";

/** The name of a new card: the repository, and the key of the app where it has several. */
function titleOf(repo: string | null, key: string): string {
  if (repo === null) return key.slice(0, 120);
  const name = repo.split("/")[1] ?? repo;
  // A key has only small letters.
  const once = key === "app" || key === name.toLowerCase();
  return (once ? name : `${name} ${key}`).slice(0, 120);
}

export const DEPLOY_PLUGIN = "deploy";
const LAN_STAYS =
  "Undo cannot remove LAN ingress. Deploy a separate card to serve the app through Cloudflare.";
const Text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096));
const Hostname = Schema.String.check(
  Schema.isPattern(/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/),
);
const PrNumber = Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(9_999_999));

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
  proxyAliases?: Readonly<Record<string, string>>,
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
  const callsProxy = (memberId: MemberId, proxyId: string) =>
    graph.members.get(memberId)?.kind === "leaf" &&
    graph.cards.has(proxyId as CardId) &&
    evaluateRule(
      graph,
      {
        caller: memberId,
        passkey: false,
        requirements: [{ ...cardTarget(proxyId as CardId), level: "use", op: PROXY_CALL_OP }],
      },
      now,
    ).verdict === "run";
  // K-1781: a link that the recipe keeps keeps the Member who granted it, while that Member still calls the proxy, so a
  // CI or blue/green redeploy by someone else neither breaks nor takes over the grant. A new link, or one whose
  // grantor no longer calls the proxy, takes the deployer, who must call it.
  const kept = new Map<string, MemberId>();
  for (const link of linksOf(card, "uses")) {
    const grantor = link.config["grantedBy"];
    if (
      typeof grantor === "string" &&
      wanted.includes(link.toCardId) &&
      callsProxy(grantor as MemberId, link.toCardId)
    )
      kept.set(link.toCardId, grantor as MemberId);
  }
  const grantorOf = (proxyId: string) => kept.get(proxyId) ?? caller.memberId;
  for (const proxyId of wanted) {
    const proxy = graph.cards.get(proxyId as CardId);
    const calls = proxy !== undefined && (kept.has(proxyId) || callsProxy(caller.memberId, proxyId));
    // One answer for a card that does not exist and one that the caller may not call, so no id can be probed.
    if (!calls)
      throw new PluginError(
        "refused",
        `You may not call the proxy card ${proxyId} (use with ${PROXY_CALL_OP}, no Ask or passkey), so the app cannot name it in proxies.`,
      );
    if (!hasCapability(proxy, "proxy"))
      throw new PluginError("invalid", `${proxyId} is no proxy card: give it the proxy capability first.`);
  }
  const aliasByCard = new Map<string, string>();
  if (proxyAliases !== undefined) {
    for (const [alias, targetId] of Object.entries(proxyAliases)) {
      if (wanted.includes(targetId)) aliasByCard.set(targetId, alias);
    }
  }
  const linked = proxyLinks(graph, card)
    .map(
      (link) =>
        `${link.toCardId}:${typeof link.config["grantedBy"] === "string" ? link.config["grantedBy"] : ""}:${typeof link.config["alias"] === "string" ? link.config["alias"] : ""}`,
    )
    .sort();
  const desired = wanted.map(
    (toCardId) => `${toCardId}:${grantorOf(toCardId)}:${aliasByCard.get(toCardId) ?? ""}`,
  );
  if (checkOnly || JSON.stringify(linked) === JSON.stringify(desired)) return null;
  return storage.transactionSync(() => {
    const row = store.getCard(sql, cardId);
    if (row === null) throw new PluginError("not-found", `No card ${cardId}.`);
    const writer = new Writer(sql);
    writer.cardRow(cardId, {
      ...row,
      links: [
        ...row.links.filter((link) => !(link.relation === "uses" && isProxy(graph, link.toCardId))),
        ...wanted.map((toCardId) => {
          const alias = aliasByCard.get(toCardId);
          return {
            relation: "uses" as const,
            toCardId,
            config: {
              grantedBy: grantorOf(toCardId),
              ...(alias === undefined ? {} : { alias }),
            },
          };
        }),
      ],
    });
    return commit(
      sql,
      writer,
      caller.memberId,
      `deploy.start ${cardId}: proxies ${wanted.join(", ") || "none"}`,
      now,
      null,
    );
  });
}

/**
 * K-818: the exact host-access settings of a Compose deploy (`hostAccess`, such as `devices` or `bind:/data/media`),
 * which its daemon's guard lets through. Missing keeps what the card holds; `[]` removes them.
 */
export const HostAccessInput = Schema.Array(
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512), Schema.isPattern(/^[^\p{Cc}]+$/u)),
).check(Schema.isMaxLength(COMPOSE_HOST_ACCESS_MAX), Schema.isUnique());

/** The host-access settings that a Compose card holds now. */
export const hostAccessOf = (card: {
  readonly capabilities: store.Card["capabilities"];
}): readonly string[] => hostAccessIn(card.capabilities.workload?.config);

/** The settings of `next` that the card does not hold yet: each one needs `control` on its machine. */
export const addedHostAccess = (
  card: { readonly capabilities: store.Card["capabilities"] },
  next: readonly string[] | undefined,
): readonly string[] => {
  if (next === undefined) return [];
  const held = new Set(hostAccessOf(card));
  return next.filter((item) => !held.has(item));
};

/**
 * Why a deploy may not set these host-access settings on the card, or null. A preview runs pull request code, so it
 * never gets host access (K-830), whatever it asks.
 */
export function hostAccessProblem(
  card: Pick<store.Card, "links" | "placeId" | "capabilities">,
  next: readonly string[] | undefined,
): string | null {
  if (next === undefined || next.length === 0) return null;
  if (previewOf(card) !== null)
    return "A pull request preview gets no host access (hostAccess): remove it from the preview deploy.";
  if (workloadDriver(card) !== "compose") return "Only a Compose app takes hostAccess.";
  if (card.placeId === null || card.placeId === PLACE_EDGE_ID)
    return "Only an app on a machine takes hostAccess.";
  return null;
}

/** The workload config with `hostAccess` set to `next` (missing: as it is; `[]`: removed). */
export function withHostAccess(config: JsonObject, next: readonly string[] | undefined): JsonObject {
  if (next === undefined) return config;
  const { hostAccess: _old, ...rest } = config;
  return next.length === 0 ? rest : { ...rest, hostAccess: [...next] };
}

/** The request of several people that a deploy started on, or undefined. */
const severalOf = (sql: SqlStorage, approval: string | null | undefined) =>
  approval && isSeveral(sql, approval) ? approval : undefined;

/**
 * From the start on, the approvals of a deploy stand for the Actions and the subscriptions that it brings. So a Pause or a lost share before
 * the app is live ends them too.
 */
export function approveBrought(
  sql: SqlStorage,
  cardId: CardId,
  caller: MemberId,
  actions: Actions,
  events: readonly BroughtEvent[],
  approval: string | null | undefined,
): void {
  const card = store.getCard(sql, cardId);
  const request = severalOf(sql, approval);
  if (card === null || request === undefined || operationReference(sql, request)?.stands) return;
  const graph = loadGraph(sql);
  const kept = definerHolds(graph, card, Date.now());
  const all = standingActions(
    graph,
    card,
    stampActions(actions, caller, actionsOf(card), kept, request),
    request,
  );
  const brought = events.map(({ id, needs }) => ({ name: standingName(id), needs }));
  if (all.length + brought.length > 0) standsFor(sql, request, [...all, ...brought]);
}

/** The Actions that somebody ended on purpose. */
export const endedActions = (sql: SqlStorage, actions: Actions): string[] =>
  Object.entries(actions).flatMap(([name, { approval }]) =>
    approval !== undefined && endedByHand(sql, approval, name) ? [name] : [],
  );

/**
 * Gives a card the Actions of the deploy that is live now, as a change in History. `checkActions` allowed them when it
 * started. What somebody changed since then on the card stays as they left it. Whether it changed the card.
 */
export function writeActions(
  sql: SqlStorage,
  start: StartRow,
  { actions, before, ended, ofApp }: Landing,
  now: number,
): boolean {
  const card = store.getCard(sql, start.card_id);
  if (card === null || !actions) return false;
  const current = actionsOf(card);
  // An older kitshn did not note the Actions of the card.
  const stopped = new Set(ended ? endedActions(sql, current).filter((name) => !ended.includes(name)) : []);
  const same = (name: string) =>
    !before ||
    (canonicalJson(current[name] ?? null) === canonicalJson(before[name] ?? null) && !stopped.has(name));
  const graph = loadGraph(sql);
  const kept = definerHolds(graph, card, now);
  const wanted = JSON.parse(actions) as Actions;
  const stamped = stampActions(
    wanted,
    start.caller,
    current,
    kept,
    severalOf(sql, start.approval),
    ofItsApp(graph, card, now, ofApp ? start.caller : undefined),
  );
  const config = Object.fromEntries([
    ...Object.entries(stamped).filter(([name]) => same(name)),
    ...Object.entries(current).filter(([name]) => !same(name)),
  ]) as JsonObject;
  const writer = new Writer(sql);
  if (Object.keys(config).length > 0)
    setCapability(sql, writer, card.id as CardId, "actions", { config, grantedBy: null });
  else if (card.capabilities.actions !== undefined) writer.capability(card.id as CardId, "actions", null);
  if (!writer.patch.length) return false;
  commit(sql, writer, start.caller, `${CONFIGURE_OP} ${card.id}`, now, null);
  return true;
}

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
  /** The hosts and zones of kitshn itself, which no `http` Action of a deploy calls. */
  readonly reservedTargets: () => ReservedTargets;
  /** The Durable Object storage, for the One-Rule gate of `deploy.ensure_card` (Asks need `transactionSync`). */
  readonly storage: Pick<DurableObjectStorage, "sql" | "transactionSync">;
  /** K-1714: the key that binds an approval of `deploy.ensure_card` to its call. */
  readonly askKey: () => Promise<Uint8Array<ArrayBuffer>>;
  /** null while combined approvals are off, or no share of this kitshn needs them. */
  readonly combined?: () => DeployRequests | null;
  /** The subscriptions that a deploy of this caller brings, where several people decide about them. */
  readonly brought?: (caller: MemberId, events: RecipeEvents, verifies?: false) => Brought | null;
  /** Live daemon status of a machine, for the machine choice of `deploy.ensure_card`. */
  readonly machineStatus: (placeId: CardId) => PlaceRuntimeInfo;
  readonly bridge: Pick<
    ConnectBridge,
    "connected" | "sendJob" | "sessionOp" | "machineCall" | "requireFiles" | "requireSiteCalls"
  > | null;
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
    /** The card will be `lan` (`workloadIngress`): its hostnames may lie outside the zones. Missing: as the card is. */
    lan?: boolean,
    /** Who reads the refusal, which names the card that holds a hostname only to them. Missing: the claimant. */
    viewer?: MemberId,
    /** kitshn will serve it itself, as a page. Missing: as the card is. */
    edge?: boolean,
    /** Domains that this call adds itself. */
    adds?: readonly string[],
  ) => void;
  /** Adds the domain of a new app together with the app. */
  readonly domains?: Pick<InfrastructureManager, "missing" | "attach" | "attached">;
  /** The refusal of an address whose domain kitshn does not have. */
  readonly unknownDomain?: (hostname: string) => PluginError;
  /** `use` on the zone card of each hostname that the card does not hold yet, for the gate of a first deploy. */
  readonly zoneRequirements?: (claim: HostClaim, op: string) => Requirement[];
  /** The zones and the trusted GitHub owners of this kitshn, for `deploy.context`. */
  readonly context?: () => {
    readonly zone: string | null;
    readonly zones: readonly string[];
    /** The address of the map, which every caller knows. */
    readonly host: string | null;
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
    /** Whether this kitshn has a GitHub App, which starts workflows. */
    readonly startsWorkflows: () => boolean;
    /** Starts the repo's workflow; null when no GitHub App is configured. */
    readonly dispatch: (
      repoId: string,
      branch: string | null,
      allowed: () => void,
    ) => Promise<{ repo: string; branch: string; url: string }> | null;
  };
}

const START_OP = "deploy.start";
const StartInput = Schema.Struct({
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
  /**
   * The subscriptions of the recipe about this app. Where several people decide, they approve them with the deploy, and
   * the app has them once it is live. Else `subscriptions.replace` stores them afterwards.
   */
  subscriptions: Schema.optionalKey(RecipeEventsSchema),
  /** K-906: the shared cap of the previews of the app. Only a preview card forwards it. */
  previewLimits: Schema.optionalKey(RecipePreviewLimits),
  /** A Compose app: the proxy cards of its mesh socket (`syncProxyLinks`). Missing leaves the links alone. */
  proxies: Schema.optionalKey(Schema.Array(CardIdSchema).check(Schema.isMaxLength(COMPOSE_PROXIES_MAX))),
  /** Explicit alias -> proxyCardId map from `compose({ proxies: { alias: cardId } })`. */
  proxyAliases: Schema.optionalKey(ProxyAliasesSchema),
  /** K-818: the exact host-access settings that the daemon's guard lets through. Missing keeps them. */
  hostAccess: Schema.optionalKey(HostAccessInput),
});
type StartInput = typeof StartInput.Type;
const activeRelease = (config: Readonly<Record<string, unknown>> | undefined) =>
  Option.getOrNull(Schema.decodeUnknownOption(CardDeployStateSchema)(config?.["deploy"]))?.activeRelease ??
  null;
/**
 * What a Compose deploy compares until its app is live: the machine and its computer, the Room, the way in, the release,
 * and the settings that a deploy writes to the card. `release`: another one than the card names.
 */
export function liveOf(sql: SqlStorage, cardId: CardId, release?: string | null): string | null {
  const graph = loadGraph(sql);
  const card = graph.cards.get(cardId);
  if (card === undefined) return null;
  const config = card.capabilities.workload?.config ?? {};
  const active = release === undefined ? activeRelease(config) : release;
  const proxies = proxyLinks(graph, card).map(({ toCardId, config }) => [toCardId, config["alias"] ?? null]);
  const place = [card.placeId, computerOf(graph, card.placeId), card.roomId, workloadIngress(graph, card)];
  const settings = [cardHostnames(card), hostAccessIn(config), proxies];
  return digest(canonicalJson([...place, active, ...settings]));
}
const EnvSummary = Schema.Array(
  Schema.Struct({
    key: Schema.String,
    kind: Schema.Literals(["secret", "value", "literal"]),
    optional: Schema.Boolean,
  }),
).check(Schema.isMaxLength(100));

const ONLY_A_RUN = "Only a GitHub Actions deploy of a repo stores its recipe.";

export function deployPlugin(config: DeployPluginConfig): Plugin {
  const { sql, storage, bridge, publish } = config;

  /** Throws where the preview of this app may not have this address. */
  function claimsAddress(
    { cardId, pr, hostname }: { readonly cardId: CardId; readonly pr: number; readonly hostname: string },
    { memberId, passkey = false }: Pick<PluginCaller, "memberId" | "passkey">,
    now: number,
  ) {
    const parent = store.getCard(sql, cardId);
    if (parent === null) throw new PluginError("not-found", `No card ${cardId}.`);
    const claimant = {
      memberId,
      passkey,
      op: `${DEPLOY_PLUGIN}.preview_ensure`,
      now,
      previewOf: cardId,
    };
    const edge = workloadDriver(parent) === "site" && (parent.placeId ?? PLACE_EDGE_ID) === PLACE_EDGE_ID;
    config.validateHostnames?.(previewCardId(cardId, pr), [hostname], claimant, undefined, memberId, edge);
  }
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

  /** How `deploy.redeploy` can work for this caller: on the machine, else through a workflow, else only from the repo. */
  async function redeployWay(
    input: { readonly cardId: CardId; readonly rebuild?: boolean },
    { memberId, passkey = false, preview }: PluginCaller,
  ) {
    if (preview) throw new PluginError("refused", "A pull request preview cannot redeploy an app.");
    const card = store.getCard(sql, input.cardId);
    if (card === null) throw new PluginError("not-found", `No card ${input.cardId}.`);
    const driver = workloadDriver(card);
    if (driver !== "compose" && driver !== "cf-worker")
      throw new PluginError("invalid", `${input.cardId} is no compose or cf-worker workload.`);
    const body = capabilityConfig(card, "workload") ?? {};
    const active = Schema.decodeUnknownOption(CardDeployStateSchema)(body["deploy"]);
    const { redeploy } = config;
    if (
      redeploy &&
      driver === "compose" &&
      card.placeId !== null &&
      !input.rebuild &&
      Option.isSome(active)
    ) {
      const env = await redeploy.env(input.cardId, { memberId, passkey });
      if (env !== null)
        return {
          machine: redeploy.machine,
          placeId: card.placeId as CardId,
          release: { releaseTag: active.value.activeRelease, ...env },
        };
    }
    const { appKey, branch } = workflowOf(sql, input.cardId);
    const { repoId } = body;
    return {
      release: null,
      repoId: redeploy?.startsWorkflows() && typeof repoId === "string" ? repoId : null,
      branch,
      command: redeployCommand(appKey),
    };
  }

  /** The deployer keeps control of the new card, which goes again when somebody deletes it. */
  const FIRST_DEPLOY: Aftermath = { undo: "call", access: "forever" };
  const ENSURE_OP = `${DEPLOY_PLUGIN}.ensure_card` as const;
  /** What a Compose deploy needs. The Pass of its Session names the same needs, because an approval covers exactly these. */
  function startNeeds(input: {
    readonly cardId: CardId;
    readonly hostnames: readonly string[];
    readonly hostAccess?: readonly string[] | undefined;
  }): Requirement[] {
    const card = store.getCard(sql, input.cardId);
    const placeId = card?.placeId as CardId | null | undefined;
    return [
      { ...cardTarget(input.cardId), level: "control", op: START_OP },
      // A host-access setting that the card does not hold yet also needs `control` on its machine (K-818).
      ...(card && placeId && placeId !== PLACE_EDGE_ID && addedHostAccess(card, input.hostAccess).length > 0
        ? [{ ...cardTarget(placeId), level: "control" as const, op: null }]
        : []),
      ...(config.zoneRequirements?.(
        { ...input, previewOf: card && (previewOf(card) as CardId | null) },
        START_OP,
      ) ?? []),
    ];
  }

  const identityOf = async (placeId: CardId, cardId: CardId, memberId: MemberId) =>
    (await bridge!.machineCall(placeId, cardId, "compose.release_identity", memberId, {})) as {
      readonly release: string | null;
    };

  /**
   * The deploy that the machine of the app works on now. Only the machine knows, so a Job that it does not work on any
   * more ends here as lost.
   */
  async function workedOn(cardId: CardId, memberId: MemberId) {
    for (;;) {
      const opened = openedDeploy(sql, cardId);
      const placeId = store.getCard(sql, cardId)?.placeId as CardId | null | undefined;
      if (!opened || !placeId) return undefined;
      if (!bridge?.connected(placeId))
        throw new PluginError("offline", refusalSentence({ reason: "deploy-offline" }));
      try {
        await identityOf(placeId, cardId, memberId);
      } catch (error) {
        if (error instanceof PluginError && error.message.includes(CARD_BUSY)) return opened;
        throw error;
      }
      // A machine reports the end of a deploy before it gives this answer.
      const lost = endJob(sql, opened.job, "lost", Date.now());
      if (lost) publish([jobEvent(lost)]);
    }
  }

  /** "Once" gives no buttons, so such a deploy leaves the Actions of its recipe out. */
  const withoutButtons = (input: StartInput, { memberId }: PluginCaller): StartInput => {
    if (!input.actions || !leavesButtons(loadGraph(sql), memberId, input.cardId, Date.now())) return input;
    const { actions: _actions, ...rest } = input;
    return rest;
  };

  /** The Actions that a deploy changes, and what they need besides the deploy: what the caller lacks, and to set them up. */
  function actionsOfStart(input: StartInput, { memberId, passkey = false, preview }: PluginCaller) {
    const graph = loadGraph(sql);
    const card = graph.cards.get(input.cardId);
    if (!card || input.actions === undefined) return null;
    const by = { memberId, passkey, preview };
    const found = actionsOfDeploy(graph, card, input.actions, by, config.reservedTargets());
    const alone = Object.values(found.changed).some(runsAlone);
    return { card, ...found, needs: [...found.lacks, ...(alone ? [found.configure] : [])] };
  }

  /** The subscriptions of a deploy that several people decide about. */
  const eventsOfStart = (input: StartInput, { memberId, preview }: PluginCaller) =>
    input.subscriptions === undefined || preview
      ? null
      : (config.brought?.(memberId, input.subscriptions) ?? null);

  /** Refuses Actions that the caller may not set up. Where several people decide, they can give it (`OpBase.several`). */
  async function checkActionsOfStart(input: StartInput, caller: PluginCaller) {
    const found = actionsOfStart(input, caller);
    if (!found?.lacks.length) return;
    const { memberId, passkey = false, preview } = caller;
    const graph = loadGraph(sql);
    const requirements = startNeeds(input);
    const rule = evaluateRule(graph, { caller: memberId, passkey, requirements }, Date.now());
    if (rule.verdict === "refuse" && rule.reason === "missing" && !rule.passkeyHelps && !preview) {
      const asks = config.combined?.();
      await asks?.prepare();
      if (asks?.readers(memberId, requirements)) return;
    }
    const reserved = config.reservedTargets();
    // What the passkey of the caller gives is asked for with the deploy itself.
    const proven = passkey || (rule.verdict === "refuse" && rule.reason === "missing" && rule.passkeyHelps);
    checkActions(graph, { ...caller, passkey: proven }, found.card, input.actions!, Date.now(), reserved);
  }

  function ready(input: StartInput, memberId: MemberId, asks: boolean) {
    // No approval gives an address that the card may not hold, so such a call never asks.
    config.validateHostnames?.(input.cardId, input.hostnames, undefined, undefined, memberId);
    const placeId = store.getCard(sql, input.cardId)?.placeId;
    if (asks && placeId != null && placeId !== PLACE_EDGE_ID)
      bridge?.requireFiles(placeId as CardId, input.bundle);
  }

  /** The app of a Compose deploy, or why nobody can deploy it like this. No approval changes any of these. */
  async function startable(sent: StartInput, caller: PluginCaller) {
    const input = withoutButtons(sent, caller);
    const now = Date.now();
    const card = store.getCard(sql, input.cardId);
    if (card === null) throw new PluginError("not-found", `No card ${input.cardId}.`);
    const placeId = card.placeId as CardId | null;
    if (placeId === null || placeId === PLACE_EDGE_ID || workloadDriver(card) !== "compose")
      throw new PluginError(
        "invalid",
        `Card ${input.cardId} needs a Compose workload for deploy.start. Deploy a Site with release.deploy.`,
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
    // The zone of a new address is a need of this call. A preview borrows the zones of its app, so it checks here.
    const app = previewOf(card) as CardId | null;
    const { memberId, passkey = false } = caller;
    const claimant = app ? { memberId, passkey, op: START_OP, now, previewOf: app } : undefined;
    config.validateHostnames?.(input.cardId, input.hostnames, claimant, undefined, memberId);
    if (caller.preview) keepsItsAddress(card, input.hostnames);
    const hostProblem = hostAccessProblem(card, input.hostAccess);
    if (hostProblem !== null) throw new PluginError("refused", hostProblem);
    for (const name of Array.isArray(input.bundle["envNames"]) ? input.bundle["envNames"] : []) {
      const problem = composeEnvProblem(String(name));
      if (problem !== null) throw new PluginError("invalid", `env.${String(name)}: ${problem}.`);
    }
    // Plan #401, section 5: a deploy defines the Actions of its card, with the checks of actions.configure.
    await checkActionsOfStart(input, caller);
    if (input.actions) checkSize(card, input.actions, memberId);
    if (input.proxies !== undefined)
      syncProxyLinks(
        storage,
        input.cardId,
        input.proxies,
        { memberId, passkey },
        now,
        true,
        input.proxyAliases,
      );
    return { card, placeId };
  }

  function requireFreeId(id: CardId) {
    if (reservedSiteId(sql, id))
      throw new PluginError(
        "refused",
        `Card ${id} still owns Site data. Use Undo if available or choose another id.`,
      );
  }
  // The passkey of the call counts (K-1723): a Wire that needs one covers a call through `/op/passkey/*`.
  const gateCaller = (caller: PluginCaller) => ({
    memberId: caller.memberId,
    passkey: caller.passkey ?? false,
    ...(caller.passkeyAt === undefined ? {} : { passkeyAt: caller.passkeyAt }),
    ...(caller.from ? { from: caller.from } : {}),
  });
  const runs = (
    graph: Graph,
    caller: Pick<PluginCaller, "memberId" | "passkey">,
    requirement: Requirement,
    now: number,
  ) =>
    evaluateRule(
      graph,
      { caller: caller.memberId, passkey: caller.passkey ?? false, requirements: [requirement] },
      now,
    );
  const control = (target: Target): Requirement => ({
    ...target,
    level: "control",
    op: ENSURE_OP,
  });

  /** Whoever deploys an app controls its card, for good. */
  const controlWire = (cardId: CardId, who: MemberId): store.Wire => ({
    id: deployWireId(cardId, who),
    targetKind: "card",
    targetId: cardId,
    who,
    level: "control",
    ops: null,
    needsPasskey: false,
    asks: null,
    endsAt: null,
  });

  /**
   * The card of what a computer says it deploys (`deploys/claim`): the one that says the same of itself, else a new one in
   * `roomId`. It looks only among the cards that the caller sees, and never says that there is another one. The code goes
   * by itself only to a card that nobody controls who would not control the new one: anybody can make a card that says the
   * same. And only to a machine that a new card could go to (`fits`). A card that a repository deploys changes only where
   * the caller names it.
   */
  function cardOfClaim(
    graph: Graph,
    { memberId, passkey }: PluginCaller,
    claim: Claim,
    {
      key,
      roomId,
      fits,
    }: { readonly key: string; readonly roomId: RoomId; readonly fits: (placeId: CardId) => boolean },
    several: DeployRequests | null | undefined,
    now: number,
  ): CardId {
    const shown = (id: CardId) =>
      graph.cards.has(id) &&
      (sees(graph, memberId, cardTarget(id), now, passkey) || !!several?.sees(memberId, id));
    const stored =
      "repo" in claim ? (recipeByRepo(sql, claim.repo)?.current.cards[key] as CardId | undefined) : undefined;
    const said = claimText(claim);
    const all = [...claimedCards(graph, said, key).map(({ id }) => id), ...(stored ? [stored] : [])];
    const [cardId, another] = [...new Set(all.filter(shown))];
    if (cardId === undefined)
      return claimedCardId(
        { caller: memberId, claim: said, name: claimedName(claim), key, deleted: store.appsDeleted(sql) },
        (id) => graph.cards.has(id) || reservedSiteId(sql, id),
      );
    const names = [...new Set(all.filter(shown))].map((id) => `${cardTitle(graph.cards.get(id)!)} (${id})`);
    const command = `kitshn deploy --app ${key} --to ${another ? "<card>" : cardId}`;
    if (another)
      throw new PluginError(
        "refused",
        `${names.length} cards are for this app: ${names.join(", ")}. Name one: ${command}`,
      );
    if (cardId === stored || deployingRepo(graph.cards.get(cardId)!) !== null)
      throw new PluginError(
        "refused",
        `GitHub Actions deploys ${names[0]}, so nothing changed. To deploy it from here all the same: ${command}`,
      );
    // Only the first deploy of somebody makes this share, so they put the card into its Room themselves.
    const own = graph.wires.get(deployWireId(cardId, memberId) as never)?.who === memberId;
    if (!own && othersControl(graph, cardId, roomId, memberId, now))
      throw new PluginError(
        "refused",
        `${names[0]} says that it is this app, and somebody controls it who would not control a new one, so nothing changed. To deploy to it: ${command}`,
      );
    const placeId = graph.cards.get(cardId)!.placeId as CardId | null;
    if (placeId !== null && placeId !== PLACE_EDGE_ID && !fits(placeId)) {
      const machine = shown(placeId)
        ? `the machine ${cardTitle(graph.cards.get(placeId)!)} (${placeId})`
        : "a machine that you do not see";
      throw new PluginError(
        "refused",
        `${names[0]} runs on ${machine}, and a new card of this recipe cannot go there, so nothing changed. To deploy to it: ${command}`,
      );
    }
    return cardId;
  }

  /**
   * What a refused first deploy adds to its refusal: why its Room is the default one, and how a repository gets asked
   * for. It names only fixed fields and the Private Room, never a value of the recipe or a Room that the caller may not
   * see; the refusal itself names the targets as the caller may see them.
   */
  const firstDeployHint = (missingRoom: string | null, roomId: RoomId, namesCard: boolean): string => {
    const notes: string[] = [];
    if (missingRoom !== null) {
      notes.push(
        `suggest.room names no Room that exists here, so this first deploy targets the default Room${roomId === PRIVATE_ROOM_ID ? " Private" : ""} instead.`,
      );
      if (missingRoom.trim().toLowerCase() === "everyone")
        notes.push(
          "Everyone is a Member. Choose a Room for placement. Only for public apps, suggest a Wire with who set to everyone and level set to view.",
        );
      notes.push("Name an existing Room in suggest.room, or remove it.");
    }
    if (namesCard)
      notes.push(
        "The recipe names a card that does not exist. Leave card out for a new app: kitshn then asks an owner once.",
      );
    return notes.length === 0 ? "" : ` ${notes.join(" ")}`;
  };
  /** A refusal of a first deploy with `firstDeployHint` appended; every other failure passes as it is. */
  const explained = (error: unknown, hint: string): unknown => {
    if (hint === "") return error;
    if (error instanceof HiddenDomain) return new HiddenDomain(error.zone, hint);
    if (error instanceof OpFailure && error.code === "refused")
      return new OpFailure("refused", `${error.message}${hint}`);
    if (error instanceof PluginError && error.code === "refused")
      return new PluginError("refused", `${error.message}${hint}`, error.verify, error.needs);
    return error;
  };

  /** The Room of a new app card when the recipe suggests none, or one that does not exist: Deployments, else Private. */
  const defaultRoom = (graph: Graph): RoomId =>
    cardRooms(graph).find((each) => each.name === "Deployments")?.id ?? PRIVATE_ROOM_ID;
  const sees = (graph: Graph, memberId: MemberId, target: Target, now: number, passkey = false) =>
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
   * `sees` for a read of names. Whoever holds the top Room with their passkey needs none here, as for the map
   * (`access/reads-without-proof`). `content`: it reads more than names, so nobody goes without. For the rest, `complete` asks for it: an answer never leaves out quietly what it opens.
   */
  const readsNames = (
    { caller, now }: { readonly caller: PluginCaller; readonly now: number },
    content = false,
  ) => {
    const all = loadGraph(sql);
    const { memberId } = caller;
    const person = isPerson(all, memberId);
    const names = person && !content;
    const graph = names ? readingGraph(sql, all) : all;
    const passkey = !!caller.passkey || (names && holdsTopRoom(graph, memberId, READ_MAP, now));
    const hidden: Requirement[] = [];
    return {
      graph,
      seen: (target: Target) => {
        const shown = sees(graph, memberId, target, now, passkey);
        if (!shown && person && sees(graph, memberId, target, now, true))
          hidden.push({ ...target, level: "view", op: "deploy.context" });
        return shown;
      },
      complete: () => {
        if (hidden.length > 0)
          throw new PluginError("passkey", "Confirm with your passkey.", hidden.slice(0, 1));
      },
    };
  };
  /**
   * A stored recipe as the caller may read it: only the apps whose cards it sees, in both snapshots, with no `suggest`
   * (it names people and Rooms that the map owns now). Null when it sees none of the current cards.
   */
  const recipeFor = (
    { graph, seen: sees }: Pick<ReturnType<typeof readsNames>, "graph" | "seen">,
    memberId: MemberId,
    stored: StoredRecipe,
  ): StoredRecipe | null => {
    if (memberId === EVERYONE_MEMBER_ID) return null;
    const seen = (cardId: string) => graph.cards.has(cardId as CardId) && sees(cardTarget(cardId as CardId));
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
   * An existing app opts in to LAN ingress: Cloudflare stops serving it, and its machine may open its `lanPort` and
   * gateway routes. One approval binds the card, its machine and the change. The write rechecks both in one transaction
   * and records an entry in History whose Undo is refused (`lanUndoProblem`).
   */
  async function optInLan(
    caller: PluginCaller,
    cardId: CardId,
    releaseDigest: string | undefined,
    repoRun: ReturnType<typeof repoRunOf>,
    several: DeployRequests | null | undefined,
    now: number,
  ) {
    const graph = loadGraph(sql);
    const card = graph.cards.get(cardId);
    if (card === undefined) throw new PluginError("not-found", `No card ${cardId}.`);
    const placeId = machinePlace(card);
    if (placeId === null || workloadDriver(card) === null || workloadDriver(card) === "cf-worker")
      throw new PluginError(
        "invalid",
        `${cardId} runs on the edge. A LAN workload runs only on a machine: deploy a separate card with runsOn.`,
      );
    if (!joinedMachine(graph, placeId))
      throw new PluginError(
        "refused",
        `A LAN workload needs a joined machine, and ${placeId} has not finished joining.`,
      );
    if (pauseModeOf(sql) !== "off") throw new PluginError("paused", PAUSED_MESSAGE);
    const needs = [control(cardTarget(cardId)), control(cardTarget(placeId))];
    const staysOnLan = workloadIngress(graph, card) === "lan";
    const lanPort = card.capabilities.workload?.config["lanPort"];
    const after = lost(LAN_STAYS);
    const everyone = lanPort
      ? [
          line.open(
            "An Everyone Wire can open the LAN port on every machine address, including public addresses.",
          ),
        ]
      : [];
    const write = async (claim: (at: number, current: Graph) => void) => {
      const writeTime = Date.now();
      const changeId = storage.transactionSync(() => {
        if (pauseModeOf(sql) !== "off") throw new PluginError("paused", PAUSED_MESSAGE);
        const current = loadGraph(sql);
        const fresh = current.cards.get(cardId);
        const workload = fresh?.capabilities.workload;
        if (fresh === undefined || workload === undefined || machinePlace(fresh) !== placeId)
          throw new PluginError("invalid", `${cardId} changed meanwhile. Run the deploy again.`);
        if (!joinedMachine(current, placeId))
          throw new PluginError(
            "refused",
            `A LAN workload needs a joined machine, and ${placeId} has not finished joining.`,
          );
        if (ownWorkloadIngress(fresh) === "lan") return null;
        claim(writeTime, current);
        const writer = new Writer(sql);
        writer.capability(cardId, "workload", {
          config: { ...workload.config, ingress: "lan" },
          grantedBy: workload.grantedBy,
        });
        return commit(
          sql,
          writer,
          caller.memberId,
          `${ENSURE_OP} ${cardId}: ingress lan`,
          writeTime,
          null,
          after.undo.lost,
        );
      });
      if (changeId !== null) {
        publish([{ event: { type: "graph.changed", changeId }, to: "all" }]);
        await config.scheduleReconcile();
      }
      return { cardId, created: false, placeId, roomId: null, skipped: [], ingress: "lan" as const };
    };
    const asks =
      needs.some((need) => runs(graph, caller, need, now).verdict !== "run") &&
      !askedBefore(sql, caller.memberId, ENSURE_OP, cardId);
    const people = (of: readonly Requirement[]) =>
      several
        ?.readers(caller.memberId, of, caller.session)
        ?.filter((id) => !caller.session || id !== caller.memberId) ?? null;
    const alone = (who: readonly MemberId[] | null) => new Set(who).size === 1;
    /** What an approver of the other part can give, so nobody of another share is asked. */
    const lent = alone(people(needs))
      ? undefined
      : needs.findLast((need, at) => {
          const who = people([needs[1 - at]!]);
          return (
            who !== null &&
            runs(graph, { memberId: caller.memberId }, need, now).verdict !== "run" &&
            (alone(who) || people([need]) === null) &&
            lends(lender(graph, caller.memberId, who), graph, need, now)
          );
        });
    const requirements = needs.filter((need) => need !== lent);
    if (asks && several && people(requirements)?.length) {
      const hash = await askBinding(await config.askKey(), ENSURE_OP, {
        cardId,
        ingress: "lan",
        placeId,
        ...(releaseDigest ? { releaseDigest } : {}),
      });
      const gated = several.gate(caller, {
        op: ENSURE_OP,
        hash,
        requirements,
        ...(lent && { lent: [lent] }),
        restartsRun: true,
        after,
        text: (names) => said`Serve ${names.card(cardId)} only on the network of ${names.card(placeId)}`.text,
        inputs: (names) => [
          line.decides(
            staysOnLan
              ? said`It stays on the network of ${names.card(placeId)}, also if this machine uses the tunnel again.`
                  .text
              : "Cloudflare stops serving it. Its DNS records, its sign-in and its tunnel routes go.",
          ),
          ...everyone,
        ],
      });
      if (!gated) throw new PluginError("refused", refusalSentence({ reason: "interrupted" }));
      if (gated.kind === "ask") throw new AskPendingSignal(gated.outcome);
      return await write((at) => gated.use(at));
    }
    const text =
      `${ENSURE_OP} ${cardId}: opt in to LAN ingress on machine ${placeId}; ` +
      (staysOnLan
        ? "keep this app on the LAN if the machine switches to tunnel ingress"
        : "remove Cloudflare DNS, Access and tunnel routes for this app") +
      (lanPort
        ? ". An Everyone Wire can open the LAN port on every machine address, including public addresses."
        : "");
    const gated = await gateDeployEnsure(storage, gateCaller(caller), {
      askKey: await config.askKey(),
      op: ENSURE_OP,
      text,
      bind: { ingress: "lan", placeId, ...(releaseDigest ? { releaseDigest } : {}) },
      requirements: needs,
      after,
      ...(everyone.length > 0 ? { lines: everyone } : {}),
      ...(repoRun === undefined ? {} : { repoRun }),
      deferUse: true,
      ...(caller.noAsk ? { noAsk: true } : {}),
      now,
    });
    return await write((at, current) => {
      if (gated.approvalId) spendApproval(sql, gated.approvalId, at);
      else if (needs.some((need) => runs(current, caller, need, at).verdict !== "run"))
        throw new PluginError("refused", "Deploy authority changed. Run the deploy again.");
    });
  }

  return {
    kind: DEPLOY_PLUGIN,
    ops: {
      ensure_card: callOp({
        runsAgain: true,
        description:
          "Find or create the app card of a deploy, by app key and hostnames. Creating a card can need approval to place it on a machine.",
        input: Schema.Struct({
          key: DeployAppKey,
          /**
           * The workload driver of the app: a Compose project on a machine, a Worker on the edge, or a site, on the
           * edge or, with `runsOn`, on a machine.
           */
          driver: Schema.Literals(["compose", "cf-worker", "site", "service"]),
          hostnames: Schema.Array(Hostname).check(Schema.isMaxLength(5)),
          cardId: Schema.optionalKey(Schema.NullOr(CardIdSchema)),
          /** What a computer says the app is, in place of a `cardId`. A workflow run needs none (`deploys/claim`). */
          claim: Schema.optionalKey(ClaimSchema),
          /** The machines that may run a new card (`RunOnTarget`), always among Deploy machines (K-610). */
          runsOn: Schema.optionalKey(RunOnTargetSchema),
          /** The Room and Wires that the recipe suggests for a new card; only a first deploy reads it. */
          suggest: Schema.optionalKey(Schema.NullOr(Suggest)),
          /** The env keys of the app, which the Ask of a first deploy lists. */
          envSummary: Schema.optionalKey(EnvSummary),
          /** Exact Compose host-access settings that the first deploy asks for (`K-818`). */
          hostAccess: Schema.optionalKey(HostAccessInput),
          /** Proxy cards that a Compose recipe asks to link (`compose({ proxies })`). */
          proxies: Schema.optionalKey(
            Schema.Array(CardIdSchema).check(Schema.isMaxLength(COMPOSE_PROXIES_MAX), Schema.isUnique()),
          ),
          /**
           * What the recipe starts with an uploaded file or a new row. Only the page of a first deploy reads it, because no later
           * request can say it: a deploy brings its handlers last.
           */
          uploads: Schema.optionalKey(
            Schema.Array(RecipeSubscription).check(Schema.isMaxLength(MAX_SUBSCRIPTIONS_PER_MEMBER)),
          ),
          /** The builds of its repository. Only the page of a first deploy reads them, so that one yes covers them too. */
          builds: Schema.optionalKey(
            Schema.Array(RecipeSubscription).check(Schema.isMaxLength(MAX_SUBSCRIPTIONS_PER_MEMBER)),
          ),
          /** Its recipe has Actions. Only the page of a first deploy reads it, because "once" gives none. */
          buttons: Schema.optionalKey(Schema.Boolean),
          /** The titles of those that run a command on the machine of a new service. */
          commands: Schema.optionalKey(
            Schema.Array(Schema.String.check(Schema.isMaxLength(80))).check(Schema.isMaxLength(20)),
          ),
          /** Whoever may use the new Site can upload to it, and its recipe limits no sum. Only that page reads it too. */
          unlimitedUploads: Schema.optionalKey(Schema.Boolean),
          /** The new Site is an Active Site: how much its visitors can write. Only that page reads it too. */
          visitorLimits: Schema.optionalKey(
            Schema.Struct({
              perMinute: Schema.Union([Schema.Literal(false), Schema.Int]),
              perDay: Schema.Union([Schema.Literal(false), Schema.Int]),
              perVisitorPerDay: Schema.Union([Schema.Literal(false), Schema.Int]),
            }),
          ),
          releaseDigest: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/))),
          /**
           * `lan`: the app gets no Cloudflare DNS record, Tunnel route or Access application, even on a machine with
           * tunnel ingress, and its hostnames may lie outside the zones. A new card is `lan` from its creation. An
           * existing app opts in with an approval for its card and machine. Missing never removes it.
           */
          ingress: Schema.optionalKey(Schema.Literals(["lan"])),
          /** An explicit recipe Card must still exist at the placement the client reviewed. */
          existingPlace: Schema.optionalKey(CardIdSchema),
          /** The view of kitshn that the app brings (`access/card-view`). A new card gets it, with the shares that it needs. */
          view: Schema.optionalKey(ViewConfigSchema),
        }),
        output: Schema.Struct({
          cardId: CardIdSchema,
          created: Schema.Boolean,
          ingress: Schema.optionalKey(Schema.Literals(["lan"])),
          placeId: Schema.NullOr(CardIdSchema),
          /** The Room of a new card; null for a card that existed. */
          roomId: Schema.NullOr(Schema.String),
          /** The parts of the suggestion that kitshn did not make, and why. */
          skipped: Schema.Array(Schema.String),
          /** The domains that kitshn did not have before this app. */
          domains: Schema.optionalKey(Schema.Array(Schema.String)),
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
        ownScreen: "The first deploy of an app has a screen of its own.",
        requires: () => [],
        async run(context, input) {
          const { caller } = context;
          const several = caller.cause || caller.preview ? null : config.combined?.();
          // Until this ran, a share that needs a verification counts as not there.
          await several?.prepare();
          // The wait can be long, and a Pause or the end of a share can come in it.
          if (pauseModeOf(sql) !== "off") throw new PluginError("paused", PAUSED_MESSAGE);
          const now = Date.now();
          const graph = loadGraph(sql);
          const revision = store.getMeta(sql, "graph_revision");
          const claim = caller.oidcRepoId || input.cardId ? undefined : input.claim;
          const repo = claim ? claimedName(claim) : callerRepo(graph, caller.memberId);
          const repoRun = repoRunOf(graph, caller);
          /** Whose app it is, whatever ID its card gets. A computer has no repository, so its app belongs to who deploys. */
          const sharesOf = caller.oidcRepoId
            ? appOf(caller.oidcRepoId, input.key)
            : `${caller.memberId}:${claim ? claimText(claim) + " " : ""}${input.cardId ?? input.key}`;
          // A Worker, and a site with no `runsOn`, run on place-edge; the rest on a machine of Deploy machines.
          const onEdge =
            input.driver === "cf-worker" || (input.driver === "site" && input.runsOn === undefined);
          const criteria = {
            ...(input.runsOn === undefined ? {} : { runsOn: input.runsOn }),
            ...(input.ingress === "lan" ? { lan: true } : {}),
            ...(input.driver === "site" ? { site: true } : {}),
          };
          /** The machines that a new card of this recipe can go to, also those that are offline. */
          const placesFor = (current: Graph) => fittingPlaces(current, criteria, config.machineStatus);
          /** The app, the Room that a new card would get, and whether it could go to a machine. */
          const wanted = (current: Graph) => ({
            key: input.key,
            roomId:
              (input.suggest?.room === undefined ? null : findRoom(current, input.suggest.room)) ??
              PRIVATE_ROOM_ID,
            fits: (placeId: CardId) => !onEdge && placesFor(current).some(({ id }) => id === placeId),
          });
          let cardId: CardId;
          if (input.cardId !== undefined && input.cardId !== null) cardId = input.cardId;
          else if (claim) cardId = cardOfClaim(graph, caller, claim, wanted(graph), several, now);
          else {
            if (!caller.oidcRepoId || repo === null) throw new PluginError("invalid", NO_REPO_CARD);
            cardId =
              findCardByRepoKey(graph, caller.oidcRepoId, input.key) ??
              deriveAppCardId(caller.oidcRepoId, repo, input.key, store.appsDeleted(sql));
          }

          /** Refused by the ordinary rule, which leaves out a share that needs several approvals. */
          const refused = (need: Requirement) => {
            const rule = runs(graph, caller, need, now);
            return rule.verdict === "refuse" && rule.reason === "missing" && !rule.passkeyHelps;
          };
          /** Combined approvals, when only such a share covers a part of this deploy. */
          const severalFor = (needs: readonly Requirement[]) => {
            if (!needs.some((need) => refused(need) && several?.readers(caller.memberId, [need])))
              return null;
            return several;
          };

          // Case A: the card exists. A preview run only reads which card it is; it never changes the prod card.
          const existing = graph.cards.get(cardId);
          const from = existing === undefined ? null : workloadDriver(existing);
          if (
            input.existingPlace !== undefined &&
            (!existing || existing.placeId !== input.existingPlace || from !== input.driver)
          )
            throw new PluginError(
              "refused",
              "The selected workload or its machine changed. Check the Card before retrying.",
            );
          if (
            existing !== undefined &&
            input.driver === "site" &&
            (from === "cf-worker" || from === "compose")
          ) {
            // Discovery only. release.deploy binds the actual artifact, configuration and predecessor.
            const need = control(cardTarget(cardId));
            const decision = runs(graph, caller, need, now);
            const covered = decision.verdict !== "refuse" || !!several?.readers(caller.memberId, [need]);
            if (!covered || (caller.preview && decision.verdict !== "run"))
              throw new PluginError("refused", "A move needs control of the original card.");
            if (input.ingress === "lan" && ownWorkloadIngress(existing) !== "lan")
              throw new PluginError(
                "refused",
                "A move keeps the ingress of the card. Move it first, then deploy again with ingress lan.",
              );
            return {
              cardId,
              created: false,
              ...(input.ingress === "lan" ? { ingress: "lan" as const } : {}),
              placeId: existing.placeId as CardId | null,
              roomId: null,
              skipped: [],
              ...(caller.preview
                ? {
                    pendingMove: {
                      from,
                      note: `${cardId} still runs a ${from} app. The default branch moves it to a site after the merge.`,
                    },
                  }
                : {}),
            };
          }
          if (existing !== undefined) {
            const need = control(cardTarget(cardId));
            if (input.ingress === "lan" && ownWorkloadIngress(existing) !== "lan") {
              if (caller.preview)
                throw new PluginError("refused", "A pull request run cannot change the ingress of the app.");
              return await optInLan(caller, cardId, input.releaseDigest, repoRun, several, now);
            }
            if (caller.preview) {
              if (runs(graph, caller, need, now).verdict !== "run")
                throw new PluginError("refused", `Refused: needs control on card:${cardId}.`);
            } else if (
              // A yes for one deploy covers its first step too, also when the answer to that got lost.
              !(
                approvedOnce(graph, caller.memberId, cardId, now) &&
                runs(graph, caller, { ...need, op: "app.deploy" }, now).verdict === "run"
              ) &&
              // The deploy asks for its files, and nothing changes here, so one approval covers both.
              // With a passkey alone it goes on, so whoever calls verifies here.
              (refused(need)
                ? !several?.readers(caller.memberId, [need])
                : runs(graph, caller, need, now).verdict === "refuse" ||
                  (input.driver === "service" && !several))
            ) {
              severalFor([need]);
              await gateDeployEnsure(storage, gateCaller(caller), {
                askKey: await config.askKey(),
                op: ENSURE_OP,
                text: `${ENSURE_OP} ${cardId}`,
                ...(input.releaseDigest ? { bind: { releaseDigest: input.releaseDigest } } : {}),
                requirements: [need],
                after: BY_CALL,
                ...(repoRun === undefined ? {} : { repoRun }),
                ...(caller.noAsk ? { noAsk: true } : {}),
                now,
              });
            }
            // An app from before kitshn wrote this down does not say whose it is, but kitshn made its ID from that.
            if (
              !caller.preview &&
              caller.oidcRepoId &&
              repo !== null &&
              deployingRepo(existing) === null &&
              cardId === deriveAppCardId(caller.oidcRepoId, repo, input.key)
            ) {
              const whose = { repoId: caller.oidcRepoId, appKey: input.key };
              store.patchCapabilityConfig(sql, cardId, "workload", (config) => ({ ...config, ...whose }));
            }
            return {
              cardId,
              created: false,
              ...(input.ingress === "lan" ? { ingress: "lan" as const } : {}),
              placeId: (existing.placeId as CardId | null) ?? null,
              roomId: null,
              skipped: [],
            };
          }

          // Case B: the first deploy creates the card.
          if (caller.preview)
            throw new PluginError(
              "refused",
              caller.wrongRef ??
                "Deploy the main branch first to create the app card before opening previews.",
            );
          // Before the gate, so a retry during a pause never uses up a one-time approval.
          const refusePaused = () => {
            if (pauseModeOf(sql) !== "off") throw new PluginError("paused", PAUSED_MESSAGE);
          };
          refusePaused();
          requireFreeId(cardId);
          const lan = input.ingress === "lan";
          if (lan && onEdge)
            throw new PluginError(
              "invalid",
              "A LAN workload runs only on a machine. Give the app runsOn and a Compose, service or site driver.",
            );
          const edge = onEdge && input.driver === "site";
          // A suggested Room that does not exist yet never fails the deploy: the Ask offers to create it, and the gate
          // runs on the default Room meanwhile.
          const suggestion = resolveSuggest(
            graph,
            input.suggest,
            { memberId: caller.memberId, now },
            onEdge && input.driver === "site",
          );
          // A computer says "Private" where its recipe names no Room.
          const usualRoom = (current: Graph) => (claim ? PRIVATE_ROOM_ID : defaultRoom(current));
          const roomId = suggestion.roomId ?? usualRoom(graph);
          const roomNeed = control(roomTarget(roomId));
          // Whoever cannot even ask for the Room reads that first, and costs no call to Cloudflare.
          const mayAsk = repoRun !== undefined || !refused(roomNeed) || severalFor([roomNeed]) !== null;
          const {
            zones: newDomains,
            problem: noDomain,
            without,
          } = (!lan && (await config.domains?.missing(input.hostnames, caller, mayAsk))) || {
            zones: [],
            problem: null,
            without: [],
          };
          // The address of a domain that kitshn cannot add yet stands on the page, and the run says why.
          const adds = [...newDomains.map(({ name }) => name), ...without];
          config.validateHostnames?.(cardId, input.hostnames, undefined, lan, caller.memberId, edge, adds);
          const roomName = graph.rooms.get(roomId)?.name ?? roomId;
          const hostAccess = input.driver === "compose" ? (input.hostAccess ?? []) : [];
          const proxies = input.driver === "compose" ? (input.proxies ?? []) : [];
          const deploy: NonNullable<AskSpec["deploy"]> = {
            roomId,
            missingRoom: suggestion.missingRoom,
            wires: suggestion.wires,
            envSummary: input.envSummary ?? [],
            ...(hostAccess.length > 0 ? { hostAccess } : {}),
            ...(proxies.length > 0 ? { proxies } : {}),
          };
          // The approval binds the whole suggestion, so a recipe that suggests something else asks again.
          const bind = input;
          // The first hostname is the address of the card, so the order stays; the Ask text sorts them.
          const hostnames = [...new Set(input.hostnames.map((host) => host.toLowerCase()))];
          const runsOn = input.runsOn;
          // The Ask text is also its argsHash: it names everything that the new card gets, so an approval covers
          // exactly this card and a call with other hostnames or Room makes a new Ask.
          const deployOp = {
            "cf-worker": "cf-app.deploy",
            site: "release.deploy",
            compose: "deploy.start",
            service: "service.publish",
          }[input.driver];
          const what = {
            "cf-worker": "Worker app",
            site: "site",
            compose: "Compose app",
            service: "supervised service",
          }[input.driver];
          const where = onEdge
            ? ""
            : ` on a machine of ${DEPLOY_SET_NAME}${runsOn === undefined ? "" : ` for runsOn ${JSON.stringify(runsOn)}`}`;
          const suggested =
            suggestion.missingRoom === null && suggestion.wires.length === 0
              ? ""
              : `; suggests${suggestion.missingRoom === null ? "" : ` the new Room "${suggestion.missingRoom}"`}${suggestion.wires.length === 0 ? "" : ` ${suggestion.wires.length} Wire(s)`}`;
          const containmentText = [
            hostAccess.length > 0 ? `hostAccess: ${hostAccess.join(", ")}` : null,
            proxies.length > 0 ? `proxies: ${proxies.join(", ")}` : null,
            lan ? "ingress: lan (no Cloudflare DNS, Access or tunnel route)" : null,
          ]
            .filter((part): part is string => part !== null)
            .join("; ");
          const text =
            `${firstDeployText(ENSURE_OP, cardId)}${what} "${input.key}" in Room ${roomName} (${roomId})${where}, ` +
            `hostnames: ${hostnames.toSorted().join(", ") || "none"}${suggested}` +
            (containmentText === "" ? "" : `; ${containmentText}`);
          let placeId: CardId | null = null;
          let answer: AskSpec["answer"] = null;
          let approvalId: AskId | undefined;
          // A new hostname needs `use` on its zone card: in the same gate, so one Ask covers the whole first deploy.
          // So does each share that its view needs. Whoever approves the app can lend the caller both.
          const view = viewOfConfig(input.view);
          const viewProblem = needsProblem(view?.needs ?? [], graph);
          if (viewProblem !== null) throw new PluginError("invalid", viewProblem);
          if (view?.needs.some(({ asks }) => asks) && !store.identityEnabled(sql))
            throw new PluginError("refused", refusalSentence({ reason: "switched-off" }));
          const zoneNeeds = [
            ...(config.zoneRequirements?.({ cardId, hostnames }, ENSURE_OP) ?? []),
            // Whoever may only ask for a domain lacks this one, as a domain that kitshn has and they may not use.
            ...(adds.length > 0
              ? [runs(graph, caller, domainNeed, now).verdict === "run" ? domainNeed : NEW_DOMAIN]
              : []),
            ...viewRequirements(graph.cards, undefined, input.view),
          ];
          const offers = view ? { brings: viewOffer({ view, on: { cardId } }) } : {};
          const viewSays = (sees: (target: Target) => boolean) =>
            view
              ? viewLines(
                  graph,
                  { view, needs: view.needs, on: { roomId }, served: onEdge && input.driver === "site" },
                  sees,
                  now,
                )
              : [];
          const callerSees = (on: Target) =>
            runs(graph, caller, { ...on, level: "view", op: null }, now).verdict === "run";
          const domainLines = [
            ...newDomains.flatMap(({ name }) =>
              newDomainLines(
                name,
                hostnames.filter((host) => within(host, name)),
              ),
            ),
            ...(noDomain ? cannotAdd(noDomain.host, noDomain.why) : []),
          ];
          // Only an app that kitshn finds itself, for a run whose token the Worker verified as a production run.
          const { releaseDigest: _release, builds: sent, ...rest } = input;
          /** As an older kitshn asked (`askedBefore`). */
          const recipe = sent
            ? { ...rest, builds: sent.map(({ handler, ...build }) => ({ ...build, kind: handler.kind })) }
            : rest;
          // What the recipe needs of whoever says yes: a no holds for exactly this. A new commit, another command, the name
          // of a key or how long a build may take is no other question.
          const needs = anyOrder({
            driver: input.driver,
            hostnames,
            runsOn: runsOn ?? null,
            room: input.suggest?.room ?? null,
            wires: input.suggest?.wires ?? [],
            hostAccess,
            proxies,
            lan,
            place: input.existingPlace ?? null,
            unlimitedUploads: input.unlimitedUploads === true,
            visitorLimits: input.visitorLimits ?? null,
            uploads: startsNeed(input.uploads),
            builds: startsNeed(sent),
            // Only where there is one, so a no from before still holds.
            ...(view && { view: { ...input.view } }),
          });
          const app: RepoApp | undefined =
            repoRun === undefined || input.cardId != null || caller.preview || caller.cause !== undefined
              ? undefined
              : {
                  key: appOf(repoRun.repoId, input.key),
                  run: repoRun,
                  asked: await askBinding(await config.askKey(), `${ENSURE_OP} needs`, needs),
                  askedBefore: await askBinding(await config.askKey(), `${ENSURE_OP} asked`, recipe),
                  creates: `Create ${what} "${input.key}"${hostnames.length === 0 ? "" : ` at ${hostnames.join(", ")}`}.`,
                  text: `${firstDeployText(ENSURE_OP, cardId)}${what} "${input.key}", hostnames: ${hostnames.toSorted().join(", ") || "none"}`,
                };
          const unknown = suggestion.wires.flatMap((wire) =>
            wire.skipped === null ? [] : [`the Wire for ${wire.label}: ${wire.skipped}`],
          );
          const owns = (
            current: Graph,
            who: Pick<PluginCaller, "memberId" | "passkey">,
            op: string,
            at: number,
          ) => runs(current, who, onTopRoom(op), at).verdict === "run";
          /** The suggested Wires that `may` can give, by their place in the recipe. `skipped` gets the reason for each other one. */
          const wiresOf = (current: Graph, may: May, landsIn: Target, at: number, skipped: string[]) => {
            const createsMember = may((memberId, passkey) =>
              owns(current, { memberId, passkey }, "member.set", at),
            );
            return suggestion.wires.flatMap((view) => {
              const [wire] = suggestedWires([view]);
              if (!wire) return [];
              const grant = wireGrant(landsIn, wire, at);
              const problem =
                approvedWireProblem(current, wire) ??
                ("create" in wire.who && !createsMember ? "a new Member needs control on kitshn" : null) ??
                (may((member, proved) => holdsGrant(current, member, proved, grant, at))
                  ? null
                  : "it gives more than the deploy holds there");
              if (problem === null) return [{ wire, index: view.index }];
              skipped.push(`the Wire for ${view.label}: ${problem}`);
              return [];
            });
          };
          const hint = app
            ? ""
            : firstDeployHint(suggestion.missingRoom, roomId, repoRun !== undefined && input.cardId != null);
          const explain = (error: unknown) => explained(error, hint);
          // Its approver may still change the Wires and the Room, so the page says this whoever may add something now.
          const starts = (input.uploads ?? []).filter(({ on, where: { subject = cardId }, handler }) =>
            // As `startsFrom`, for a Site that is not on the map yet.
            on === "site.submitted"
              ? typeof subject !== "string" || subject === cardId
              : on === "site.uploaded" &&
                (typeof subject === "string" ? subject === cardId : onEdge || handler.kind === "op"),
          );
          const { unlimitedUploads: unlimited = false, visitorLimits: limits } = input;
          const filled = unlimited || limits !== undefined;
          /** What uploads start, and that strangers can fill the Site with these Wires or through its Room. */
          const uploadsSaid = (wires: readonly ApprovedWire[]) => (names: AskNames) => {
            const who = wires.flatMap(({ who, level, ops, needsPasskey, asks }) =>
              "memberId" in who && level !== "view" && ops === null && !needsPasskey && asks === null
                ? [who.memberId]
                : [],
            );
            return [
              ...[...new Set(starts.map((each) => recipeStartSaid(each, names.machine).text))].map(
                line.decides,
              ),
              ...(filled
                ? newStarts({ newSite: { cardId, roomId, onEdge, who, unlimited, limits } }, names)
                : []),
            ];
          };
          const claimSaid =
            claim && "repo" in claim
              ? [
                  line.change(
                    `The computer says that this is ${showValue(claim.repo)}. kitshn did not check that.`,
                  ),
                ]
              : [];
          const suggestedUploads =
            input.driver === "site" && (starts.length > 0 || filled)
              ? { inputs: uploadsSaid(defaultWires(suggestion.wires)) }
              : {};
          const candidates = onEdge ? [] : placesFor(graph);
          const placeNeed = (id: CardId): Requirement =>
            hostAccess.length > 0
              ? { ...cardTarget(id), level: "control", op: null }
              : control(cardTarget(id));
          const machines = candidates.map(({ id }) => placeNeed(id));
          const verdictOn = (place: PlaceCandidate) => runs(graph, caller, placeNeed(place.id), now).verdict;
          const runnable = candidates.filter((place) => verdictOn(place) === "run");
          const direct = runnable.find((place) => place.online) ?? runnable[0] ?? null;
          // The caller already holds the Room: the Ask goes to the approver of a machine, or the call is refused.
          const askedPlace =
            onEdge || direct !== null || runs(graph, caller, roomNeed, now).verdict !== "run"
              ? null
              : (candidates.find((place) => verdictOn(place) === "ask") ?? candidates[0] ?? null);
          const requirements: readonly Requirement[] = [
            roomNeed,
            ...zoneNeeds,
            ...(askedPlace === null ? [] : [placeNeed(askedPlace.id)]),
          ];
          // Nobody has to approve the app itself, so only the domain is asked for.
          if (
            adds.length > 0 &&
            runs(graph, caller, domainNeed, now).verdict !== "run" &&
            runs(graph, caller, roomNeed, now).verdict === "run" &&
            (onEdge || direct !== null)
          )
            throw config.unknownDomain!(hostnames.find((host) => adds.some((name) => within(host, name)))!);
          /** Whether the ordinary rule covers all of it, with the zones and the machine that its one approver gives. */
          const ruleWith = (passkey: boolean) =>
            askableVerdict(graph, { caller: caller.memberId, passkey }, requirements, zoneNeeds, now);
          const oneIsEnough = () => {
            const { memberId, passkey = false } = caller;
            const rule = ruleWith(passkey);
            if (rule.verdict === "refuse") return rule.reason !== "missing" || rule.passkeyHelps;
            if (rule.verdict === "run") return true;
            const approverId = pickApprover(rule.pending);
            const picks = onEdge || direct !== null || askedPlace !== null || machines.length === 0;
            const calls = picks ? [requirements] : machines.map((need) => [...requirements, need]);
            return (
              approverId !== null &&
              canAnswer(
                graph,
                loginsOf(graph, approverId),
                { caller: memberId, passkey, approverId },
                calls,
                now,
              )
            );
          };
          /** Only a login can verify in a request, for a share that also needs a passkey. */
          const asksOne = async () => {
            const plain = ruleWith(false);
            const alone = plain.verdict === "refuse" && caller.session ? ruleWith(true) : plain;
            return (
              ruleWith(caller.passkey ?? false).verdict !== "run" &&
              alone.verdict === "ask" &&
              // Two shares that ask two different people for the app itself: no new right to ask somebody for both.
              pickApprover(alone.pending) !== null &&
              // Another push of the app names another recipe, and its older request would stay open beside this one.
              // Only the request of a repository names its app. Anybody else finds it by the exact call.
              !(app
                ? waitsForApp(sql, caller.memberId, ENSURE_OP, app.key)
                : ordinaryWaits(sql, caller, {
                    op: ENSURE_OP,
                    hash: await askBinding(await config.askKey(), text, bind),
                  }))
            );
          };
          /** What each deploy of a service needs on its machine. Nobody can lend that, so kitshn asks for no app without it. */
          const runsThere = (id: CardId): readonly Requirement[] =>
            input.driver === "service" ? [{ ...cardTarget(id), level: "control", op: "exec.run" }] : [];
          const lacks = (missing: readonly Requirement[]) => {
            const parts = missing.map((requirement) => ({ requirement, conferredBy: [] }));
            const rule = {
              verdict: "refuse",
              reason: "missing",
              missing: parts,
              passkeyHelps: false,
            } as const;
            return explain(refusal(sql, graph, caller.memberId, rule, ENSURE_OP, now));
          };
          /** The shares ask several people, who can give all of it only together. */
          let together = false;
          /** Whom it asks alone, and where the app goes then. null: the shares ask several, or nobody can give it. */
          const sole = (requests: DeployRequests, given?: Card) => {
            const { memberId, session } = caller;
            const also = given ? [wholeCard(given.id)] : [];
            const verdict = (need: Requirement) => {
              const plain = runs(graph, { memberId }, need, now).verdict;
              return plain === "refuse" && session
                ? runs(graph, { memberId, passkey: true }, need, now).verdict
                : plain;
            };
            // Whoever calls stands there if they have to verify.
            const names = (needs: readonly Requirement[]) => [
              ...new Set(
                needs.length > 0
                  ? requests.readers(memberId, needs, session)?.filter((id) => !session || id !== memberId)
                  : [],
              ),
            ];
            // The people read which machine it is, so an open request keeps its own, also while that one sleeps.
            const kept = requests.askedPlace(caller.memberId, cardId);
            const rank = ({ id, online }: PlaceCandidate) =>
              id === kept ? 0 : id === direct?.id ? 1 : id === askedPlace?.id ? 2 : online ? 3 : 4;
            const places = (
              onEdge ? [PLACE_EDGE_ID] : candidates.toSorted((a, b) => rank(a) - rank(b)).map(({ id }) => id)
            ).filter((id) => !given || id === (given.placeId ?? PLACE_EDGE_ID));
            const usable = places.filter((id) =>
              runsThere(id).every((need) => verdict(need) !== "refuse" || names([need]).length > 0),
            );
            if (!given && places.length > 0 && usable.length === 0) throw lacks(runsThere(places[0]!));
            const options = usable.flatMap((placeId) => {
              const own = [roomNeed, ...zoneNeeds];
              const app = [...own, ...(onEdge ? [] : [placeNeed(placeId)])];
              const there = runsThere(placeId);
              const asks = app.filter((need) => verdict(need) === "ask");
              const first = asks.filter((need) => own.includes(need));
              const from = first.length > 0 ? first : asks;
              const theirs = there.filter((need) => verdict(need) === "ask");
              // One person whom the shares ask for everything comes before one who would lend a part.
              const whole = names([...asks, ...theirs]);
              const all = whole.length === 1 ? whole : names(from);
              // Together the needs can be more than their approver holds.
              const [one = null, ...others] =
                all.length > 0 ? all : new Set(from.flatMap((need) => names([need])));
              if (!given) together ||= giveTogether(names, graph, caller.memberId, [...app, ...there], now);
              // Only several people can say yes to what the service starts, so nobody alone takes their place.
              if (from.length === 0 || there.some((need) => verdict(need) === "refuse")) return [];
              let who = others.length > 0 ? null : one;
              // What their shares say comes first. The rest is as if a share said so.
              for (const need of asks)
                if (who === null || names([...theirs, need]).join() === who) theirs.push(need);
              // Those whom the shares ask cannot give all that the shares ask them for: then only an owner can.
              if (who !== null && names(theirs).join() !== who) who = null;
              const gaps = app.filter((need) =>
                who === null ? verdict(need) === "refuse" : verdict(need) !== "run" && !theirs.includes(need),
              );
              // Whoever gives a card away holds all of it, also where the repository has a share of it already.
              return [{ placeId, needs: [...app, ...there, ...also], who, gaps: [...gaps, ...also] }];
            });
            // Nobody can give it, so the refusal names the machine where the caller may start nothing alone.
            const stuck = places.find((id) => runsThere(id).some((need) => verdict(need) === "refuse"));
            if (!given && options.length === 0 && !together && stuck) throw lacks(runsThere(stuck));
            return requests.asksOne(caller.memberId, options, !together, session);
          };
          /**
           * A computer made the app of this repository before. Only somebody who could approve a new app for this repository
           * now, and who holds all of that card, can give it away: else whoever made a card with the name of the repository
           * would get its code and its keys. null: nobody is both, so the repository gets a card of its own.
           */
          const giveClaimed = async (
            requests: DeployRequests,
            usual: NonNullable<ReturnType<typeof sole>>,
            app: RepoApp,
            card: Card,
          ) => {
            const one = usual.instead.only ? await byOwner(requests, card) : sole(requests, card);
            const holds = (leaf: MemberId) =>
              runs(graph, { memberId: leaf }, wholeCard(card.id), now).verdict === "run";
            if (!one || one.instead.who !== usual.instead.who || !one.leaves.every(holds)) return null;
            const { placeId, needs: requirements } = one;
            const key = await config.askKey();
            const controllers = controllersOf(graph, cardTarget(card.id), now);
            const openers = openersOf(graph, cardTarget(card.id), now);
            const known = knownRepo(graph, app.run);
            const place = onEdge ? undefined : clientOf(graph, placeId);
            const addresses = configHostnames(capabilityConfig(card, "workload"));
            // The recipe can want the network of the machine alone. Whoever says yes controls the card and that machine, as
            // for `optInLan`, so one yes covers the change too.
            const network = {
              onLan: workloadIngress(graph, card) === "lan",
              joins: lan && ownWorkloadIngress(card) !== "lan",
              port: capabilityConfig(card, "workload")?.["lanPort"] !== undefined,
            };
            const bound = {
              network,
              card: card.id,
              controllers,
              openers,
              known: known.text,
              addresses,
              place: place ?? null,
            };
            const hash = await askBinding(key, ENSURE_OP, { recipe, ...bound });
            const changed = () => new PluginError("refused", refusalSentence({ reason: "interrupted" }));
            // The people, the card and the machine come from this map.
            if (store.getMeta(sql, "graph_revision") !== revision) throw changed();
            const gated = requests.gate(caller, {
              op: ENSURE_OP,
              hash,
              requirements,
              // It names no `newApp`: a no here is about this card, and the next run asks for one of its own.
              deploys: {
                cardId,
                place: placeId,
                instead: one.instead,
                gives: card.id,
              },
              ...(input.driver === "service" && place ? { computer: place } : {}),
              after: { undo: network.joins ? { lost: LAN_STAYS } : "call", access: "forever" },
              headline: (names) => said`Give ${names.card(card.id)} to ${names.member(caller.memberId)}`.text,
              // The repository reads this too, and may not see the card.
              text: (names) =>
                said`Give the card that a computer made for ${names.member(caller.memberId)} to that repository`
                  .text,
              inputs: (names) => [
                known,
                ...givenCardLines(
                  {
                    cardId: card.id,
                    placeId,
                    addresses,
                    controllers,
                    openers,
                    network,
                    deployer: names.member(caller.memberId),
                    repo: caller.deploysFrom ?? DEFAULT_DEPLOY_REFS,
                    service: input.driver === "service",
                    commands: input.commands ?? [],
                  },
                  names,
                ),
              ],
            });
            if (!gated) throw changed();
            if (gated.kind === "ask") throw new AskPendingSignal(gated.outcome);
            storage.transactionSync(() => {
              const at = Date.now();
              gated.use(at);
              const workload = card.capabilities.workload!;
              const writer = new Writer(sql);
              writer.capability(card.id, "workload", {
                config: {
                  ...workload.config,
                  repoId: app.run.repoId,
                  appKey: input.key,
                  ...(network.joins ? { ingress: "lan" } : {}),
                },
                grantedBy: workload.grantedBy,
              });
              const once = requests.once(gated.id);
              const wire = once
                ? onceWire(card.id, caller.memberId, at)
                : controlWire(card.id, caller.memberId);
              writer.wire(wire.id, wire);
              if (input.driver === "service")
                for (const each of appWires(
                  graph,
                  caller.memberId,
                  card.id,
                  { machines: [placeId], keys: [] },
                  wire.endsAt,
                ))
                  writer.wire(each.id, each);
              endRequests(sql, app.key, undefined, at);
              const by = { memberId: caller.memberId, gives: ENSURE_OP };
              const summary: ChangeSummary = `${ENSURE_OP} ${card.id}: goes to its repository`;
              commit(sql, writer, by, summary, at, null, network.joins ? LAN_STAYS : null);
            });
            publish([{ event: { type: "graph.changed", changeId: null }, to: "all" }]);
            await config.scheduleReconcile();
            return {
              cardId: card.id,
              created: false,
              ...(lan ? { ingress: "lan" as const } : {}),
              placeId: card.placeId as CardId | null,
              roomId: null,
              skipped: [],
            };
          };
          /** A repository that no share serves asks one owner for all of it. */
          const byOwner = async (requests: DeployRequests, given?: Card) => {
            if (!app) return null;
            const { memberId } = caller;
            // An approval from before gives a service no right on its machine, so its first deploy could ask nobody.
            if (input.driver !== "service" && waitsForApp(sql, memberId, ENSURE_OP, app.key)) return null;
            const picks = onEdge || direct !== null || askedPlace !== null;
            const verdict = newAppVerdict(graph, memberId, requirements, picks ? undefined : machines, now);
            if ("refused" in verdict || !verdict.owner) return null;
            // Several people decide about a part of it, and an owner is not in their place.
            if (requirements.some((need) => requests.readers(memberId, [need]) !== null)) return null;
            const held = ownerSaidNo(sql, app);
            if (held !== null) throw new PluginError("refused", held);
            const kept = requests.askedPlace(memberId, cardId);
            const rank = ({ id, online }: PlaceCandidate) =>
              id === kept ? 0 : id === direct?.id ? 1 : online ? 2 : 3;
            const places = (
              onEdge ? [PLACE_EDGE_ID] : candidates.toSorted((a, b) => rank(a) - rank(b)).map(({ id }) => id)
            ).filter((id) => !given || id === (given.placeId ?? PLACE_EDGE_ID));
            return requests.ownerFor(
              memberId,
              places.map((placeId) => ({
                placeId,
                needs: [
                  roomNeed,
                  ...zoneNeeds,
                  ...(onEdge ? [] : [placeNeed(placeId)]),
                  ...runsThere(placeId),
                  ...(given ? [wholeCard(given.id)] : []),
                ],
                who: null,
                gaps: [],
              })),
            );
          };
          const shareAsks = several && (await asksOne()) ? sole(several) : null;
          const ownerAsks = several && !shareAsks && !together ? await byOwner(several) : null;
          const one = shareAsks ?? ownerAsks;
          const claimed =
            app && repo !== null
              ? claimedByComputer(graph, { repo, repoId: app.run.repoId }, input, (id) =>
                  onEdge ? id === PLACE_EDGE_ID : candidates.some((place) => place.id === id),
                )
              : null;
          if (several && one && app && claimed && "card" in claimed) {
            const made = await giveClaimed(several, one, app, claimed.card);
            if (made) return made;
          }
          /** The cards that name the repository, and why it gets another one. */
          const notUsed =
            claimed && "card" in claimed ? { cards: [claimed.card], why: "approver" as const } : claimed;
          const newApp =
            ownerAsks && app
              ? {
                  key: app.key,
                  asked: app.asked,
                  what: app.creates,
                }
              : undefined;
          const combined =
            one || together
              ? several
              : oneIsEnough()
                ? null
                : severalFor([...requirements, ...(direct === null ? machines : [])]);
          const noMachine = () =>
            new PluginError(
              "invalid",
              `No machine of ${DEPLOY_SET_NAME} is in ${runOnText(runsOn)}. ${addMachineText(criteria)}`,
            );
          /** Runs in the transaction of its approvals: the new Room and Members, the card and its Wires land together. */
          const create = (
            current: Graph,
            {
              placeId,
              room,
              wires,
              skipped,
              key,
              approvalId,
              controls,
              builds = null,
            }: {
              readonly placeId: CardId | null;
              readonly room: ApprovedRoom | null;
              readonly wires: readonly ApprovedWire[];
              readonly skipped: string[];
              readonly key: Uint8Array<ArrayBuffer>;
              readonly approvalId?: AskId | undefined;
              /** Whether the deployer controls the new app for good, or may bring one deploy of it live. */
              readonly controls: "always" | "once" | "never";
              readonly builds?: Omit<ReturnType<typeof newAppBuilds>, "left"> | null;
            },
            writeTime: number,
          ): RoomId => {
            if (!onEdge && !placesFor(current).some((place) => place.id === placeId))
              throw new PluginError(
                "refused",
                `Machine ${placeId} no longer matches ${DEPLOY_SET_NAME} and runsOn${lan ? ", or left its join" : ""}.`,
              );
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
            config.validateHostnames?.(cardId, hostnames, undefined, lan, caller.memberId, edge, adds);
            // Nothing of the approval is used up, so the same call goes on once the domain is there.
            if (noDomain) throw noDomain.why;
            for (const domain of newDomains) config.domains!.attach(domain);
            const script = input.driver === "cf-worker" ? defaultScriptName(cardId) : null;
            if (script !== null) validateWorkerScript(cardId, script, sqlWorkerScriptOwners(sql));
            const workload: JsonObject = {
              driver: input.driver,
              status: "online",
              appKey: input.key,
              hostnames,
              ...(hostnames[0] === undefined ? {} : { address: hostnames[0] }),
              ...(caller.oidcRepoId ? { repoId: caller.oidcRepoId } : {}),
              ...(claim ? { claim: claimText(claim) } : {}),
              ...(script === null ? {} : { script }),
              ...(input.driver === "compose" ? { project: cardId } : {}),
              ...(input.driver === "compose" && hostAccess.length > 0 ? { hostAccess } : {}),
              ...(lan ? { ingress: "lan" } : {}),
            };
            if (caller.oidcRepoId)
              endRequests(sql, appOf(caller.oidcRepoId, input.key), approvalId, writeTime);
            const brings = input.view !== undefined && controls !== "once";
            if (input.view && !brings) skipped.push("the view: an approver approved this once");
            const writer = new Writer(sql);
            const placed = writeRoom(writer, current, room, roomId);
            writer.card(cardId, {
              id: cardId,
              placeId,
              roomId: placed,
              name: titleOf(repo, input.key),
              icon: null,
              notes: "",
              links: [],
              tags: [],
              capabilities: {
                workload: { version: 1, config: workload, grantedBy: null },
                ...(brings ? { view: { version: 1, config: input.view!, grantedBy: null } } : {}),
              },
            });
            if (input.driver === "site") reserveSite(sql, cardId);
            /** The code of a service runs on its machine, and that of a build on its own, so the app needs that there too. */
            const starts = (endsAt: number | null, more?: typeof builds) => {
              const machines = [
                ...(input.driver === "service" && placeId !== null ? [placeId] : []),
                ...(more?.machines ?? []),
              ];
              const keys = more?.keys ?? [];
              for (const wire of appWires(
                current,
                caller.memberId,
                cardId,
                { machines: [...new Set(machines)], keys },
                endsAt,
              ))
                writer.wire(wire.id, wire);
            };
            // The deployer controls its new card, so later deploys pass the one rule with no Ask.
            if (controls === "once") {
              const wire = onceWire(cardId, caller.memberId, writeTime);
              writer.wire(wire.id, wire);
              starts(wire.endsAt);
            } else if (controls === "always") {
              if (combined) starts(null, builds);
              const wire = controlWire(cardId, caller.memberId);
              writer.wire(wire.id, wire);
            }
            skipped.push(...writeWires(sql, writer, current, { cardId, wires, now: writeTime, key }));
            if (approvalId) recordApprovalGrants(sql, approvalId, writer, writeTime);
            commit(
              sql,
              writer,
              { memberId: caller.memberId, gives: "deploy.ensure_card" },
              `${ENSURE_OP} ${cardId}`,
              writeTime,
              null,
            );
            if (approvalId) keepApprovals(sql, current, approvalId, key, writeTime);
            return placed;
          };
          const done = async (finalRoomId: RoomId, placeId: CardId | null, skipped: readonly string[]) => {
            if (adds.length > 0) config.domains!.attached();
            publish([{ event: { type: "graph.changed", changeId: null }, to: "all" }]);
            await config.scheduleReconcile();
            return {
              cardId,
              created: true,
              ...(adds.length > 0 ? { domains: adds } : {}),
              placeId,
              roomId: finalRoomId,
              skipped,
              ...(input.ingress === "lan" ? { ingress: "lan" as const } : {}),
            };
          };
          if (combined) {
            /**
             * Whether a share covers it. One that nobody can approve, or that this call cannot verify for the caller,
             * counts only when nobody can lend it.
             */
            const covered = (need: Requirement) => {
              const { verdict } = runs(graph, { memberId: caller.memberId }, need, now);
              if (verdict === "run") return true;
              const readers = combined.readers(caller.memberId, [need], caller.session);
              return !!readers?.length && (!!caller.session || !readers.includes(caller.memberId));
            };
            /** The people who must say yes to the rest can lend what the caller lacks. */
            const mayGive = (needs: readonly Requirement[]) =>
              lender(graph, caller.memberId, combined.readers(caller.memberId, needs.filter(covered)) ?? []);
            const needs = [roomNeed, ...zoneNeeds];
            /** The machine, what it needs and what is lent, where several people say yes. */
            const shared = () => {
              let placeId: CardId = PLACE_EDGE_ID;
              if (!onEdge) {
                const allowed = candidates.filter(
                  ({ id }) =>
                    runsThere(id).every(covered) &&
                    (covered(placeNeed(id)) ||
                      // Whoever says yes to what the service starts can lend its machine too (`giveTogether`).
                      lends(mayGive([...needs, ...runsThere(id)]), graph, placeNeed(id), now)),
                );
                // The people read which machine it is, so an open request keeps its own, also while that one sleeps.
                const asked = combined.askedPlace(caller.memberId, cardId);
                const place =
                  allowed.find(({ id }) => id === asked) ??
                  allowed.find(({ id }) => id === direct?.id) ??
                  allowed.find(({ online }) => online) ??
                  allowed[0] ??
                  candidates[0];
                if (!place) throw noMachine();
                placeId = place.id;
                needs.push(placeNeed(placeId));
              }
              const may = mayGive([...needs, ...runsThere(placeId)]);
              // Nobody lends the Room, as with one approver: whoever may not ask for it there asks nobody.
              const lent = needs.filter(
                (need) => need !== roomNeed && !covered(need) && lends(may, graph, need, now),
              );
              const requirements = [...needs.filter((need) => !lent.includes(need)), ...runsThere(placeId)];
              const missing = requirements.filter((need) => !combined.readers(caller.memberId, [need]));
              // Nobody who must say yes can give it either.
              if (missing.length > 0) throw lacks(missing);
              // Each part has somebody, and nobody can say yes to all of it.
              if (combined.readers(caller.memberId, requirements, caller.session)?.length === 0)
                throw new PluginError("refused", refusalSentence({ reason: "approvals-missing" }));
              return { placeId, requirements, lent, may, instead: undefined };
            };
            const { placeId, requirements, lent, may, instead } = one
              ? {
                  placeId: one.placeId,
                  requirements: one.needs,
                  lent: [],
                  may: (test: (memberId: MemberId, passkey: boolean) => boolean) =>
                    one.leaves.every((leaf) => test(leaf, false)),
                  instead: one.instead,
                }
              : shared();
            /** With control of the Room by the ordinary rule, the deployer also controls the new app. */
            const controlsRoom = runs(graph, caller, { ...roomNeed, op: deployOp }, now).verdict === "run";
            const grant = {
              ...roomTarget(roomId),
              level: "control",
              ops: null,
              needsPasskey: false,
            } as const;
            const givers =
              one?.leaves ?? combined.readers(caller.memberId, requirements, caller.session) ?? [];
            /**
             * It keeps control only where each of those who can say yes could give it. They verify for their yes. Whoever
             * controls the Room already has it, but not the right that a service needs on its machine.
             */
            const keeps =
              controlsRoom && input.driver !== "service"
                ? "already"
                : controlsRoom ||
                  givers
                    .flatMap((id) => [...leavesOf(graph, id)])
                    .every((id) => holdsGrant(graph, id, true, { ...grant, asks: null, endsAt: null }, now));
            const gives = (need: Requirement) =>
              givers.every((id) =>
                [...leavesOf(graph, id)].every(
                  (leaf) => runs(graph, { memberId: leaf, passkey: true }, need, now).verdict === "run",
                ),
              );
            const builds =
              keeps === true && repoRun && sent
                ? newAppBuilds(graph, caller.memberId, sent, gives, now)
                : null;
            const key = await config.askKey();
            const changed = () => new PluginError("refused", refusalSentence({ reason: "interrupted" }));
            const skipped = [...unknown];
            if (suggestion.missingRoom !== null)
              skipped.push(`the new Room "${suggestion.missingRoom}": several approvals make no Room`);
            const wires = wiresOf(
              graph,
              (test) => test(caller.memberId, false) || may(test),
              roomTarget(roomId),
              now,
              skipped,
            );
            const given = new Set(wires.map(({ index }) => index));
            const made = { placeId, room: null, wires: wires.map(({ wire }) => wire), skipped, key };
            const shares = made.wires.length > 0 ? sharesOf : undefined;
            const place = candidates.find(({ id }) => id === placeId);
            const known = ownerAsks && repoRun ? knownRepo(graph, repoRun) : null;
            const hash = await askBinding(key, ENSURE_OP, {
              recipe,
              wires: made.wires,
              // What the page says about the repository, and what it gets.
              ...(known ? { known: known.text } : {}),
              keeps,
              builds,
              computers: [placeId, ...(builds?.machines ?? [])].map((id) => clientOf(graph, id) ?? null),
            });
            const computer = input.driver === "service" ? clientOf(graph, placeId) : undefined;
            // The needs, the machine and the Wires come from this map.
            if (store.getMeta(sql, "graph_revision") !== revision) throw changed();
            const gated = combined.gate(caller, {
              op: ENSURE_OP,
              hash,
              requirements,
              deploys: { cardId, lent, place: placeId, instead, newApp, shares },
              ...(computer ? { computer } : {}),
              typed: suggestion.wires,
              subjects: made.wires.flatMap(({ who, asks }) => [
                ...("memberId" in who ? [who.memberId] : []),
                ...(asks === null ? [] : [asks]),
              ]),
              after: { undo: "call", access: wires.length > 0 || keeps === true ? "forever" : "none" },
              ...offers,
              headline: (names) =>
                said`New app ${repoRun ? said`from ${names.member(caller.memberId)}` : input.key}`.text,
              text: (names) =>
                `Create ${what} "${input.key}" in the Room ${said`${names.room(roomId)}`.text}`,
              inputs: (names, _titled, sees) => [
                line.decides(said`Its name: ${titleOf(repo, input.key)}`.text),
                line.decides(said`Its Room: ${names.room(roomId)}`.text),
                ...domainLines,
                ...(known ? [known] : []),
                // Nobody hears of a card that they may not see, and with several each of them counts.
                ...(notUsed?.cards.every(({ id }) => sees(cardTarget(id)))
                  ? [notUsedLine(notUsed, names.member(caller.memberId), names)]
                  : []),
                ...claimSaid,
                ...viewSays(sees),
                ...settledAppLines(
                  {
                    placeId,
                    // A machine that sleeps says nothing about itself.
                    unguarded:
                      input.driver === "compose" && place?.online === true && place.composeGuard !== true,
                    roomId,
                    openRoom: isOpen(graph, roomId, now),
                    inherited: inheritedAccess(graph, roomId, now),
                    hostnames,
                    hostAccess,
                    proxies,
                    env: input.envSummary ?? [],
                    wires: suggestion.wires
                      .filter(({ index }) => given.has(index))
                      .map((wire) => ({
                        ...wire,
                        asksName: wire.asks && names.member(wire.asks),
                        // A visitor without a login has no passkey.
                        open:
                          !wire.needsPasskey &&
                          wire.memberId !== null &&
                          leavesOf(graph, wire.memberId as MemberId).has(EVERYONE_MEMBER_ID),
                      })),
                    skipped,
                    lan,
                    keeps,
                    deployer: names.member(caller.memberId),
                    repo: repoRun === undefined ? null : (caller.deploysFrom ?? DEFAULT_DEPLOY_REFS),
                    several: one === null,
                    service: input.driver === "service",
                    buttons: input.buttons === true,
                    commands: input.commands ?? [],
                    builds,
                  },
                  names,
                ),
                // Nobody asks about these again.
                ...(builds && sent ? releaseLines(sent.filter(({ handler }) => handler.kind !== "op")) : []),
                ...(suggestsSignedIn(suggestion.wires.filter(({ index }) => given.has(index)))
                  ? [SIGNED_IN_LINE]
                  : []),
                ...(input.driver === "site" && !onEdge && !lan ? [line.decides(MACHINE_VISITORS)] : []),
                ...uploadsSaid(made.wires)(names),
              ],
            });
            if (!gated) throw changed();
            if (gated.kind === "ask") throw new AskPendingSignal(gated.outcome);
            const placed = storage.transactionSync(() => {
              gated.use(Date.now());
              const bare = combined.once(gated.id);
              if (bare && made.wires.length > 0) skipped.push("the shares: an approver approved this once");
              return create(
                graph,
                {
                  ...made,
                  ...(bare ? { wires: [] } : {}),
                  controls: keeps === "already" ? "never" : keeps && !bare ? "always" : "once",
                  builds,
                },
                Date.now(),
              );
            });
            return await done(placed, placeId, skipped);
          }
          if (onEdge) {
            const gated = await gateDeployEnsure(storage, gateCaller(caller), {
              askKey: await config.askKey(),
              op: ENSURE_OP,
              text,
              requirements,
              after: FIRST_DEPLOY,
              askable: zoneNeeds,
              ...offers,
              ...(repoRun === undefined ? {} : { repoRun }),
              deploy,
              first: { cardId, placeId: PLACE_EDGE_ID, app: app?.key },
              ...(app ? { app } : {}),
              bind,
              lines: [
                ...domainLines,
                ...claimSaid,
                ...viewSays(callerSees),
                ...(suggestsSignedIn(suggestion.wires) ? [SIGNED_IN_LINE] : []),
              ],
              ...(adds.length > 0 ? { once: true } : {}),
              ...suggestedUploads,
              deferUse: true,
              ...(caller.noAsk ? { noAsk: true } : {}),
              now,
            }).catch((error: unknown) => {
              throw explain(error);
            });
            answer = gated.answer;
            approvalId = gated.approvalId;
            placeId = PLACE_EDGE_ID;
          } else {
            if (candidates.length === 0 && runs(graph, caller, roomNeed, now).verdict === "run")
              throw noMachine();
            // Always through the gate: an unused approval with the approver's machine choice wins over `direct`.
            const gated = await gateDeployEnsure(storage, gateCaller(caller), {
              askKey: await config.askKey(),
              op: ENSURE_OP,
              text,
              requirements,
              after: FIRST_DEPLOY,
              askable: zoneNeeds,
              ...offers,
              placeCriteria: criteria,
              ...suggestedUploads,
              lines: [
                ...domainLines,
                ...claimSaid,
                ...viewSays(callerSees),
                ...(input.driver === "site" && !lan ? [line.decides(MACHINE_VISITORS)] : []),
              ],
              ...(adds.length > 0 ? { once: true } : {}),
              ...(repoRun === undefined ? {} : { repoRun }),
              deploy,
              first: {
                cardId,
                app: app?.key,
                placeId: direct?.id ?? null,
                machines,
              },
              ...(app ? { app } : {}),
              bind,
              deferUse: true,
              ...(caller.noAsk ? { noAsk: true } : {}),
              now,
            }).catch((error: unknown) => {
              throw explain(error);
            });
            answer = gated.answer;
            approvalId = gated.approvalId;
            placeId = gated.chosenPlaceId ?? direct?.id ?? askedPlace?.id ?? null;
            if (placeId === null)
              throw explain(
                new PluginError(
                  "refused",
                  `Refused: needs control on a machine of ${DEPLOY_SET_NAME} in ${runOnText(runsOn)}.`,
                ),
              );
          }

          const key = await config.askKey();
          // The gate awaited, so check the current graph again before the write; nothing below awaits until it.
          refusePaused();
          const current = loadGraph(sql);
          if (
            current.cards.has(cardId) ||
            (claim && cardOfClaim(current, caller, claim, wanted(current), several, now) !== cardId)
          )
            throw new PluginError("invalid", `Card ${cardId} was made meanwhile. Run the deploy again.`);
          requireFreeId(cardId);
          const writeTime = Date.now();
          // spendApproval checks the approver's exact Room, machine and grants in the transaction.
          if (!approvalId) {
            const needs = [roomNeed, ...zoneNeeds];
            if (!onEdge) needs.push(placeNeed(placeId));
            if (needs.some((need) => runs(current, caller, need, writeTime).verdict !== "run"))
              throw new PluginError("refused", "Deploy authority changed. Run the deploy again.");
          }
          if (
            answer?.room === undefined &&
            (resolveSuggest(current, input.suggest, { memberId: caller.memberId, now: writeTime }).roomId ??
              usualRoom(current)) !== roomId
          )
            throw new PluginError(
              "invalid",
              `The Room of ${cardId} changed meanwhile. Run the deploy again.`,
            );
          // What the approver picked wins: `ask.answer` checked it and stored the exact Wires. With no Ask, the caller
          // makes what it may: a new Room or Member only as `room.create` or `member.set` on the Room `kitshn` allow,
          // and a Wire only when it gives no more than the caller holds where the card lands.
          let room: ApprovedRoom | null;
          let wires: readonly ApprovedWire[];
          const skipped = [...unknown];
          if (answer !== null) {
            room = answer.room ?? null;
            wires = answer.wires ?? defaultWires(suggestion.wires);
          } else {
            room =
              suggestion.missingRoom !== null && owns(current, caller, "room.create", writeTime)
                ? { create: suggestion.missingRoom }
                : null;
            if (suggestion.missingRoom !== null && room === null)
              skipped.push(
                `the new Room "${suggestion.missingRoom}": it needs control on kitshn, so the card went to ${roomName}`,
              );
            wires = wiresOf(
              current,
              (test) => test(caller.memberId, caller.passkey ?? false),
              // A new top-level Room inherits the Room kitshn, so a Wire there must fit what the caller holds on kitshn.
              roomTarget(room === null ? roomId : KITSHN_ROOM_ID),
              writeTime,
              skipped,
            ).map(({ wire }) => wire);
            if (wires.length > 0 && sharesLeftOut(sql, sharesOf)) {
              wires = [];
              skipped.push("the shares: an approver approved this once");
            }
          }
          const finalRoomId = storage.transactionSync(() => {
            if (approvalId) spendApproval(sql, approvalId, writeTime);
            return create(
              current,
              { placeId, room, wires, skipped, key, approvalId, controls: "always" },
              writeTime,
            );
          });
          return await done(finalRoomId, placeId, skipped);
        },
      }),
      preview_ensure: callOp({
        runsAgain: true,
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
        shows: {
          cardId: TARGET,
          pr: decides("Pull request"),
          hostname: addresses,
          suggest: parts((suggest: Suggest | null | undefined, _input: unknown, names) =>
            inside(null, previewShows, suggest ?? {}, names),
          ),
        },
        after: BY_CALL,
        asksPerson(input, caller) {
          const { cardId, pr, hostname } = input;
          const from = {
            repo: callerRepo(loadGraph(sql), caller.memberId),
            zone: config.context?.().zone ?? null,
          };
          const lines = addressAsks(sql, previewCardId(cardId, pr), input, from);
          if (lines === null) return null;
          // Nobody is asked for an address that the preview cannot have.
          claimsAddress(input, caller, Date.now());
          // The app that has an address there already lends nothing.
          const claim = { cardId: null, hostnames: [hostname] };
          const holds = config.zoneRequirements?.(claim, `${DEPLOY_PLUGIN}.preview_ensure`) ?? [];
          return { lines, holds };
        },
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
          if (existing === null) requireFreeId(previewId);
          if (existing !== null) {
            const existingParent = previewOf(existing);
            if (existingParent !== input.cardId)
              throw new PluginError("refused", `${previewId} is not a preview of ${input.cardId}.`);
          }
          claimsAddress(input, context.caller, context.now);
          if (existing && existing.placeId !== parent.placeId) {
            const problem = moveProblem(sql, existing, parent.placeId);
            if (problem) throw new PluginError("refused", problem);
          }
          const once = (id: string) => config.combined?.()?.once(id) === true;
          const holds = (on: RunsOn) => config.combined?.()?.holds(on) === true;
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
            const suggestion =
              existing === null
                ? resolveSuggest(graph, input.suggest, {
                    memberId: context.caller.memberId,
                    now: context.now,
                  })
                : null;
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
                    callerLeaves(graph, context.caller.memberId).has(grant.leafId) &&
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
              ...withHostnames(previous ?? (typeof type === "string" ? { type } : {}), [input.hostname]),
              ...(driver === null ? {} : { driver }),
              status: "online",
              ...(previewScript === null ? {} : { script: previewScript }),
              ...(driver === "compose" ? { project: previewId } : {}),
            };
            // The app config of the preview stays apart from its app: release state and drift are its own.
            const { deploy: _deploy, configDrift: _drift, ...fresh } = config;
            // Another push keeps what people said yes to.
            const before = approvedBefore(
              graph,
              context.caller,
              previewId,
              input.hostname,
              context.now,
              holds,
            );
            const note = before ?? approvedNote(graph, context.caller, input.cardId, context.now, once);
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
                    ...note,
                  },
                },
              ],
              capabilities: {
                ...(driver === "site" ? existing?.capabilities : undefined),
                [runtime]: {
                  version:
                    (existing?.capabilities[runtime]?.version ?? 0) + (driver === "site" && previous ? 0 : 1),
                  config: driver === "site" && previous ? previous : fresh,
                  grantedBy: null,
                },
              },
            });
            if (driver === "site" && existing === null) reserveSite(sql, previewId);
            if (before === null) keepPreview(sql, note);
            // The deploy and the removal of the preview pass the one rule with these.
            for (const wire of previewWires(loadGraph(sql), context.caller, previewId, note, context.now))
              store.putWire(sql, wire);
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
                const who = "memberId" in wire.who ? [...leavesOf(graph, wire.who.memberId)] : [];
                const own = who.some((leaf) => {
                  const member = graph.members.get(leaf);
                  return (
                    leaf === context.caller.memberId ||
                    (member?.kind === "leaf" && member.verifier === "repo")
                  );
                });
                if (Object.hasOwn(note, "approvedRun") && (own || wire.level === "control")) {
                  skipped.push(
                    `the Wire for ${view.label}: the preview is for one run, and this lasts longer`,
                  );
                  continue;
                }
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
            skipped.push(
              ...writeWires(sql, writer, graph, { cardId: previewId, wires, now: context.now, key: null }),
            );
            commit(
              sql,
              writer,
              { memberId: context.caller.memberId, gives: "deploy.preview_ensure" },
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
        shows: { cardId: TARGET, pr: decides("Pull request") },
        after: lost("The preview goes for good. A new run can make another one."),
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
          if (hasPendingRetirement(sql, previewId))
            throw new PluginError("refused", "Finish the previous Site move before removing this preview.");
          storage.transactionSync(() => {
            const holders = store.holdersOfCard(sql, previewId);
            trackSiteCard(sql, previewId, existing, null, Date.now());
            store.deleteCard(sql, previewId);
            store.dropGuestsWithoutShare(sql, holders);
            deleteCardSiteMeta(sql, previewId);
          });
          publish([{ event: { type: "graph.changed", changeId: null }, to: "all" }]);
          await config.scheduleReconcile();
          return { removed: true, cardId: previewId };
        },
      }),
      start: callOp({
        runsAgain: true,
        opens: true,
        description:
          'Start a deploy of a source bundle on the machine of the card (a Compose app). Answers the Pass of a Session: send one JSON line {"env":{...}} and then the tar.gz bundle on its stdin, and read the output; the exit code is the result. Fails at once when the machine is offline. While a deploy of the app runs, it starts nothing and answers `running`: read jobs.output of its jobId when it is the same deploy, else send the call again later.',
        input: StartInput,
        output: Schema.Union([
          Schema.Struct({
            ...execOps["exec.forward"].output.fields,
            machine: Schema.String,
            /** As for `actions.configure`. */
            stopped: Schema.optionalKey(Schema.Array(Schema.String)),
            /** The app was approved once, so its Actions were left out. */
            leftOut: Schema.optionalKey(Schema.Literal("once")),
          }),
          /** The machine works on a deploy of the app now, so nothing started. `jobId`: it is this same deploy. */
          Schema.Struct({
            running: Schema.Struct({ since: Schema.Number, jobId: Schema.optionalKey(Text) }),
          }),
        ]),
        level: "control",
        async starts(input, caller) {
          await startable(input, caller);
          const running = await workedOn(input.cardId, caller.memberId);
          const { key: _key, subscriptions, ...plan } = input;
          const { files, commit: _commit, ...bundle } = input.bundle;
          return {
            ...withEvents(plan, subscriptions, eventsOfStart(input, caller)),
            live: liveOf(sql, input.cardId),
            version: activeRelease(store.getCard(sql, input.cardId)?.capabilities.workload?.config),
            content: files ?? bundle,
            // The one who deploys sends them to the machine directly.
            ...(Array.isArray(bundle["envNames"]) && bundle["envNames"].length === 0 ? {} : { values: null }),
            running,
          };
        },
        requires: (input) =>
          startNeeds(input).map(({ op, ...need }): Need => (op === START_OP ? need : { ...need, op })),
        beforeAsk: ready,
        several: {
          find: () => Promise.resolve({}),
          runsLater(input, memberId) {
            const found = actionsOfStart(input, { memberId, passkey: false, preview: false });
            return found ? laterNeeds(loadGraph(sql), found.card, found.changed, memberId) : [];
          },
          pageFor(input, caller) {
            const found = actionsOfStart(input, caller);
            const events = eventsOfStart(input, caller);
            if (!found?.needs.length && !events) return null;
            const who = publicName(loadGraph(sql), caller.memberId);
            const actions =
              found?.needs.length &&
              standingLines(sql, found.card, machinePlace(found.card), found.changed, who);
            return {
              needs: [...(found?.needs ?? []), ...(events?.needs ?? [])],
              adds: (names, titled, sees) => [
                ...(actions ? actions(names) : []),
                ...(events?.adds(names, titled, sees) ?? []),
                ...(events?.count ? [onApprovals(who)] : []),
                ...eachEnds((events?.count ?? 0) + (found ? aloneIn(found.changed) : 0)),
              ],
              ...(found?.needs.length || events?.count ? { found: RUNS_STAY } : {}),
              ...(events?.count
                ? {
                    check: () => {
                      ready(input, caller.memberId, true);
                      events.check();
                    },
                  }
                : {}),
            };
          },
        },
        // `bundle.envNames` names the variables of the app. Their values go over the Session.
        unbound: ["key"],
        shows: {
          cardId: TARGET,
          key: PLUMBING,
          hostnames: asRow(addresses, addressThing),
          bundle: asRow(bundlePlace, bundleThing),
          ...deployExtras,
          subscriptions: leftOut(
            "Several people read about them on their own page. Else subscriptions.replace asks for them afterwards.",
          ),
        },
        after: BY_CALL,
        async run(context, sent) {
          if (bridge === null) throw new PluginError("offline", "This kitshn takes no daemon connections.");
          const { caller } = context;
          const input = withoutButtons(sent, caller);
          const start = context.start!;
          const { card, placeId } = await startable(input, caller);
          const requirements = startNeeds(input);
          // The machine started again in the middle, so only its release says whether the deploy went live.
          if (store.getJob(sql, start.job)?.state === "lost") {
            const { release } = await identityOf(placeId, input.cardId, caller.memberId);
            if (liveOf(sql, input.cardId, release) !== start.live) {
              start.end();
              throw new PluginError("refused", refusalSentence({ reason: "deploy-unconfirmed" }));
            }
          }
          if (start.approved) bridge.requireFiles(placeId, input.bundle);
          const op = COMPOSE_BUNDLE_OP;
          /** The settings of the app, before it starts: its mesh socket finds the proxies, and the reconciler each address. */
          const writeSettings = () => {
            const { proxies, proxyAliases } = input;
            const now = store.getCard(sql, input.cardId)!;
            const proxyCaller = { memberId: caller.memberId, passkey: caller.passkey ?? false };
            const linked =
              proxies !== undefined &&
              syncProxyLinks(storage, input.cardId, proxies, proxyCaller, context.now, false, proxyAliases);
            const wrote = writeDeployedCapability(sql, input.cardId, "workload", {
              config: withHostAccess(
                {
                  ...withHostnames(capabilityConfig(now, "workload") ?? {}, input.hostnames),
                  project: input.cardId,
                  status: "online",
                },
                input.hostAccess,
              ),
              grantedBy: now.capabilities.workload?.grantedBy ?? null,
            });
            return wrote || !!linked;
          };
          let changed = false;
          // An offline machine fails before anything changes on the card.
          const grant = await bridge.sessionOp(
            placeId,
            input.cardId,
            op,
            { key: input.key },
            {
              memberId: caller.memberId,
              machineClient: caller.machineClient,
              opener: openerOf(caller),
              preview: caller.preview,
              passkey: caller.passkey ?? false,
              approved: start.approved,
              // In one step with the Pass. Whoever changes these settings later has the last word.
              withPass: (job) => {
                if (start.seen !== liveOf(sql, input.cardId))
                  throw new PluginError("refused", refusalSentence({ reason: "interrupted" }));
                changed = writeSettings();
                // A try that fails leaves the Actions of the version that runs.
                const actions = input.actions === undefined ? null : JSON.stringify(input.actions);
                const before = actionsOf(store.getCard(sql, input.cardId)!);
                const approval = severalOf(sql, startOf(sql, start.job)?.approval);
                const events = (approval && eventsOfStart(input, caller)?.on(approval)) || [];
                approveBrought(sql, input.cardId, caller.memberId, input.actions ?? {}, events, approval);
                const lands = {
                  actions,
                  before,
                  ended: endedActions(sql, before),
                  ...(events.length > 0 ? { events } : {}),
                };
                if (!start.attempt({ job, live: liveOf(sql, input.cardId), ...lands }, Date.now()))
                  throw new PluginError("refused", refusalSentence({ reason: "deploy-replaced" }));
              },
              requirements,
              spec: {
                kind: "op",
                op,
                cardId: input.cardId,
                caller: daemonCaller(loadGraph(sql), caller.memberId),
                input: {
                  ...bundleOf(input),
                  ...previewDeployOf(card, input.previewLimits),
                },
              },
              jobKind: "deploy",
              ...(caller.commandId === undefined ? {} : { commandId: caller.commandId }),
              ...(caller.cause === undefined ? {} : { cause: caller.cause }),
            },
          );
          if (changed) {
            publish([{ event: { type: "graph.changed", changeId: null }, to: "all" }]);
            // New hostnames need their DNS records and Access apps; the op returns no `graph.changed` event.
            await config.scheduleReconcile();
          }
          const placeCard = loadGraph(sql).cards.get(placeId);
          const stopped = stoppedActions(sql, card, input.actions ?? {});
          return {
            ...grant,
            machine: placeCard ? cardTitle(placeCard) : placeId,
            ...(stopped.length === 0 ? {} : { stopped }),
            ...(input === sent ? {} : { leftOut: "once" as const }),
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
        shows: composeOps["deploy.redeploy"].shows,
        after: composeOps["deploy.redeploy"].after,
        async ready(input, caller) {
          const way = await redeployWay(input, caller);
          if (way.release === null && way.repoId === null)
            throw new PluginError(
              "invalid",
              `kitshn cannot redeploy ${input.cardId} by itself. Run in its repo: ${way.command}`,
            );
        },
        async run(context, input) {
          const { caller } = context;
          const way = await redeployWay(input, caller);
          stillAllowed(context);
          if (way.release !== null) {
            const { memberId, passkey = false, commandId, cause } = caller;
            const started = await way.machine(
              input.cardId,
              way.placeId,
              {
                memberId,
                passkey,
                ...(commandId === undefined ? {} : { commandId }),
                ...(cause === undefined ? {} : { cause }),
              },
              way.release,
            );
            return { mode: "machine" as const, ...started };
          }
          const dispatched =
            way.repoId === null
              ? null
              : config.redeploy!.dispatch(way.repoId, way.branch, () => stillAllowed(context));
          if (dispatched !== null) return { mode: "github-dispatch" as const, ...(await dispatched) };
          return { mode: "cli-required" as const, command: way.command };
        },
      }),
      context: callOp({
        description:
          "Read what a recipe may use on this kitshn: the domains, Rooms, identities, Member sets and store keys that the caller sees, external plugin schemas, and the trusted GitHub owners. Never a value.",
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
          const reads = readsNames(context);
          const { graph, seen } = reads;
          const facts = config.context?.() ?? { zone: null, zones: [], host: null, trustedOwners: [] };
          const rooms = cardRooms(graph)
            .filter((room) => seen(roomTarget(room.id)))
            .map((room) => ({ id: room.id, name: room.name }));
          // The names of the identities and Member sets are part of the map, so a caller that does not see the Room
          // kitshn gets only everyone.
          const members = [
            { id: EVERYONE_MEMBER_ID, name: "everyone" },
            ...(seen(roomTarget(KITSHN_ROOM_ID))
              ? [...graph.members.values()]
                  .filter((member) => member.kind !== "leaf")
                  .map(({ id }) => ({ id, name: publicName(graph, id) }))
              : []),
          ];
          const values = sqlValues(sql);
          const stores: Record<string, { title: string; secrets: string[]; values: string[] }> = {};
          const plugins: Record<string, { schema: unknown; env: boolean; backup: boolean }> = {};
          for (const card of graph.cards.values()) {
            if (!seen(cardTarget(card.id))) continue;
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
          reads.complete();
          return {
            zone: facts.zone,
            zones: seenZones(graph, memberId, facts, context.now),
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
          cards: Schema.Record(Schema.String, CardIdSchema).check(Schema.isMinProperties(1)),
          params: Schema.optionalKey(
            Schema.Array(Schema.String.check(Schema.isPattern(/^[A-Z0-9_]{1,64}$/))).check(
              Schema.isMaxLength(100),
            ),
          ),
        }),
        output: Schema.Struct({
          repoId: Schema.String,
          replaced: Schema.Boolean,
          /** The apps that the approvals of this run do not cover. Their recipe from before stays, if they had one. */
          kept: Schema.optionalKey(Schema.Array(Schema.String)),
        }),
        level: "control",
        withDeploy(input, approved, repoId) {
          const all = Object.entries(input.cards);
          const cards = Object.fromEntries(all.filter(([, id]) => approved(id)));
          const kept = all.flatMap(([key]) => (Object.hasOwn(cards, key) ? [] : [key]));
          if (Object.keys(cards).length === 0) return { input: null, kept };
          // `saveRecipe` keeps the recipe from before. An app that has none is not stored at all.
          const before = recipeByRepoId(sql, repoId)?.current;
          const had = (key: string) => {
            const card = before?.cards[key];
            return (
              card !== undefined &&
              Object.hasOwn(before!.apps, key) &&
              recipeByCard(sql, card as CardId)?.repoId === repoId
            );
          };
          const apps = Object.entries(input.apps).filter(([key]) => !kept.includes(key) || had(key));
          return { input: { ...input, cards, apps: Object.fromEntries(apps) }, kept };
        },
        beforeAsk(_input, memberId) {
          if (callerRepo(loadGraph(sql), memberId) === null) throw new PluginError("invalid", ONLY_A_RUN);
        },
        requires: (input) => {
          checkRecipeSize(input);
          return [...new Set(Object.values(input.cards))].map((cardId) => ({
            ...cardTarget(cardId),
            level: "control" as const,
          }));
        },
        shows: {
          source: details.line(({ commit, sha256 }: RecipeSnapshot["source"]) => [
            ...(commit === null ? [] : [said`Commit: ${commit}`]),
            said`SHA-256 of the recipe: ${sha256}`,
          ]),
          inputs: details.line(({ repo, zone, zones }: RecipeSnapshot["inputs"]) => [
            said`Repository: ${repo.slug}`,
            said`Domains: ${[...new Set([zone, ...zones])]}`,
          ]),
          apps: details(
            "Apps of the recipe",
            (apps: RecipeSnapshot["apps"]) => said`${Object.keys(apps).sort()}`,
          ),
          cards: decides(
            "Stores the recipe for",
            (cards: RecipeSnapshot["cards"], _input: unknown, names) =>
              said`${[...new Set(Object.values(cards))].sort().map((id) => names.card(id))}`,
          ),
          params: details("Keys that only the workflow knows"),
        },
        after: BY_CALL,
        async run(context, input) {
          // A preview runs code of a pull request, so it never replaces what production declares.
          if (context.caller.preview)
            throw new PluginError("refused", "A pull request preview does not store its recipe.");
          const repoId = context.caller.oidcRepoId ?? null;
          const repo = callerRepo(loadGraph(sql), context.caller.memberId);
          if (repoId === null || repo === null) throw new PluginError("invalid", ONLY_A_RUN);
          const issues = validateRecipe(input.apps);
          if (issues.length > 0)
            throw new PluginError(
              "invalid",
              `The recipe has issues: ${issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ")}`,
            );
          const stored = saveRecipe(storage, repoId, repo, {
            ...input,
            apps: withoutSubscriptions(input.apps),
            at: context.now,
          });
          if (stored.mapChanged) publish([{ event: { type: "recipe.changed" }, to: "all" }]);
          return { repoId, replaced: stored.previous !== null };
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
          const stored =
            "cardId" in input
              ? recipeByCard(sql, input.cardId)
              : "repoId" in input
                ? recipeByRepoId(sql, input.repoId)
                : recipeByRepo(sql, input.repo);
          const reads = readsNames(context, true);
          const recipe = stored && recipeFor(reads, context.caller.memberId, stored);
          reads.complete();
          if (recipe !== null) return recipe;
          // A recipe that the caller may not read answers as one that does not exist.
          throw new PluginError("not-found", "No stored recipe.");
        },
      }),
      ask_again: askAgain(storage, (changeId) =>
        config.publish([{ event: { type: "graph.changed", changeId }, to: "all" }]),
      ),
      recipe_list: callOp({
        description: "List the stored compiled recipes whose cards the caller sees.",
        input: Schema.Struct({}),
        output: RecipeList,
        level: "view",
        read: "caller",
        requires: () => [],
        async run(context) {
          const reads = readsNames(context);
          const recipes = sql
            .exec<{ scope_key: string }>("SELECT scope_key FROM plugin_kv WHERE plugin_kind = ?", RECIPE_KIND)
            .toArray()
            .flatMap((row) => {
              const stored = recipeByRepoId(sql, row.scope_key);
              const visible = stored && recipeFor(reads, context.caller.memberId, stored);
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
          reads.complete();
          return { recipes };
        },
      }),
    },
  };
}
