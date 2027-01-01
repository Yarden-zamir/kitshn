// The `/op/<name>` engine (docs/v3/architecture.md sections 1.2, 2.2, 2.3 and 6.1). Every caller, the UI, the CLI
// and `/mcp` alike, comes through `runOp`: decode, Pause, the one rule, the Ask lifecycle, then a kernel op in one
// transaction that records its Undo patch and rolls back when the graph or K-105 fails, or a plugin op through
// the plugin registry.
import type { ChangeSummary } from "@kitshn/core/history";
import { keepsSettings } from "./repo-settings.ts";
import { keysOfPreviews, previewKeyLines } from "../plugins/stores.ts";
import { openerOf } from "./openers.ts";
import {
  UNSEEN,
  ACCESS_WINDOW_MS,
  ageLabel,
  methodLabel,
  approversIn,
  CHANGED_SINCE_READ,
  refusalLine,
  describedConditions,
  isMachineCard,
  lastsAnHour,
  type NextStep,
  noRequest,
  writtenConditions,
  refusalMessage,
  execOps,
  statsOps,
  eventOps,
} from "@kitshn/core";
import { isPreviewOf, siteEntries } from "./site-standing.ts";
import { returningCards, returnLines, returnNeeds, returnProblem, setUpAgain } from "./returning-cards.ts";
import { standsFor } from "./standing.ts";
import { activeConfigOf } from "@kitshn/core/active-site";
import {
  type ChangedBy,
  type Gift,
  type Giver,
  approversOfGifts,
  approversOfKitshn,
  ALL_OF_KITSHN,
  giftsNeed,
  holdsKitshn,
  moreThanHeld,
  wireNeeds,
  OWN_RULES,
} from "./gives.ts";
import { askOwner, askPerson, isPerson } from "./person-gate.ts";
import { awaitsResume, endReturn, isAccessEdit, takesAwayOnly, WAITS_MESSAGE } from "./closed.ts";
import { dailyLimit } from "../plan-limit.ts";
import {
  isDeploy,
  isLocalCall,
  isShareCall,
  lastYesMakes,
  operationReference,
  type LocalCall,
} from "./operation-references.ts";
import {
  OtherMap,
  gateSeveral,
  lender,
  lends,
  severalWaits,
  saysOnPage,
  tryOut,
  ASKS_NOBODY,
  type Whom,
  type OperationRequest,
  type SeveralCall,
  ONLY_GAINERS,
  requestedAt,
} from "./operation-requests.ts";
import {
  memberGains,
  memberHeadline,
  memberLines,
  memberReview,
  tokensBack,
  changeWords,
  appsEnd,
  loginTaken,
  saysInRed,
  undoGains,
  undoLines,
  readsOf,
  reviewedFor,
} from "./member-page.ts";
import { previewCardId } from "./deploy.ts";
import { keepsItsAddress } from "./preview-address.ts";
import type { RunsOn } from "./passes.ts";
import {
  PREVIEW_OP,
  PREVIEW_OPS,
  previewSays,
  approvedBefore,
  PREVIEW_REMOVALS,
  checkPreviews,
  previewProblem,
  removesOwnPreview,
  runOf,
} from "./preview-access.ts";
import { teardownProblem, moveProblem, checkSiteMoves, type CheckSiteFiles } from "./workload-placement.ts";
import { bindDrop, dropAudience, sameDrop } from "./site-drop.ts";
import { pageAddresses, pageAsk, pageFiles, pageText, reservedAddress } from "./page.ts";
import { ADDRESS_IN_USE } from "@kitshn/core/publish";
import {
  clientOperation,
  connectionEnds,
  connectsApp,
  RECONNECT,
  retireChangedGrants,
} from "./client-grants.ts";
import { appsOf, endRequestsOf } from "../oauth/connections.ts";
import { checkOAuthChanges, oauthMember, oauthRefusal } from "./oauth-members.ts";
import { prepareCommand, commandStatus, CommandError, type Command } from "./commands.ts";
import {
  EVERYONE_MEMBER_ID,
  type AnyShows,
  GraphError,
  KITSHN_ROOM_ID,
  MissingError,
  FIRST_TILES,
  PRIVATE_ROOM_ID,
  previewOf,
  DEPLOY_SET_ID,
  SELF_REPORTED_SET_MESSAGE,
  goneWireProblem,
  signedInGrantProblem,
  cardView,
  needsProblem,
  newNeeds,
  viewOfConfig,
  viewBefore,
  viewRequirements,
  signedInWireProblem,
  isSelfReportedSet,
  KERNEL_NAMESPACES,
  KERNEL_SETS,
  externalCapability,
  hasCapability,
  opWritesCapability,
  rulesOf,
  type CapabilityKey,
  type CapabilityRules,
  type Card,
  externalPluginOf,
  type JsonObject,
  isJsonObject,
  neverComesBack,
  addressChange,
  hostnamesElsewhere,
  capabilityConfig,
  LAN_STAYS_ON_MACHINE,
  lanCardsOfMachine,
  ownWorkloadIngress,
  workloadIngress,
  canonicalJson,
  OrganizeError,
  organizeEffects,
  organizeText,
  organizeApprover,
  organizeGrants,
  type OrganizeEffects,
  keyMetas,
  writeValuesMeta,
  PAUSE_MODES,
  EVERY_OP,
  askedMember,
  asTarget,
  callerLeaves,
  canUsePasskey,
  cardTarget,
  machineLeaf,
  checkK105,
  covers,
  parseWireRequirements,
  decodeExecOpInput,
  decodeOpInput,
  decodeEventOpInput,
  decodeStatsOpInput,
  isExecOpName,
  effectiveAudience,
  evaluateAnswer,
  evaluateRule,
  evaluateWireSet,
  GUEST_MESSAGE,
  isGuest,
  isOwnView,
  isView,
  screenTiles,
  screenOf,
  getCard,
  getRoom,
  isOpName,
  leavesOf,
  childrenAfter,
  childrenOf,
  kernelOps,
  kernelAskContext,
  getWire,
  cardPort,
  isGraphGated,
  type KernelCall,
  portOf,
  portRequires,
  startRequires,
  lookOps,
  higherLevel,
  lookLevel,
  lookNeed,
  showsByLevel,
  isLook,
  isTerminal,
  lookMs,
  type Level,
  looksIntoData,
  type LookOp,
  roomTarget,
  targetKey,
  holdsGrant,
  validateGraph,
  type AskId,
  type CardId,
  type ChangeId,
  type Graph,
  type Grant,
  type Member,
  type IdentityMember,
  type SetMember,
  type MemberId,
  type OpError,
  type OpInput,
  type OpName,
  type OpOutput,
  type OpResult,
  type PauseMode,
  type Refuse,
  type Ask as AskVerdict,
  type Requirement,
  type RoomId,
  type Run,
  type Target,
  type Wire,
  type WireGrant,
  type WireId,
  UnknownPlaceholder,
  askBinding,
  askText,
  askTextOf,
  said,
  timeText,
  labeledLines,
  renderAsk,
  type AskSpot,
  type AskText,
  labelOf,
  showValue,
  type Aftermath,
  type AskLine,
  type AskTemplate,
  UNSTATED,
  workloadDriver,
  afterOf,
  leavesNothing,
  rebuild,
  type PersonGraph,
  line,
  isPlaceCard,
  defaultPlaceOf,
  isZoneCard,
  previewLink,
  isValueReadOp,
  PLACE_EDGE_ID,
  isRecord,
  approverText,
  legacyConditions,
  normalizeWireRequirements,
  notAsked,
  principalOf,
  refusalSentence,
  type Refusal,
  type WireRequirement,
  type AskNames,
  machinePlace,
  type Said,
  type Ask,
  type CallRequest,
  type PageQuestion,
  withPlaceSetting,
} from "@kitshn/core";
import { Schema } from "effect";
import { BARE_PLUGIN_OPS } from "@kitshn/core/attest";
import { pluginNameProblem } from "@kitshn/core/plugin-names";
import * as store from "../db/store.ts";
import { iconProblem, iconBytes, stageIcon } from "./card-icons.ts";
import { organizeBinding, writeOrganization } from "./organize.ts";
import {
  type Reviewed,
  checksCallerItself,
  PluginError,
  UnconfirmedCall,
  type OpContext,
  type PluginOff,
  type PluginOp,
  type Found,
  type Start,
  Unchanged,
  onlyReads,
} from "../plugins/contract.ts";
import type { PreparedCall, Registry } from "../plugins/registry.ts";
import {
  requestedGrant,
  accessOf,
  callerRepo,
  classified,
  type Classified,
  proposedEffects,
  COMPARES_MAP,
  giftLines,
  type Proposal,
  fingerprint,
  requirementsText,
  rightWords,
  repoRunOf,
  type AskSpec,
  type PlaceCriteria,
  decisionOf,
} from "./asks.ts";
import { pauseHeadline, pauseLines } from "./pause-page.ts";
import { afterPause } from "./commit-checks.ts";
import {
  Writer,
  approvedWires,
  createdGuest,
  guestReturns,
  encodePatch,
  hasDependents,
  lostApprovals,
  movedLogin,
  readChange,
  restoreConflict,
  touchedLater,
  undoProblem,
  undoesNothing,
  UNDOES_NOTHING,
  undoMoves,
  type Made,
} from "./changes.ts";
import { heardAs } from "./ask-state.ts";
import { bindsOf } from "./ask-binds.ts";
import {
  readsAddresses,
  plainAddresses,
  publicName,
  shownGraph,
  shownRefusal,
  shownText,
  viewName,
} from "./shown-members.ts";
import { keyUse } from "./terminal-page.ts";
import { SSH_SIGN_OP, sshsigNamespace } from "../../../../kitshn/src/ssh-agent.ts";
import { endOpen } from "./pause-end.ts";
import type { DeployRequests } from "./operation-requests.ts";
import { lookEnds, openLooks } from "./looks.ts";
import {
  approversOf as whoApproved,
  endStanding,
  giversOf,
  holdsNeed,
  standingBy,
  type Approved,
} from "./standing.ts";
import { actingPage, asIfSaid, actAs, actingView, SAID_YES, saidYesNow, sayYes, NO_YES } from "./acting.ts";
import { type Bound, type CallPage, questionOf, saidYesTo } from "./page-yes.ts";
import { placeName, quietWays } from "./quiet-ways.ts";
import { CapabilityError } from "./capability-error.ts";
import { servesView, viewHeadline, viewLines, viewOffer, type ViewAsked } from "./card-view.ts";
import {
  checkUngated,
  checkView,
  type ViewNeeds,
  noNeeds,
  viewGivesNoMore,
  viewHoldsKitshn,
  viewHolds,
  viewStillMay,
  waitsForPerson,
} from "./through-view.ts";
import type { Page } from "../plugins/contract.ts";
import { provedLately } from "../identity/proof.ts";
import { methods } from "../requests/methods.ts";
import {
  allSee,
  askNames,
  keepLook,
  sharesSeen,
  startsOnceFinished,
  chosenRelease,
  inputsOf,
  type Asked,
  type Inputs,
} from "./ask-names.ts";
import { missedIn } from "./pubsub.ts";
import { activeSiteRevision, reserveSite, unfinishedMove } from "./release-store.ts";
import { awaitRoutesAgain } from "./site-retention.ts";
import { holdsLimited, limitedShare, passkeyShare } from "./limited-share.ts";
import { deployCovers } from "./run-approvals.ts";
import { executionContext, type ExecutionCause, type Broadcast } from "./events.ts";
import { ownRepoId, type PlaceRuntimeInfo } from "./placement.ts";
import {
  NOT_COMPARED,
  changedLines,
  keepVersionLines,
  linesOfVersion,
  saysOf,
  type Says,
} from "./version-lines.ts";
import { beginStart, findStart, startHandle, startOf, stillOpen, type StartRow } from "./starts.ts";
import { CallRefused, digest, Refused } from "../identity/session.ts";
import type { ReviewedCall } from "../sharing/adapter.ts";
import { queryPage, type ShownCommand } from "./command-page.ts";
import {
  memberText,
  cardTitle,
  combinedRequirements,
  namedGraph,
  findLeaf,
  requirementsOf,
  reviewGraph,
  loadGraph,
  madeByInvite,
  nameOf,
  serviceTokenIdOf,
  wholeGraph,
  type Titles,
  titlesIn,
  withTitles,
} from "./graph.ts";
import { READ_MAP, holdsTopRoom, seesKey, seesTarget, visibleGraph } from "./state.ts";
import { FilesData, siteHostnames } from "../plugins/files.ts";
import { sha256Hex } from "../shared/sha256.ts";
import {
  identitySnapshot,
  MOST_ISSUERS,
  putTrust,
  trustSettings,
  type TrustSettings,
} from "../db/identity-store.ts";
import { explainTo, policyMap } from "../sharing/map.ts";
import { checkKeys } from "../sharing/proposal.ts";
import { ageImpact, type Real } from "./request-impact.ts";
import { easesTrust, sameTrust, trustAfter, trustLines, whatEnds } from "../sharing/trust.ts";
import { claimedHostnames, configHostnames } from "./hosts.ts";
import {
  checkNewCard,
  checkWorkerScriptClaim,
  checkWorkloadPlace,
  removeCapability,
  setCapability,
} from "./capability-hooks.ts";
import { allOf, OWN_SHARES, type Basis } from "./passes.ts";
import { computerForAnHour, computerOf } from "./same-computer.ts";
import { actionRunNeeds } from "./action-needs.ts";
import { ANOTHER_SHARE, actionsOf, isExecOp, runExec, type ApprovedRun, type ExecRuntime } from "./exec.ts";
import { decodeOr } from "./decode.ts";
import type { HttpActionRuntime } from "./http-action.ts";
import { isStatsOp, runStats, type StatsRuntime } from "./stats.ts";
import { isEventOp, runEventOp, type EventRuntime } from "./event-ops.ts";
import { guestApproverProblem, noMember } from "./suggest.ts";
import {
  normalShare,
  sharedAlready,
  shareGrant,
  shareProblem,
  shareVerdict,
  writeShare,
  type Share,
  stricterTwin,
} from "./share.ts";
import { newAppRefusal, newAppVerdict, ownerSaidNo, type FirstDeploy, type RepoApp } from "./first-deploy.ts";
import {
  joinHeadline,
  joinLines,
  codeRequests,
  cutOffComputer,
  endCodes,
  newJoinCode,
  storeJoin,
  withMachine,
} from "./join.ts";
import { placeMachines } from "./connect.ts";
import { domainNeed, isNewDomain, ofDomain } from "./domain-needs.ts";
import { zoneCardOf, zoneClaimRefusal, zoneOfCard, zoneRequirements, type HostClaim } from "./zones.ts";

/** The `meta` key of the Pause state: a `PauseMode`. No row reads as `off`. */
export const PAUSE_MODE_KEY = "pause_mode";

/** The Pause state. A stored value that is not a `PauseMode` throws, so a bad row never reads as `off`. */
export function pauseModeOf(sql: SqlStorage): PauseMode {
  const stored = store.getMeta(sql, PAUSE_MODE_KEY);
  if (stored === null) return "off";
  const mode = PAUSE_MODES.find((each) => each === stored);
  if (mode === undefined) throw new Error(`meta ${PAUSE_MODE_KEY} holds "${stored}", which is no pause mode`);
  return mode;
}

/** The leaf that a verifier proved, and whether the request came through `/op/passkey/*` (K-1723). */
export interface Caller {
  readonly commandId?: string;
  readonly memberId: MemberId;
  /**
   * Whether the login of this request still names the Member. An op that waits for another service asks again before
   * it commits, because an owner can give the Member to another login meanwhile. Missing for kitshn's own calls.
   */
  readonly current?: () => boolean;
  /** kitshn itself sends the call of this request. It runs on exactly that request, and never on another share. */
  readonly onlyOn?: string;
  /**
   * The client id with which a machine, or an agent that it attests, signed in this request. A Pass of the request
   * names it (`storePass`). Missing for every other login and for kitshn's own calls.
   */
  readonly machineClient?: string;
  /** The login of the person that sent this call. Its request and its Sessions name it, so they end with it. */
  readonly login?: import("../requests/authority.ts").StartedBy;
  /** The digest of the Access assertion of a person, also when the client named no login. */
  readonly signIn?: string;
  /** Why this call opens nothing that goes on after it: nobody could close it with its login (`openerOf`). */
  readonly unnamed?: string;
  readonly passkey: boolean;
  /** When the passkey login was made. */
  readonly passkeyAt?: number;
  /** The passkey is one of the last minutes (`provedLately`). It opens shares, and nothing that needs the person here. */
  readonly lately?: true;
  /** The trusted device that gave that passkey. Missing: Cloudflare took it. */
  readonly device?: string;
  /** The page of this login verifies its person in place, where the call needs a passkey. */
  readonly verifies?: true;
  /** The passkey login was not checked, so that Pause and the turn off of identity work without that check. */
  readonly passkeyUnchecked?: true;
  /** A pull request run (section 2.4). Plugin ops apply their preview rules to it. */
  readonly preview: boolean;
  /** Verified pull request number from a GitHub Actions OIDC token, when present. */
  readonly oidcPr?: number | null;
  /** Verified pull request head branch (`head_ref`) from a GitHub Actions OIDC token, when present. */
  readonly oidcHeadRef?: string | null;
  /** Verified GitHub Actions event name from OIDC, when present. */
  readonly oidcEvent?: string | null;
  /** Verified numeric GitHub repository ID from OIDC, when present. */
  readonly oidcRepoId?: string | null;
  /** Verified GitHub Actions workflow run ID from OIDC, when present. */
  readonly oidcRunId?: string | null;
  /** Which attempt of that run this is: "1", and one more each time that somebody starts the run again. */
  readonly oidcRunAttempt?: string | null;
  /** The commit that GitHub started the run for, from OIDC, when present. */
  readonly oidcSha?: string | null;
  /** The refs of its repository that deploy (`DEPLOY_REFS`), for the page of a request. */
  readonly deploysFrom?: readonly string[];
  /** Why the ref of this run does not deploy (`refRefusal`). Such a run is a `preview` with no pull request. */
  readonly wrongRef?: string;
  /** What a new Ask of this request tells the approver. */
  readonly ask: AskHint;
  /** A bare plugin call (`PLUGIN_HEADER`): the plugin and its machine. null for every other caller. */
  readonly plugin: PluginCaller | null;
  /** An op button of an Active Site (`/_kitshn/op/<name>`): the call may reach only this card (`siteButtonRefusal`). */
  readonly siteButton?: SiteButtonScope;
  /** What several people approved for that button, and whether they stand by it now. null: kitshn cannot tell. */
  readonly buttonApproved?: () => Approved | null;
  readonly siteAction?: {
    readonly action: import("./site-actions.ts").SiteAction;
    readonly approval: string | null;
    /** Its person may do it alone by now, so nobody has to approve it. false: another press used the approval. */
    readonly notNeeded: (request: string) => boolean;
  };
  /** Which button of which Site it was, for the page of a request. */
  readonly pressed?: { readonly site: CardId; readonly button: string };
  /**
   * The delivery of an `op` handler that makes this call (K-2106): a Job that it starts and an event that it publishes
   * carry the delivery as `causationId` at `depth + 1`, so the loop guard stops a chain of handlers.
   */
  readonly cause?: store.JobCause & Partial<ExecutionCause>;
  /** Where a person sits: a browser, or the button of a Site. Else a program sent it. */
  readonly from?: "browser" | "button";
  /** A subscription makes this call as its subscriber (`subscriberCaller`). */
  readonly subscriber?: true;
  /** `PluginCaller.ownRepoId`. */
  readonly ownRepoId?: string;
  /** What this call gives beyond what its caller holds, so an owner decides. `dispatch` found it at the first try. */
  readonly over?: readonly Gift[];
  /** The view of kitshn through which the person at the page acts (`through-view.ts`). */
  readonly view?: MemberId;
  /** The page of kitshn that sent it, so that a share can ask whoever is in front of it (`page-yes.ts`). */
  readonly page?: CallPage;
}

/** What says that the call may do less than its Member, or that something else sends it. A new field has to decide it. */
const NARROWER = {
  commandId: false,
  memberId: false,
  current: false,
  onlyOn: true,
  machineClient: false,
  login: false,
  signIn: false,
  unnamed: false,
  passkey: false,
  passkeyAt: false,
  device: false,
  lately: false,
  verifies: false,
  passkeyUnchecked: false,
  preview: true,
  oidcPr: true,
  oidcHeadRef: true,
  oidcEvent: false,
  oidcRepoId: false,
  oidcRunId: false,
  oidcRunAttempt: false,
  oidcSha: false,
  deploysFrom: false,
  wrongRef: false,
  ask: false,
  plugin: true,
  siteButton: true,
  buttonApproved: true,
  siteAction: true,
  pressed: true,
  cause: true,
  subscriber: true,
  ownRepoId: true,
  from: false,
  over: false,
  // An approval gives the person a share. Each call through the view still looks at the shares of the view.
  view: false,
  page: false,
} as const satisfies Record<keyof Caller, boolean>;
/** Whether the Member itself calls, with all that its shares give. Only then can a share take the place of a request. */
const asItself = (caller: Caller): { readonly asItself?: true } =>
  (Object.keys(NARROWER) as (keyof Caller)[]).some((key) => NARROWER[key] && caller[key])
    ? {}
    : { asItself: true };

/**
 * The scope of an Active Site op button. The call runs as the visitor, under the visitor's own Wires, and every
 * requirement must target `cardId`, which `grantedBy` (the Member who configured the button) still holds outright.
 * So a page of the site can never make a visitor do more than its configurer could do itself.
 */
export interface SiteButtonScope {
  readonly cardId: CardId;
  readonly grantedBy: MemberId;
}

/** Why a site button call may not run under these requirements, or null. No requirement at all is refused too. */
export function siteButtonRefusal(
  graph: Graph,
  caller: Caller,
  requirements: readonly Requirement[] | null,
  now: number,
): OpFailure | null {
  const scope = caller.siteButton;
  if (scope === undefined) return null;
  const refuse = new OpFailure("refused", `A site button reaches only the card ${scope.cardId}.`);
  if (requirements === null || requirements.length === 0) return refuse;
  if (requirements.some((need) => need.targetKind !== "card" || need.targetId !== scope.cardId))
    return refuse;
  const approved = caller.buttonApproved?.();
  if (approved === null)
    return new OpFailure("offline", "kitshn cannot check this button now. Try again in a moment.");
  if (approved) {
    const own = (need: Requirement) => holdsNeed(graph, scope.grantedBy, need, approved.needs, now);
    // A visitor reads this, so it names nothing.
    return approved.stands && requirements.every(own)
      ? null
      : new OpFailure("refused", "This button does not work any more. Ask somebody who runs this app.");
  }
  // No passkey and no Ask for the configurer: no session of theirs proves one now (as `grantUses` for hooks).
  const grantor = evaluateRule(graph, { caller: scope.grantedBy, passkey: false, requirements }, now);
  return grantor.verdict === "run"
    ? null
    : new OpFailure("refused", "The Member who configured this site button no longer holds this call.");
}

/** The plugin of a bare plugin call, and the place whose service token sent it. `memberId` is that place's leaf. */
export interface PluginCaller {
  readonly name: string;
  readonly placeId: CardId;
}

/** Only addresses the existing Site actually serves can survive an update at the primary apex. */
export function retainedSiteHosts(graph: Graph, cardId: CardId) {
  const previous = graph.cards.get(cardId)?.capabilities.workload?.config;
  return previous?.driver === "site" && Schema.is(FilesData)(previous)
    ? siteHostnames(previous).map((host) => host.toLowerCase())
    : [];
}

/** The hostnames that the configs of a write name. */
const configsHostnames = (configs: Iterable<JsonObject>) => [
  ...new Set([...configs].flatMap(configHostnames)),
];

/** H6: the first of `hostnames` that a card other than `cardId` holds (`claimedHostnames`), or null. */
export function takenHost(
  claimed: ReadonlyMap<string, CardId>,
  cardId: CardId | null,
  hostnames: readonly string[],
): { readonly host: string; readonly holder: CardId } | null {
  for (const host of hostnames) {
    const holder = claimed.get(host);
    if (holder !== undefined && holder !== cardId) return { host, holder };
  }
  return null;
}

/** The refusal of a hostname that another card holds. It names that card only to a caller who may see it. */
export function hostTakenText(
  graph: Graph,
  { host, holder }: { readonly host: string; readonly holder: CardId },
  viewer: MemberId | undefined,
  now: number,
): string {
  const text = `Hostname ${host} is already in use.`;
  const card = graph.cards.get(holder);
  return card === undefined || viewer === undefined || !seesTarget(graph, viewer, cardTarget(holder), now)
    ? text
    : `${text} The card ${cardTitle(card)} (${holder}) holds it.`;
}

/** The card and the hostnames that a kernel write of capability configs claims, or null for any other op. */
function writtenClaim(
  call: AnyCall,
): { readonly cardId: CardId | null; readonly hostnames: string[] } | null {
  if (call.op === "card.create")
    return { cardId: null, hostnames: configsHostnames(Object.values(call.input.capabilities)) };
  if (call.op === "card.set_capability")
    return { cardId: call.input.cardId, hostnames: configsHostnames([call.input.config]) };
  return null;
}

/**
 * Why a bare plugin call may not run, or null when it may run without the one rule. It acts as its machine, so it
 * reaches only cards on that machine that hold its own `external:<plugin>` capability: `card.create` of a card with
 * exactly that capability in Private on that place, and `card.set_data`, `card.set_capability` (of that capability
 * only) or `card.delete` of such a card. The machine owns those cards, so no Wire is needed. A config may not name a
 * hostname that another card holds (`claimed`), so a plugin cannot take over or block the hostname of another card. A
 * new hostname in a zone also needs what the Member that joined the machine holds on the zone card
 * (`machineZoneRefusal`). Pause, the input schema and K-105 still apply. A missing card is `not-found`, as for any
 * caller.
 */
export function pluginCardRefusal(
  graph: Graph,
  plugin: PluginCaller,
  call: AnyCall,
  claimed: ReadonlyMap<string, CardId>,
  now: number,
): OpFailure | null {
  const { name, placeId } = plugin;
  const own = externalCapability(name);
  const refuse = (why: string) => new OpFailure("refused", `The plugin ${name} ${why}`);
  const nameProblem = pluginNameProblem(name, KERNEL_NAMESPACES);
  if (nameProblem !== null) return refuse(`has a name that ${nameProblem}.`);
  const hosts = (cardId: CardId | null, configs: Iterable<JsonObject>) => {
    const hostnames = configsHostnames(configs);
    const taken = takenHost(claimed, cardId, hostnames);
    if (taken !== null) return refuse(`cannot name ${taken.host}: another card holds it.`);
    const zone = machineZoneRefusal(graph, claimed, placeId, { cardId, hostnames }, call.op, now);
    return zone === null ? null : refuse(`cannot name a hostname here: ${zone}.`);
  };
  const ownCard = (cardId: CardId): Card | OpFailure => {
    const card = graph.cards.get(cardId);
    if (card === undefined) return new OpFailure("not-found", `No card ${cardId}.`);
    return card.placeId === placeId && hasCapability(card, own)
      ? card
      : refuse(`reaches only cards with its capability ${own} on ${placeId}.`);
  };
  switch (call.op) {
    case "card.create": {
      const keys = Object.keys(call.input.capabilities);
      if (keys.length !== 1 || keys[0] !== own)
        return refuse(`creates only cards with exactly its own capability ${own}.`);
      if (call.input.placeId !== placeId) return refuse(`creates cards only on its own machine ${placeId}.`);
      if (call.input.roomId !== PRIVATE_ROOM_ID) return refuse(`creates cards only in ${PRIVATE_ROOM_ID}.`);
      return hosts(null, Object.values(call.input.capabilities));
    }
    case "client.propose":
    case "client.status":
    case "client.disconnect":
    case "card.set_data":
    case "card.delete": {
      const card = ownCard(call.input.cardId);
      return card instanceof OpFailure ? card : null;
    }
    case "card.set_capability": {
      const card = ownCard(call.input.cardId);
      if (card instanceof OpFailure) return card;
      if (call.input.capability !== own) return refuse(`sets only its own capability ${own}.`);
      return hosts(card.id, [call.input.config]);
    }
    default:
      return refuse(`without a subject reaches only ${BARE_PLUGIN_OPS.join(", ")}.`);
  }
}

/**
 * Why a machine may not claim these hostnames for a card of its own (a bare plugin call or a daemon exposure), or null.
 * It may when its own place leaf holds a standing `use` Wire on the zone card (an owner can wire a machine whose joiner
 * left), or when the Member that joined it does under the passkey state it proved at `machine.join` (`joinedPasskey`).
 * So a machine that a non-owner joins into a Room claims no more of a zone than that Member proved at join time. A
 * machine with no recorded joiner joined before joins took a Room, through the owner-only route, so it keeps claiming
 * as before.
 */
export function machineZoneRefusal(
  graph: Graph,
  claimed: ReadonlyMap<string, CardId>,
  placeId: CardId,
  claim: HostClaim,
  op: string,
  now: number,
): string | null {
  const machine = placeMachines(graph).get(placeId);
  const joinedBy = machine?.joinedBy;
  if (joinedBy === undefined) return null;
  const leaf = findLeaf(graph, "place", placeId);
  const claimers = [
    ...(leaf === null ? [] : [{ memberId: leaf, passkey: false }]),
    { memberId: joinedBy as MemberId, passkey: machine?.joinedPasskey ?? false },
  ];
  return zoneClaimRefusal(graph, claimed, claimers, claim, op, now);
}

/** Why the caller asks. Only an Ask reads it; a call that runs ignores it. */
export interface AskHint {
  readonly intent: string | null;
  /** The labels of an attested plugin subject; null for any other caller. */
  readonly labels: Readonly<Record<string, string>> | null;
  /**
   * `NO_ASK_HEADER` of the core: a call that would make an Ask is refused instead, and it never uses an approval that waits for
   * the real call, so a background read (Tab completion) can neither page an approver nor spend an approval.
   */
  readonly noAsk: boolean;
  /** Somebody meant to ask, without a reason: a press on the page, or a read that a change needs (`NO_ASK_HEADER` 0). */
  readonly asks?: true;
  /** A read that says nothing of asking. It uses the approvals that are there, and asks nobody anew. */
  readonly onlyReads?: true;
  /** `REPEAT_HEADER` of the core: use the approvals that are there, and ask nobody anew. */
  readonly repeats?: boolean;
}

/** The refusal of a call with `NO_ASK_HEADER` that would make an Ask. */
export const NO_ASK_MESSAGE = "This needs an approval, and nobody was asked.";
/** The refusal of a call with `REPEAT_HEADER` whose approvals are gone. */
export const GONE_MESSAGE =
  "Another window used this approval, or something changed since. Nobody was asked again.";

export const NO_ASK_HINT: AskHint = { intent: null, labels: null, noAsk: false };
/** Somebody pressed for this, so it asks where it has to. */
export const ASKS: AskHint = { ...NO_ASK_HINT, asks: true };

/** The answer of any op: `OpResult`, with the output of a plugin op, which the kernel has no type for. */
export type AnyOpResult =
  Exclude<OpResult<OpName>, { readonly ok: true }> | { readonly ok: true; readonly data: unknown };

export interface OpOutcome {
  /** A new Ask reference needs the receipt cleanup alarm even if no command ran. */
  readonly storedAskReference?: true;
  /**
   * The only time that this call made due, or null: none. Then the alarm needs a new plan only if it comes later
   * (`planBy` of do.ts). Without this, it gets one.
   */
  readonly due?: number | null;
  readonly result:
    | AnyOpResult
    | {
        readonly ok: false;
        readonly askId: AskId;
        readonly identityRequest: true;
        /** Only a passkey of the caller is missing, so nobody else can answer. */
        readonly onlyCaller?: true;
        /** The last approval starts the call, so nobody has to send it again. */
        readonly startsItself?: true;
        /** The client offered input only because it always does, and the command will get none. */
        readonly withoutInput?: true;
        readonly requestRecovery?: "unavailable";
      };
  readonly events: readonly Broadcast[];
  /** `OpFailure.verify`, for `verifyFirst` alone. */
  readonly verify?: Verifying;
}

/** What plugin ops and live Ask handlers need. Without it, `runOp` knows the kernel ops only. */
export interface PluginRun {
  /** What a caller reads about an address whose domain they may not use, the same whether kitshn has it or not. */
  readonly unknownDomain?: (hostname: string, mayAdd?: boolean) => PluginError;
  readonly restartPages?: (id: string, authorize: () => void) => Promise<void>;
  /** Installed only by authenticated identity transport. */
  readonly identityRequest?: OperationRequest;
  /** Reads a request that goes through combined approvals. */
  readonly requestStatus?: (viewer: MemberId, id: string) => Promise<OpOutput<"ask.read"> | null>;
  readonly checkSiteFiles?: CheckSiteFiles;
  readonly requestId?: string | undefined;
  readonly command?: Command;
  /** K-1714: the key of `askBinding`, from a Worker secret (secrets.ts). */
  readonly askKey: Uint8Array<ArrayBuffer>;
  readonly registry: Registry;
  /** The built-in plugins that stay off, so a call of one of their ops says why instead of only "No op". */
  readonly off?: readonly PluginOff[];
  /** The last deploy of each card that runs now, so two of them never go live at once (`inTurn`). */
  readonly turns?: Map<string, Promise<unknown>>;
  /** Combined approvals for a call without a login. */
  readonly combined?: () => DeployRequests | null;
  /** The raw body of a `body: "bytes"` op, else null. */
  readonly body: ReadableStream<Uint8Array> | null;
  /** Pushes `job.updated` events while the op still runs. */
  readonly publish: (events: readonly Broadcast[]) => void;
  /** Live daemon online/os status for place matching in `deploy.ensure_card`. */
  readonly machineStatus?: (placeId: CardId) => PlaceRuntimeInfo;
  /** Called when a Job that an op recorded ended, so the Durable Object can keep the release state of an app. */
  readonly onJobDone?: (job: store.Job) => Promise<void>;
  /** Whether an approval can start the GitHub Actions run again that asked for it. */
  readonly restartsRun?: (run: NonNullable<AskSpec["repoRun"]>) => boolean;
  /** Called after an approval that owes such a restart. */
  readonly onRestart?: () => void;
  /** The admin host of this kitshn, for the absolute `/ask/<askId>` link of `ask.read`. */
  readonly host?: string | null;
  /** The daemons, stores and SSH CA of the exec ops (exec.ts). Without it, those ops are unknown. */
  readonly exec?: ExecRuntime;
  /** What an `http` Action needs (http-action.ts). It runs also without `exec`, on a kitshn with no machines. */
  readonly httpActions?: HttpActionRuntime;
  /** The daemons of the stats ops (stats.ts). Without it, those ops are unknown. */
  readonly stats?: StatsRuntime;
  /** The event engine of the event ops (event-ops.ts). Without it, those ops are unknown. */
  readonly events?: EventRuntime;
  /** Whether kitshn can make the service token and tunnel of a machine. Missing or false: `machine.join` fails. */
  readonly joinsMachines?: boolean;
  /** The DNS zones of this kitshn (`KITSHN_ZONE`, `KITSHN_ZONES`), whose zone cards stay. */
  readonly zones?: readonly string[];
  /** Check the same reserved names and managed zones as a deploy before writing an address. */
  readonly validateCardHostname?: (
    host: string,
    managed: boolean,
    retainedSite: boolean,
    edge?: boolean,
  ) => void;
  /** The rules of a capability, with what the plugin of an external capability declared (`PluginReport`). */
  readonly capabilityRules?: (key: CapabilityKey) => CapabilityRules;
  /** Only `refusalOf`: the change runs and is taken back. `approved`: somebody said yes to it, or would have to. */
  readonly trial?: { readonly approved: boolean };
  /** Only `whomAsked`: the call ends at its decision (`Looked`). */
  readonly looks?: true;
}

/** What of the installation can refuse a change of the map. A look and the change itself get the same. */
export type MapLimits = Pick<
  PluginRun,
  "askKey" | "registry" | "zones" | "validateCardHostname" | "checkSiteFiles" | "capabilityRules"
>;

/**
 * Why kitshn would refuse this change of the map now, or null. The change itself runs and is taken back. So nobody keeps
 * a second list of the reasons, and a new reason to refuse counts here from its first day. The gate is not part of it:
 * ask only for somebody who may make the change, because the answer can say something about its target.
 */
export async function refusalOf(
  storage: Storage,
  { memberId, passkey }: Pick<Caller, "memberId" | "passkey">,
  call: LocalCall,
  approved: boolean,
  now: number,
  limits: MapLimits,
): Promise<OpError | null> {
  const caller: Caller = { memberId, passkey, preview: false, plugin: null, ask: NO_ASK_HINT };
  try {
    await run(storage, caller, call.op, call.input, now, {
      ...limits,
      body: null,
      publish: () => {},
      trial: { approved },
    });
    return null;
  } catch (error) {
    const said = toOpError(error);
    return { ...said, message: shownRefusal(loadGraph(storage.sql), memberId, said.message, now) };
  }
}

/** The end of a look, thrown at the decision of its call. */
class Looked {
  constructor(readonly whom: Whom) {}
}
/**
 * Whom this call would ask now, in the words of its request. The call itself runs as far as its decision, so no second
 * rule has to agree with it. `storage` refuses to write (`readsOnly`), and neither a receipt, an alarm nor an event
 * stands behind a look.
 */
export async function whomAsked(
  storage: Storage,
  caller: Caller,
  call: ReviewedCall,
  now: number,
  plugins: MapLimits & Pick<PluginRun, "combined" | "identityRequest">,
): Promise<Whom> {
  try {
    await run(storage, caller, call.op, call.input, now, {
      ...plugins,
      body: null,
      publish: () => {},
      looks: true,
    });
  } catch (error) {
    if (error instanceof Looked) return error.whom;
    if (error instanceof MoreThanHeld && !caller.over)
      return whomAsked(storage, { ...caller, over: error.gifts }, call, now, plugins);
    // The passkey comes first. The look goes on as if it were given, for whoever is asked after that.
    if (error instanceof OpFailure && error.code === "passkey" && !caller.passkey) {
      const label = `${methodLabel(methods.access)} · ${ageLabel(ACCESS_WINDOW_MS)}`;
      const then = await whomAsked(storage, { ...caller, passkey: true }, call, now, plugins);
      // The request that comes then can want one too, also an older one. This one is enough for it.
      const others = then.rows.filter((row) => !row.passkey);
      return { ...then, rows: [{ kind: "verification", label }, ...others] };
    }
    const said = toOpError(error);
    throw new CallRefused({
      ...said,
      message: shownRefusal(loadGraph(storage.sql), caller.memberId, said.message, now),
    });
  }
  throw new Error("A look went on after its decision");
}

/** Internal signal thrown by kernel plugins that emit a rich Ask (e.g. `deploy.ensure_card`) through `gate`. */
export class AskPendingSignal {
  constructor(readonly outcome: OpOutcome) {}
}

type Storage = Pick<DurableObjectStorage, "sql" | "transactionSync">;
type DecodedCall = { [K in OpName]: { readonly op: K; readonly input: OpInput<K> } }[OpName];
type AnyCall =
  Exclude<DecodedCall, { readonly op: "wire.share" }> | { readonly op: "wire.share"; readonly input: Share };

/** An expected refusal. Thrown inside the op transaction, it also rolls the transaction back. */
export class OpFailure extends Error {
  readonly code: OpError["code"];
  /**
   * `verify`: what a passkey would open, or that only a person on the spot may do it. Whoever asks for a passkey says
   * it, because `verifyFirst` makes the link from it.
   */
  constructor(code: OpError["code"], message: string, verify: Verifying | undefined, needs?: NextStep);
  constructor(code: Exclude<OpError["code"], "passkey">, message: string);
  constructor(
    code: OpError["code"],
    message: string,
    readonly verify?: Verifying,
    /** `OpError.needs` */
    readonly needs?: NextStep,
  ) {
    super(message);
    this.code = code;
  }
}
/** A read that would ask somebody. The same call asks once it says why. */
export class ReadAsksNobody extends OpFailure {
  readonly canAsk = true;
  constructor() {
    super("approval", refusalMessage({ reason: "read-asks-nobody" }));
  }
}
/** Nothing ran. The page shows the question, and sends the call again after a yes. */
class AsksAtPage extends OpFailure {
  constructor(readonly question: PageQuestion) {
    super("confirm", refusalSentence({ reason: "asks-at-page" }));
  }
}
/** Somebody gives more than they hold. `dispatch` then asks an owner, where the call can ask. */
export class MoreThanHeld extends OpFailure {
  constructor(readonly gifts: readonly Gift[]) {
    super("refused", refusalSentence({ reason: "gives-more-than-held" }));
  }
}
/** Without a `text`, the page behind the link says which rights the call needs. */
type Verifying =
  | SeveralCall
  | readonly Requirement[]
  | { readonly text: string; readonly requirements: readonly Requirement[] }
  | "in person";

const addressReader = (graph: Graph, { memberId }: Caller, now: number) => {
  const all = readsAddresses(graph, memberId, now);
  return (id: MemberId) => all || id === memberId;
};

/** Lockdown is a pause too: it also closes public cards. */
const isPaused = (sql: SqlStorage) => pauseModeOf(sql) !== "off";

/** How to resume, in every refusal of a Pause. */
const RESUME_HINT =
  "Resume with the Pause button in the top bar of the map, or call pause.set { paused: false }.";
export const PAUSED_MESSAGE = `kitshn is paused. ${RESUME_HINT}`;
export const PAUSED_ASK_MESSAGE = `kitshn is paused, so it takes no new Asks. ${RESUME_HINT}`;

/** An approval from before a Pause would end it later. */
const NOBODY_ASKS_TO_RESUME =
  "Refused: nobody can ask to resume kitshn. Only somebody who may do it without an approval can.";

/**
 * K-1504: a pause lowers access only. Ops that raise access, and new Asks, wait for Resume. Reads and ops that only
 * take access away still run, so an operator can close a card that leaks during the pause.
 */
const allowedWhilePaused = (call: AnyCall) =>
  kernelOps[call.op].read !== undefined ||
  call.op === "client.disconnect" ||
  call.op === "client.revoke" ||
  call.op === "pause.set" ||
  call.op === "wire.delete" ||
  call.op === "member.delete" ||
  call.op === "ask.cancel" ||
  // The code of a cut off waits for Resume (join.ts).
  (call.op === "machine.join" && call.input.cutOff === true) ||
  (call.op === "card.move" && call.input.toRoomId === PRIVATE_ROOM_ID);

export function toOpError(error: unknown): OpError {
  if (error instanceof UnconfirmedCall)
    return { code: error.code, message: error.message, unconfirmed: true };
  if (error instanceof AsksAtPage)
    return { code: error.code, message: error.message, question: error.question };
  if (error instanceof OpFailure || error instanceof PluginError || error instanceof CommandError)
    return {
      code: error.code,
      message: error.message,
      ...("needs" in error && error.needs ? { needs: error.needs } : {}),
      ...("canAsk" in error ? { canAsk: true as const } : {}),
    };
  if (error instanceof OrganizeError || error instanceof CapabilityError)
    return { code: "invalid", message: error.message };
  if (error instanceof MissingError) return { code: "not-found", message: error.message };
  if (error instanceof GraphError) return { code: "invalid", message: error.message };
  if (error instanceof Refused) return toOpError(refused(error.refusal));
  if (dailyLimit(error)) throw error;
  console.error("kernel op failed", error);
  return { code: "internal", message: "This failed inside kitshn." };
}

/** Treat malformed markers as passive too. Never let them fall through to an ordinary call. */
export const requestsPassive = (input: unknown, name?: string) =>
  name === "state.readiness" || (isRecord(input) && Object.hasOwn(input, "_passive"));

type PassiveRun = Pick<PluginRun, "registry" | "body"> & { readonly passive: true };

/** Runs one op for one caller. Daily limits escape to the Worker. Other failures return an op error. */
export async function runOp(
  storage: Storage,
  caller: Caller,
  name: string,
  rawInput: unknown,
  now: number,
  plugins: PluginRun | PassiveRun,
): Promise<OpOutcome> {
  const outcome = await actAs(caller, async () => {
    const said = await runUnshown(storage, caller, name, rawInput, now, plugins);
    const through = actingView();
    return through?.lacks
      ? withView(said, viewName(loadGraph(storage.sql), through.view, through.memberId))
      : said;
  });
  const { result } = outcome;
  if (result.ok || !("error" in result) || !result.error.message.includes("@")) return outcome;
  const message = shownRefusal(loadGraph(storage.sql), caller.memberId, result.error.message, now);
  return { ...outcome, result: { ...result, error: { ...result.error, message } } };
}

/** A handler that refuses speaks of the person, who may do it. So this adds that the view may not. */
function withView(outcome: OpOutcome, view: string): OpOutcome {
  const { result } = outcome;
  if (result.ok || !("error" in result) || result.error.message.includes(`"${view}"`)) return outcome;
  const message = `${result.error.message} ${refusalSentence({ reason: "view-lacks-part", view })}`;
  return { ...outcome, result: { ...result, error: { ...result.error, message } } };
}

/** A read asks only if its caller meant to. This is the one place that decides it, for every way to kitshn. */
function asksOnPurpose(caller: Caller, name: string, registry: Registry): Caller {
  const { ask } = caller;
  const op = isOpName(name)
    ? kernelOps[name]
    : isExecOpName(name)
      ? execOps[name]
      : isStatsOp(name)
        ? statsOps[name]
        : isEventOp(name)
          ? eventOps[name]
          : registry.ops.get(name)?.op;
  if (ask.asks || ask.noAsk || ask.repeats || ask.intent !== null || !op || !onlyReads(op)) return caller;
  return { ...caller, ask: { ...ask, onlyReads: true } };
}

/** `runOp` before its refusal reads as its caller may read it (`shownRefusal`). */
async function runUnshown(
  storage: Storage,
  caller: Caller,
  name: string,
  rawInput: unknown,
  now: number,
  plugins: PluginRun | PassiveRun,
): Promise<OpOutcome> {
  try {
    if ("identityRequest" in plugins && plugins.identityRequest && requestsPassive(rawInput, name))
      throw new OpFailure("refused", "Identity requests do not support passive discovery.");
    // Before receipts, gates, Jobs and even dynamic machine resolution. A readOnlyHint alone promises none of this.
    if ("passive" in plugins || requestsPassive(rawInput, name)) {
      if (!isRecord(rawInput) || rawInput["_passive"] !== true) throw invalid("_passive must be true.");
      if (caller.plugin || caller.siteButton || !plugins.registry.ops.get(name)?.op.passive)
        throw new OpFailure("refused", "This call does not support passive discovery.");
      const call = plugins.registry.prepare(name, rawInput);
      checkUngated(loadGraph(storage.sql), caller, name, call.requirements, now, "only looks");
      const { memberId, preview, passkey } = caller;
      const output = await plugins.registry.run(call, {
        caller: {
          memberId,
          preview,
          passkey,
          noAsk: true,
          oidcRepoId: caller.oidcRepoId ?? null,
          oidcRunId: caller.oidcRunId ?? null,
        },
        now,
        body: plugins.body,
      });
      return pluginResult(call, output);
    }
    const identity = plugins.identityRequest;
    if (identity) {
      if (
        identity.sessions.sql !== storage.sql ||
        !identity.stillValid() ||
        (identity.parentId !== undefined && !identity.parentId) ||
        caller.plugin ||
        caller.siteButton ||
        caller.cause ||
        caller.preview
      )
        throw new OpFailure("refused", "This operation or caller does not support identity requests.");
    }
    caller = asksOnPurpose(caller, name, plugins.registry);
    const look = await lookFirst(storage, caller, name, rawInput, now, plugins);
    if (look && !look.result.ok) return look;
    if (look) {
      // Its approvals are used up. They let this call run now, as any later one within the hour.
      const { parentId: _used, ...login } = identity ?? {};
      const next = { ...plugins, ...(identity && { identityRequest: login as OperationRequest }) };
      const outcome = await runOp(storage, caller, name, rawInput, now, next);
      return { ...outcome, events: [...look.events, ...outcome.events] };
    }
    const command = await prepareCommand(
      storage.sql,
      caller,
      name,
      rawInput,
      now,
      plugins,
      plugins.requestId,
    );
    const deploys = plugins.registry.ops.get(name)?.op.starts && isRecord(rawInput) && rawInput["cardId"];
    const start = { card_id: deploys as CardId, op: name, caller: caller.memberId };
    const replay = command?.replay(
      typeof deploys === "string" ? findStart(storage.sql, start, now)?.job : undefined,
    );
    if (replay) return replay;
    // `verifyFirst` checks a verification of the caller itself.
    if (identity?.parentId !== undefined && !operationReference(storage.sql, identity.parentId)?.window)
      command?.goesOnWith(identity.parentId);
    const run = (as: Caller) =>
      dispatch(
        storage,
        command ? { ...as, commandId: command.id } : as,
        name,
        rawInput,
        now,
        command ? { ...plugins, command } : plugins,
      );
    // The call that a verification was for uses it itself, also when it comes with its own ID alone.
    if (identity && !identity.page)
      caller = {
        ...caller,
        ...(identity.login && { verifies: true as const }),
        ...(identity.parentId || command?.asked
          ? { passkey: false }
          : // The request that kitshn sends again says itself what its caller proved.
            caller.onlyOn && caller.passkey
            ? {}
            : byPasskey(identity, name)),
      };
    let outcome = await run(caller);
    const { result } = outcome;
    if (
      identity?.login &&
      !identity.page &&
      !result.ok &&
      "error" in result &&
      result.error.code === "passkey"
    ) {
      command?.finish(outcome);
      outcome = await verifyFirst(storage, caller, name, rawInput, plugins, identity, command, outcome, run);
    }
    return command ? command.finish(outcome) : outcome;
  } catch (error) {
    return { result: { ok: false, error: toOpError(error) }, events: [] };
  }
}

/**
 * Whether this caller can ask for a look. A run of a repository asks for each read by itself, so that no other run
 * reads on its approvals.
 */
const mayLook = (graph: Graph, id: MemberId) => {
  const leaf = graph.members.get(id);
  return id !== EVERYONE_MEMBER_ID && leaf?.kind === "leaf" && leaf.verifier !== "repo";
};

/** Whether somebody has to approve before this caller gets what `need` asks for. */
function onlyApproved(
  graph: Graph,
  caller: Caller,
  need: Requirement,
  now: number,
  combined: DeployRequests,
) {
  const rule = evaluateRule(graph, { caller: caller.memberId, passkey: true, requirements: [need] }, now);
  return (
    (rule.verdict === "ask" || (rule.verdict === "refuse" && rule.reason === "missing")) &&
    combined.covers(caller.memberId, [need])
  );
}
/**
 * The highest level above `view` at which this caller sees the data of a Site only with an approval. `name`: what they
 * read. Where its answer is the same at each level, any other read of the same look can have one.
 */
const dataLevel = (
  graph: Graph,
  caller: Caller,
  card: Card,
  name: LookOp,
  now: number,
  combined: DeployRequests,
) =>
  (["control", "use"] as const).find((level) =>
    (showsByLevel(name) ? [name] : lookOps(card, true).filter(showsByLevel)).some((op) =>
      onlyApproved(graph, caller, lookNeed(card.id, op, level), now, combined),
    ),
  );

/** What this caller reads only with an approval, and no open look covers. Anything else keeps its own way. */
function lookNeeds(
  graph: Graph,
  caller: Caller,
  card: Card,
  data: { readonly level?: Level | undefined } | null,
  now: number,
  combined: DeployRequests,
): readonly LookOp[] {
  const open = combined.looks(caller, card.id).flatMap(({ ops }) => ops);
  const more = data?.level !== undefined && data.level !== "view";
  return lookOps(card, data !== null).filter((op) => {
    if (open.includes(op)) return false;
    const need = lookNeed(card.id, op, data?.level);
    if (onlyApproved(graph, caller, need, now, combined)) return true;
    // An ordinary share reads a part of the data, and the look shows the rest.
    const asker = { caller: caller.memberId, passkey: true, requirements: [need] };
    return more && evaluateRule(graph, asker, now).verdict === "run";
  });
}

/** Why this look cannot work. It asks nobody then. */
function checkLook(
  graph: Graph,
  caller: Caller,
  { cardId, ops, level }: OpInput<"card.look">,
  now: number,
  plugins: PluginRun,
) {
  const card = getCard(graph, cardId);
  const data = ops.some(looksIntoData);
  if (data && !ops.every(looksIntoData))
    throw invalid("The data of a Site has a look of its own. Ask for it by itself.");
  if (!data && level !== undefined) throw invalid("Only a look into the data of a Site has a level.");
  const none = ops.find((op) => !lookOps(card, data).includes(op));
  if (none) throw invalid(`${cardTitle(card)} has nothing for ${none} to read.`);
  const combined = plugins.combined?.();
  if (!combined || !mayLook(graph, caller.memberId))
    throw new OpFailure("refused", "This caller cannot ask for a look inside. Ask for each read by itself.");
  // An open look never lengthens itself.
  const needs = lookNeeds(graph, caller, card, data ? { level } : null, now, combined);
  const reads = ops.filter((op) => !needs.includes(op));
  if (reads.length > 0)
    throw invalid(`You read this without a look inside: ${reads.join(", ")}. Leave it out.`);
}

/**
 * Whoever may read the logs, Jobs or status of a Card only with an approval asks once for all of it, for an hour
 * (`card.look`). null: this call needs no look, or nobody could approve one.
 */
async function lookFirst(
  storage: Storage,
  caller: Caller,
  name: string,
  rawInput: unknown,
  now: number,
  plugins: PluginRun,
): Promise<OpOutcome | null> {
  const cardId = isRecord(rawInput) ? rawInput["cardId"] : null;
  if (!isLook(name) || typeof cardId !== "string") return null;
  if (caller.plugin || caller.siteButton || caller.siteAction || caller.preview || caller.cause) return null;
  const combined = plugins.combined?.();
  if (!combined) return null;
  // One that is not there answers like one that the caller does not see, and the rule would name it.
  const before = loadGraph(storage.sql);
  if (!before.cards.has(cardId)) return null;
  const needOf = (op: LookOp) => ({ ...cardTarget(cardId as CardId), level: lookLevel(op), op });
  // Nobody is asked for what the view may not read.
  checkCaller(before, caller, { requirements: [needOf(name)] }, now);
  const reads = (graph: Graph, passkey = true) => {
    const requirements = [needOf(name)];
    return evaluateRule(graph, { caller: caller.memberId, passkey, requirements }, now).verdict;
  };
  // Most reads need nobody, and the rest of this costs rows.
  if (reads(before) === "run") return null;
  // Until this ran, a share that needs a verification counts as not there.
  await combined.prepare(name);
  const graph = loadGraph(storage.sql);
  const card = graph.cards.get(cardId);
  if (!card || !mayLook(graph, caller.memberId)) return null;
  // Only a login can verify in a request, so without one this read keeps the request of its own.
  if (!plugins.identityRequest && reads(graph) === "ask" && reads(graph, false) !== "ask") return null;
  // Whoever started a Job follows it without any share.
  const { jobId } = rawInput as { readonly jobId?: unknown };
  if (typeof jobId === "string" && store.getJob(storage.sql, jobId)?.caller === caller.memberId) return null;
  const data = looksIntoData(name);
  const level = data ? dataLevel(graph, caller, card, name, now, combined) : undefined;
  // A look has one level. A read that an approval opens further asks by itself, or it would stay at this one for an hour.
  const further = (op: LookOp) => {
    const own = data && showsByLevel(op) ? dataLevel(graph, caller, card, op, now, combined) : undefined;
    const at = level ?? "view";
    return own !== undefined && higherLevel(at, own) !== at;
  };
  const all = lookNeeds(graph, caller, card, data ? { level } : null, now, combined).filter(
    (op) => !further(op),
  );
  if (!all.includes(name)) return null;
  // One person who can approve this read is enough: what would ask somebody else too gets a request of its own.
  const asked = (...ops: readonly LookOp[]) =>
    canonicalJson(
      combined
        .answerers(
          caller.memberId,
          ops.map((op) => lookNeed(card.id, op, level)),
        )
        .toSorted(),
    );
  const own = reads(graph) === "ask" ? asked(name) : null;
  const through = caller.view;
  const forView = (op: LookOp) =>
    op === name ||
    through === undefined ||
    evaluateRule(graph, { caller: through, passkey: caller.passkey, requirements: [needOf(op)] }, now)
      .verdict === "run";
  const ops = (own === null ? all : all.filter((op) => op === name || asked(name, op) === own)).filter(
    forView,
  );
  // Nobody is asked for a read that its own input stops.
  if (isExecOpName(name)) decodeOr(() => decodeExecOpInput(name, rawInput));
  else if (isStatsOp(name)) decodeOr(() => decodeStatsOpInput(name, rawInput));
  else if (isEventOp(name)) decodeOr(() => decodeEventOpInput(name, rawInput));
  else plugins.registry.prepare(name, rawInput);
  // The request ID belongs to the call that somebody sent.
  const { requestId: _id, ...rest } = plugins;
  return runOp(storage, caller, "card.look", { cardId, ops, ...(level ? { level } : {}) }, now, {
    ...rest,
    body: null,
  });
}

const recordLook = (
  sql: SqlStorage,
  by: MemberId,
  summary: ChangeSummary,
  now: number,
  stays = "Nothing takes back what somebody read.",
) => recordChange(sql, new Writer(sql), by, summary, now, null, stays);
/** Who paused kitshn, locked it down or resumed it, and who approved that. Nothing here may stop a Pause. */
function recordPause(sql: SqlStorage, by: MemberId, before: PauseMode, request: string | null, now: number) {
  const mode = pauseModeOf(sql);
  if (mode === before) return;
  try {
    const approvers = request ? whoApproved(sql, request) : [];
    const summary: ChangeSummary = `pause.set ${[mode, ...approvers].join(" ")}`;
    recordChange(sql, new Writer(sql), by, summary, now, null, "Pause and Resume are no change of the map.");
  } catch (error) {
    console.error("v3 Pause not written to History", error);
  }
}
const looked = (data: object, changeId: ChangeId): OpOutcome => ({
  result: { ok: true, data: { ...data, changeId } },
  events: [{ event: { type: "graph.changed", changeId: null }, to: "all" }],
});
const lookOf = (sql: SqlStorage, { cardId, request }: OpInput<"card.look_end">, now: number) =>
  openLooks(sql, now).find((look) => look.id === request && look.cardId === cardId);
/** What this End is about, an Action or a hook or webhook of a Site, if it runs on the approvals of that request. */
const standingOf = (sql: SqlStorage, { cardId, request, action = "" }: OpInput<"card.look_end">) => {
  const card = store.getCard(sql, cardId);
  if (card === null) return undefined;
  const found = siteEntries(activeConfigOf(card)).get(action)?.config ?? actionsOf(card)[action];
  return found?.approval === request ? found : undefined;
};
function endLook(sql: SqlStorage, by: MemberId, input: OpInput<"card.look_end">, now: number) {
  const { cardId, request, action } = input;
  if (action !== undefined) {
    if (!standingOf(sql, input) || !endStanding(sql, request, action, { at: now, why: "end", by }))
      throw new OpFailure("not-found", "This does not run by itself on these approvals any more.");
    const stays = "It runs by itself again only on purpose, with Ask again on its card.";
    return looked({}, recordLook(sql, by, `card.look_end ${cardId} ${action}`, now, stays));
  }
  if (!lookOf(sql, input, now)) throw new OpFailure("not-found", "This look inside is over already.");
  lookEnds(sql, input.request, now);
  return looked({}, recordLook(sql, by, `card.look_end ${input.cardId}`, now));
}

/** Whether a call decides for somebody. It takes a verification of its own, never one that was given for something else. */
const decides = (name: string) => name.startsWith("client.");

/** What the last verification of this login opens, as if it had signed in with a passkey then. */
function byPasskey({ sessions, login }: OperationRequest, name: string) {
  const proof = login && !decides(name) ? provedLately(sessions, login.sessionRef) : null;
  if (!proof) return { passkey: false };
  const graph = loadGraph(sessions.sql);
  const { member } = sessions.current(login!.sessionRef);
  // A share can take the passkey of Cloudflare and no other proof.
  const refuses = ([id, wire]: [string, { readonly who: MemberId }]) =>
    leavesOf(graph, wire.who).has(member as MemberId) &&
    combinedRequirements(graph, id)?.some(
      (row) => row.kind === "verification" && !row.methods.includes(methods[proof.method]),
    );
  if ([...reviewGraph(graph).wires].some(refuses)) return { passkey: false };
  return latelyBy(proof);
}
const latelyBy = ({ at, device }: NonNullable<ReturnType<typeof provedLately>>) => ({
  passkey: true,
  passkeyAt: at,
  lately: true as const,
  ...(device !== null && { device }),
});

/**
 * A call of a person that needs a passkey, from a program that has none. The person verifies on a device of theirs, and
 * the same call then runs as if it had come with a passkey login.
 */
async function verifyFirst(
  storage: Storage,
  caller: Caller,
  name: string,
  rawInput: unknown,
  plugins: PluginRun,
  login: OperationRequest,
  command: Command | undefined,
  failed: OpOutcome,
  run: (as: Caller) => Promise<OpOutcome>,
): Promise<OpOutcome> {
  const inMap = `${name} needs you in person, with your passkey. Do it in the map.`;
  const refusal = { result: { ok: false, error: { code: "refused", message: inMap } }, events: [] } as const;
  const { op } = plugins.registry.ops.get(name) ?? {};
  const needs = failed.verify;
  if (!needs || needs === "in person" || decides(name)) return refusal;
  const describe = async (requirements: readonly Requirement[], said?: string): Promise<SeveralCall> => {
    const graph = loadGraph(storage.sql);
    const text =
      said ??
      (op?.ask
        ? pluginAskText(graph, { name, op, requirements }, rawInput).text
        : [...new Set(requirements.map((need) => rightWords(graph, need)))].join(", "));
    const hash = await askBinding(plugins.askKey, text, rawInput);
    return { op: name, text, hash, requirements, after: UNSTATED };
  };
  const call =
    "op" in needs
      ? needs
      : await ("text" in needs ? describe(needs.requirements, needs.text) : describe(needs));
  const now = Date.now();
  const proved = { caller: caller.memberId, passkey: true };
  // Somebody else would have to approve it after that, and the map asks both at once.
  if (
    askableVerdict(
      loadGraph(storage.sql),
      proved,
      call.requirements,
      call.askable ?? [],
      now,
      requestedGrant(call),
    ).verdict !== "run"
  )
    return refusal;
  // A Pause takes no new requests, also not one to verify.
  if (isPaused(storage.sql)) return refusal;
  const gated = gateSeveral(login, { ...caller, ...asItself(caller) }, { ...call, window: true }, command);
  if (gated?.kind === "ask") return gated.outcome;
  const proof = login.login && provedLately(login.sessions, login.login.sessionRef);
  // Only what this person just proved counts as their passkey.
  if (!gated?.id || !proof) return refusal;
  storage.transactionSync(() => gated.use(now));
  command?.startAnew();
  return run({ ...caller, ...latelyBy(proof) });
}

async function dispatch(
  storage: Storage,
  caller: Caller,
  name: string,
  rawInput: unknown,
  now: number,
  plugins: PluginRun,
): Promise<OpOutcome> {
  try {
    if (caller.plugin !== null && !(BARE_PLUGIN_OPS as readonly string[]).includes(name))
      throw new OpFailure(
        "refused",
        `A plugin call without a subject reaches only ${BARE_PLUGIN_OPS.join(", ")}.`,
      );
    // Before anybody is asked. `openerOf` refuses the same at the moment that something opens.
    if (lastsAnHour(name) || plugins.registry.ops.get(name)?.op.opens) openerOf(caller);
    checkPreviews(storage.sql, caller, name, rawInput, now);
    if (isExecOp(name)) return await runExec(storage, caller, name, rawInput, now, plugins);
    if (isStatsOp(name)) return await runStats(storage, caller, name, rawInput, now, plugins);
    if (isEventOp(name)) return await runEventOp(storage, caller, name, rawInput, now, plugins);
    const off = isOpName(name) ? undefined : plugins.off?.find((slot) => name.startsWith(`${slot.kind}.`));
    if (off !== undefined && !plugins.registry.ops.has(name))
      throw new OpFailure("not-found", `No op ${name}: the ${off.kind} plugin is off. ${off.off}`);
    if (!isOpName(name) && plugins.registry.ops.has(name))
      return await runPlugin(storage, caller, name, rawInput, now, plugins);
    return await run(storage, caller, name, rawInput, now, plugins);
  } catch (error) {
    if (error instanceof AskPendingSignal) return error.outcome;
    // Everything of the first try is taken back. An owner can say yes to it.
    if (
      error instanceof MoreThanHeld &&
      !caller.over &&
      !notInPerson(caller) &&
      caller.memberId !== EVERYONE_MEMBER_ID
    )
      return dispatch(storage, { ...caller, over: error.gifts }, name, rawInput, now, plugins);
    const domain = plugins.unknownDomain && withoutDomain(error);
    if (domain) {
      const graph = loadGraph(storage.sql);
      const host = firstWithoutDomain(storage.sql, graph, caller, name, rawInput, now) ?? domain.host;
      if (host !== undefined) {
        // Whoever may add domains may read that kitshn does not have this one.
        const adds =
          zoneCardOf(graph, host) === null &&
          evaluateRule(
            graph,
            { caller: caller.memberId, passkey: caller.passkey, requirements: [domainNeed] },
            now,
          ).verdict === "run";
        const said = toOpError(plugins.unknownDomain!(host, adds));
        const message = said.message + domain.hint;
        return { result: { ok: false, error: { ...said, message } }, events: [] };
      }
    }
    const verify = error instanceof OpFailure || error instanceof PluginError ? error.verify : undefined;
    return { result: { ok: false, error: toOpError(error) }, events: [], ...(verify ? { verify } : {}) };
  }
}

function decode(name: string, rawInput: unknown): DecodedCall {
  if (!isOpName(name)) throw new OpFailure("not-found", `No op ${name}.`);
  // Its caller may not see everybody in it, so a whole list would take the others out.
  if (name === "member.set" && isRecord(rawInput) && ("memberIds" in rawInput || "leafIds" in rawInput))
    throw invalid(
      "member.set takes no memberIds or leafIds any more. Send add with who comes in and remove with who goes out. Whoever you leave out stays.",
    );
  try {
    // The cast pairs `op` with the input type of the same name, which TypeScript cannot follow.
    return { op: name, input: decodeOpInput(name, rawInput) } as DecodedCall;
  } catch (error) {
    throw new OpFailure("invalid", error instanceof Error ? error.message : String(error));
  }
}

/**
 * The Member of the machine itself, for a caller whose map shows its card. One that it does not show answers as one that
 * does not exist.
 */
export function machineMember(
  sql: SqlStorage,
  graph: Graph,
  caller: MemberId,
  cardId: CardId,
  now: number,
): MemberId {
  const card = graph.cards.get(cardId);
  // Also one that they see only through a share with several approvals.
  const shown = policyMap(identitySnapshot(sql), caller, now).visible.cards;
  if (card === undefined || !shown.some(({ id }) => id === cardId))
    throw new OpFailure("not-found", `No card ${cardId}.`);
  const member = machineLeaf(graph, card);
  if (member === null) throw invalid(`${cardTitle(card)} is no machine.`);
  return member;
}

/** Whether the caller sees this share, or could take it away. */
function mayKnow(
  sql: SqlStorage,
  graph: Graph,
  { memberId, passkey }: Caller,
  wireId: WireId,
  op: "wire.set" | "wire.delete",
  now: number,
): boolean {
  const requirements = [
    {
      ...asTarget(getWire(reviewGraph(graph), wireId)),
      level: "control",
      op,
    } as const,
  ];
  if (holdsTopRoom(graph, memberId, READ_MAP, now)) return true;
  const rule = evaluateRule(graph, { caller: memberId, passkey, requirements }, now);
  // With their passkey they see it, so the call asks for that.
  if (rule.verdict !== "refuse" || (rule.reason === "missing" && rule.passkeyHelps)) return true;
  // Their own share covers it, and needs several approvals.
  if (limitedShare(sql, graph, memberId, requirements, now, op) !== null) return true;
  return visibleGraph(graph, memberId, now).wires.some((wire) => wire.id === wireId);
}

const isKernelCall = (call: AnyCall): call is KernelCall & AnyCall => isGraphGated(call.op);

/** What approvals made of exactly this share already. The same call again reads that, and makes no second one. */
function madeBefore(
  sql: SqlStorage,
  ordinary: Graph,
  caller: Caller,
  call: AnyCall,
  hash: string,
  plugins: PluginRun,
) {
  if (
    call.op !== "wire.share" &&
    call.op !== "wire.set" &&
    call.op !== "wire.delete" &&
    call.op !== "verification.set"
  )
    return null;
  const requests = notInPerson(caller) ? null : plugins.combined?.();
  if (!requests) return null;
  const graph = reviewGraph(ordinary);
  if (call.op === "verification.set") {
    const trust = trustSettings(sql);
    return sameTrust(trust, trustAfter(trust, call.input))
      ? requests.made(caller, { op: call.op, hash, requirements: requirementsOf(ordinary, call) })
      : null;
  }
  // An Undo can bring a share back that this call took away. Then it asks again.
  if (call.op === "wire.delete")
    return graph.wires.has(call.input.wireId)
      ? null
      : requests.made(caller, { op: call.op, hash, requirements: [] });
  // Somebody can have changed it since, and then this answer would be wrong. A Wire that is not here says so later.
  if (call.op === "wire.share" && sharedAlready(graph, call.input) === null) return null;
  if (call.op === "wire.set" && call.input.wireId !== null && !graph.wires.has(call.input.wireId))
    return null;
  const made = requests.made(caller, { op: call.op, hash, requirements: requirementsOf(ordinary, call) });
  if (call.op !== "wire.set" || made === null) return made;
  const { wireId: _, asks: __, needsPasskey: ___, requirements: ____, ...asked } = call.input;
  const wire = graph.wires.get((made as { wireId: WireId }).wireId);
  // `asks` and `needsPasskey` of the map say only a part of the conditions.
  return wire &&
    canonicalJson(combinedRequirements(graph, wire.id) ?? normalizeWireRequirements(wire)) ===
      canonicalJson(normalizeWireRequirements(call.input)) &&
    Object.entries(asked).every(
      ([key, value]) => canonicalJson(wire[key as "level"]) === canonicalJson(value as never),
    )
    ? made
    : null;
}

/**
 * The call for its trial. Whoever may not read addresses would learn from it that somebody has one, so a free address
 * stands in its place, and every other fault still shows. The approver reads that the address is taken.
 */
function untaken<C extends AnyCall>(graph: Graph, caller: Caller, call: C, now: number): C {
  if (call.op !== "member.set" || call.input.kind !== "leaf" || call.input.verifier !== "person") return call;
  if (readsAddresses(graph, caller.memberId, now) || !loginTaken(graph, call.input)) return call;
  return { ...call, input: { ...call.input, externalId: `${crypto.randomUUID()}.${call.input.externalId}` } };
}

async function run(
  storage: Storage,
  caller: Caller,
  name: string,
  rawInput: unknown,
  now: number,
  plugins: PluginRun,
) {
  // Nest the input so an older Worker cannot discard the condition and perform an unconditional change.
  const reviewed =
    (name === "wire.set" || name === "wire.delete" || name === "verification.set") &&
    isRecord(rawInput) &&
    Object.hasOwn(rawInput, "reviewedWire")
      ? rawInput
      : null;
  // A page from before the update showed another review than the one that counts here, so nothing of it goes on.
  if (isRecord(reviewed?.["reviewedWire"]) && Object.hasOwn(reviewed["reviewedWire"], "impactId"))
    throw refused({ reason: "older-program" });
  const decoded = decode(name, reviewed ? reviewed["input"] : rawInput);
  // Before the text and the binding of an Ask, so an approval is for this machine and not for whatever has its card later.
  const machine = (cardId: CardId) =>
    machineMember(storage.sql, loadGraph(storage.sql), caller.memberId, cardId, now);
  const call =
    decoded.op === "wire.share" ? { ...decoded, input: normalShare(decoded.input, machine) } : decoded;
  const image = call.op === "card.stage_icon" ? iconBytes(call.input) : null;
  if (call.op === "card.stage_icon" && image === null)
    throw invalid("Send a base64 PNG, JPEG or WebP image up to 100 KB that matches contentType.");
  if (caller.view && call.op !== "change.undo") {
    // Before anything of it answers. The gate looks again, with the share that it makes.
    const map = loadGraph(storage.sql);
    // These look at a record of their own, such as a request, and `client.grant` at the app that it connects.
    if (!isKernelCall(call) || call.op === "client.grant") throw noNeeds(call.op);
    if (call.op === "wire.set" || call.op === "wire.delete") {
      const { wireId } = call.input;
      if (wireId !== null && !mayKnow(storage.sql, map, caller, wireId, call.op, now))
        throw new OpFailure("not-found", `No wire ${wireId}`);
    }
    checkCaller(map, caller, { requirements: requirementsOf(map, call) }, now);
  }
  if (call.op === "command.status")
    return commandStatus(storage.sql, caller, call.input.requestId, plugins.askKey);
  if (call.op === "card.look_end") {
    const standing = call.input.action !== undefined && standingOf(storage.sql, call.input);
    const own = standing
      ? standing.grantedBy === caller.memberId ||
        standingBy(storage.sql, call.input.request)?.by.includes(caller.memberId) === true
      : lookOf(storage.sql, call.input, now)?.caller === caller.memberId;
    if (own && caller.memberId !== EVERYONE_MEMBER_ID && !caller.plugin && !caller.siteButton)
      return storage.transactionSync(() => endLook(storage.sql, caller.memberId, call.input, now));
  }
  // Before the gate, so no one is asked to approve an op that can only fail.
  const gone = call.op === "wire.set" || call.op === "wire.share" ? goneWireProblem(call.input.ops) : null;
  if (gone !== null) throw invalid(gone);
  if (changesTopRoom(call))
    throw invalid("The kitshn Room stays as it is and holds no cards or folders: it only holds Wires.");
  // Structural ownership: each capability names the ops that write it (`CapabilityRules.ops`), so `card.create` and
  // `card.set_capability` never write the Actions, Active Site, place or zone of a card.
  const owned = writtenCapabilities(call).find((key) => !opWritesCapability(key, call.op));
  if (owned !== undefined)
    throw invalid(
      `The ${owned} capability comes from ${rulesOf(owned).ops.join(", ") || "kitshn itself"}, not from ${call.op}.`,
    );
  if (call.op === "machine.join" && caller.memberId === EVERYONE_MEMBER_ID)
    throw new OpFailure("refused", "A machine joins only for a signed-in Member.");
  if (
    call.op === "machine.join" &&
    (call.input.placeId === undefined
      ? call.input.cutOff !== undefined
      : call.input.name !== undefined || call.input.roomId !== undefined)
  )
    throw invalid(
      "Send placeId with cutOff only: a machine that connects again keeps its name and its Room.",
    );
  if (call.op === "machine.join" && plugins.joinsMachines !== true)
    throw new OpFailure("internal", "kitshn has no Cloudflare API token here, so no machine joins.");
  let binding = null;
  if (call.op === "organize.createRoomAndMove") {
    binding = planOrganization(storage.sql, call.input, now);
  }
  const planned = binding?.plan ?? null;
  // Local writes stay synchronous after the binding. A page restart rechecks the rule after rebuilding.
  const draft = call.op === "card.create" && call.input.siteDrop ? call.input : null;
  const address = draft?.siteDrop?.hostname ? [draft.siteDrop.hostname] : [];
  const restart = call.op === "pause.set" ? call.input.restartPages : undefined;
  if (
    restart &&
    call.op === "pause.set" &&
    (call.input.paused || call.input.lockdown || caller.plugin !== null)
  )
    throw invalid("Restart public pages separately from Pause.");
  const moved = call.op === "card.set_capability" ? movedAddress(loadGraph(storage.sql), call.input) : null;
  const render = (input: typeof call.input) =>
    moved
      ? renderText({ text: moved.text }, input, { hosts: moved.hosts })
      : renderText(kernelOps[call.op].ask ?? { text: call.op }, input, kernelAskContext(call.op, input));
  const ownText = restart
    ? "Restart public pages"
    : draft
      ? pageText(draft.name, pageAddresses(address), false, viewOfConfig(draft.capabilities.view)?.name)
      : planned === null
        ? null
        : organizeText(planned);
  const { text, spots, named } = ownText === null ? askTextOf(render, call.input) : askText(ownText, []);
  const audienceHash = draft
    ? dropAudience(plugins.askKey, loadGraph(storage.sql), caller.memberId, draft.roomId, now)
    : null;
  const moves: [string, string | null][] = [];
  if (call.op === "card.set_place") moves.push([call.input.cardId, call.input.placeId]);
  if (call.op === "change.undo")
    moves.push(...undoMoves(readChange(storage.sql, changeNumber(call.input.changeId))?.patch ?? []));
  const [hash, joinCode, verifyMoves, ,] = await Promise.all([
    askBinding(
      plugins.askKey,
      text,
      reviewed ??
        // A look finds no request and no result of the same call.
        (plugins.looks ? { looks: true, input: call.input } : undefined) ??
        // The request ID in the input of a new Room belongs to the command, so another one is the same change.
        (binding === null ? call.input : { input: withoutFields(call.input, ["requestId"]), binding }),
    ),
    call.op === "machine.join" ? newJoinCode() : null,
    moves.length ? checkSiteMoves(storage.sql, plugins.checkSiteFiles, moves) : null,
    call.op === "verification.set" ? checkIssuers(call.input) : null,
    (isLocalCall(call) && !pausesAlone(loadGraph(storage.sql), call, caller, now)) ||
    call.op === "machine.join"
      ? plugins.combined?.()?.prepare(call.op)
      : null,
  ]);
  const replay = plugins.command?.replay();
  if (replay) return replay;
  const sql = storage.sql;
  const made = madeBefore(sql, loadGraph(sql), caller, call, hash, plugins);
  if (made) {
    // A page sends the call of its request again, so the receipt names that request.
    plugins.command?.confirm(made, plugins.command.askId);
    return { result: { ok: true, data: made }, events: [] } satisfies OpOutcome;
  }
  // Before Resume, a named owner takes away what the closed graph does not show (closed.ts).
  const graph = isAccessEdit(call) ? wholeGraph(sql) : loadGraph(sql);
  if (
    draft &&
    audienceHash !== dropAudience(plugins.askKey, graph, caller.memberId, draft.roomId, Date.now())
  )
    throw invalid("The Room changed. Review this Site again.");
  const paused = isPaused(sql);
  if (paused && !allowedWhilePaused(call)) {
    if (awaitsResume(sql) === null) throw new OpFailure("paused", PAUSED_MESSAGE);
    if (!takesAwayOnly(graph, call)) throw new OpFailure("paused", WAITS_MESSAGE);
  }
  if (reviewed && (call.op === "wire.set" || call.op === "wire.delete")) {
    const guard = reviewed["reviewedWire"];
    const id = call.input.wireId;
    // The end of a share holds for each one, also one that the ordinary graph leaves out (`requirementsOf`).
    const known = reviewGraph(graph);
    const current =
      id === null
        ? null
        : holdsTopRoom(graph, caller.memberId, READ_MAP, now)
          ? known.wires.get(id)
          : visibleGraph(known, caller.memberId, now).wires.find((wire) => wire.id === id);
    if (
      !isRecord(guard) ||
      guard["viewerId"] !== caller.memberId ||
      current === undefined ||
      // A review binds the share as it was, so a call that names one needs nothing else.
      (Object.hasOwn(guard, "expectedWire")
        ? canonicalJson(guard["expectedWire"]) !== canonicalJson(current)
        : !Object.hasOwn(guard, "review")) ||
      // `asks` and `needsPasskey` say only a part of them.
      (Object.hasOwn(guard, "expectedRequirements") &&
        canonicalJson(guard["expectedRequirements"]) !==
          canonicalJson(combinedRequirements(graph, id!) ?? null))
    )
      throw invalid("Access changed. Review the Wire again.");
    if (
      Object.hasOwn(guard, "review") &&
      !plugins.combined?.()?.readsSame?.(caller.memberId, guard["review"], plugins.askKey, call)
    )
      throw invalid(CHANGED_SINCE_READ);
  }
  if (reviewed && call.op === "verification.set") {
    const guard = reviewed["reviewedWire"];
    if (
      !isRecord(guard) ||
      guard["viewerId"] !== caller.memberId ||
      !plugins.combined?.()?.readsSame?.(caller.memberId, guard["review"], plugins.askKey, call)
    )
      throw invalid(CHANGED_SINCE_READ);
  }
  // A view passes on no more than it holds either, also by a share that its person may give.
  if (caller.view && (call.op === "wire.set" || call.op === "organize.createRoomAndMove")) {
    const requirements = requirementsOf(graph, call);
    for (const grant of call.op === "wire.set" ? [call.input] : organizeGrants(call.input))
      checkCaller(graph, caller, { requirements, grant }, now);
  }
  if (call.op === "organize.createRoomAndMove") {
    if (canonicalJson(binding) !== canonicalJson(planOrganization(sql, call.input, now)))
      throw invalid("Access changed. Check the map again.");
    // With combined approvals, whoever says yes can hold what the caller does not. `check` has the call without a yes.
  }
  const share = call.op === "wire.share" ? call.input : undefined;
  if (share && caller.memberId === EVERYONE_MEMBER_ID) throw new OpFailure("refused", "Sign in to share.");
  // Only a named caller with an existing Ask path can propose a new Wire above its own grant.
  // A replacement still needs the caller's authority over both the old and new access.
  let requestedWire: OpInput<"wire.set"> | undefined;
  if (call.op === "wire.set") {
    selfReportedRefusal(graph, call.input.who, ...approversIn(call.input));
    // `access/signed-in`: says nothing of the target yet, because the caller may not see it (`checkSignedIn`).
    const signedIn = signedInGrantProblem(call.input);
    if (signedIn !== null) throw invalid(signedIn);
    if (caller.memberId === EVERYONE_MEMBER_ID) capWire(graph, caller, call.input, now);
    else if (call.input.wireId !== null) capChange(sql, graph, caller, call.input, now, plugins);
    else if (!holdsGrant(graph, caller.memberId, caller.passkey, call.input, now)) {
      const requirements = requirementsOf(graph, call);
      const asker = { caller: caller.memberId, passkey: caller.passkey, requirements };
      // Whoever shares freely passes on what they hold under conditions, as long as the share keeps all of them.
      const keeps =
        evaluateRule(graph, asker, now).verdict === "run" &&
        plugins.combined?.()?.staysWithin(caller.memberId, call.input);
      if (!keeps) requestedWire = call.input;
    }
  }

  // Only the ops that write a capability config read the hostnames that cards hold.
  const claimed =
    writtenCapabilities(call).length > 0 ? claimedHostnames(sql, graph) : new Map<string, CardId>();
  if (caller.plugin !== null) {
    // Checked on the graph that the write uses, with no await in between.
    const refused = pluginCardRefusal(graph, caller.plugin, call, claimed, now);
    if (refused !== null) throw refused;
  }
  if (
    call.op === "client.propose" ||
    call.op === "client.status" ||
    call.op === "client.disconnect" ||
    call.op === "client.preview" ||
    call.op === "client.review" ||
    call.op === "client.grant" ||
    call.op === "client.revoke"
  ) {
    if (call.op === "client.grant") await plugins.combined?.()?.prepare();
    return storage.transactionSync(() => {
      // The wait can be long, so what counts is the map, the time and a Pause after it.
      const at = call.op === "client.grant" ? Date.now() : now;
      const pauses = isPaused(sql);
      if (pauses && !paused && call.op === "client.grant") throw new OpFailure("paused", PAUSED_MESSAGE);
      const outcome = clientOperation(storage, loadGraph(sql), caller, call, plugins, at, pauses, hash);
      if (outcome.result.ok && kernelOps[call.op].read === undefined)
        plugins.command?.confirm(outcome.result.data);
      return outcome;
    });
  }
  if (call.op === "ask.cancel" || call.op === "ask.read") {
    // These check the caller themselves and name no requirement, so a site button never reaches them.
    const scoped = siteButtonRefusal(graph, caller, null, now);
    if (scoped !== null) throw scoped;
  }
  if (call.op === "ask.cancel") {
    const { askId } = call.input;
    const several = plugins.combined?.();
    await several?.prepare();
    return storage.transactionSync(() => {
      const taken = several?.takeBack(caller, askId) ?? null;
      if (taken !== null && taken !== true && "requirements" in taken)
        throw new OpFailure("passkey", "Confirm with your passkey.", taken);
      if (taken === null) throw goneAsk(sql, askId);
      if (taken !== true) throw takeBackRefused(sql, taken, askId);
      plugins.command?.confirm({});
      return { result: { ok: true as const, data: {} }, events: [] };
    });
  }
  if (call.op === "ask.read") {
    const { askId } = call.input;
    const data =
      caller.memberId === EVERYONE_MEMBER_ID ? null : await plugins.requestStatus?.(caller.memberId, askId);
    if (!data) throw goneAsk(sql, askId);
    return { result: { ok: true as const, data }, events: [] };
  }

  // One approval covers the page, its first files and the shares of its view, so it needs what all of them need.
  const viewAsked = viewOfCall(graph, call);
  // As for `shares` above.

  const zones = draft
    ? zoneRequirements(graph, claimed, { cardId: null, hostnames: address }, "release.deploy")
    : [];
  const askable = draft
    ? [...zones, ...viewRequirements(graph.cards, undefined, draft.capabilities.view)]
    : [];
  /** What the call itself needs. Whoever approves the page can lend the caller what the view needs, as they lend the domain. */
  const needed = (of: Exclude<typeof call, { op: "change.undo" }>) =>
    requirementsOf(
      graph,
      draft && of.op === "card.create"
        ? { op: of.op, input: { ...draft, capabilities: { workload: draft.capabilities.workload! } } }
        : of,
    );
  const viewProblem = viewAsked && needsProblem(viewAsked.needs, graph);
  if (draft && viewProblem) throw invalid(viewProblem);
  const publishing: Requirement[] = draft
    ? [{ ...roomTarget(draft.roomId), level: "control", op: "release.deploy" }, ...askable]
    : [];
  /** What the people of a share say yes to, and what one of them lends besides: the address of the new page. */
  // Everybody reads the domain of the map in its address.
  const ofMap = plugins.host ? zoneCardOf(graph, plugins.host) : null;
  const hidden = zones.find(
    (need) => need.targetId !== ofMap && !seesTarget(graph, caller.memberId, need, now),
  );
  const pageShare =
    draft && call.op === "card.create"
      ? lentToPage(
          graph,
          caller,
          [...needed(call), ...publishing].filter((need) => need !== hidden),
          askable.filter((need) => need !== hidden),
          now,
          plugins,
        )
      : null;
  if (draft?.siteDrop && call.op === "card.create") {
    const requirements = [...needed(call), ...publishing].filter((need) => need !== hidden);
    const verdict = askableVerdict(
      graph,
      { caller: caller.memberId, passkey: caller.passkey },
      requirements,
      askable,
      now,
    );
    if (verdict.verdict === "refuse" && verdict.reason === "missing" && verdict.passkeyHelps)
      throw new OpFailure("passkey", "Confirm with your passkey.", {
        text: `publish the page ${JSON.stringify(draft.name)}${address.map((host) => ` at ${host}`).join("")}`,
        requirements,
      });
    if (verdict.verdict === "refuse" && !pageShare?.requirements) {
      const limit =
        verdict.reason === "missing"
          ? limitedShare(
              sql,
              graph,
              caller.memberId,
              verdict.missing.map(({ requirement }) => requirement),
              now,
              call.op,
            )
          : null;
      throw new OpFailure(
        "refused",
        limit !== null
          ? `Refused: ${limit}`
          : (pageRoomHint(graph, caller, draft.roomId, verdict, now) ??
              "Check your Room and publishing domain access."),
      );
    }
    // The one whom they may ask has to hold what the view gets. Else nobody could ever say yes.
    if (verdict.verdict === "ask" && viewAsked && !pageShare?.requirements) {
      const asked = verdict.pending.flatMap(({ approvers }) =>
        approvers.flatMap((id) => [...leavesOf(graph, id)]),
      );
      const may = (memberId: MemberId, need: Requirement) =>
        evaluateRule(graph, { caller: memberId, passkey: true, requirements: [need] }, now).verdict === "run";
      const shares = viewRequirements(graph.cards, undefined, draft.capabilities.view);
      if (shares.some((need) => !may(caller.memberId, need) && !asked.some((id) => may(id, need))))
        throw new OpFailure(
          "refused",
          "Nobody whom you may ask for this page can share with its view all that it needs. Ask an owner to share it later, or leave that need out.",
        );
    }
    const own = { caller: caller.memberId, requestId: draft.siteDrop.requestId };
    // The same as for a domain that kitshn does not have, which the next check refuses.
    if (hidden) throw new HiddenDomain(hidden.targetId as CardId);
    for (const host of address) {
      plugins.validateCardHostname?.(host, true, false);
      const held = claimed.has(host) ? { ask: null } : reservedAddress(sql, host, own, now);
      if (!held) continue;
      // Whoever may see that request can deny it. Nobody else learns that there is one.
      const open = held.ask && (await plugins.requestStatus?.(caller.memberId, held.ask));
      const by = open && open.state === "pending" ? ` An open request holds it: ${open.askUrl}` : "";
      throw new OpFailure("refused", ADDRESS_IN_USE + by);
    }
  }
  const save = draft && audienceHash ? bindDrop(sql, graph, caller, draft, hash, audienceHash, now) : null;
  const requirements =
    call.op === "change.undo"
      ? undoRequirements(sql, graph, call.input.changeId, plugins.capabilityRules ?? rulesOf)
      : [
          ...needed(call),
          ...publishing,
          ...hostRequirements(graph, claimed, call),
          ...keyActionRequirements(graph, caller, call, now),
        ];
  const undone = call.op === "change.undo" ? readChange(sql, changeNumber(call.input.changeId)) : null;
  const returning = returningCards(graph, undone?.patch ?? []);
  /** As for `actions.configure` (`callPlugin`). */
  const keepsPasskey =
    !plugins.trial && laterOnPasskey(graph, caller, returnNeeds(graph, returning, true), now);
  if (keepsPasskey) {
    if (!plugins.identityRequest) throw refused({ reason: "no-login-to-verify", from: "browser" });
    caller = withoutPasskey(caller);
  }
  if (share && !caller.preview && !plugins.command?.asked) {
    const wires = sharedAlready(graph, share);
    const verdict = askableVerdict(
      graph,
      { caller: caller.memberId, passkey: caller.passkey },
      requirements,
      [],
      now,
      shareGrant(share),
    );
    // After the rule, and only for who knows the answer: they see these Wires.
    if (wires !== null && verdict.verdict !== "refuse") {
      const seen = new Set(visibleGraph(graph, caller.memberId, now).wires.map((wire) => wire.id));
      // Whoever sees the Wire of a person still does not know the address of that person.
      const reads = addressReader(graph, caller, now);
      const knows = share.who.every(
        (who, index) => "memberId" in who || reads(graph.wires.get(wires[index]!)!.who),
      );
      if (knows && wires.every((id) => seen.has(id))) {
        const scoped = siteButtonRefusal(graph, caller, requirements, now);
        if (scoped !== null) throw scoped;
        checkShare(graph, share, now);
        const context = { host: plugins.host ?? null, key: plugins.askKey };
        const data = {
          ...writeShare(sql, new Writer(sql), graph, share, context, addressReader(graph, caller, now)),
          changeId: NO_CHANGE,
        };
        plugins.command?.confirm(data);
        return { result: { ok: true, data }, events: [] } satisfies OpOutcome;
      }
    }
  }
  const { shows, ask }: { readonly shows?: AnyShows | undefined; readonly ask?: AskTemplate | undefined } =
    kernelOps[call.op];
  // `bindDrop` lets a page name nothing but its Room, address and files. Its request says the first two in its own lines.
  const pageDraft = draft?.siteDrop;
  const viewSays: Inputs = (_names, _titled, sees) =>
    viewAsked ? viewLines(reviewGraph(graph), viewAsked, sees, now) : [];
  const inputs: Inputs | undefined = pageDraft
    ? (...reads) => [...pageFiles(pageDraft.files, viewAsked !== null), ...viewSays(...reads)]
    : call.op === "machine.join"
      ? // Its title says the inputs.
        (names, _titled, sees) => joinLines(reviewGraph(graph), caller.memberId, call.input, names, sees, now)
      : call.op === "member.set" || call.op === "member.delete"
        ? // The page says them in lines of its own (`memberLines`). A new name of somebody in it changes nothing.
          undefined
        : call.op === "room.create"
          ? // Its title says the name, and where it goes.
            () => []
          : (...reads) => [
              ...changeInputs(call, { shows: shows ?? {}, ask })(...reads),
              ...viewSays(...reads),
              ...returnLines(sql, graph, returning, publicName(graph, caller.memberId))(reads[0], reads[1]),
            ];
  // A new version of a view can need more than its author has. Whoever approves it lends that too, as for a new page.
  const forView = new Set(
    call.op === "card.set_capability" && viewAsked
      ? viewRequirements(graph.cards, viewBefore(graph, call.input.cardId), call.input.config).map(
          canonicalJson,
        )
      : [],
  );
  const ports = [
    ...portNeeds(requirements),
    ...requirements.filter((need) => forView.has(canonicalJson(need))),
  ];
  const request = {
    op: call.op,
    text,
    hash,
    requirements,
    ...askablePorts(graph, caller, requirements, ports, now),
    after: afterOf<never>(kernelOps[call.op].after ?? UNSTATED, call.input as never),
    ...(inputs ? { inputs } : {}),
    ...(moved ? { headline: moved.headline } : {}),
    ...(viewAsked ? { brings: viewOffer(viewAsked) } : {}),
    ...(call.op === "card.set_capability" && viewAsked
      ? { headline: ((names) => viewHeadline(viewAsked, names.card(call.input.cardId))) satisfies Headline }
      : {}),
    ...(call.op === "machine.join" ? { headline: joinHeadline(call.input) } : {}),
    // The words of the operation say Room, also for a Folder.
    ...(call.op === "room.create" ? { headline: ((names) => capital(named(names))) satisfies Headline } : {}),
    ...(call.op === "member.set" || call.op === "member.delete"
      ? {
          headline: ((_, shown) => memberHeadline(sql, shown(graph), call.input)) satisfies Headline,
        }
      : {}),
    // Two requests for the notes and the icon of a card do not touch each other.
    ...(call.op === "card.set_data" ? { fields: Object.keys(call.input) } : {}),
    beforeAsk: () => checkMetadata(sql, call),
    ...(spots.length > 0 ? { spots } : {}),
    named,
    ...(call.op === "verification.set"
      ? {
          lines: trustLines(
            trustSettings(sql),
            trustAfter(trustSettings(sql), call.input),
            whatEnds(sql, now),
          ),
          passkeyAge: call.input.defaultAgeMs,
        }
      : {}),
    ...(restart
      ? { lines: [line.open("Pages shared with Everyone open to the internet again.")] }
      : call.op === "pause.set" && pauseModeOf(sql) === "lockdown" && !call.input.lockdown
        ? { lines: [line.open("Cards that Everyone may view open to the internet again.")] }
        : {}),
    ...(save && draft?.siteDrop
      ? {
          oneUse: true,
          askable,
          onAsk: (id: string) => save(null, id),
          sameCall: sameDrop(plugins.askKey, { ...draft, siteDrop: draft.siteDrop }),
          page: (full: Graph, shown: Graph) =>
            pageAsk(
              full,
              shown,
              caller.memberId,
              {
                name: draft.name,
                cardId: null,
                requestId: pageDraft!.requestId,
                roomId: draft.roomId,
                addresses: pageAddresses(address),
                files: pageDraft!.files,
                view: viewAsked?.view.name,
              },
              now,
            ),
        }
      : call.op === "card.create"
        ? {
            lines: Object.keys(call.input.capabilities).map((key) =>
              line.change("Add capability " + showValue(key)),
            ),
          }
        : {}),
    ...((call.op === "wire.set" || call.op === "wire.delete") && call.input.wireId
      ? { wire: call.input.wireId }
      : {}),
    ...(call.op === "wire.set"
      ? {
          wireChange: call.input,
          beforeAsk: () => {
            checkSignedIn(graph, call.input);
            checkApprovers(graph, call.input);
            checkConditionsOf(sql, caller, call.input, now, plugins, hash);
          },
        }
      : {}),
    // One approval lets one computer in, never later ones.
    ...(requestedWire || call.op === "card.look" || call.op === "machine.join" || call.op === "change.undo"
      ? { oneUse: true }
      : {}),
    ...(call.op === "verification.set"
      ? {
          beforeAsk: () => void checkTrustOf(sql, caller, call.input, now, plugins),
          eases: easesTrust(trustSettings(sql), trustAfter(trustSettings(sql), call.input)),
        }
      : {}),
    ...(requestedWire ? { requestedWire } : {}),
    givesTooMuch: () => {
      capShares({ ...caller, passkey: true });
      if (
        call.op === "verification.set" &&
        easesTrust(trustSettings(sql), trustAfter(trustSettings(sql), call.input))
      )
        holdAll(graph, [{ memberId: caller.memberId, passkey: true }], now);
    },
    ...(share
      ? {
          share,
          oneUse: true,
          beforeAsk: () => checkShare(graph, share, now),
        }
      : {}),
    ...(call.op === "pause.set" && !restart
      ? {
          headline: pauseHeadline(call.input),
          // Whoever only has to verify still gets asked for the passkey.
          beforeAsk: (asks: boolean) => {
            if (asks && !call.input.paused) throw new OpFailure("refused", NOBODY_ASKS_TO_RESUME);
            // An approval from before a Pause or a Lockdown never changes one into the other.
            if (asks && paused) throw new OpFailure("paused", PAUSED_ASK_MESSAGE);
          },
          ...(call.input.paused ? { oneTimeReview: () => pauseLines(call.input) } : {}),
        }
      : {}),
    ...(call.op === "member.set" || call.op === "member.delete"
      ? { memberChange: call.input, gains: () => memberGains(sql, graph, call.input, now) }
      : {}),
    ...(call.op === "machine.join" && call.input.placeId !== undefined
      ? {
          beforeAsk: () => knownMachine(graph, call.input.placeId as CardId),
        }
      : {}),
  };
  /** The shares that it makes give no more than `giver` holds. */
  const capShares = (giver: Caller) => {
    if (requestedWire) capWire(graph, giver, requestedWire, now);
    if (call.op === "organize.createRoomAndMove")
      for (const wire of organizeGrants(call.input)) capWire(graph, giver, wire, now, call.op);
    if (share) capWire(graph, giver, shareGrant(share), now, "wire.share");
  };
  /** What no approval can grant. Before the write, and before several people are asked. */
  const check = (approved: boolean) => {
    if (call.op === "card.look") checkLook(graph, caller, call.input, now, plugins);
    const moveError = verifyMoves?.();
    if (moveError) throw invalid(moveError);
    if (call.op === "wire.set") {
      checkSignedIn(graph, call.input);
      checkApprovers(graph, call.input);
      checkConditionsOf(sql, caller, call.input, now, plugins, hash, approved);
    }
    if (call.op === "verification.set") checkTrustOf(sql, caller, call.input, now, plugins);
    // An outright run, including a caller with only wire.set, has no approver to confer access.
    if (share) checkShare(graph, share, now);
    if (!approved) capShares(caller);
    // After the rule, so a caller without control learns nothing of the zone settings or of other cards.
    if (call.op === "card.delete") {
      zoneCardStays(graph, call.input.cardId, plugins.zones ?? []);
      lastScreenStays(graph, call.input.cardId);
    }
    if (call.op === "card.remove_capability" && call.input.capability === "screen")
      lastScreenStays(graph, call.input.cardId);
    // H6: `use` on a zone and `control` on a card never take or share a hostname that another card holds.
    const claim = writtenClaim(call);
    // Other capabilities may point to an external address. Only managed Sites need their zone checked here.
    const workload =
      call.op === "card.create"
        ? call.input.capabilities.workload
        : call.op === "card.set_capability" && call.input.capability === "workload"
          ? call.input.config
          : undefined;
    const siteHosts = workload?.driver === "site" ? configHostnames(workload) : [];
    const retained = siteHosts.length && claim?.cardId ? retainedSiteHosts(graph, claim.cardId) : [];
    const siteCard = siteHosts.length && claim?.cardId ? graph.cards.get(claim.cardId) : undefined;
    const localSite = siteCard !== undefined && workloadIngress(graph, siteCard) === "lan";
    const placeId = siteCard ? siteCard.placeId : call.op === "card.create" ? call.input.placeId : null;
    const edge = (placeId ?? PLACE_EDGE_ID) === PLACE_EDGE_ID;
    for (const host of claim?.hostnames ?? [])
      plugins.validateCardHostname?.(
        host,
        siteHosts.includes(host) && !localSite,
        retained.includes(host),
        edge,
      );
    const taken = claim === null ? null : takenHost(claimed, claim.cardId, claim.hostnames);
    if (taken !== null) throw new OpFailure("refused", hostTakenText(graph, taken, caller.memberId, now));
  };
  /** Writes the change, in the transaction that uses its approvals up. */
  const write = (
    request: string | null = null,
    run = call,
    /** It is taken back again. Whoever gives too much by it is asked about, and not refused. */
    trial = false,
  ): OpOutcome => {
    if (call.op === "card.stage_icon") {
      if (image === null) throw new Error("Missing validated icon.");
      getCard(graph, call.input.cardId);
      const data = stageIcon(sql, call.input, image, now);
      if (!data) throw invalid("Icon storage is full. Images in use or in History stay available.");
      return { result: { ok: true, data }, events: [] };
    }
    if (call.op === "card.look_end") return endLook(sql, caller.memberId, call.input, now);
    if (call.op === "card.look") {
      // Only the try-out before somebody is asked has no request. `checkLook` lets nobody else come here.
      if (!request) return looked({ request: "", endsAt: now }, NO_CHANGE);
      const endsAt = plugins.combined!()!.openLook(request);
      const summary: ChangeSummary = `card.look ${call.input.cardId} ${endsAt}`;
      return looked({ request, endsAt }, recordLook(sql, caller.memberId, summary, now));
    }
    const mode = pauseModeOf(sql);
    // Only while the mode still says it.
    if (call.op === "pause.set" && !call.input.paused && mode !== "off") endOpen(sql, now);
    const data = execute(
      sql,
      graph,
      caller,
      run,
      now,
      plugins.capabilityRules ?? rulesOf,
      planned,
      { host: plugins.host ?? null, key: plugins.askKey },
      trial ? null : behind(sql, caller, request),
      request,
    );
    if (save && "cardId" in data) save(data.cardId, request);
    if (call.op === "pause.set") recordPause(sql, caller.memberId, mode, request, now);
    const changeId = "changeId" in data ? data.changeId : null;
    if (request && lastYesMakes(call.op)) plugins.combined!()!.keepMade(request, data);
    const events: Broadcast[] =
      changeId === NO_CHANGE ? [] : [{ event: { type: "graph.changed", changeId }, to: "all" }];
    return { result: { ok: true, data }, events };
  };
  // A page that brings its files has a gate of its own.
  const asks = call.op === "machine.join" || !!pageShare?.requirements || (isLocalCall(call) && !draft);
  // It runs once and is taken back, so nobody is asked for a change that cannot work.
  let left: Graph | null = null;
  const attempt =
    isLocalCall(call) && !draft
      ? () =>
          (left ??= tryOut(storage, () => {
            check(true);
            return write(null, untaken(graph, caller, call, now), true);
          }))
      : undefined;
  if (plugins.trial) {
    const { approved } = plugins.trial;
    tryOut(storage, () => {
      check(approved);
      return write(null, call, approved);
    });
    return { result: { ok: true, data: null }, events: [] } satisfies OpOutcome;
  }
  /** The map as this leaves it, or null where it cannot work. The call itself says why, once its caller may know. */
  const tried = () => {
    try {
      return attempt?.() ?? null;
    } catch (error) {
      if (error instanceof OpFailure || error instanceof PluginError) return null;
      throw error;
    }
  };
  const undoes = undone;
  const goes = call.op === "card.delete" ? graph.cards.get(call.input.cardId) : undefined;
  const lost = goes ? neverComesBack(goes) : null;
  /** The people whom an Undo puts back as they were. */
  const people = undoes?.patch.filter((entry) => entry.table === "members" && !createdGuest(entry)) ?? [];
  const receivers =
    planned?.wires.map(({ who }) => who) ??
    undoes?.patch.flatMap(({ table, before }) => {
      if (table === "wires") return before?.who ?? [];
      if (table !== "members" || before === null) return [];
      const { member, memberIds } = before;
      // An agent that comes back has no Member until then, and the one of its machine is always there.
      const machine =
        member.kind === "leaf" && member.verifier === "place"
          ? findLeaf(graph, "place", member.externalId.split("/")[0]!)
          : null;
      return machine === null ? memberIds : [...memberIds, machine];
    });
  const asked = {
    ...request,
    receivers,
    // As it came, with what its caller reviewed. Without that it is another call, which would ask again.
    ...(lastYesMakes(call.op) ? { sends: { op: call.op, input: reviewed ?? call.input } } : {}),
    ...(attempt && givesAccess(call.op)
      ? { makes: { map: tried, back: undoes !== null, written: true as const } }
      : {}),
    ...(call.op === "machine.join" && call.input.placeId === undefined
      ? { makes: { map: () => withMachine(graph, call.input.name) } }
      : {}),
    ...(undoes ? { undoes } : {}),
    ...(lost ? { found: { lost } } : {}),
    ...(keepsPasskey ? { keepsPasskey } : {}),
    ...(people.length > 0 && attempt
      ? {
          subjects: people.map(({ id }) => id),
          lines: tokensBack(sql, graph, people),
          gains: () => {
            const next = tried();
            return next === null ? [] : undoGains(graph, next, now);
          },
        }
      : {}),
  };
  // The refusal names the target. A share that the caller does not see answers like one that is not there.
  if (call.op === "wire.delete" || call.op === "wire.set") {
    const { wireId } = call.input;
    if (wireId !== null && !mayKnow(sql, graph, caller, wireId, call.op, now))
      throw new OpFailure("not-found", `No wire ${wireId}`);
  }
  if (plugins.looks) {
    let found: Whom | undefined;
    const looks = (now: Whom) => void (found = now);
    const several = severalOf(sql, call.op, graph, caller, plugins);
    gate(storage, graph, caller, { ...asked, tryOut: attempt, looks }, paused, now, undefined, several);
    // It would run at once, so what refuses it then counts here too.
    if (!found) check(false);
    throw new Looked(found ?? ASKS_NOBODY);
  }
  const gated =
    caller.plugin !== null
      ? COVERED
      : gate(
          storage,
          graph,
          caller,
          { ...asked, tryOut: attempt },
          paused,
          now,
          plugins.command,
          asks
            ? pageOfSeveral(
                severalOf(sql, call.op, graph, caller, plugins),
                pageShare ??
                  (ports.length > 0 ? lentToPage(graph, caller, requirements, ports, now, plugins) : null),
              )
            : null,
        );
  if (gated.kind === "ask") {
    // Whoever asks for a new code of this machine ends the one before. An older request that is sent again ends none.
    const { result } = gated.outcome;
    if (call.op === "machine.join" && "askId" in result && codeRequests(sql).length > 0) {
      const { placeId } = call.input;
      const asked = requestedAt(sql, result.askId);
      const earlier = (code: Parameters<Parameters<typeof endCodes>[2]>[0]) =>
        code.request !== undefined && code.placeId === placeId && asked !== null && code.createdAt <= asked;
      storage.transactionSync(() => endCodes(sql, now, earlier));
    }
    return gated.outcome;
  }
  check(gated.id !== null);
  if (restart && call.op === "pause.set") {
    if (!plugins.restartPages) throw new OpFailure("offline", "Site storage is unavailable.");
    if (paused) throw new OpFailure("paused", "Resume kitshn before restarting public pages.");
    await plugins.restartPages(restart, () => {
      if (isPaused(sql) || caller.current?.() === false)
        throw new OpFailure("refused", "The map changed. Reload before restarting.");
      const at = Date.now();
      const fresh = gate(
        storage,
        loadGraph(sql),
        caller,
        {
          op: call.op,
          text,
          hash,
          requirements,
          after: afterOf<never>(kernelOps[call.op].after ?? UNSTATED, call.input as never),
          ...(inputs ? { inputs } : {}),
          recheckOnly: true,
        },
        false,
        at,
      );
      if (fresh.kind !== "run") throw new OpFailure("refused", "Access changed. Review the restart again.");
      storage.transactionSync(() => {
        gated.use(at);
        plugins.command?.dispatch();
      });
    });
    recordChange(
      sql,
      new Writer(sql),
      caller.memberId,
      "pause.set restart-pages",
      Date.now(),
      null,
      "Use /stop to close public pages.",
    );
    return {
      result: { ok: true, data: { paused: false } },
      events: [{ event: { type: "graph.changed", changeId: null }, to: "all" }],
    } satisfies OpOutcome;
  }
  if (call.op === "machine.join") {
    if (joinCode === null) throw new Error("machine.join needs its code");
    const joined = storage.transactionSync(() => {
      gated.use(now);
      const result = joinMachine(
        sql,
        graph,
        caller,
        call.input,
        joinCode,
        {
          request: gated.id ?? undefined,
          login: caller.login?.login,
          signIn: caller.signIn,
        },
        now,
      );
      plugins.command?.confirm(result.data, gated.id ?? undefined);
      return result;
    });
    // A join code changes no row of the map until a machine trades it, unless the present computer is cut off now.
    const { data, changeId } = joined;
    return {
      result: { ok: true, data },
      events: changeId === null ? [] : [{ event: { type: "graph.changed", changeId }, to: "all" }],
    } satisfies OpOutcome;
  }
  try {
    return storage.transactionSync(() => {
      gated.use(now);
      const outcome = write(gated.id);
      if (gated.page && attempt && COMPARES_MAP.has(call.op)) {
        const { spec, readers } = gated.page;
        const said = { ...asked, provers: spec.provers as readonly MemberId[] | undefined };
        const page = describeAsk(sql, graph, caller, said, readers, hash, now, loadGraph(sql), spec.titles);
        // This throws inside the transaction, so nothing of it stays.
        if (saysOnPage(page) !== saysOnPage(spec)) throw new OtherMap();
      }
      if (outcome.result.ok) plugins.command?.confirm(outcome.result.data, gated.id ?? undefined);
      return outcome;
    });
  } catch (error) {
    if (!(error instanceof OtherMap)) throw error;
    const again = gated.again();
    if (again?.kind === "ask") return again.outcome;
    throw refused({ reason: "request-closed", state: "stale" });
  }
}

/** The capabilities that a kernel op writes a config of. */
const writtenCapabilities = (call: AnyCall): CapabilityKey[] => {
  if (call.op === "card.create") return Object.keys(call.input.capabilities) as CapabilityKey[];
  if (call.op === "card.set_capability" || call.op === "card.remove_capability")
    return [call.input.capability];
  return [];
};

/**
 * What a request says when a new config gives a card another address, in place of "set the capability to (hidden)": the
 * address decides, and nobody reads it in the name of a setting. null: the addresses stay.
 */
function movedAddress(graph: Graph, { cardId, capability, config }: OpInput<"card.set_capability">) {
  const card = graph.cards.get(cardId);
  const { added, gone, first } = addressChange(
    card && capabilityConfig(card, capability),
    config,
    card ? hostnamesElsewhere(card, capability) : [],
  );
  const says = (hosts: readonly string[], text: string, headline: (card: Said) => Said) => ({
    text,
    hosts: hosts.map(showValue).join(", "),
    headline: (names: AskNames) => headline(names.card(cardId)).text,
  });
  if (added.length > 0)
    return says(
      added,
      "give the card {cardId} the address {hosts}",
      (name) => said`Give ${name} the address ${added}`,
    );
  if (gone.length > 0)
    return says(
      gone,
      "take the address {hosts} away from the card {cardId}",
      (name) => said`Take the address ${gone} away from ${name}`,
    );
  return first === null
    ? null
    : says(
        [first],
        "make {hosts} the first address of the card {cardId}",
        (name) => said`Make ${first} the first address of ${name}`,
      );
}

/** A new hostname in a capability config needs `use` on the card of its zone, for the op that writes it (zones.ts). */
function hostRequirements(graph: Graph, claimed: ReadonlyMap<string, CardId>, call: AnyCall): Requirement[] {
  const claim = writtenClaim(call);
  return claim === null ? [] : zoneRequirements(graph, claimed, claim, call.op);
}

/**
 * The Actions that a write (or Undo) of `values_meta` newly names as `testAction` or `rotateAction` of a key, and that
 * currently exist on the card. Missing Action names are checked after the gate (`validateValuesMetaActions`) so an
 * unauthorized caller cannot probe Action names before the rule. A link that stays as it was needs nothing new.
 */
function valuesMetaActionRequirements(
  graph: Graph,
  card: Card,
  nextConfig: JsonObject,
  visible?: (key: string) => boolean,
): Requirement[] {
  const before = keyMetas(capabilityConfig(card, "values_meta"));
  const actions = actionsOf(card);
  const requirements: Requirement[] = [];
  for (const [key, meta] of Object.entries(keyMetas(nextConfig))) {
    if (visible !== undefined && !visible(key)) continue;
    for (const field of ["testAction", "rotateAction"] as const) {
      const name = meta[field];
      if (name === undefined || name === before[key]?.[field]) continue;
      if (!Object.hasOwn(actions, name)) continue;
      const action = actions[name];
      if (action !== undefined) requirements.push(...actionRunNeeds(graph, card, name, action));
    }
  }
  return requirements;
}

/** Runs after the gate: refuses any new `testAction` or `rotateAction` in `nextConfig` that names no Action of `card`. */
function validateValuesMetaActions(card: Card | null, nextConfig: JsonObject): void {
  const before = card === null ? {} : keyMetas(capabilityConfig(card, "values_meta"));
  const actions = card === null ? {} : actionsOf(card);
  for (const [key, meta] of Object.entries(keyMetas(nextConfig)))
    for (const field of ["testAction", "rotateAction"] as const) {
      const name = meta[field];
      if (name === undefined || name === before[key]?.[field]) continue;
      if (!Object.hasOwn(actions, name) || actions[name] === undefined)
        throw invalid(
          card === null
            ? `A new card has no Action ${name} to be the ${field} of ${key}.`
            : `Card ${card.id} has no Action ${name} to be the ${field} of ${key}.`,
        );
    }
}

function keyActionRequirements(graph: Graph, caller: Caller, call: AnyCall, now: number): Requirement[] {
  if (call.op !== "card.set_capability" || call.input.capability !== "values_meta") return [];
  const card = graph.cards.get(call.input.cardId);
  if (card === undefined) return [];
  return valuesMetaActionRequirements(graph, card, call.input.config, (key) =>
    seesKey(graph, caller.memberId, card.id, key, now, caller.passkey),
  );
}

/**
 * Checks that `member` may read/list every key whose `values_meta` entry differs between `beforeConfig` and
 * `afterConfig` (used by `change.undo` and `card.remove_capability`, which must refuse rather than silently drop
 * hidden keys).
 */
function requireSeesChangedMetaKeys(
  graph: Graph,
  caller: Caller,
  card: Card,
  beforeConfig: JsonObject | null,
  afterConfig: JsonObject | null,
  now: number,
): void {
  const entries = (value: unknown) => (isJsonObject(value) ? value : {});
  const before = entries(beforeConfig?.["keys"]);
  const after = entries(afterConfig?.["keys"]);
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const key of keys)
    if (canonicalJson(before[key]) !== canonicalJson(after[key]))
      requireSeesKey(graph, caller, card, key, now);
}

/** Refuses somebody who may not name `key`. Whom their passkey lets name it reads that, so a page asks for it. */
function requireSeesKey(graph: Graph, caller: Caller, card: Card, key: string, now: number): void {
  const sees = (passkey: boolean) => seesKey(graph, caller.memberId, card.id, key, now, passkey);
  if (sees(caller.passkey ?? false)) return;
  const member = graph.members.get(caller.memberId);
  if (member?.kind === "leaf" && canUsePasskey(member.verifier) && sees(true))
    throw new OpFailure("passkey", "Confirm with your passkey.", [
      { ...cardTarget(card.id), level: "control", op: "secrets.list" },
    ]);
  throw new OpFailure(
    "refused",
    `Only a Member who may list the keys of ${card.id} (secrets.list) or read ${key} changes the metadata of ${key}.`,
  );
}

/**
 * The `values_meta` config that a write keeps (`writeValuesMeta`). A caller who may not list the keys of the card sees
 * only the metadata of the keys that it reads (`shownCard`), so its write changes only those. Any other key in the write
 * is refused, even one equal to the stored entry: else a caller could guess the metadata of a key that it may not name
 * and learn from the answer whether the guess was right.
 */
function keyMetaWrite(graph: Graph, caller: Caller, card: Card, config: JsonObject, now: number): JsonObject {
  const keys = config["keys"];
  for (const key of isJsonObject(keys) ? Object.keys(keys) : [])
    requireSeesKey(graph, caller, card, key, now);
  return writeValuesMeta(capabilityConfig(card, "values_meta") ?? {}, config) as JsonObject;
}

/** The card of a configured zone stays: installed and attached zones both use `syncZoneCards`. */
function zoneCardStays(graph: Graph, cardId: CardId, zones: readonly string[]): void {
  const card = graph.cards.get(cardId);
  if (card === undefined || !isZoneCard(card)) return;
  const zone = zoneOfCard(cardId);
  if (zones.some((each) => each.trim().toLowerCase() === zone))
    throw invalid(
      `The zone card of ${zone} stays while ${zone} is a zone of kitshn. Review publishing domains in Settings → Infrastructure.`,
    );
}

/** Ops that a closed `pull_request` run (no `refs/pull/<n>/merge` ref in its OIDC token) may run on a preview card. */
const CLOSED_PR_TEARDOWN_OPS = new Set<string>(PREVIEW_REMOVALS);

/**
 * A merged or closed `pull_request` OIDC token has `ref = refs/heads/<base>`, so `oidcPr` is null while `oidcEvent`
 * is `"pull_request"` and `oidcHeadRef` holds the signed source branch (`head_ref`). Allow teardown of a preview card
 * when `oidcHeadRef` matches the `headRef` recorded at preview creation, or when `headRef` is absent on a pre-fix
 * preview card (remove the missing-`headRef` fallback once pre-fix preview cards are gone).
 */
export function canClosedPrTearDown(
  caller: { readonly oidcEvent?: string | null; readonly oidcHeadRef?: string | null },
  card: Pick<Card, "links">,
): boolean {
  if (caller.oidcEvent !== "pull_request") return false;
  const headRef = caller.oidcHeadRef ?? "";
  if (headRef === "") return false;
  const preview = previewLink(card);
  if (preview === null || typeof preview.config["pr"] !== "number") return false;
  const storedHeadRef = preview.config["headRef"];
  if (typeof storedHeadRef === "string" && storedHeadRef !== "") return storedHeadRef === headRef;
  return true;
}

const personNeeded = (op: string) =>
  new OpFailure(
    "passkey",
    `This needs a person with a passkey: call it on /op/passkey/${op}, or through a share that asks a person for approval.`,
    "in person",
  );

/**
 * What lets a call run now. `use` belongs into the transaction that writes, or that starts what cannot be taken back. It
 * is the only way to use the approval of a gate up, so a second call never runs on it.
 */
export interface Allowed {
  readonly kind: "run";
  /** The request that it runs on. null: a Wire covers the call outright. */
  readonly id: string | null;
  /** What the people who said yes read. */
  readonly page: { readonly spec: AskSpec; readonly readers: readonly MemberId[] } | null;
  readonly use: (at: number) => void;
  /** That page says something else than what the call does now: it ends, and the same call asks anew. */
  readonly again: () => Gated | null;
}
export type Gated = { readonly kind: "ask"; readonly outcome: OpOutcome } | Allowed;
/** A Wire covers it. */
const COVERED: Allowed = { kind: "run", id: null, page: null, use: () => {}, again: () => null };

/** Something that acts for a member, such as a button or an event. Approvals that the member opened are not for it. */
const notInPerson = (caller: Caller) =>
  Boolean(caller.plugin || caller.siteButton || caller.siteAction || caller.preview || caller.cause);

/** The page of `exec.ssh_key` names these two. `ssh-keygen -Y sign -n` takes any word. */
const SIGNS_FOR: ReadonlySet<string> = new Set(["git", "file"]);
/**
 * A signature on the approvals of `exec.ssh_key`: with the key and for the purpose of their page. The machine refuses
 * data that is something else. Nobody, one person or several, is asked for a single signature, because the other side does not wait that long.
 */
function signsWithKey(caller: Caller, input: unknown, { combined }: PluginRun): Gated | null {
  const { cardId, purpose, fingerprint, data } = isRecord(input) ? input : {};
  const requests = notInPerson(caller) ? null : combined?.();
  if (!requests || typeof cardId !== "string") return null;
  const use = keyUse(String(purpose), String(fingerprint));
  const [open] = requests.looks(
    caller,
    cardId,
    ({ terminal, from }) => terminal === "exec.ssh_key" && from === use,
  );
  if (open && purpose === "sshsig" && !SIGNS_FOR.has(sshsigNamespace(String(data)) ?? ""))
    throw new OpFailure(
      "refused",
      "These approvals are for signatures of git and of files. Some services take another one as a login.",
    );
  if (open) return { kind: "run", id: open.id, page: null, use: () => {}, again: () => null };
  const need: Requirement = { ...cardTarget(cardId as CardId), level: "control", op: SSH_SIGN_OP };
  if (!requests.covers(caller.memberId, [need])) return null;
  throw new OpFailure(
    "refused",
    "Nobody approved this key for this now. Start kitshn ssh-agent again: it asks first.",
  );
}

type Rule = ReturnType<typeof askableVerdict>;
/** Whether combined approvals ask nobody for this call. A look asks for the reads that it covers (`lookFirst`). */
export const asksNobody = (op: string, caller: Pick<Caller, "oidcRunId">) =>
  notAsked(op) !== undefined && !(isLook(op) && caller.oidcRunId !== undefined);
type Several = NonNullable<ReturnType<typeof severalOf>>;
/** `events.run on the machine studio`. A label can bring a machine that the caller does not see, so nothing names it. */
export function needText(
  graph: Graph,
  caller: Pick<Caller, "memberId">,
  { op, targetId }: Requirement,
  combined: Pick<DeployRequests, "sees"> | null | undefined,
): string {
  const card = graph.cards.get(targetId as CardId);
  if (!card || machinePlace(card) !== card.id) return `${op} on ${targetId}`;
  const seen = combined?.sees(caller.memberId, card.id) === true;
  return `${op} on ${seen ? `the machine ${card.id}` : "a machine that you do not see"}`;
}
/** What a request needs and says besides the call. A request from before kitshn asked here keeps its own lines. */
export const withPage = (
  several: Several | null,
  page: Page | null | undefined,
  graph: Graph,
  caller: Caller,
  combined: PluginRun["combined"],
): Several | null =>
  several &&
  ((call, rule) => {
    if (rule.verdict === "run" || !page) return several(call, rule);
    /** Whether the people whom the caller can ask can give all of this. */
    const give = (all: readonly Requirement[]) => combined?.()?.covers(caller.memberId, all) === true;
    const { check, needs, adds, ...own } = page;
    const said = call.inputs;
    const shown = adds
      ? { ...own, inputs: ((...by) => [...(said?.(...by) ?? []), ...adds(...by)]) satisfies Inputs }
      : own;
    if (!needs) {
      const beforeAsk = (asks: boolean) => {
        call.beforeAsk?.(asks);
        check?.();
      };
      return several({ ...call, ...shown, beforeAsk }, rule);
    }
    const requirements = withNeeds(call.requirements, needs);
    try {
      const asked = several({ ...call, ...shown, requirements, beforeAsk: check ?? call.beforeAsk }, rule);
      if (asked || !give(call.requirements)) return asked;
      // The operation knows what its caller may not see.
      call.beforeAsk?.(true);
      // Without its page nobody may be asked, because the page says what it can do and hides what is secret.
      const missing = needs.find((need) => !give([...call.requirements, need]));
      throw new OpFailure(
        "refused",
        missing
          ? `Nobody was asked. The people who approve this cannot give what it also needs: ${needText(graph, caller, missing, combined?.())}.`
          : "Nobody was asked, because nobody can give all that this needs.",
      );
    } catch (error) {
      if (!(error instanceof Unchanged)) throw error;
      return { kind: "ask", outcome: { result: { ok: true, data: error.data }, events: [] } };
    }
  });

/** An open request for a preview ends when another computer takes over the machine that its page names. */
function previewComputer(graph: Graph, input: unknown) {
  const { placeId } = graph.cards.get((input as { readonly cardId: CardId }).cardId) ?? {};
  const computer = placeId ? computerOf(graph, placeId as CardId) : undefined;
  return computer ? { computer } : {};
}

/** Where the code of a pull request runs, unless that is Cloudflare, and the cards whose keys it can get. */
function previewGets(sql: SqlStorage, graph: Graph, { memberId }: Caller, input: unknown, names: AskNames) {
  const app = graph.cards.get((input as { readonly cardId: CardId }).cardId);
  const placeId = app?.placeId;
  const { all, some } = keysOfPreviews(graph, memberId, Date.now(), store.keyKindsOfAll(sql));
  const called = (ids: readonly CardId[]) => ids.map((id) => names.card(id));
  return {
    machine: placeId && placeId !== PLACE_EDGE_ID ? names.card(placeId) : null,
    containers: app !== undefined && workloadDriver(app) === "compose",
    all: called(all),
    some: called(some),
  };
}

/** Combined approvals, for a call that the ordinary rule does not simply run. null: they do not serve this caller. */
export function severalOf(
  sql: SqlStorage,
  op: string,
  graph: Graph,
  caller: Caller,
  { identityRequest: login, combined, command }: Pick<PluginRun, "identityRequest" | "combined" | "command">,
) {
  if (isLook(op) && caller.oidcRunId === undefined) {
    if (notInPerson(caller)) return null;
    return (call: SeveralCall, rule: Rule): Gated | null => {
      // An open look says that the person may read. It says nothing about a view whose share asks somebody.
      const id =
        rule.verdict === "run" || call.forView ? null : combined?.()?.look(caller, call.requirements);
      return id ? { ...COVERED, id } : null;
    };
  }
  if (asksNobody(op, caller)) return null;
  const asker = { ...caller, ...asItself(caller) };
  /** An approval is missing, of one person or of several. */
  const asks = (call: SeveralCall, rule: Rule) => {
    if (rule.verdict === "refuse")
      return rule.reason === "missing" && (login || !("passkeyHelps" in rule && rule.passkeyHelps));
    if (rule.verdict !== "ask" || !(login || combined?.())) return false;
    if (call.asksOwner) return true;
    // Only a login of the page can verify, so without one the caller asks for what the passkey does not cover.
    const alone = { caller: caller.memberId, passkey: false };
    const rests = () =>
      askableVerdict(graph, alone, call.requirements, call.askable ?? [], Date.now(), requestedGrant(call));
    return !!login || rests().verdict === "ask";
  };
  // Where the people of a share hold too little for what it gives, an owner is asked in the old way.
  const orOwner = (call: SeveralCall, rule: Rule) => ({ ...call, ownerInstead: rule.verdict === "ask" });
  // The page of a login verifies people in place, also whoever gives the only approval.
  if (login)
    return (call: SeveralCall, rule: Rule) =>
      asks(call, rule) || command?.asked || severalWaits(login, caller, call)
        ? gateSeveral(login, asker, orOwner(call, rule), command)
        : null;
  if (caller.plugin !== null || caller.cause) return null;
  // Its run checks the number of the pull request itself, and nobody else sends exactly this call.
  /**
   * Whatever else a run of a pull request may ask, such as a read. The yes is for that pull request alone, because its
   * code reads the answer, and the main branch sends the same call.
   */
  const ofPullRequest = (call: SeveralCall): SeveralCall => ({
    ...call,
    hash: fingerprint(call.hash, ["pull request", caller.oidcPr ?? null]),
    lines: [
      line.power(`The code of pull request ${caller.oidcPr ?? "without a number"} gets the answer.`),
      line.change("This counts for this pull request only."),
      ...(call.lines ?? []),
    ],
    restartsRun: true,
  });
  if (caller.preview)
    return PREVIEW_OPS.includes(op)
      ? (call: SeveralCall, rule: Rule) =>
          asks(call, rule)
            ? (combined?.()?.gate(
                { ...asker, preview: false },
                {
                  ...orOwner(call, rule),
                  ...(op === PREVIEW_OP && {
                    inputs: ((...by) => [
                      ...(call.inputs?.(...by) ?? []),
                      ...previewSays(
                        callerRepo(graph, caller.memberId),
                        caller.oidcHeadRef,
                        previewGets(sql, graph, caller, call.typed, by[0]),
                        suggestsShare(call.typed),
                        call.asksOwner,
                      ),
                    ]) satisfies Inputs,
                  }),
                  ...previewComputer(graph, call.typed),
                  restartsRun: true,
                  // A newer push of the same pull request takes its place.
                  recipe: { key: previewKey(call.typed), names: ["preview"] },
                },
                command,
              ) ?? null)
            : null
      : (call: SeveralCall, rule: Rule) =>
          rule.verdict === "ask" && asks(call, rule)
            ? (combined?.()?.gate(
                { ...asker, preview: false },
                ofPullRequest(orOwner(call, rule)),
                command,
              ) ?? null)
            : null;
  if (caller.memberId === EVERYONE_MEMBER_ID) return null;
  const gate = (call: SeveralCall, rule: Rule) =>
    asks(call, rule) ? (combined?.()?.gate(asker, orOwner(call, rule), command) ?? null) : null;
  return caller.siteButton
    ? (call: SeveralCall, rule: Rule) => pressed(caller, () => gate(call, rule))
    : gate;
}

/** Tells a prepared button about the request to several people that its press made, or runs on. */
function pressed({ siteAction }: Caller, gate: () => Gated | null): Gated | null {
  const gated = gate();
  if (!siteAction || !gated) return gated;
  const { action, approval } = siteAction;
  if (gated.kind === "ask") {
    if ("askId" in gated.outcome.result) action.asked(gated.outcome.result.askId);
    return gated;
  }
  if (approval !== null && approval !== gated.id)
    throw new OpFailure("refused", "The button approval changed.");
  action.started(gated.id ?? undefined);
  return { ...gated, again: () => pressed({ siteAction } as Caller, gated.again) };
}

/**
 * What a new page needs of the people whom its caller can ask. `lent`: the zone of its address, where only one of them
 * may use it. `requirements: null`: nobody can say yes to it, so the ordinary way answers.
 */
function lentToPage(
  graph: Graph,
  caller: Caller,
  needs: readonly Requirement[],
  askable: readonly Requirement[],
  now: number,
  { combined }: Pick<PluginRun, "combined">,
): { readonly requirements: readonly Requirement[] | null; readonly lent: readonly Requirement[] } {
  const requests = notInPerson(caller) ? null : combined?.();
  const covers = (needs: readonly Requirement[]) => requests?.covers(caller.memberId, needs) === true;
  const asker = { caller: caller.memberId, passkey: caller.passkey };
  // One approver who can give everything is enough, so nobody of another share is asked.
  const one = askableVerdict(graph, asker, needs, askable, now).verdict === "ask";
  const covered = (need: Requirement) => {
    const { verdict } = evaluateRule(graph, { ...asker, requirements: [need] }, now);
    return verdict === "run" || (one ? verdict === "ask" : covers([need]));
  };
  const page = needs.filter((need) => !askable.includes(need));
  const may = lender(graph, caller.memberId, requests?.answerers(caller.memberId, page) ?? []);
  const lent = askable.filter((need) => !covered(need) && lends(may, graph, need, now));
  const requirements = [...page, ...askable.filter((need) => !lent.includes(need))];
  return { requirements: covers(requirements) ? requirements : null, lent };
}
/**
 * K-2006: the right to open a port on a machine, where a card needs it. Whoever approves the port lends it, as for the
 * zone of a page. Nobody lends the right to run a command there.
 */
const portNeeds = (requirements: readonly Requirement[]) =>
  requirements.length > 1 ? requirements.filter(({ op }) => op === "exec.forward") : [];
/** Those of `ports` that a request of one person may name: that person has to hold them. */
const askablePorts = (
  graph: Graph,
  { memberId, passkey }: Pick<Caller, "memberId" | "passkey">,
  requirements: readonly Requirement[],
  ports: readonly Requirement[],
  now: number,
) => {
  if (ports.length === 0) return {};
  const rest = requirements.filter((need) => !ports.includes(need));
  const rule = evaluateRule(graph, { caller: memberId, passkey, requirements: rest }, now);
  const holds = (caller: MemberId) =>
    evaluateRule(graph, { caller, passkey: true, requirements: ports }, now).verdict === "run";
  const asked = rule.verdict === "ask" ? rule.pending.flatMap(({ approvers }) => approvers) : [];
  return asked.some((approver) => [...leavesOf(graph, approver)].some(holds)) ? { askable: ports } : {};
};
/** The gate names the zones apart (`askable`), and a request of several people says who lends them. */
const pageOfSeveral = (
  several: Several | null,
  page: ReturnType<typeof lentToPage> | null,
): Several | null =>
  several && page?.requirements
    ? (call, rule) => several({ ...call, requirements: page.requirements!, lent: page.lent }, rule)
    : several;

/**
 * Why kitshn asks nobody for this, where one approver would do: nothing asks in the old way any more. A request from
 * before is still answered there.
 */
function asksNoOne(
  graph: Graph,
  caller: Pick<Caller, "memberId" | "siteButton" | "from">,
  call: Parameters<typeof requestedGrant>[0] & {
    readonly op: string;
    readonly hash: string;
    readonly requirements: readonly Requirement[];
    readonly askable?: readonly Requirement[];
  },
  now: number,
): OpFailure | null {
  const verdict = (passkey: boolean) =>
    askableVerdict(
      graph,
      { caller: caller.memberId, passkey },
      call.requirements,
      call.askable ?? [],
      now,
      requestedGrant(call),
    ).verdict;
  // No request can hold the passkey of somebody whom no login names. A page on another address never has one.
  if (verdict(false) !== "ask") {
    if (verdict(true) !== "ask" || !isPerson(graph, caller.memberId)) return null;
    return refused({
      reason: "no-login-to-verify",
      from: caller.siteButton ? "button" : (caller.from ?? "program"),
    });
  }
  return call.op === "cf-app.logs_live" ? refused({ reason: "no-live-logs" }) : null;
}

/**
 * Whether the caller holds what they set up only with their passkey. Each run comes without one, so their verification
 * goes into a request that the runs rest on, as the approvals of several people do (standing.ts).
 */
const restsOnPasskey = (sql: SqlStorage, caller: Caller, call: PreparedCall, now: number) =>
  laterOnPasskey(loadGraph(sql), caller, laterOf(caller, call), now);
const laterOf = ({ memberId }: Caller, { op, input }: PreparedCall) =>
  op.several?.runsLater?.(input, memberId) ?? [];
/** All of these, each once. */
const withNeeds = (some: readonly Requirement[], more: readonly Requirement[]) => [
  ...new Map([...some, ...more].map((need) => [canonicalJson(need), need])).values(),
];
const laterOnPasskey = (
  graph: Graph,
  { memberId }: Caller,
  requirements: readonly Requirement[],
  now: number,
): boolean => {
  if (requirements.length === 0) return false;
  const runs = (passkey: boolean) =>
    evaluateRule(graph, { caller: memberId, passkey, requirements }, now).verdict === "run";
  return !runs(false) && runs(true);
};

const withoutPasskey = ({ passkeyAt: _at, lately: _lately, device: _device, ...rest }: Caller): Caller => ({
  ...rest,
  passkey: false,
});

/** With a passkey alone it runs, so whoever calls verifies (`verifyFirst`), and nobody else is asked. */
const passkeyRuns = (
  graph: Graph,
  caller: MemberId,
  rule: Rule,
  call: {
    requirements: readonly Requirement[];
    askable?: readonly Requirement[];
    share?: Share;
    requestedWire?: OpInput<"wire.set">;
    /** How long a passkey counts from now on, for each share that follows it. */
    passkeyAge?: number | undefined;
  },
  now: number,
) =>
  rule.verdict === "refuse" &&
  rule.reason === "missing" &&
  rule.passkeyHelps &&
  askableVerdict(
    graph,
    { caller, passkey: true },
    call.requirements,
    call.askable ?? [],
    now,
    requestedGrant(call),
  ).verdict === "run";

/**
 * The call of a request that the share of a view asks for. Its person needs nobody, so the yes is for this view alone, and
 * another view asks whom its own share names.
 */
const hashForView = (call: { readonly hash: string }, { view }: Pick<Caller, "view">): string =>
  fingerprint(call.hash, ["view", view!]);

/**
 * Who calls, for a look at the view. Where their own shares want a passkey that their page can still ask for, their own rule
 * asks for it, after the question of the view. So the view answers as if they had it, and the call runs only once they do.
 */
const throughView = (
  graph: Graph,
  caller: Caller,
  {
    requirements,
    askable = [],
    grant,
  }: ViewNeeds & { readonly askable?: readonly Requirement[] | undefined },
  now: number,
): Caller => {
  const { memberId, passkey, verifies } = caller;
  if (!verifies || passkey || !waitsForPerson(graph, caller, { requirements, grant }, now)) return caller;
  const page = { ...actingPage(), person: memberId, passkey };
  const own = askableVerdict(graph, { caller: memberId, passkey, page }, requirements, askable, now, grant);
  return own.verdict === "refuse" && own.reason === "missing" && own.passkeyHelps
    ? { ...caller, passkey: true }
    : caller;
};
/** `checkView` for a call that may still verify its person. */
const checkCaller = (
  graph: Graph,
  caller: Caller,
  needs: Parameters<typeof throughView>[2],
  now: number,
): ReturnType<typeof checkView> => checkView(graph, throughView(graph, caller, needs, now), needs, now);

/** Whether this caller pauses or resumes without anybody else. Then nothing outside of kitshn may hold the call up. */
const pausesAlone = (graph: Graph, call: AnyCall, { memberId, passkey }: Caller, now: number) => {
  if (call.op !== "pause.set") return false;
  const requirements = requirementsOf(graph, call);
  const rule = askableVerdict(graph, { caller: memberId, passkey }, requirements, [], now);
  return rule.verdict === "run" || passkeyRuns(graph, memberId, rule, { requirements }, now);
};

/**
 * Why a run that is not of the default branch may not use one of these cards at level `use`, or null: one of a pull
 * request uses only its own preview, and any other none. The card of a domain counts only for the address of that preview,
 * and a repository card for reading its code. Level `view` stays as the shares of the repository say.
 */
function previewOnly(
  graph: Graph,
  caller: Caller,
  { op, requirements }: { readonly op: string; readonly requirements: readonly Requirement[] },
): OpFailure | null {
  if (!caller.preview || op === "github.mint_token" || op === "deploy.preview_ensure") return null;
  const pr = caller.oidcPr ?? null;
  for (const { level, targetKind, targetId } of requirements) {
    if (level !== "use") continue;
    const card = targetKind === "card" ? graph.cards.get(targetId) : undefined;
    if (
      card &&
      (isZoneCard(card) || (pr !== null && isPreviewOf(graph, card, pr, caller.oidcRepoId ?? null)))
    )
      continue;
    const instead = op.includes(".logs") ? "Read the logs of its preview" : "Use its preview";
    return new OpFailure(
      "refused",
      pr === null
        ? (caller.wrongRef ??
            `Only a run that may deploy production can use ${targetId}. A run that a comment or another workflow starts cannot.`)
        : `A pull request run (#${pr}) can use only its own preview card, not ${targetId}. ${instead}, or run this step on the main branch.`,
    );
  }
  return null;
}

/**
 * The one rule and the Ask lifecycle of a call: the Ask to answer with, or the approval that the run uses (null when
 * a Wire covers the call outright). A refusal throws.
 */
export function gate(...call: Parameters<typeof decideCall>): Gated {
  const [, , { onlyOn }] = call;
  const gated = decideCall(...call);
  // kitshn sends a stored call for exactly its approvals. On another share by now, its caller has to send it again.
  if (onlyOn !== undefined && gated.kind === "run" && gated.id !== onlyOn)
    throw new OpFailure("refused", ANOTHER_SHARE);
  return gated;
}
function decideCall(
  storage: Storage,
  graph: Graph,
  caller: Caller,
  call: {
    op: string;
    text: string;
    hash: string;
    requirements: readonly Requirement[];
    after: Aftermath;
    /** As in `gateDeployEnsure`: what the caller may lack and still ask for. */
    askable?: readonly Requirement[];
    publish?: AskSpec["publish"];
    sameCall?: string;
    fields?: AskSpec["fields"];
    recheckOnly?: boolean;
    onAsk?: (id: string) => void;
    /** What the call sends, in the words of its contract. The op may not leave it out. */
    inputs?: Inputs;
    /** Where `text` says the card or the Room by its id (`askText`). */
    spots?: readonly AskSpot[];
    /** The call reaches a page, which asks its person. The gate says here that a share wants that. */
    asksThere?: () => void;
    named?: (names: AskNames) => string;
    oneTimeReview?: () => Reviewed;
    /** The map as this call would leave it, or why it cannot work. Only a new request runs it. */
    tryOut?: (() => Graph) | undefined;
    /** The app of a deploy. */
    deploys?: SeveralCall["deploys"];
    reads?: SeveralCall["reads"];
    /** The op's `joins` for this call. */
    joins?: () => readonly MemberId[];
    /** Who gets more by it, so they do not approve it. */
    gains?: () => readonly MemberId[];
    /** It makes the conditions of shares easier. */
    eases?: boolean;
    /**
     * The map as this call leaves it, or makes it later. `written`: `commit` checks it too, so a call that runs at once
     * tries nothing out before.
     */
    makes?: { readonly map: () => Graph | null; readonly back?: boolean; readonly written?: true };
    /** The op's `beforeAsk`: refuses what no approval of this call can grant, before any Ask or approval lookup. */
    beforeAsk?: (asks: boolean) => void;
    oneUse?: boolean;
    /** The op's `personPasskey` for this call. */
    personPasskey?: boolean | "asks";
    /**
     * An agent or a repository whose Wires cover the call asks the closest person who fully holds its target and this
     * too. They need no passkey for it.
     */
    asksPerson?: readonly Requirement[];
    /** Only redacted, server-computed effects. Never forward caller-provided text here. */
    lines?: readonly AskLine[];
    headline?: string | Headline;
    brings?: AskSpec["brings"];
    gained?: Proposal["gained"] | null;
    wire?: string;
    /** Throws where the shares of this call give more than its caller holds, once they give their passkey. */
    givesTooMuch?: () => void;
    requestedWire?: OpInput<"wire.set">;
    /** How long a passkey counts from now on, for each share that follows it. */
    passkeyAge?: number | undefined;
    share?: Share;
    wireChange?: OpInput<"wire.set">;
    memberChange?: OpInput<"member.set"> | OpInput<"member.delete">;
    /** As in `Describing`. */
    typed?: unknown;
    /** K-1780: the call that an approval of a new Ask starts (exec.ts). */
    run?: ApprovedRun;
    /** The call that several people start with their last approval. */
    sends?: SeveralCall["starts"];
    looks?: SeveralCall["looks"];
    computer?: AskSpec["computer"];
    command?: Describing["command"];
    found?: Found | undefined;
    /** The verification of the caller goes into a request, because something runs by itself on it (`restsOnPasskey`). */
    keepsPasskey?: boolean;
  },
  paused: boolean,
  now: number,
  command?: Command,
  several?: ReturnType<typeof severalOf>,
): Gated {
  if (call.oneTimeReview && caller.memberId === EVERYONE_MEMBER_ID)
    throw new OpFailure("refused", "Sign in first.");
  // Whoever pressed a button that kitshn presses again can be gone since its first look (`pressRun`).
  if (caller.siteAction?.approval && caller.current?.() === false)
    throw refused({ reason: "request-closed", state: "stale" });
  const scoped = siteButtonRefusal(graph, caller, call.requirements, now);
  if (scoped !== null) throw scoped;
  // Before anybody is asked, and again for each call that goes on after an approval.
  const viewNeeds = { requirements: call.requirements, askable: call.askable, grant: requestedGrant(call) };
  let viewAsks = checkCaller(graph, caller, viewNeeds, now);
  const { pressed: by, siteButton } = caller;
  if (siteButton) {
    // Only its button may start it: the rules of the Site count again then (`pressRun`).
    const { run: _run, ...rest } = call;
    call = rest;
  }
  if (by && siteButton) {
    const { inputs } = call;
    call = {
      ...call,
      inputs: (names, titled, sees) => [
        line.change(
          said`${
            sees(cardTarget(by.site))
              ? said`The page ${names.card(by.site)}`
              : said`A page that you do not see`
          } asks for this as ${names.member(caller.memberId)}, with the button ${by.button}. ${names.member(siteButton.grantedBy)} set it up.`
            .text,
        ),
        ...(inputs?.(names, titled, sees) ?? []),
      ],
    };
  }
  // Undo and others reach a card that the call does not name.
  for (const { targetKind, targetId } of call.requirements) {
    const problem = targetKind === "card" ? previewProblem(graph, caller, call.op, targetId, now) : null;
    if (problem) throw problem;
  }
  // Pull-request OIDC runs (`caller.preview`) may control only their own PR preview card, never prod cards or
  // another PR's preview. `deploy.preview_ensure` / `deploy.preview_remove` enforce their own parent + PR checks.
  if (caller.preview && call.op !== "deploy.preview_ensure" && call.op !== "deploy.preview_remove") {
    // Direct value reads (`secrets.read`, `values.read`, `secrets.inject`) need `control` only to name the key: the
    // secrets plugin applies the preview rules of each key itself (`allowInPreviews`, preview values), so a preview
    // may read where its Wires reach without letting `site.configure` bind blocked keys.
    const isDirectValueReadCall =
      call.op === "secrets.read" || call.op === "values.read" || call.op === "secrets.inject";
    const controlNeeds = call.requirements.filter(
      (requirement) =>
        requirement.level === "control" && !(isDirectValueReadCall && isValueReadOp(requirement.op)),
    );
    if (controlNeeds.length > 0) {
      if (caller.oidcPr === undefined || caller.oidcPr === null) {
        if (
          !CLOSED_PR_TEARDOWN_OPS.has(call.op) ||
          caller.oidcEvent !== "pull_request" ||
          (caller.oidcHeadRef ?? "") === ""
        )
          throw new OpFailure(
            "refused",
            caller.wrongRef ?? "A pull request run without a pull request number cannot control cards.",
          );
        for (const need of controlNeeds) {
          if (need.targetKind !== "card")
            throw new OpFailure("refused", `A pull request run cannot control ${targetKey(need)}.`);
          const card = graph.cards.get(need.targetId);
          if (card === undefined) throw new OpFailure("not-found", `No card ${need.targetId}.`);
          if (!canClosedPrTearDown(caller, card))
            throw new OpFailure(
              "refused",
              `A closed pull request run (${caller.oidcHeadRef}) can tear down only its own preview card, not ${need.targetId}.`,
            );
        }
      } else {
        for (const need of controlNeeds) {
          if (need.targetKind !== "card")
            throw new OpFailure("refused", `A pull request run cannot control ${targetKey(need)}.`);
          const target = graph.cards.get(need.targetId);
          const isOwnPreview =
            target !== undefined && isPreviewOf(graph, target, caller.oidcPr, caller.oidcRepoId ?? null);
          if (!isOwnPreview)
            throw new OpFailure(
              "refused",
              `A pull request run (#${caller.oidcPr}) can control only its own preview card, not ${need.targetId}.`,
            );
        }
      }
    }
  }
  const other = previewOnly(graph, caller, call);
  if (other) throw other;
  if (call.asksThere && asksReachedPage(graph, caller, call.requirements, now)) {
    call.asksThere();
    // The page asks its person before it does anything. Nothing here ran for them yet, and nothing is kept.
    sayYes();
  }
  if (atPage(graph, caller, call.requirements, viewAsks, now)) {
    // A question comes before a change. A call that only looks needs none, and its contract says so.
    if (leavesNothing(call.after)) sayYes();
    else confirmAtPage(storage, graph, caller, call, now, several);
    viewAsks = checkCaller(graph, caller, viewNeeds, now);
  }
  const page = saidYesNow() ? { ...SAID_YES, person: caller.memberId, passkey: caller.passkey } : undefined;
  const asker = { caller: caller.memberId, passkey: caller.passkey, ...(page && { page }) };
  const gives = requestedGrant(call);
  const bare = askableVerdict(graph, asker, call.requirements, call.askable ?? [], now, gives);
  // Nobody is asked for what runs at once.
  const { makes } = call;
  const giver = { memberId: caller.memberId, passkey: caller.passkey, said: saidYesNow() };
  const back = makes?.back === true;
  if (call.eases && !caller.over && bare.verdict === "run") holdAll(graph, [giver], now);
  if (makes && !caller.over && bare.verdict === "run" && (!makes.written || command?.asked)) {
    const next = makes.map();
    if (next) giveNoMore(graph, next, [giver], back, now);
  }
  const next = makes && !caller.over && bare.verdict !== "run" ? makes.map() : null;
  if (next) viewGivesNoMore(graph, next, caller, now);
  const approvers = next
    ? approversOfGifts(graph, next, giver, back, now)
    : call.eases && !caller.over && bare.verdict !== "run"
      ? approversOfKitshn(graph, giver, now)
      : null;
  // One person gives all of it. Several people can hold it together, which `gateSeveral` looks at.
  const weak = approvers && bare.verdict === "ask" ? approvers.tooLittle : [];
  // Nobody whom one share names alone holds enough for easier conditions. `gateSeveral` looks whether several people do.
  const together =
    call.eases === true &&
    weak.length > 0 &&
    askableVerdict(graph, asker, call.requirements, call.askable ?? [], now, gives, weak).verdict ===
      "refuse";
  const less = together ? [] : weak;
  const gains = bare.verdict === "run" ? [] : [...(call.gains?.() ?? []), ...less];
  const rule =
    gains.length === 0
      ? bare
      : askableVerdict(graph, asker, call.requirements, call.askable ?? [], now, gives, gains);
  if (next && less.length > 0 && bare.verdict === "ask" && rule.verdict === "refuse")
    giveNoMore(graph, next, [giver], back, now);
  /** The caller may do it, or ask for it, and gives too much by it. */
  const owner = caller.over ? askOwner(graph, call.requirements, now) : null;
  if (owner && pickApprover(owner.pending) === null) throw refused({ reason: "gives-more-than-held" });
  const verifies = !owner && !call.keepsPasskey && passkeyRuns(graph, asker.caller, rule, call, now);
  const personAsks =
    (call.personPasskey === "asks" || call.asksPerson !== undefined) &&
    rule.verdict === "run" &&
    !isPerson(graph, caller.memberId);
  const person = personAsks ? askPerson(graph, call.requirements, now, call.asksPerson) : null;
  /** The share of the view names somebody who says yes first, where the person may do it alone. */
  const forView = viewAsks && pickApprover(viewAsks.pending);
  if (viewAsks && (forView === null || bare.verdict !== "run" || owner || person))
    throw refused({ reason: "view-asks-too", view: viewName(graph, caller.view!, caller.memberId) });
  const asked = viewAsks ?? owner ?? person ?? rule;
  const nearest = person && call.asksPerson ? pickApprover(person.pending) : null;
  const gated =
    asked.verdict === "run" || verifies
      ? null
      : (several?.(
          {
            ...call,
            ...(approvers && !owner ? { proves: approvers.provers } : {}),
            personPasskey: false,
            gaining: gains,
            ...(approvers && (bare.verdict === "refuse" || together) ? { approvers } : {}),
            ...(personAsks || owner ? { asksOwner: true as const } : {}),
            ...(nearest ? { nearest } : {}),
            ...(forView ? { asksOwner: true as const, forView, hash: hashForView(call, caller) } : {}),
            ...(owner ? { owner: true as const } : {}),
            ...(call.sends && !notInPerson(caller) ? { starts: call.sends } : {}),
          },
          asked,
        ) ?? null);
  if (gated) return gated;
  if (viewAsks)
    throw refused({ reason: "view-asks-too", view: viewName(graph, caller.view!, caller.memberId) });
  if (!owner && rule.verdict === "refuse" && bare.verdict === "ask")
    throw new OpFailure("refused", ONLY_GAINERS);
  const noOne = verifies || rule.verdict === "run" ? null : asksNoOne(graph, caller, call, now);
  if (noOne) throw noOne;
  // Each read asks with `card.look` (`lookFirst`), so what comes here is not part of it.
  if (
    rule.verdict === "ask" &&
    isLook(call.op) &&
    caller.oidcRunId === undefined &&
    (!notInPerson(caller) || caller.siteButton)
  )
    throw refused({ reason: caller.siteButton ? "look-by-button" : "nothing-to-look-at" });
  const ruled = owner ?? rule;
  if (ruled.verdict === "refuse") {
    // A passkey step-up would only lead to the same refusal that `beforeAsk` gives now.
    if (ruled.reason === "missing" && ruled.passkeyHelps) {
      call.beforeAsk?.(false);
      // Nobody gives their passkey just to hear that they give too much. Whoever can ask somebody else did so above.
      const proved = { ...asker, passkey: true };
      if (askableVerdict(graph, proved, call.requirements, call.askable ?? [], now, gives).verdict === "run")
        call.givesTooMuch?.();
    }
    const refused = refusal(storage.sql, graph, caller.memberId, ruled, call.op, now, call.share, call.typed);
    const verify = call.personPasskey ? "in person" : { ...call, personPasskey: false };
    throw refused.verify ? new OpFailure(refused.code, refused.message, verify) : refused;
  }
  // A refused caller cannot learn which identities are managed. An Ask must still describe a possible change.
  const input = call.memberChange;
  if (input && "kind" in input) {
    const logins = input.kind === "identity" ? (input.add ?? []) : [];
    if ([input.memberId, ...logins].some((id) => oauthMember(graph, id))) throw invalid(oauthRefusal);
    if (input.kind === "leaf") loginGiven(input, graph.members.get(input.memberId as MemberId));
  }
  const needsPerson =
    !!call.personPasskey && !(caller.passkey && !caller.lately && isPerson(graph, caller.memberId));
  const verdict = person ?? ruled;
  if (verdict.verdict === "run") {
    if (needsPerson) throw personNeeded(call.op);
    command?.requireExactAsk(undefined);
    if (caller.siteAction?.approval) {
      const { action, approval: request, notNeeded } = caller.siteAction;
      if (!notNeeded(request)) throw new OpFailure("refused", "The button approval changed.");
      action.started(request);
      return COVERED;
    }
    caller.siteAction?.action.started();
    return COVERED;
  }
  // Nobody could judge a request when nobody knows who sent it.
  if (caller.memberId === EVERYONE_MEMBER_ID) throw new OpFailure("refused", "Sign in to ask.");
  call.beforeAsk?.(true);
  if (call.requestedWire) validateRequestedWire(graph, call.requestedWire, now);
  if (call.op === "organize.createRoomAndMove" && !organizeApprover(verdict.pending))
    throw new OpFailure("refused", "No approver covers every part of this change.");
  // Before the approval lookup: a call with no Ask allowed must not spend the approval of the real call.
  if (caller.ask.noAsk) throw new OpFailure("approval", NO_ASK_MESSAGE);
  if (caller.ask.repeats) throw new OpFailure("approval", GONE_MESSAGE);
  if (caller.siteAction?.approval) throw new OpFailure("refused", "The button approval is no longer valid.");
  if (call.recheckOnly) throw new OpFailure("refused", "Site approval changed during validation.");
  if (paused) throw new OpFailure("paused", PAUSED_ASK_MESSAGE);
  throw nobodyAsked(graph, caller, call.op, verdict.pending, needsPerson);
}

/** Why a call that needs an approval asked nobody. What several people can answer never comes here (`severalOf`). */
function nobodyAsked(
  graph: Graph,
  { memberId }: Pick<Caller, "memberId">,
  op: string,
  pending: AskVerdict["pending"],
  needsPerson = false,
): OpFailure {
  const people = (id: MemberId) =>
    [...leavesOf(graph, id)].some((leaf) => leaf !== memberId && isPerson(graph, leaf));
  // An approver without a person is no approver here.
  if (needsPerson && pending.some(({ approvers }) => !approvers.some(people))) return personNeeded(op);
  if (pickApprover(pending) === null)
    return new OpFailure("refused", "No common approver covers every requirement.");
  return refused({ reason: "approvals-missing" });
}

/** Whether a share of a caller without a page asks the person at the page that this call reaches (`OpBase.reachesPage`). */
function asksReachedPage(
  graph: Graph,
  { memberId, passkey, page }: Caller,
  requirements: readonly Requirement[],
  now: number,
): boolean {
  if (page || saidYesNow()) return false;
  const at = { ...NO_YES, person: memberId, passkey };
  const own = evaluateRule(graph, { caller: memberId, passkey, requirements, page: at }, now);
  return own.verdict === "ask" && own.atPage !== undefined;
}

/** Whether a share of the view, or one of the person themselves, asks the person at the page for this. */
function atPage(
  graph: Graph,
  caller: Caller,
  requirements: readonly Requirement[],
  viewAsks: Ask | null,
  now: number,
): boolean {
  if (viewAsks?.atPage) return true;
  const { memberId, passkey, page } = caller;
  if (!page || saidYesNow()) return false;
  const at = { ...NO_YES, person: memberId, passkey };
  const own = evaluateRule(graph, { caller: memberId, passkey, requirements, page: at }, now);
  return own.verdict === "ask" && own.atPage !== undefined;
}

/**
 * Goes on with the yes of the person at the page, or throws the question. It comes before anybody else is asked, and after
 * a try, so nobody confirms what cannot work. A request that they confirmed when it was made needs no second yes.
 */
function confirmAtPage(
  storage: Storage,
  graph: Graph,
  caller: Caller,
  call: Parameters<typeof decideCall>[3],
  now: number,
  several: ReturnType<typeof severalOf> | undefined,
): void {
  const { sql } = storage;
  const { memberId, view = null, page } = caller;
  const kept = (id: string | null | undefined) =>
    typeof id === "string" && operationReference(sql, id)?.said === (view ?? memberId);
  if (kept(caller.onlyOn)) return sayYes();
  if (!page) throw refused({ reason: "asks-at-page" });
  // It cannot work, or it would give more than the view holds, so nobody reads a question about it.
  asIfSaid(() => call.beforeAsk?.(false));
  const finished = asIfSaid(() => call.tryOut?.() ?? call.makes?.map() ?? undefined);
  const needs = { requirements: call.requirements, askable: call.askable, grant: requestedGrant(call) };
  if (finished) viewGivesNoMore(graph, finished, throughView(graph, caller, needs, now), now, true);
  // After the yes, another share of the view can still ask somebody. Then their request is the one to look for.
  const then = asIfSaid(() => checkCaller(graph, caller, needs, now));
  const plain = {
    ...call,
    personPasskey: false,
    ...(then && pickApprover(then.pending) !== null
      ? { asksOwner: true as const, hash: hashForView(call, caller) }
      : {}),
  };
  let spec: (AskSpec & Classified) | undefined;
  let open: string | null = null;
  const asks = { verdict: "ask", pending: [] } as const;
  // The ways that add to the page of a request add to this one too.
  several?.({ ...plain, describes: { finished, tell: (told, id) => ([spec, open] = [told, id]) } }, asks);
  spec ??= describeAsk(
    sql,
    graph,
    { ...caller, ask: NO_ASK_HINT },
    plain,
    [memberId],
    call.op,
    now,
    finished,
  );
  if (kept(open)) return sayYes();
  const { text, command, requirements } = spec;
  const decision = decisionOf(spec);
  askAtPage(
    graph,
    caller,
    { op: call.op, hash: call.hash, text, decision, requirements, ...(command ? { command } : {}) },
    now,
  );
  sayYes();
}

/** What a question says, and what it is about. */
interface Asking extends Pick<PageQuestion, "op" | "text" | "decision"> {
  readonly command?: unknown;
  readonly hash: string;
  readonly requirements: readonly Requirement[];
}
/** What a decision says, whatever the order: a change that makes several shares gives them new IDs on each try. */
const inAnyOrder = ({ lines, things, ...rest }: PageQuestion["decision"]) => {
  const sorted = (all: readonly unknown[]) => all.map((each) => canonicalJson(each as never)).sort();
  return {
    ...rest,
    lines: sorted(
      lines.map(({ of, ...line }) => ({ ...line, ...(of !== undefined && { of: things?.[of] }) })),
    ),
    things: sorted(things ?? []),
  };
};
/** Returns with the yes of the person at the page to exactly this, or throws the question. */
export function askAtPage(
  graph: Graph,
  caller: Pick<Caller, "memberId" | "view" | "page">,
  { op, hash, text, decision, command, requirements }: Asking,
  now: number,
): void {
  const { memberId, view = null, page } = caller;
  if (!page) throw refused({ reason: "asks-at-page" });
  const first = requirements[0]!;
  const target = {
    kind: first.targetKind,
    name: seesTarget(graph, memberId, asTarget(first), now)
      ? placeName(graph, asTarget(first))
      : "something that you do not see",
  };
  const says = canonicalJson([target, inAnyOrder(decision), text, command ?? null] as never);
  const bound: Bound = { op, hash, caller: memberId, view, page, says, requirements };
  if (saidYesTo(graph, bound, now)) return;
  throw new AsksAtPage({
    change: questionOf(graph, bound, now),
    view: view === null ? null : { id: view, name: viewName(graph, view, memberId) },
    op,
    text,
    decision,
    target,
    ...(command ? { command: command as NonNullable<PageQuestion["command"]> } : {}),
    quiet: quietWays(graph, caller, requirements, now),
  });
}

/** Why somebody needs a passkey for a yes, on the page before it. */
const PROVERS_SAY = line.detail(
  "Whoever has this access only with a passkey confirms the approval with one.",
);

/**
 * Plan decision (b): `wire.set` refuses a Wire that gives more than the caller holds on its target, so a holder of
 * `ops: ["*"]` cannot give itself or another Member a full Wire or an `exec.*` Wire.
 */
function capWire(
  graph: Graph,
  caller: Caller,
  wire: WireGrant,
  now: number,
  op: "wire.set" | "wire.share" | "organize.createRoomAndMove" = "wire.set",
): void {
  const request = { caller: caller.memberId, passkey: caller.passkey, wire };
  if (evaluateWireSet(graph, request, now).verdict === "run") return;
  if (!caller.passkey && evaluateWireSet(graph, { ...request, passkey: true }, now).verdict === "run")
    throw new OpFailure("passkey", `This Wire needs a passkey. Retry on /op/passkey/${op}.`, wireNeeds(wire));
  throw refused({ reason: "more-than-you-hold" });
}

/**
 * A change of a share that is there never gives more than its caller holds. Whoever holds it under conditions, such as
 * two approvers, may change it as long as it keeps all of them.
 */
function capChange(
  sql: SqlStorage,
  graph: Graph,
  caller: Caller,
  wire: OpInput<"wire.set">,
  now: number,
  plugins: PluginRun,
) {
  if (holdsGrant(graph, caller.memberId, caller.passkey, wire, now)) return;
  // One that they do not see and one that is not there answer the same.
  const known =
    reviewGraph(graph).wires.has(wire.wireId!) && mayKnow(sql, graph, caller, wire.wireId!, "wire.set", now);
  if (!known || !plugins.combined?.()?.staysWithin(caller.memberId, wire)) capWire(graph, caller, wire, now);
}

/** What only combined approvals can check: whether these people exist, may be named, and can meet the conditions. */
function checkConditionsOf(
  sql: SqlStorage,
  caller: Caller,
  wire: OpInput<"wire.set">,
  now: number,
  plugins: PluginRun,
  hash: string,
  /** People approved exactly this share. */
  approved = false,
) {
  if (wire.requirements === undefined) return;
  const combined = plugins.combined?.();
  if (!combined?.checkConditions) throw refused({ reason: "no-approvals" });
  const { wireId, ...share } = wire;
  const id = wireId ?? (crypto.randomUUID() as WireId);
  // Whom it names was checked before anybody was asked. The passkey that showed them can be over since.
  const asked = approved || combined.asked(caller, { op: "wire.set", hash });
  inWords(sql, caller, now, () => combined.checkConditions!(caller.memberId, { ...share, id }, asked));
}

/** The settings that `verification.set` writes, checked like the review in Settings. */
function checkTrustOf(
  sql: SqlStorage,
  caller: Caller,
  change: OpInput<"verification.set">,
  now: number,
  plugins: PluginRun,
): TrustSettings {
  const combined = plugins.combined?.();
  if (!combined?.checkTrust) throw refused({ reason: "no-approvals" });
  const trust = inWords(sql, caller, now, () => combined.checkTrust!(change));
  if (trust.providers.length > MOST_ISSUERS)
    throw invalid(`kitshn trusts at most ${MOST_ISSUERS} issuers of signed checks. Remove one first.`);
  return trust;
}
/** The keys of issuers, before anything of the change is written. */
async function checkIssuers({ trust = [] }: OpInput<"verification.set">): Promise<void> {
  await checkKeys(trust as unknown as Parameters<typeof checkKeys>[0]).catch(() => {
    throw invalid("Send the public key of each issuer as a JWK that fits its algorithm.");
  });
}
/** A refusal of the rules for sharing, as this caller may read it. */
function inWords<T>(sql: SqlStorage, { memberId }: Caller, now: number, look: () => T): T {
  try {
    return look();
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    throw new OpFailure("refused", refusalLine(explainTo(sql, memberId, error.refusal, now)));
  }
}

// ── Plugin ops ──────────────────────────────────────────────────────────────

async function runPlugin(
  storage: Storage,
  caller: Caller,
  name: string,
  rawInput: unknown,
  now: number,
  plugins: PluginRun,
): Promise<OpOutcome> {
  if (caller.view) {
    const { requirements } = plugins.registry.prepare(name, rawInput);
    if (requirements.length === 0) throw noNeeds(name);
    // Before anybody is asked for a part of it, such as its computer.
    checkCaller(loadGraph(storage.sql), caller, { requirements }, now);
  }
  let call = plugins.registry.prepare(name, rawInput);
  const { op } = call;
  const repoId = caller.subscriber ? ownRepoOf(storage.sql, caller.memberId, call) : null;
  if (repoId !== null) {
    call = { ...call, requirements: [] };
    caller = { ...caller, ownRepoId: repoId };
  }
  const keepsPasskey = restsOnPasskey(storage.sql, caller, call, now);
  if (keepsPasskey) {
    if (!plugins.identityRequest) throw refused({ reason: "no-login-to-verify", from: "browser" });
    caller = withoutPasskey(caller);
    // Whoever holds the card without a passkey, and its machine with one, verifies for the machine.
    call = { ...call, requirements: withNeeds(call.requirements, laterOf(caller, call)) };
  }
  // The page of a view does this by itself. A call would come back to it from outside, in the name of its person.
  if (op.reachesPage && caller.view) throw refused({ reason: "view-asks-its-page", op: name });
  /** The rule for this call now, and combined approvals where only they can check a share that it leaves out. */
  const ruled = async () => {
    const asker = { caller: caller.memberId, passkey: caller.passkey, requirements: call.requirements };
    const rule = evaluateRule(loadGraph(storage.sql), asker, now);
    const left =
      rule.verdict === "refuse" && rule.reason === "missing" && (keepsPasskey || !rule.passkeyHelps);
    const waits = left && !caller.preview && !caller.cause && !caller.siteAction;
    const combined = waits ? plugins.combined?.() : null;
    // Until this ran, a share that needs a verification counts as not there.
    await combined?.prepare(name);
    return { rule, combined };
  };
  const several =
    op.asksFor && !call.requirements.length && !asksNobody(name, caller) ? plugins.combined?.() : null;
  if (several) {
    await several.prepare(name);
    const requirements = op.asksFor!(call.input, pluginCaller(caller)).map((need) => ({
      ...need,
      op: need.op ?? name,
    }));
    const { cards } = loadGraph(storage.sql);
    if (
      requirements.length > 0 &&
      requirements.every(({ targetId }) => cards.has(targetId as CardId)) &&
      several.covers(caller.memberId, requirements)
    )
      call = { ...call, requirements };
  }
  // A workflow run asks for each read by itself, so it reads the data at the level of its share as well.
  if (isLook(name) && showsByLevel(name) && caller.oidcRunId !== undefined) {
    const combined = plugins.combined?.();
    await combined?.prepare(name);
    const graph = loadGraph(storage.sql);
    const [need] = call.requirements;
    const card = need && graph.cards.get(need.targetId as CardId);
    const level = card && combined ? dataLevel(graph, caller, card, name, now, combined) : undefined;
    if (need && level) call = { ...call, requirements: [{ ...need, level }] };
  }
  if (op.wants) {
    const reached = async () => {
      const { rule, combined } = await ruled();
      return (
        rule.verdict !== "refuse" ||
        ("passkeyHelps" in rule && rule.passkeyHelps) ||
        combined?.covers(caller.memberId, call.requirements) === true
      );
    };
    const wants = (await reached()) ? await op.wants(call.input, pluginCaller(caller)) : null;
    if (wants) {
      const plain = call;
      const [{ level }] = wants.needs as readonly [Requirement];
      const requirements = wants.needs.map((need) => ({ ...need, op: name }));
      call = { ...plain, requirements, wanted: { level, unready: wants.unready } };
      if (!(await reached())) call = plain;
    }
  }
  if (!op.starts) {
    if (call.requirements.length > 0 && !asksNobody(name, caller)) await ruled();
    return runPrepared(storage, caller, call, rawInput, now, plugins, op.continues ? {} : null);
  }
  const { cardId } = call.input as { readonly cardId: CardId };
  return inTurn(plugins.turns, cardId, async () => {
    const { rule, combined } = await ruled();
    if (rule.verdict === "refuse" && !combined?.covers(caller.memberId, call.requirements))
      return runPrepared(storage, caller, call, rawInput, now, plugins, {});
    const { plan, or, live, version, content, values, running } = await op.starts!(
      call.input,
      pluginCaller(caller),
    );
    // Keyed, so nobody can test a guess against them.
    const keyed = (what: string, value: unknown) => askBinding(plugins.askKey, `${name}.${what}`, value);
    const before = linesOfVersion(storage.sql, cardId, version);
    const repo = callerRepo(loadGraph(storage.sql), caller.memberId);
    const hidden = {
      content: await keyed("content", content),
      ...(values === undefined ? {} : { values: values === null ? null : await keyed("values", values) }),
      ...(repo && caller.oidcRepoId && caller.oidcSha
        ? { commit: { repoId: caller.oidcRepoId, repo, sha: caller.oidcSha } }
        : {}),
    };
    // The page says whether a value changes, so the approval covers that. Which value it gets can still change.
    const planOf = (each: unknown, same: boolean) =>
      digest(canonicalJson(values == null ? each : [each, same]));
    const plans = or === undefined ? [plan] : [plan, or];
    const goes = findStart(storage.sql, { card_id: cardId, op: name, caller: caller.memberId }, now);
    // Once this deploy itself went live, the version from before is gone, and its record says what the page said.
    const same = before
      ? before.values === hidden.values
      : plans.some((each) => goes?.plan === planOf(each, true));
    const noted = plans.find((each) => goes?.plan === planOf(each, same)) ?? plan;
    const deploy = { plan: planOf(noted, same), live, before, hidden };
    if (running !== undefined) {
      if (isPaused(storage.sql)) throw new OpFailure("paused", PAUSED_MESSAGE);
      // Another deploy can be the one of somebody else, so its Job stays unnamed.
      const own = startOf(storage.sql, running.job);
      const same = own?.caller === caller.memberId && own.plan === deploy.plan;
      return pluginResult(call, {
        running: { since: running.since, ...(same ? { jobId: running.job } : {}) },
      });
    }
    return runPrepared(storage, caller, call, rawInput, now, plugins, deploy);
  });
}

/** Two deploys of one card run one after the other. The second one then sees what the first one did. */
async function inTurn<T>(turns = new Map<string, Promise<unknown>>(), key: string, run: () => Promise<T>) {
  const turn = (turns.get(key) ?? Promise.resolve()).then(run, run);
  turns.set(key, turn);
  try {
    return await turn;
  } finally {
    if (turns.get(key) === turn) turns.delete(key);
  }
}

const pluginCaller = (
  caller: Caller,
  basis: Basis = OWN_SHARES,
  session?: OperationRequest["login"],
): OpContext["caller"] => ({
  basis,
  ...(session ? { session } : {}),
  memberId: caller.memberId,
  ...asItself(caller),
  ...(caller.machineClient === undefined ? {} : { machineClient: caller.machineClient }),
  ...(caller.login === undefined ? {} : { login: caller.login }),
  ...(caller.signIn === undefined ? {} : { signIn: caller.signIn }),
  ...(caller.unnamed === undefined ? {} : { unnamed: caller.unnamed }),
  ...(caller.pressed ? { pressed: caller.pressed } : {}),
  ...(caller.siteButton ? { from: "button" as const } : caller.from ? { from: caller.from } : {}),
  preview: caller.preview,
  passkey: caller.passkey,
  ...(caller.passkeyAt === undefined ? {} : { passkeyAt: caller.passkeyAt }),
  ...(caller.lately ? { lately: caller.lately } : {}),
  ...(caller.ask.noAsk ? { noAsk: true } : {}),
  ...(caller.ask.repeats ? { repeats: true } : {}),
  ...(caller.oidcPr === undefined ? {} : { oidcPr: caller.oidcPr }),
  ...(caller.oidcHeadRef === undefined ? {} : { oidcHeadRef: caller.oidcHeadRef }),
  ...(caller.oidcEvent === undefined ? {} : { oidcEvent: caller.oidcEvent }),
  ...(caller.oidcRepoId === undefined ? {} : { oidcRepoId: caller.oidcRepoId }),
  ...(caller.oidcRunId === undefined ? {} : { oidcRunId: caller.oidcRunId }),
  ...(caller.oidcRunAttempt === undefined ? {} : { oidcRunAttempt: caller.oidcRunAttempt }),
  ...(caller.deploysFrom === undefined ? {} : { deploysFrom: caller.deploysFrom }),
  ...(caller.wrongRef === undefined ? {} : { wrongRef: caller.wrongRef }),
  ...(caller.commandId === undefined ? {} : { commandId: caller.commandId }),
  ...(caller.cause === undefined ? {} : { cause: caller.cause }),
  ...(caller.ownRepoId === undefined ? {} : { ownRepoId: caller.ownRepoId }),
});

/** What a subscription may do with its own repository without a share (`events/own-repo`). */
/** The number of the repository that calls this about its own card, or null. */
export function ownRepoOf(sql: SqlStorage, memberId: MemberId, call: PreparedCall): string | null {
  const own = forOwnRepo(call);
  return own === null ? null : ownRepoId(loadGraph(sql), memberId, own);
}
const forOwnRepo = ({ name, input }: PreparedCall): string | null =>
  isRecord(input) &&
  (name === "github.set_check_run" ||
    name === "github.dispatch" ||
    (name === "github.mint_token" && input["permission"] !== "write"))
    ? String(input["cardId"])
    : null;

const NOT_OF_COPY =
  "The approvals of this copy do not cover the file, or no longer. Nobody was asked. Send the call without copy to ask for this one file.";

const suggestsShare = (input: unknown) =>
  ((input as { readonly suggest?: { readonly wires?: readonly unknown[] } | null }).suggest?.wires?.length ??
    0) > 0;
const previewKey = (input: unknown) => {
  const { cardId, pr } = input as { readonly cardId: CardId; readonly pr: number };
  return "preview:" + previewCardId(cardId, pr);
};
/** People approved the previews of this pull request, and this is another push of it. */
function previewGoesOn(
  graph: Graph,
  caller: Caller,
  input: unknown,
  now: number,
  { combined }: Pick<PluginRun, "combined">,
): boolean {
  if (!caller.preview || !isRecord(input)) return false;
  const { cardId, pr, hostname } = input as { cardId: CardId; pr: number; hostname: string };
  const holds = (on: RunsOn) => combined?.()?.holds(on) === true;
  const id = previewCardId(cardId, pr);
  return caller.oidcPr === pr && approvedBefore(graph, caller, id, hostname, now, holds) !== null;
}

const removesPreview = (graph: Graph, caller: Caller, input: unknown, now: number) => {
  const { cardId, pr } = input as { readonly cardId: CardId; readonly pr: number };
  return removesOwnPreview(graph, caller, cardId, previewCardId(cardId, pr), now);
};

async function runPrepared(
  storage: Storage,
  caller: Caller,
  call: PreparedCall,
  rawInput: unknown,
  now: number,
  plugins: PluginRun,
  /** The deploy of this call: what its approval covers and what is live now. {}: whichever its caller started. */
  deploy: {
    plan?: string;
    live?: string | null;
    before?: Says | null | undefined;
    hidden?: Omit<Says, "lines">;
  } | null,
): Promise<OpOutcome> {
  const { name } = call;
  const { text, spots, named } = pluginAskText(loadGraph(storage.sql), call, rawInput);
  // The existing request binding includes the module. Keep its lookup stable across upgrades.
  const reviewText =
    name === "cf-app.deploy" && isRecord(call.input) && typeof call.input["module"] === "string"
      ? text + " · Module SHA-256 " + (await sha256Hex(call.input["module"]))
      : text;
  const { several: more } = call.op;
  const keepsPasskey = restsOnPasskey(storage.sql, caller, call, now);
  const reached = (requirements: readonly Requirement[]) =>
    !!requirements.length &&
    requirements.every((need) => loadGraph(storage.sql).cards.has(need.targetId as CardId)) &&
    plugins.combined?.()?.covers(caller.memberId, requirements) === true;
  /** Combined approvals ask for this call, or it ran on them. Before this check, nothing looks at the target. */
  const asksSeveral = () => {
    // Such as the own clipboard of the caller, which needs no share.
    if (!call.requirements.length) return false;
    const graph = loadGraph(storage.sql);
    if (!severalOf(storage.sql, name, graph, caller, plugins)) return false;
    const { memberId, passkey } = caller;
    const rule = evaluateRule(graph, { caller: memberId, passkey, requirements: call.requirements }, now);
    // One approver reads the same page as several.
    return rule.verdict === "refuse"
      ? rule.reason === "missing" && (keepsPasskey || !rule.passkeyHelps) && reached(call.requirements)
      : rule.verdict === "ask" && plugins.combined?.() != null;
  };
  const combined = more !== undefined && asksSeveral() ? more : null;
  const { cardId: app, pr } = isRecord(call.input) ? call.input : {};
  // The page of a preview names the machine.
  const place = combined && name === PREVIEW_OP ? store.getCard(storage.sql, app as CardId)?.placeId : null;
  const computer = place ? (computerOf(loadGraph(storage.sql), place as CardId)?.client ?? null) : null;
  const hash = await askBinding(
    plugins.askKey,
    text,
    deploy?.plan
      ? { plan: deploy.plan, live: deploy.live }
      : name === PREVIEW_OP
        ? // Each push sends the same input.
          { input: rawInput, run: runOf(caller), ...(place ? { place, computer } : {}) }
        : withoutFields(rawInput, [...(call.op.unbound ?? []), ...(combined?.together ?? [])]),
  );
  const sameCall = deploy?.plan
    ? await askBinding(plugins.askKey, name + ".same", { plan: deploy.plan })
    : name === PREVIEW_OP
      ? await askBinding(plugins.askKey, name + ".same", { app, pr })
      : undefined;
  const sql = storage.sql;
  let verifyPreview: (() => string | null) | undefined;
  if (name === "deploy.preview_ensure" && isRecord(call.input)) {
    const parent = call.input["cardId"] as CardId;
    const preview = previewCardId(parent, call.input["pr"] as number);
    const target = store.getCard(sql, parent)?.placeId ?? null;
    if (!caller.preview || caller.oidcPr === call.input["pr"]) {
      const verify = await checkSiteMoves(sql, plugins.checkSiteFiles, [[preview, target]]);
      verifyPreview = () => {
        const existing = store.getCard(sql, preview);
        if (!existing || previewOf(existing) !== parent) return null;
        if (store.getCard(sql, parent)?.placeId !== target) return "The preview destination changed. Retry.";
        return verify();
      };
    }
  }
  let unready = await call.op.ready?.(call.input, pluginCaller(caller)).then(
    () => null,
    (error: unknown) => ({ error }),
  );
  if (call.wanted?.unready) unready ??= { error: call.wanted.unready };
  const parts = combined?.partsBy
    ? reached(call.requirements.map((need) => ({ ...need, op: combined.partsBy! })))
    : false;
  const ofCopy = more?.fromCopy?.(call.input);
  const copy = combined && ofCopy;
  const ticketOf = (id: string, of: string) =>
    askBinding(plugins.askKey, "copy.ticket", [id, caller.memberId, of]);
  /** The request whose approvals cover this call, because it belongs to a copy that ran on them. */
  let copied: string | null = null;
  let facts: Found = {};
  if (copy) {
    const [id = ""] = copy.ticket.split(".");
    const of = await copy.of();
    if (of !== null && copy.ticket === `${id}.${await ticketOf(id, of)}`) copied = id;
  } else if (combined)
    await combined.find(call.input, parts, caller.memberId).then(
      (found) => (facts = found),
      (error: unknown) => (unready ??= { error }),
    );
  const graph = loadGraph(sql);
  // A deploy that started goes on with the approval that it used up. Without one, the rule decides again.
  const same = deploy && {
    card_id: (call.input as { readonly cardId: CardId }).cardId,
    op: call.op.continues ?? name,
    caller: caller.memberId,
  };
  // The plan took its time, and a start lives for a day.
  const found = same && findStart(sql, { ...same, ...deploy }, Date.now());
  const replay = plugins.command?.replay(found?.job);
  if (replay) return replay;
  const paused = isPaused(sql);
  // K-1504: during a pause only read ops, self-gated ops (which check Pause themselves), and ops that declare
  // `lowersAccess` run; the rule below still applies.
  const waitsForResume =
    call.op.read === undefined && call.op.gate !== "handler" && call.op.lowersAccess !== true;
  if (paused && waitsForResume) throw new OpFailure("paused", PAUSED_MESSAGE);
  // A `caller` read, a self-gated op and a call of the caller's own data name no requirement (the registry checks
  // that only they do): the handler checks the caller itself.
  const unchecked = call.requirements.length === 0;
  if (unchecked) {
    const scoped = siteButtonRefusal(graph, caller, null, now);
    if (scoped !== null) throw scoped;
    // An `ownSlotOnly` op skips the Wire rule because it touches only the caller's own slot; enforce here by
    // construction that anonymous (`everyone`) and pull-request preview callers never reach it.
    if (call.op.ownSlotOnly !== undefined) {
      if (caller.memberId === EVERYONE_MEMBER_ID) throw new OpFailure("refused", "Sign in first.");
      if (caller.preview) throw new OpFailure("refused", "A pull request run cannot call this op.");
    }
  }
  // A pull request run has the Member of the main run, and nobody approved its env values.
  const spent = caller.siteAction || caller.preview ? null : found?.approval;
  const holds = (start: StartRow, at: number) =>
    startGoesOn(start, true, deploy?.plan ? deploy.live : start.live, at, () => plugins.combined?.());
  const goesOn = !!found && !!spent && holds(found, now);
  if (call.op.continues && !goesOn) {
    const rule = { caller: caller.memberId, passkey: caller.passkey, requirements: call.requirements };
    const { verdict } = evaluateRule(graph, rule, now);
    // Whoever may not upload at all reads why from the gate.
    if (verdict === "ask" || (verdict === "run" && !found)) throw refused({ reason: "no-open-deploy" });
  }
  const after = afterOf(call.op.after ?? UNSTATED, call.input);
  // An op with no place for its inputs cannot ask at this gate (`callOp`). Were one to, the page would name them all.
  const { shows, input = call.input } = call.op.passesOn ?? {
    shows: (call.op.shows as AnyShows | undefined) ?? {},
  };
  const contract = { shows, ask: call.op.ask };
  // Nobody reads these, so they hold ids: a Card can get another name between two versions.
  const own = deploy?.hidden && {
    ...deploy.hidden,
    lines: labeledLines(contract, input, askNames(sql, graph, [], now, caller.memberId), false),
  };
  const says = own && saysOf(deploy.before, own.lines, deploy.hidden!);
  const inputs: Inputs = own
    ? (names, _titled, sees) => {
        const shown = labeledLines(contract, input, names, false);
        // The version from before can name an address of an app that one of the readers does not see.
        return sees(cardTarget(same!.card_id))
          ? changedLines(deploy.before, own, shown)
          : [line.decides(NOT_COMPARED), ...shown];
      }
    : inputsOf(contract, input);
  let started = goesOn ? found : null;
  const begin = (approval: string | null) =>
    beginStart(
      sql,
      { ...same!, plan: deploy!.plan!, live: deploy!.live ?? null, approval, job: plugins.command?.id },
      now,
    );
  if (copy) {
    if (isPaused(sql)) throw new OpFailure("paused", PAUSED_MESSAGE);
    const [need] = call.requirements;
    if (!copied || !need || !plugins.combined?.()?.copied(caller, copied, copy.op, need))
      throw new OpFailure("refused", NOT_OF_COPY);
  }
  const covered =
    copied !== null ||
    (name === "deploy.preview_remove" && removesPreview(graph, caller, call.input, now)) ||
    (name === PREVIEW_OP && previewGoesOn(graph, caller, call.input, now, plugins)) ||
    (call.op.withDeploy && !caller.preview && deployCovers(sql, graph, caller, call.requirements, name, now));
  if (call.op.withDeploy && !covered && !caller.preview && repoRunOf(graph, caller)) {
    const asker = { caller: caller.memberId, passkey: caller.passkey, requirements: call.requirements };
    const rule = evaluateRule(graph, asker, now);
    // What the caller holds alone says nothing about the share for the rest.
    const missing = rule.verdict === "refuse" && rule.reason === "missing" ? rule.missing : [];
    const several = () =>
      limitedShare(
        sql,
        graph,
        caller.memberId,
        missing.map(({ requirement }) => requirement),
        now,
        name,
      ) !== null;
    // One person can still be asked for it alone.
    if (missing.length > 0 && several()) {
      const mine = (need: Requirement) => deployCovers(sql, graph, caller, [need], name, now);
      const { input: part, kept } = call.op.withDeploy(
        call.input,
        (cardId) => call.requirements.every((need) => need.targetId !== cardId || mine(need)),
        caller.oidcRepoId!,
      );
      const says = (data: object) => ({ ...data, kept });
      if (part === null)
        return {
          result: { ok: true, data: says({ repoId: caller.oidcRepoId, replaced: false }) },
          events: [],
        };
      const stored = await runPrepared(
        storage,
        caller,
        { ...call, input: part, requirements: call.requirements.filter(mine) },
        part,
        now,
        plugins,
        deploy,
      );
      return stored.result.ok
        ? { ...stored, result: { ok: true, data: says(stored.result.data as object) } }
        : stored;
    }
  }
  const already = call.op.already?.(call.input, caller.memberId);
  if (already) return { result: { ok: true, data: already }, events: [] };
  const forCaller = combined?.pageFor?.(call.input, pluginCaller(caller));
  const ports = portNeeds(call.requirements);
  const alone = { caller: caller.memberId, passkey: caller.passkey, requirements: call.requirements };
  const person =
    call.op.asksPerson && !covered && evaluateRule(graph, alone, now).verdict === "run"
      ? call.op.asksPerson(call.input, pluginCaller(caller))
      : null;
  // Without combined approvals there is no table of them.
  const ofRequest = (id: string) => operationReference(sql, id);
  if (caller.view && (unchecked || started || covered)) {
    // The people who approved the start of this deploy through the same view said yes to all of it.
    const by = started?.approval && ofRequest(started.approval)?.view;
    const looks = call.op.read !== undefined && leavesNothing(after);
    const nobody = by === caller.view ? "approved" : looks ? "only looks" : undefined;
    checkUngated(graph, caller, name, call.requirements, now, nobody);
  }
  let asksAtPage = false;
  const gated =
    unchecked || started || covered
      ? COVERED
      : gate(
          storage,
          graph,
          caller,
          {
            op: name,
            text: reviewText,
            typed: call.input,
            ...(spots.length > 0 ? { spots } : {}),
            ...(reviewText === text ? { named } : {}),
            hash,
            requirements: call.requirements,
            ...askablePorts(graph, caller, call.requirements, ports, now),
            after,
            inputs,
            ...(sameCall ? { sameCall } : {}),
            ...(facts.version !== undefined
              ? { reads: () => ({ revision: facts.version!, sources: fingerprint(name, facts.version) }) }
              : call.op.readsValues
                ? {
                    reads: () => ({
                      revision: store.getMeta(sql, store.STORES_REVISION_KEY) ?? "",
                      sources: fingerprint(name, call.op.readsValues!(call.input, pluginCaller(caller))),
                    }),
                  }
                : {}),
            ...(deploy?.plan ? { deploys: { cardId: same!.card_id } } : {}),
            ...(call.op.oneTimeReview
              ? { oneTimeReview: () => call.op.oneTimeReview!(call.input, hash, caller.memberId) }
              : {}),
            ...(call.op.joins ? { joins: () => call.op.joins!(call.input, caller.memberId) } : {}),
            ...(call.op.gains ? { gains: () => call.op.gains!(call.input, caller.memberId) } : {}),
            ...(call.op.makes ? { makes: { map: () => call.op.makes!(call.input, caller.memberId) } } : {}),
            ...(call.op.personPasskey ? { personPasskey: call.op.personPasskey(call.input) } : {}),
            ...(person ? { asksPerson: person.holds, lines: person.lines, oneUse: true } : {}),
            ...(call.op.headline ? { headline: call.op.headline(call.input) } : {}),
            ...(keepsPasskey ? { keepsPasskey } : {}),
            ...(call.op.reachesPage ? { asksThere: () => void (asksAtPage = true) } : {}),
            ...(combined ? { found: facts } : {}),
            ...(combined && isTerminal(name) ? { after: { ...after, access: { ms: lookMs(name) } } } : {}),
            ...(call.op.query ? { command: queryPage(sql, call.op.query(call.input)) } : {}),
            beforeAsk(asks) {
              call.op.beforeAsk?.(call.input, caller.memberId, asks);
              // A copy can name many files, so a ticket never turns into a request for each of them.
              if (asks && ofCopy) throw new OpFailure("refused", NOT_OF_COPY);
              if (asks && unready) throw unready.error;
            },
          },
          paused,
          now,
          plugins.command,
          name === SSH_SIGN_OP
            ? (asked, rule) => (rule.verdict === "run" ? null : signsWithKey(caller, rawInput, plugins))
            : !call.op.starts || deploy?.plan
              ? withPage(
                  pageOfSeveral(
                    severalOf(sql, name, graph, caller, plugins),
                    ports.length > 0
                      ? lentToPage(graph, caller, call.requirements, ports, now, plugins)
                      : null,
                  ),
                  combined?.page ?? forCaller,
                  graph,
                  caller,
                  plugins.combined,
                )
              : null,
        );
  if (gated.kind === "ask") return gated.outcome;
  // The caller could not deploy when this call came.
  if (call.op.starts && !deploy?.plan) throw refused({ reason: "interrupted" });
  const previewProblem = verifyPreview?.();
  if (previewProblem) throw invalid(previewProblem);
  // The gate made this check for an approved call. A refusal here starts no Job, and no receipt says that it may have run.
  if (gated.id === null) call.op.beforeAsk?.(call.input, caller.memberId, false);
  // In the same turn as the check of the approval, and before the Job of this call exists: a rollback that runs hides
  // which release is live.
  const target = call.requirements.find((need) => need.targetKind === "card");
  const chosen =
    gated.id === null || target?.targetKind !== "card"
      ? {}
      : chosenRelease(sql, graph, target.targetId, name, rawInput);
  const siteConfig = name === "site.configure";
  // Used before the first await, so a second re-send cannot run on the same approval.
  // Whoever needs no approval any more goes on by their own right.
  if (found) started ??= { ...found, approval: null };
  if (!siteConfig && (gated.id !== null || plugins.command || deploy))
    storage.transactionSync(() => {
      gated.use(now);
      if (deploy?.plan) started ??= begin(gated.id);
      plugins.command?.dispatch(gated.id ?? started?.approval ?? undefined);
    });
  const start = started && startHandle(sql, started, deploy?.live ?? null, says);
  const authorized = (later?: number) => {
    if (caller.current?.() === false || (waitsForResume && isPaused(sql))) return false;
    const current = loadGraph(sql);
    const at = later ?? Date.now();
    if (caller.view && !started) {
      const asked = gated.id ? ofRequest(gated.id)?.forView : undefined;
      const how = { asked, said: saidYesNow() };
      if (!viewStillMay(current, caller, { requirements: call.requirements }, at, how)) return false;
    }
    if (started?.approval) return holds(started, at);
    if (gated.id !== null)
      return plugins.combined?.()?.holds(allOf(gated.id), later, call.op.lowersAccess === true) === true;
    return (
      unchecked ||
      evaluateRule(
        current,
        { caller: caller.memberId, passkey: caller.passkey, requirements: call.requirements },
        at,
      ).verdict === "run"
    );
  };
  const request = combined && parts ? gated.id : null;
  /** The request that a read of the data of a Site runs on, also where an ordinary share would show a part of it. */
  const reads =
    isLook(name) && looksIntoData(name)
      ? (gated.id ?? plugins.combined?.()?.look(caller, call.requirements))
      : null;
  const level = reads
    ? // A request from before 3.2 named the level without an operation.
      (operationReference(sql, reads)?.review.spec.requirements ?? [])
        .filter(({ op }) => op === name || op === null)
        .reduce<Level>((most, need) => higherLevel(most, need.level), "view")
    : null;
  const context: OpContext = {
    authorized,
    ...(request && { ticket: async (of: string) => `${request}.${await ticketOf(request, of)}` }),
    ...(siteConfig
      ? {
          authorizeSiteCommit: (commit: () => string) => {
            const replay = plugins.command?.replay()?.result;
            if (replay?.ok && isRecord(replay.data) && typeof replay.data["changeId"] === "string")
              return replay.data["changeId"];
            if (isPaused(sql)) throw new OpFailure("paused", PAUSED_MESSAGE);
            const at = Date.now();
            // `use` checks the approvals of several people again.
            const fresh =
              gated.id !== null
                ? gated
                : gate(
                    storage,
                    loadGraph(sql),
                    caller,
                    {
                      op: name,
                      text: reviewText,
                      hash,
                      requirements: call.requirements,
                      after,
                      inputs,
                      recheckOnly: true,
                    },
                    false,
                    at,
                  );
            if (fresh.kind !== "run")
              throw new OpFailure("refused", "Site authority changed during validation.");
            gated.use(at);
            const changeId = commit();
            plugins.command?.confirm({ changeId }, gated.id ?? undefined);
            return changeId;
          },
        }
      : {}),
    chosenRelease: chosen,
    ...(asksAtPage ? { asksAtPage } : {}),
    caller: pluginCaller(
      caller,
      reads && level
        ? { kind: "request", id: reads, level }
        : gated.id !== null
          ? { kind: "request", id: gated.id }
          : OWN_SHARES,
      notInPerson(caller) ? null : plugins.identityRequest?.login,
    ),
    ...(call.wanted ? { level: call.wanted.level } : {}),
    now,
    body: plugins.body,
    ...(start ? { start } : {}),
    ...(caller.view
      ? {
          viewHolds: (level: Level) => {
            const id = gated.id ?? reads;
            const how = { asked: id ? ofRequest(id)?.forView : undefined, looks: call.op.read !== undefined };
            const needs = call.requirements.map((need) => ({ ...need, level }));
            return viewHolds(loadGraph(sql), caller, needs, now, how);
          },
        }
      : {}),
  };
  const output = await withJob(storage, graph, caller, call, started?.at ?? now, plugins, start, () =>
    plugins.registry.run(call, context),
  ).catch((error: unknown) => {
    throw selfCheckedRefusal(sql, caller, call, error, now);
  });
  // As for the receipt of the call (commands.ts): only a version that Cloudflare named confirms it.
  const live = isRecord(output) && typeof output["observedVersion"] === "string";
  if (live && says) keepVersionLines(sql, same!.card_id, output["observedVersion"] as string, says);
  if (live && started?.approval) plugins.combined?.()?.confirm(started.approval);
  return pluginResult(call, output);
}

/**
 * Whether a deploy that started still goes on, for the next call and for the Session of its Job. `live`: what is live
 * now (`OpBase.starts`). `approved`: it goes on with the approval that it used up, which must still say what is true, of
 * people who can still approve it.
 */
export function startGoesOn(
  start: StartRow,
  approved: boolean,
  live: string | null | undefined,
  now: number,
  combined: () => Pick<DeployRequests, "holds"> | null | undefined,
): boolean {
  if (!stillOpen(start, live, now)) return false;
  if (!approved) return true;
  return start.approval !== null && combined()?.holds(allOf(start.approval)) === true;
}

/** Each step of a release needs what its start needed. */
const gateOf = (name: string) => (name.startsWith("release.") ? "release.deploy" : name);

/** A handler that checks its card itself refuses in its own words. The caller's limited Wire only adds its reason. */
function selfCheckedRefusal(
  sql: SqlStorage,
  caller: Caller,
  call: PreparedCall,
  error: unknown,
  now: number,
): unknown {
  if (!checksCallerItself(call.op) || !(error instanceof PluginError) || error.code !== "refused")
    return error;
  const id = isRecord(call.input) ? call.input["cardId"] : undefined;
  const graph = loadGraph(sql);
  if (typeof id !== "string" || !graph.cards.has(id)) return error;
  const op = gateOf(call.name);
  const need: Requirement = { ...cardTarget(id as CardId), level: call.op.level, op };
  const verdict = evaluateRule(
    graph,
    { caller: caller.memberId, passkey: caller.passkey, requirements: [need] },
    now,
  );
  // With the card held, or held after a passkey, the limited Wire is not what stops the caller.
  if (verdict.verdict !== "refuse" || verdict.reason !== "missing" || verdict.passkeyHelps) return error;
  const limit =
    limitedShare(sql, graph, caller.memberId, [need], now, call.name) ??
    passkeyShare(graph, caller.memberId, [need], now);
  return limit === null ? error : new PluginError(error.code, `${error.message} ${limit}`);
}

const pluginResult = ({ op }: PreparedCall, output: unknown) => answerOf(op, output);
/** Every answer of such an operation goes through this, whoever calls. */
export function answerOf({ output: schema }: Pick<PluginOp, "output">, output: unknown): OpOutcome {
  // Encoding drops every field that the output schema does not name, so a handler cannot leak more than it declares.
  const data = Schema.encodeUnknownSync(schema as Schema.Codec<unknown, unknown>)(output);
  return { result: { ok: true, data }, events: [] };
}

/** Records a `jobs` row around an op that declares `job`, and pushes each state of it. */
async function withJob(
  storage: Storage,
  graph: Graph,
  caller: Caller,
  call: PreparedCall,
  now: number,
  { publish, onJobDone }: Pick<PluginRun, "publish" | "onJobDone">,
  start: Start | null,
  run: () => Promise<unknown>,
): Promise<unknown> {
  const kind = call.op.job;
  if (kind === undefined) return run();
  const need = call.requirements.find((requirement) => requirement.targetKind === "card");
  const cardId = need?.targetKind === "card" ? need.targetId : null;
  const context = executionContext(storage.sql, caller);
  const job: store.Job = {
    id: start?.job ?? crypto.randomUUID(),
    placeId: cardId === null ? null : (graph.cards.get(cardId)?.placeId ?? null),
    cardId,
    kind,
    caller: caller.memberId,
    state: "running",
    progress: context,
    summary: null,
    createdAt: now,
  };
  const save = (next: store.Job) => {
    store.putJob(storage.sql, next);
    if (next.state === "running") caller.siteAction?.action.trackJob(next.id);
    const { id: jobId, state, cardId, kind, progress } = next;
    const line = typeof progress === "string" ? progress : null;
    publish([
      { event: { type: "job.updated", jobId, state, cardId, kind, progress: line }, to: { job: next } },
    ]);
  };
  save(job);
  if (caller.cause !== undefined) store.putJobCause(storage.sql, job.id, caller.cause);
  let output: unknown;
  let removedRelease: string | undefined;
  try {
    output = await run();
    if (call.name === "compose.remove" && cardId !== null) {
      if (isRecord(output) && typeof output["removedRelease"] === "string")
        removedRelease = output["removedRelease"];
      const problem = teardownProblem(storage.sql, cardId, job.placeId, job.id, removedRelease);
      if (problem) throw new PluginError("refused", problem);
      output = null;
    }
  } catch (error) {
    // Only an expected refusal tells its reason; a bug or an API answer stays in the Worker log.
    const summary = error instanceof PluginError ? error.message : "This failed inside kitshn.";
    save({ ...job, state: "failed", summary, endedAt: Date.now() });
    throw error;
  }
  // The deploy waits for its files. The call after them ends its Job.
  if (start?.open()) return output;
  // A Compose deploy, rollback or restart answers the release that runs now (`DeployMeta`), which the Job keeps.
  const deploy =
    typeof output === "object" && output !== null && "deploy" in output
      ? ((output as { deploy: unknown }).deploy as store.Json)
      : undefined;
  const done: store.Job = {
    ...job,
    state: "succeeded",
    endedAt: Date.now(),
    ...(deploy === undefined ? {} : { progress: { ...context, deploy } }),
    ...(removedRelease === undefined ? {} : { progress: { ...context, removedRelease } }),
    ...(call.name === "site.rollback" && isRecord(output) && typeof output["releaseTag"] === "string"
      ? { progress: { ...context, release: output["releaseTag"] } }
      : {}),
  };
  save(done);
  await onJobDone?.(done);
  return output;
}

/** The title and id of a card as an Ask text shows it. */
export function cardLabel(graph: Graph, cardId: CardId): string {
  const card = graph.cards.get(cardId);
  return card === undefined ? cardId : labelOf(cardTitle(card), card.id);
}

/** The input without the fields that an approval does not bind (`OpBase.unbound`, the Session key of exec ops). */
export function withoutFields(input: unknown, fields: readonly string[]): unknown {
  if (fields.length === 0 || !isRecord(input)) return input;
  return Object.fromEntries(Object.entries(input).filter(([field]) => !fields.includes(field)));
}

/** Renders an Ask text. A placeholder that nothing fills is input that the op cannot take. */
export function renderText(
  template: AskTemplate,
  input: unknown,
  context: Readonly<Record<string, string>>,
): string {
  if (typeof input !== "object" || input === null || Array.isArray(input))
    throw invalid("The op input is no JSON object.");
  try {
    return renderAsk(template, input as Record<string, unknown>, context);
  } catch (error) {
    if (error instanceof UnknownPlaceholder) throw invalid(`The input has no ${error.placeholder}.`);
    throw error;
  }
}

/** Renders an Ask text that says its card as `{card}`. */
export function renderCardText(
  template: AskTemplate,
  input: unknown,
  context: Readonly<Record<string, string>>,
  graph: Graph,
  cardId: CardId,
): AskText {
  const render = (card: string) => renderText(template, input, { ...context, card });
  const shown = cardLabel(graph, cardId);
  return askText(render(shown), [{ id: cardId, shown, is: "card", render }]);
}

/** The Ask text of a plugin op: its template with `{card}`, or its op and targets when it declares none. */
function pluginAskText(
  graph: Graph,
  call: { name: string; op: PluginOp; requirements: readonly Requirement[] },
  rawInput: unknown,
): AskText {
  if (call.op.ask === undefined) return askText(requirementsText(call.name, call.requirements), []);
  const target = call.requirements.find((need) => need.targetKind === "card");
  return target?.targetKind === "card"
    ? renderCardText(call.op.ask, rawInput, {}, graph, target.targetId)
    : askText(renderText(call.op.ask, rawInput, {}), []);
}

function targetLabel(
  graph: Graph,
  viewer: MemberId,
  target: Target & Pick<Requirement, "unnamed">,
  now: number,
): string {
  if (!seesTarget(graph, viewer, target, now)) {
    const card = target.targetKind === "card" ? graph.cards.get(target.targetId) : undefined;
    // The ID of its card is the name of a domain.
    if (card && isZoneCard(card)) return "a domain that you do not see";
    return target.unnamed ?? (target.targetId === KITSHN_ROOM_ID ? "the whole map" : targetKey(target));
  }
  if (target.targetKind === "room") {
    const room = graph.rooms.get(target.targetId);
    return room ? `Room "${room.name}" (${targetKey(target)})` : targetKey(target);
  }
  const card = graph.cards.get(target.targetId);
  if (!card) return targetKey(target);
  const title = cardTitle(card);
  return title === card.id ? targetKey(target) : `"${title}" (${targetKey(target)})`;
}

/** The caller may not use a domain that they do not see. `runOp` says it as for a domain that kitshn does not have. */
export class HiddenDomain extends OpFailure {
  constructor(
    readonly zone: CardId,
    /** What the refusal adds at its end. */
    readonly hint = "",
  ) {
    super("refused", `Refused: needs use on a domain that you do not see.${hint}`);
  }
}
/** Whether a call failed only for the domain of an address. `hint`: what the refusal adds at its end. */
function withoutDomain(error: unknown): { readonly host?: string; readonly hint: string } | null {
  if (error instanceof HiddenDomain) return { hint: error.hint };
  const call = error instanceof PluginError ? error.needs?.call : undefined;
  if (call?.op !== domainNeed.op || !isRecord(call.input)) return null;
  const { message } = error as PluginError;
  const end = `${domainNeed.op}.`;
  return { host: String(call.input["hostname"]), hint: message.slice(message.indexOf(end) + end.length) };
}
/** The addresses that a call names, in its order. */
function namedHosts(input: Readonly<Record<string, unknown>>): string[] {
  const { manifest, siteDrop, config, capabilities } = input;
  const from = [
    input,
    manifest,
    siteDrop,
    config,
    ...(isRecord(capabilities) ? Object.values(capabilities) : []),
  ];
  return [...new Set(from.flatMap((each) => configHostnames(each)))].map((host) => host.toLowerCase());
}
/**
 * The first address of a call whose domain its caller may not use, whether kitshn has that domain or not. With several
 * addresses, the one that the refusal names would tell the two apart.
 */
function firstWithoutDomain(
  sql: SqlStorage,
  graph: Graph,
  { memberId, passkey }: Caller,
  op: string,
  input: unknown,
  now: number,
): string | undefined {
  if (!isRecord(input)) return undefined;
  const claimed = claimedHostnames(sql, graph);
  const card = graph.cards.get(input["cardId"] as CardId);
  // Only a field that this operation has counts. Any other one is ignored, and would tell the two apart.
  const { capabilities } = input;
  const workload =
    op === "card.create"
      ? isRecord(capabilities) && capabilities["workload"]
      : op === "card.set_capability" && input["config"];
  // Where an outside address works, it is not what is missing.
  const outsideWorks =
    (card !== undefined && workloadIngress(graph, card) === "lan") ||
    (isRecord(workload) && workload["driver"] !== "site");
  return namedHosts(input).find((host) => {
    if (card && claimed.get(host) === card.id) return false;
    const zone = zoneCardOf(graph, host);
    if (zone === null) return !outsideWorks;
    const need = { ...cardTarget(zone), level: "use", op } as const;
    // They see a domain that a share lets them ask for.
    return (
      evaluateRule(graph, { caller: memberId, passkey, requirements: [need] }, now).verdict === "refuse" &&
      !holdsLimited(graph, memberId, [need], now)
    );
  });
}

const holdsText = (value: unknown, text: string): boolean =>
  value === text ||
  (typeof value === "object" && value !== null && Object.values(value).some((each) => holdsText(each, text)));

export function refusal(
  sql: SqlStorage,
  graph: Graph,
  viewer: MemberId,
  verdict: Refuse,
  name: string,
  now: number,
  share?: Share,
  /** What the caller typed. A machine that they do not see and did not name stays unnamed. */
  typed?: unknown,
): OpFailure {
  if (verdict.reason !== "missing")
    return refused({
      reason: verdict.reason === "grant-above-caller" ? "more-than-you-hold" : verdict.reason,
    });
  if (verdict.passkeyHelps)
    return new OpFailure(
      "passkey",
      `This op needs a passkey: retry on /op/passkey/${name}.`,
      verdict.missing.map(({ requirement }) => requirement),
    );
  const hides = (need: Requirement) =>
    isNewDomain(name, need) || (ofDomain(graph, name, need) && !seesTarget(graph, viewer, need, now));
  const all = verdict.missing.map(({ requirement }) => requirement);
  // As for a domain that kitshn does not have: what else is missing comes first, and says nothing about the domain.
  const missing = all.filter((need) => !hides(need));
  const hidden = all.find(hides);
  // Where the people of a share give the rest, only the domain is missing.
  if (hidden && (missing.length === 0 || holdsLimited(graph, viewer, missing, now)))
    throw new HiddenDomain(hidden.targetId as CardId);
  const unnamed = (need: Requirement) => {
    const card = typed === undefined ? undefined : graph.cards.get(need.targetId as CardId);
    return (
      card &&
      isMachineCard(card) &&
      !seesTarget(reviewGraph(graph), viewer, need, now) &&
      !holdsText(typed, card.id)
    );
  };
  const needs = missing.map(
    (need) =>
      `${need.level} on ${unnamed(need) ? "a machine that you do not see" : targetLabel(graph, viewer, need, now)}`,
  );
  const asksPage = verdict.missing.every(({ atPage }) => atPage !== undefined)
    ? refusalSentence({
        reason: verdict.missing.some(({ atPage }) => atPage === "none") ? "no-page" : "page-cannot",
      })
    : null;
  const limit =
    asksPage ??
    limitedShare(sql, graph, viewer, missing, now, name, share) ??
    passkeyShare(graph, viewer, missing, now);
  // Nothing else names somebody to go to.
  const owner = missing.some(
    (need) => need.targetId === KITSHN_ROOM_ID && !seesTarget(graph, viewer, need, now),
  );
  const next = limit ?? (owner ? "Ask an owner to do this." : null);
  return new OpFailure("refused", `Refused: needs ${needs.join(", ")}.${next === null ? "" : ` ${next}`}`);
}

// ── Asks ────────────────────────────────────────────────────────────────────

/** After the gate: before it, the answer would tell anyone which Members are guests. */
function checkApprovers(graph: Graph, wire: OpInput<"wire.set">) {
  for (const id of approversIn(wire)) {
    const problem = guestApproverProblem(graph, id);
    if (problem !== null) throw invalid(problem);
  }
}

export function checkShare(graph: Graph, share: Share, now: number) {
  const problem = shareProblem(graph, share, now);
  if (problem !== null) throw invalid(problem);
}

/** An approved retry cannot create a useful Wire after its end or without its Members. */
export function validateRequestedWire(graph: Graph, proposal: OpInput<"wire.set">, now: number) {
  if (
    proposal.endsAt !== null &&
    (proposal.endsAt <= now || !Number.isFinite(new Date(proposal.endsAt).getTime()))
  )
    throw invalid("The requested Wire needs a valid future expiry.");
  const unknown = unknownMember(graph, proposal);
  if (unknown) throw invalid(noMember(unknown));
  if (proposal.targetKind === "room" && proposal.targetId === PRIVATE_ROOM_ID)
    throw invalid("The Private room holds no Wires.");
  checkSignedIn(graph, proposal);
}

const unknownMember = (graph: Graph, wire: OpInput<"wire.set">) =>
  [wire.who, ...approversIn(wire)].find((id) => !graph.members.has(id));

/** `access/signed-in`: before an Ask, so that nobody approves a Wire that `wire.set` refuses. */
function checkSignedIn(graph: Graph, wire: OpInput<"wire.set">) {
  const problem = signedInWireProblem(graph, wire);
  if (problem !== null) throw invalid(problem);
}

/** The approvers of an Ask: one Member that every pending requirement names. */
export function pickApprover(pending: readonly { readonly approvers: readonly MemberId[] }[]) {
  const [first, ...rest] = pending;
  if (first === undefined) throw new Error("An Ask needs a pending requirement");
  return first.approvers.find((id) => rest.every((entry) => entry.approvers.includes(id))) ?? null;
}

/** What makes up a request, whoever approves it. */
/** `shown`: the map in the names that the readers may see. */
type Headline = (names: AskNames, shown: (graph: Graph) => Graph) => string;
export interface Describing {
  client?: AskSpec["client"];
  op: string;
  /** A sentence that names something is a function, so that it can hide what somebody may not see. */
  text: string | ((names: AskNames) => string);
  hash: string;
  requirements: readonly Requirement[];
  placeCriteria?: PlaceCriteria;
  repoRun?: AskSpec["repoRun"];
  /** The new app of a repository. Its other open requests end when this one comes. */
  app?: string;
  newApp?: AskSpec["newApp"];
  run?: ApprovedRun;
  computer?: AskSpec["computer"];
  deploy?: AskSpec["deploy"];
  askable?: readonly Requirement[];
  again?: boolean;
  release?: AskSpec["release"];
  sameCall?: string;
  /** A read of values: where they come from (`OpBase.readsValues`), as a digest. */
  sources?: string;
  fields?: AskSpec["fields"];
  publish?: AskSpec["publish"];
  /** A release of a page: what the request binds, and what it says in the names that its readers see (page.ts). */
  page?: ((graph: Graph, shown: Graph) => ReturnType<typeof pageAsk>) | undefined;
  oneUse?: boolean;
  lasting?: true;
  personPasskey?: boolean;
  personAsks?: boolean;
  asksPerson?: readonly Requirement[] | undefined;
  owner?: true;
  /** Whose yes counts only with a passkey. */
  provers?: readonly MemberId[] | undefined;
  after: Aftermath;
  /** Only redacted, server-computed effects. Never forward caller-provided text here. */
  lines?: readonly AskLine[];
  /** What the call sends (`inputsOf`). A deploy says it in a screen of its own. */
  inputs?: Inputs;
  /** A command, apart from the words around it. */
  command?: ((names: AskNames) => ShownCommand) | undefined;
  /** What it found out for several approvers (`OpBase.several`). */
  found?: Found | undefined;
  spots?: readonly AskSpot[];
  /** `text` for several readers, in the names that all of them may see. */
  named?: (names: AskNames) => string;
  /** What the op says in its one-time review. */
  review?: Reviewed | undefined;
  /** Who asks and why the request comes again. They lead, because the approval page folds a long list. */
  lead?: readonly AskLine[];
  headline?: string | Headline;
  brings?: AskSpec["brings"];
  /** The access that the caller of this function computed. null: it cannot tell. */
  gained?: Proposal["gained"] | null;
  wire?: string;
  requestedWire?: OpInput<"wire.set">;
  /** How long a passkey counts from now on, for each share that follows it. */
  passkeyAge?: number | undefined;
  share?: Share;
  wireChange?: OpInput<"wire.set">;
  subjects?: readonly string[];
  receivers?: AskSpec["receivers"];
  gaining?: readonly MemberId[];
  memberChange?: OpInput<"member.set"> | OpInput<"member.delete">;
  /** Where else the call can name an address (`plainAddresses`). */
  typed?: unknown;
  /** The change that an Undo takes back. */
  undoes?: Made;
}

/** Whom a share names. A request ends when one of them is another person, also where its page hides the address. */
export const peopleOf = ({ who, asks }: Pick<Share, "who" | "asks">): MemberId[] => [
  ...who.flatMap((each) => ("memberId" in each ? [each.memberId] : [])),
  ...[askedMember(asks)].filter((id) => id !== null),
];

/** Whether everybody whom this Member stands for reads all of History. */
const readsHistory = (graph: Graph, id: MemberId, now: number) =>
  [...leavesOf(graph, id)].every((leaf) => holdsTopRoom(graph, leaf, "change.read", now));

/** The map with this share in it, for those who are in it already. */
function graphWithShare(graph: Graph, share: OpInput<"wire.set"> | Share | undefined): Graph | undefined {
  if (!share) return undefined;
  const who =
    typeof share.who === "string"
      ? [share.who]
      : share.who.flatMap((each) => ("memberId" in each ? [each.memberId] : []));
  const { targetKind, targetId, level, ops, endsAt } = share;
  const { needsPasskey, asks } = describedConditions(share);
  const grant = { targetKind, targetId, level, ops, needsPasskey, asks, endsAt } as Omit<Wire, "id" | "who">;
  if (!(targetKind === "card" ? graph.cards.has(targetId) : graph.rooms.has(targetId))) return undefined;
  const added = who
    .filter((id) => graph.members.has(id))
    .map((id, at) => ({ ...grant, id: `new:${at}`, who: id }) as Wire);
  const old = "wireId" in share ? share.wireId : null;
  return rebuild(graph, {
    wires: [...[...graph.wires.values()].filter(({ id }) => id !== old), ...added],
  });
}

/** What a request says and rests on. `readers`: everybody whom the request asks. */
export function describeAsk(
  sql: SqlStorage,
  today: Graph,
  caller: Caller,
  call: Describing,
  readers: readonly MemberId[],
  argsHash: string,
  now: number,
  /** The map with the change in it (`COMPARES_MAP`). */
  after?: Graph,
  /** Of an open request, to say what its page would say now. */
  titles?: Titles,
): AskSpec & Classified {
  const graph = withTitles(today, titles);
  const finished = after && withTitles(after, titles);
  // The page of a deploy says all of it itself. In any other, a name shows only to who may see it. Whoever approves a
  // share reads who gets it: without the name it would only be an ID.
  const given = [
    ...[call.requestedWire, call.wireChange].flatMap((wire) => (wire ? [wire.who, wire.asks] : [])),
    ...(call.share ? peopleOf(call.share) : []),
  ];
  const alsoAsks = readers.some((id) => leavesOf(graph, id).has(caller.memberId));
  const plain =
    readers.length > 0 && (!isShareCall(call.op) || alsoAsks)
      ? askNames(
          sql,
          graph,
          readers,
          now,
          caller.memberId,
          undefined,
          // Who gets it stands in the call itself.
          isShareCall(call.op)
            ? (id) =>
                given.includes(id as MemberId) ? memberText(shownGraph(graph, readers, now), id) : UNSEEN
            : undefined,
        )
      : null;
  const shown = shownGraph(graph, readers, now);
  const known = plain ? namedGraph(shown, plain) : shown;
  const ask = call.page ? { ...call, ...call.page(graph, known) } : call;
  const { op } = ask;
  const named = typeof ask.text === "function" ? ask.text : ask.named;
  const asked: Asked = new Map();
  const names = askNames(sql, graph, readers, now, caller.memberId, asked);
  const reads = () => readsOf(sql, graph, { op, readers, caller: caller.memberId }, now);
  const typed = plainAddresses([ask.share, ask.deploy, ask.memberChange, ask.typed]);
  const member = ask.memberChange ? memberReview(sql, graph, ask.memberChange, now) : undefined;
  const createsRoom =
    op === "room.create" &&
    ask.requirements.some((need) => need.targetKind === "room" && need.targetId === KITSHN_ROOM_ID);
  const creator = createsRoom
    ? creatorWire(graph, caller, KITSHN_ROOM_ID, now, typeof readers === "string" ? [readers] : readers)
    : null;
  const [first] = ask.requirements;
  const release =
    ask.release ??
    (bindsOf(op).version && first?.targetKind === "card"
      ? { cardId: first.targetId, live: activeSiteRevision(sql, first.targetId) }
      : undefined);
  const computer = ask.computer ?? computerForAnHour(graph, op, ask.requirements);
  const base: Omit<AskSpec, keyof Classified> = {
    ...(ask.client ? { client: ask.client } : {}),
    callerPasskey: caller.passkey,
    ...(caller.passkey ? { callerPasskeyAt: caller.passkeyAt ?? now } : {}),
    oneUse:
      caller.memberId === EVERYONE_MEMBER_ID ||
      ask.oneUse === true ||
      // The caller holds the access already. A second, equal Wire would outlive the removal of the first.
      ask.again === true ||
      op === "release.deploy" ||
      op === "organize.createRoomAndMove",
    ...(ask.lasting ? { lasting: true } : {}),
    ...(ask.personPasskey ? { personPasskey: true } : {}),
    ...(ask.personAsks ? { personAsks: true } : {}),
    ...(ask.asksPerson ? { approverHolds: [...ask.asksPerson] } : {}),
    ...(ask.owner ? { owner: true } : {}),
    ...(ask.provers?.length ? { provers: [...ask.provers] } : {}),
    ...(ask.askable ? { askable: ask.askable } : {}),
    ...(ask.again ? { again: true } : {}),
    ...(release ? { release } : {}),
    ...(ask.fields ? { fields: ask.fields } : {}),
    ...(ask.sameCall ? { sameCall: ask.sameCall } : {}),
    ...(ask.sources ? { sources: ask.sources } : {}),
    ...(ask.publish ? { publish: ask.publish } : {}),
    ...(ask.wire ? { wire: ask.wire } : {}),
    ...(ask.requestedWire ? { requestedWire: ask.requestedWire } : {}),
    ...(ask.share ? { share: ask.share } : {}),
    // The last approval always makes it (`starts`).
    ...(ask.share || ask.requestedWire ? { applies: true } : {}),
    ...(ask.subjects ? { subjects: ask.subjects } : {}),
    ...(ask.receivers?.length ? { receivers: ask.receivers } : {}),
    ...(ask.gaining?.length ? { gains: [...ask.gaining] } : {}),
    ...(member ? { subjects: member.subjects } : {}),
    ...(typed.length > 0 ? { typed } : {}),
    ...(creator ? { creatorWire: creator, subjects: creator.asks ? [creator.asks] : [] } : {}),
    ...(ask.run && argsHash !== ask.hash ? { runHash: ask.hash } : {}),
    op,
    text: named
      ? named(askNames(sql, graph, readers, now, caller.memberId, asked, () => UNSEEN))
      : (ask.text as string),
    ...(ask.spots === undefined || named ? {} : { spots: ask.spots }),
    ...(ask.inputs === undefined ? {} : { inputs: true }),
    ...(ask.found?.now ? { passing: ask.found.now.map(({ text }) => text) } : {}),
    ...(ask.command === undefined ? {} : { command: ask.command(names) }),
    requirements: ask.requirements,
    pending: [],
    usedAt: null,
    intent: caller.ask.intent,
    ...(caller.ask.labels === null ? {} : { labels: caller.ask.labels }),
    requestedDuration: ask.lasting ? "forever" : "once",
    ...(ask.placeCriteria === undefined ? {} : { placeCriteria: ask.placeCriteria }),
    ...(ask.repoRun === undefined ? {} : { repoRun: ask.repoRun }),
    ...(ask.app === undefined ? {} : { app: ask.app }),
    ...(ask.newApp === undefined ? {} : { newApp: ask.newApp }),
    ...(ask.run === undefined ? {} : { run: ask.run }),
    ...(computer === undefined ? {} : { computer }),
    ...(ask.deploy === undefined ? {} : { deploy: ask.deploy }),
    answer: null,
  };
  const next = COMPARES_MAP.has(op) ? finished : undefined;
  const shared = next ?? graphWithShare(graph, ask.wireChange ?? ask.requestedWire ?? ask.share);
  const real: Real = {
    before: graph,
    after: next,
    ageMs: trustSettings(sql).defaultAgeMs,
    sees: sharesSeen(graph, readers, now),
  };
  const proposal: Proposal =
    (member && {
      lines: memberLines(sql, graph, caller.memberId, ask.memberChange!, reads(), now),
      gained: member.gained,
    }) ??
    (isDeploy(op)
      ? { lines: [], gained: [] }
      : proposedEffects(
          known,
          base,
          now,
          ask.wireChange,
          next &&
            (plain
              ? namedGraph(shownGraph(next, readers, now), plain, graph)
              : shownGraph(next, readers, now)),
          allSee(graph, readers, now),
          true,
          saidBefore(caller.over, next && op === "change.undo" ? saysInRed(graph, next, now) : undefined),
          real,
        ));
  // Whoever does not read History keeps the plain title.
  const undoes =
    next && ask.undoes && readers.every((id) => readsHistory(graph, id, now)) ? ask.undoes : null;
  const words =
    undoes && next
      ? changeWords(shown, shownGraph(next, readers, now), shownText(graph, undoes.summary, readers, now))
      : null;
  // Another level or time ends the connection too, because nobody agreed to that for the app.
  const disconnects = base.wire !== undefined && connectsApp(sql, graph, base.wire);
  const lines = [
    ...(ask.lead ?? []),
    ...(caller.over ? giftLines(graph, finished ?? graph, caller.over, caller.memberId, names) : []),
    ...(words !== null && words.text.length > 60 ? [line.detail(said`The change: ${words}`.text)] : []),
    ...(undoes
      ? [line.change(said`${nameOf(shown, undoes.member)} made this change: ${timeText(undoes.at)}`.text)]
      : []),
    ...proposal.lines,
    ...(disconnects ? [connectionEnds(showValue(nameOf(known, graph.wires.get(base.wire!)!.who)))] : []),
    ...(next && op === "change.undo"
      ? [
          ...undoLines(graph, next, caller.memberId, reads(), now),
          ...appsEnd(sql, reviewGraph(graph).members, reviewGraph(next).members, now),
          ...settingsBack(graph, next, names),
        ]
      : []),
    ...(next ? startsOnceFinished(sql, graph, next, readers, now, caller.memberId) : []),
    ...(shared
      ? previewKeyLines(
          sql,
          [graph, shared],
          {
            card: (id) => {
              const fresh = graph.cards.has(id) ? undefined : shared.cards.get(id);
              if (!allSee(fresh ? shared : graph, readers, now)(cardTarget(id))) return null;
              return fresh ? said`${cardTitle(fresh)}` : names.card(id);
            },
            member: (id) => (graph.members.has(id) ? names.member(id) : memberText(shared, id)),
          },
          now,
        )
      : []),
    ...(ask.lines ?? []),
    ...(ask.passkeyAge === undefined ? [] : ageImpact(known, real, ask.passkeyAge, now, names)),
    ...(ask.provers?.length ? [PROVERS_SAY] : []),
    ...reviewedFor(ask.review, reads),
    ...(ask.found?.says ?? []),
    ...(ask.found?.now ?? []),
  ];
  const looked = ask.passkeyAge === undefined ? proposal.looked : ({ follows: true } as const);
  if (looked) keepLook(sql, graph, looked, readers, now, asked);
  const gained = [...proposal.gained, ...(ask.gained ?? [])];
  // A right to ask is no access that this approval gives, so it stays out of `gained`.
  if (createsRoom) lines.push(...creatorEffects(known, caller, creator, now));
  const { access } = ask.after;
  const undo = disconnects
    ? { lost: RECONNECT }
    : ask.found?.lost
      ? { lost: ask.found.lost }
      : ask.after.undo;
  // Without the finished map nobody computed what the change gives.
  const unknown = COMPARES_MAP.has(op) && !next && !ask.publish;
  const headline =
    (words !== null
      ? said`Undo: ${words}`.text
      : typeof ask.headline === "function"
        ? ask.headline(names, (map) => reads().shown(withTitles(map, titles)))
        : ask.headline) ?? proposal.headline;
  const stated = new Set(lines.map(({ text }) => text));
  const inputs = ask.inputs?.(names, headline !== undefined, allSee(graph, readers, now)) ?? [];
  const review = classified([...lines, ...inputs.filter(({ text }) => !stated.has(text))], {
    undo,
    access: unknown ? null : access !== "graph" ? access : ask.gained === null ? null : accessOf(gained),
    headline,
  });
  const written = titlesIn(finished ?? graph, [base.text, review]);
  return {
    ...base,
    ...review,
    ...(Object.keys(written).length > 0 ? { titles: written } : {}),
    ...(ask.brings ? { brings: ask.brings } : {}),
    ...(asked.size
      ? { names: { asked: [...asked.keys()], heard: heardAs({ argsHash }, [...asked.values()]) } }
      : {}),
  };
}
/** Whether the lines about what the caller does not hold name this already. What opens to Everyone always has its own. */
const saidBefore =
  (over: readonly Gift[] = [], red: (grant: Grant) => boolean = () => false) =>
  (grant: Grant): boolean =>
    red(grant) ||
    (grant.leafId !== EVERYONE_MEMBER_ID &&
      over.some(({ wire, to }) => wire.id === grant.source.wireId && to.includes(grant.leafId)));
const capital = (text: string) => text[0]!.toUpperCase() + text.slice(1);
/** What Undo sets back besides places and shares, in the words of the calls that would set it. */
function settingsBack(before: Graph, after: Graph, names: AskNames): readonly AskLine[] {
  const same = (one: unknown, other: unknown) => canonicalJson(one ?? null) === canonicalJson(other ?? null);
  const said = <K extends OpName>(op: K, input: OpInput<K>): readonly AskLine[] => {
    const contract = kernelOps[op] as { readonly ask: AskTemplate; readonly shows: AnyShows };
    const { named } = askTextOf((each: OpInput<K>) => renderText(contract.ask, each, {}), input);
    const text = named(names);
    return [line.change(capital(text)), ...inputsOf(contract, input)(names, false)];
  };
  return [
    ...[...after.rooms.values()].flatMap(({ id, name }) =>
      same(before.rooms.get(id)?.name ?? name, name) ? [] : said("room.rename", { roomId: id, name }),
    ),
    ...[...after.cards.values()].flatMap((card) => {
      const was = before.cards.get(card.id);
      if (was === undefined) return [];
      const cardId = card.id;
      const fields = (["name", "icon", "notes"] as const).filter((key) => !same(was[key], card[key]));
      const keys = new Set([...Object.keys(was.capabilities), ...Object.keys(card.capabilities)]);
      return [
        ...(fields.length === 0
          ? []
          : said("card.set_data", { cardId, ...Object.fromEntries(fields.map((key) => [key, card[key]])) })),
        ...(same(was.tags, card.tags) ? [] : said("card.set_tags", { cardId, tags: card.tags })),
        ...([...keys] as OpInput<"card.set_capability">["capability"][]).flatMap((capability) => {
          const [old, back] = [was, card].map((each) => capabilityConfig(each, capability));
          if (same(old, back)) return [];
          return back
            ? said("card.set_capability", { cardId, capability, config: back })
            : said("card.remove_capability", { cardId, capability });
        }),
      ];
    }),
  ];
}

/** The Site whose page makes this call for its visitor. */
export const pageOf = ({ pressed, siteButton }: Pick<Caller, "pressed" | "siteButton">) =>
  siteButton && (pressed?.site ?? siteButton.cardId);

/** A refusal in the words of the one list (core/src/refusal.ts). */
export const refused = (refusal: Refusal, code: "refused" | "invalid" = "refused") =>
  new OpFailure(code, refusalSentence(refusal));

/** One that never was, one that the caller does not see and one that went with old History all read the same. */
const goneAsk = (sql: SqlStorage, askId: AskId) =>
  new OpFailure("not-found", `No Ask ${askId}. ${noRequest(store.historyKept(sql).days)}`);

/** As for an ordinary request: a hidden one reads as missing, and one that ended says how. */
const takeBackRefused = (sql: SqlStorage, refusal: Refusal, askId: AskId) =>
  refusal.reason === "request-gone"
    ? goneAsk(sql, askId)
    : refused(refusal, refusal.reason === "request-closed" ? "invalid" : "refused");

/**
 * Whether the caller may do this part of a deploy with no approval, else a refusal. A deploy that several people can answer
 * asks them before it comes here (deploy-requests.ts).
 */
export function requireDeploy(
  sql: SqlStorage,
  { memberId, passkey }: Pick<Caller, "memberId" | "passkey">,
  options: {
    readonly op: string;
    readonly requirements: readonly Requirement[];
    readonly askable?: readonly Requirement[];
    readonly machines?: FirstDeploy["machines"];
    /** The new app of a trusted repository, which may ask with no Wire at all (`deploys/new-app`). */
    readonly app?: RepoApp;
    readonly placeCriteria?: PlaceCriteria;
    readonly what?: string;
    readonly noAsk?: boolean;
    readonly now: number;
  },
): void {
  if (memberId === EVERYONE_MEMBER_ID) throw new OpFailure("refused", "Sign in to deploy.");
  const graph = loadGraph(sql);
  const { op, requirements, app, now } = options;
  const verdict = askableVerdict(
    graph,
    { caller: memberId, passkey },
    requirements,
    options.askable ?? [],
    now,
  );
  if (verdict.verdict === "run") return;
  let pending = verdict.verdict === "ask" ? verdict.pending : undefined;
  let owner = false;
  if (app && verdict.verdict === "refuse" && verdict.reason === "missing") {
    const asked = newAppVerdict(graph, memberId, requirements, options.machines, now);
    if ("refused" in asked) throw new OpFailure("refused", newAppRefusal(asked.refused, options));
    ({ pending, owner } = asked);
  }
  if (verdict.verdict === "refuse" && !pending)
    throw refusal(sql, graph, memberId, verdict, op, now, undefined, {});
  if (options.noAsk) throw new OpFailure("approval", NO_ASK_MESSAGE);
  if (isPaused(sql)) throw new OpFailure("paused", PAUSED_ASK_MESSAGE);
  const held = app && owner ? ownerSaidNo(sql, app) : null;
  throw held === null ? nobodyAsked(graph, { memberId }, op, pending!) : new OpFailure("refused", held);
}

/**
 * The rule for `requirements`, where a caller that lacks only some of `askable` still asks: those join the Ask under
 * the approvers of the other pending requirements. A caller that runs the rest outright has no approver to ask, so it
 * stays refused, as for a missing Room.
 */
export function askableVerdict(
  graph: PersonGraph,
  { caller, passkey, page }: Pick<CallRequest, "caller" | "passkey" | "page">,
  requirements: readonly Requirement[],
  askable: readonly Requirement[],
  now: number,
  /** What its approval gives: only somebody who may give exactly that is asked. */
  gives?: WireGrant,
  gains?: readonly MemberId[],
): Run | AskVerdict | Refuse {
  if (gives) return shareVerdict(graph, { caller, passkey, page }, requirements, gives, now);
  const verdict = evaluateRule(graph, { caller, passkey, page, requirements, gains }, now);
  if (verdict.verdict !== "refuse" || verdict.reason !== "missing" || askable.length === 0) return verdict;
  if (
    !verdict.missing.every(({ requirement }) =>
      askable.some((need) => canonicalJson(need) === canonicalJson(requirement)),
    )
  )
    return verdict;
  const lacking = verdict.missing.map(({ requirement }) => requirement);
  const rest = requirements.filter((requirement) => !lacking.includes(requirement));
  const others =
    rest.length === 0 ? null : evaluateRule(graph, { caller, passkey, page, requirements: rest }, now);
  if (others?.verdict !== "ask") return verdict;
  const approvers = [...new Set(others.pending.flatMap((entry) => entry.approvers))];
  return {
    verdict: "ask",
    pending: [...others.pending, ...lacking.map((requirement) => ({ requirement, approvers }))],
  };
}

/** The plan that the text shows and the write follows, from every Wire. The rule still reads the ordinary graph. */
function planOrganization(sql: SqlStorage, input: OpInput<"organize.createRoomAndMove">, now: number) {
  for (const id of input.promoteWireIds) editableWire(sql, id);
  const graph = reviewGraph(loadGraph(sql));
  return organizeBinding(graph, organizeEffects(graph, input, now));
}

/** Events, the next deploy and the page of a request all trust these to say whose app a card is. */
function keepsDeployer(capability: string, before: JsonObject | null, after: JsonObject) {
  if (capability !== "workload" && externalPluginOf(capability) === null) return;
  if (["repoId", "appKey", "claim"].some((field) => (before?.[field] ?? null) !== (after[field] ?? null)))
    throw new OpFailure("refused", "Only a deploy sets or changes repoId, appKey and claim.");
}

/** An edit with `asks` and `needsPasskey` alone would drop the other conditions unseen. */
function editableWire(sql: SqlStorage, wireId: WireId) {
  const recorded = store.isExtendedWire(sql, wireId) ? store.recordedWire(sql, wireId) : null;
  // The columns hold no yes at the page, so such a Wire has a row of requirements. `wire.set` can say all of it.
  if (recorded?.requirements && writtenConditions({ requirements: recorded.requirements }) === null)
    throw invalid(
      `Wire ${wireId} has conditions that asks and needsPasskey cannot say. Send all of them in requirements, or change it under Share on the map.`,
    );
}

// ── Undo ────────────────────────────────────────────────────────────────────

const changeNumber = (changeId: ChangeId): number => {
  const id = Number(changeId);
  if (!Number.isSafeInteger(id) || id <= 0) throw new OpFailure("not-found", `No change ${changeId}.`);
  return id;
};

/**
 * Undo needs `control` on every Room, card and Wire target that it writes back, and on the top Room for Members. A
 * deleted card or Room that Undo brings back needs what creating it needs: its Room, or its parent Room (the top Room
 * for a top-level Room).
 */
function undoRequirements(
  sql: SqlStorage,
  graph: Graph,
  changeId: ChangeId,
  rulesFor: (key: CapabilityKey) => CapabilityRules,
): Requirement[] {
  const change = readChange(sql, changeNumber(changeId));
  if (change === null) throw new OpFailure("not-found", `No change ${changeId}.`);
  if (change.undoBlocked) throw new OpFailure("refused", change.undoBlocked);
  const targets = new Map<string, Target>();
  const again: Requirement[] = [];
  // A row that no longer exists has no target to check; the rows that still exist carry the checks.
  const add = (target: Target) => {
    const exists =
      target.targetKind === "room" ? graph.rooms.has(target.targetId) : graph.cards.has(target.targetId);
    if (exists) targets.set(targetKey(target), target);
  };
  const wireTarget = (wire: { targetKind: "room" | "card"; targetId: string }): Target =>
    wire.targetKind === "room" ? roomTarget(wire.targetId as RoomId) : cardTarget(wire.targetId as CardId);
  for (const entry of change.patch) {
    switch (entry.table) {
      case "rooms":
        add(roomTarget(entry.id as RoomId));
        if (entry.before !== null && !graph.rooms.has(entry.id)) {
          const parent = entry.before.parentRoomId;
          add(roomTarget(parent === null ? KITSHN_ROOM_ID : (parent as RoomId)));
        }
        break;
      case "cards": {
        add(cardTarget(entry.id as CardId));
        if (entry.before !== null && !graph.cards.has(entry.id))
          add(roomTarget(entry.before.roomId as RoomId));
        if (entry.before !== null) {
          const currentCard = graph.cards.get(entry.id);
          // K-2006: a port that comes back to a machine needs there what a new one needs.
          const placeId = entry.before.placeId as CardId | null;
          if (placeId !== null && currentCard?.placeId !== placeId && graph.cards.has(placeId)) {
            const kept = change.patch.find(
              (row) =>
                row.table === "card_capabilities" && row.cardId === entry.id && row.capability === "workload",
            );
            const back = kept?.table === "card_capabilities" ? kept.before?.config : undefined;
            again.push(...portRequires(placeId, currentCard ? cardPort(currentCard) : portOf(back), []));
          }
          if (
            currentCard !== undefined &&
            entry.before.placeId !== null &&
            entry.before.placeId !== PLACE_EDGE_ID &&
            currentCard.placeId !== entry.before.placeId &&
            graph.cards.has(entry.before.placeId)
          )
            again.push({
              ...cardTarget(entry.before.placeId as CardId),
              level: "control",
              op: "card.set_place",
            });
        }
        break;
      }
      case "card_capabilities":
        add(cardTarget(entry.cardId as CardId));
        // A Screen that comes back as the start takes that from the one of now, as a call does.
        if (entry.capability === "screen")
          again.push(...startRequires(graph, entry.cardId as CardId, entry.before?.config));
        // An undoable capability comes back as if the caller set it now: `card.set_capability` at its level.
        if (rulesFor(entry.capability as CapabilityKey).undoable && graph.cards.has(entry.cardId)) {
          const card = graph.cards.get(entry.cardId)!;
          again.push({
            ...cardTarget(card.id),
            level: rulesFor(entry.capability as CapabilityKey).configureLevel,
            op: "card.set_capability",
          });
          if (entry.capability === "values_meta" && entry.before !== null)
            again.push(...valuesMetaActionRequirements(graph, card, entry.before.config));
        }
        break;
      case "wires": {
        const now = store.recordedWire(sql, entry.id);
        if (now !== null) add(wireTarget(now));
        if (entry.before !== null) add(wireTarget(entry.before));
        break;
      }
      case "members":
        // The Undo of a share ends its Wires, and the guest that it created then leaves by itself.
        // One who comes back is asked for as in a share (`compare` in gives.ts).
        if (!createdGuest(entry) && !guestReturns(sql, entry)) add(roomTarget(KITSHN_ROOM_ID));
        break;
    }
  }
  again.push(...returnNeeds(graph, returningCards(graph, change.patch)));
  if (targets.size === 0) add(roomTarget(KITSHN_ROOM_ID));
  return [
    ...[...targets.values()].map((target) => ({ ...target, level: "control" as const, op: "change.undo" })),
    ...again,
  ];
}

/** The name of a machine, for whoever sees it. */
const machineFor = (graph: Graph, caller: MemberId, now: number) => (id: CardId) => {
  const machine = graph.cards.get(id);
  return machine && seesTarget(graph, caller, cardTarget(id), now) ? cardTitle(machine) : null;
};
/** Refuses to delete a card that something still needs. */
function checkCardGoes(sql: SqlStorage, graph: Graph, caller: MemberId, cardId: CardId, now: number) {
  if ([...graph.cards.values()].some((each) => each.placeId === cardId))
    throw invalid(`Card ${cardId} runs cards. Move or delete them first.`);
  const waits = unfinishedMove(sql, cardId, machineFor(graph, caller, now));
  if (waits !== null) throw invalid(`This card cannot be deleted yet: ${waits}.`);
  checkKeepsSettings(graph, caller, cardId, now);
  const linked = store.linksTo(sql, cardId);
  if (linked.length > 0) {
    const seen = linked.filter((link) =>
      seesTarget(graph, caller, cardTarget(link.fromCardId as CardId), now),
    );
    const hidden = seen.length < linked.length;
    throw invalid(
      seen.length === 0
        ? `A Card that you do not see still uses ${cardId}. Ask an owner to remove that link first.`
        : `Card ${cardId} is linked from ${seen.map((link) => `${link.fromCardId} (${link.relation})`).join(", ")}${hidden ? ", and from a Card that you do not see" : ""}. Remove those links first.`,
    );
  }
  // Values leave no Undo patch (a secret never enters History), so a delete never drops them silently.
  if (store.valueKeys(sql, cardId).length > 0)
    throw invalid(`Card ${cardId} holds values. Delete them first.`);
}

/** A card goes with the settings of its repository only by somebody who may change them (`github.link_repo`). */
function checkKeepsSettings(graph: Graph, caller: MemberId, cardId: CardId, now: number) {
  if (keepsSettings(graph.cards.values(), cardId) && !holdsTopRoom(graph, caller, "github.link_repo", now))
    throw new OpFailure(
      "refused",
      `Card ${cardId} keeps the settings of its GitHub repository, such as which branches and tags deploy. Ask an owner to remove the repository from it first.`,
    );
}

/** Settings that come back in the name of whoever presses Undo (`setUpAgain`). */
const worksAlone = ({ capability }: { readonly capability: string }) =>
  capability === "actions" || capability === "data";

function undo(
  sql: SqlStorage,
  graph: Graph,
  callerSession: Caller,
  changeId: ChangeId,
  now: number,
  rulesFor: (key: CapabilityKey) => CapabilityRules,
  givers: readonly Giver[] | null,
  request: string | null,
) {
  const caller = callerSession.memberId;
  const change = readChange(sql, changeNumber(changeId));
  if (change === null) throw new OpFailure("not-found", `No change ${changeId}.`);
  if (change.patch.length === 0)
    throw new OpFailure("invalid", `Change ${changeId} is an audit record and cannot be undone.`);
  if (touchedLater(sql, change))
    throw new OpFailure(
      "invalid",
      `A later change touches the same rows, so change ${changeId} cannot be undone.`,
    );
  if (undoesNothing(sql, change.patch)) throw new OpFailure("invalid", UNDOES_NOTHING);
  const returning = returningCards(graph, change.patch);
  const problem = undoProblem(sql, change.patch, rulesFor) ?? returnProblem(graph, returning);
  if (problem !== null) throw new OpFailure("invalid", `Change ${changeId} cannot be undone: ${problem}.`);
  for (const entry of change.patch)
    if (entry.table === "card_capabilities") {
      if (entry.capability === "values_meta") {
        const card = graph.cards.get(entry.cardId);
        if (card !== undefined) {
          requireSeesChangedMetaKeys(
            graph,
            callerSession,
            card,
            capabilityConfig(card, "values_meta"),
            entry.before?.config ?? null,
            now,
          );
          if (entry.before !== null) validateValuesMetaActions(card, entry.before.config);
        }
      }
    }
  // An id often holds the name of an app or a person, so these reasons show only to whoever may read the whole map.
  const cannot = (reason: string) =>
    new OpFailure(
      "invalid",
      `Change ${changeId} cannot be undone: ${holdsTopRoom(graph, caller, READ_MAP, now) ? reason : "something that it needs is another one now. An owner can read what."}`,
    );
  const writer = new Writer(sql);
  // The rows first, newest first; then the capabilities, so a card that Undo brings back has its row before them.
  const rows = [...change.patch]
    .reverse()
    .filter((entry) => entry.table !== "card_capabilities" && !createdGuest(entry));
  const capabilities = [...change.patch].reverse().filter((entry) => entry.table === "card_capabilities");
  for (const entry of [...rows, ...capabilities]) {
    // The graph as this Undo left it so far: a row that an earlier entry removed is no dependent.
    if (entry.before === null && hasDependents(sql, loadGraph(sql), entry))
      throw new OpFailure("invalid", `Later changes depend on ${entry.table} ${entry.id}.`);
    if (entry.before === null && entry.table === "cards")
      checkKeepsSettings(loadGraph(sql), caller, entry.id as CardId, now);
    const conflict = restoreConflict(sql, entry);
    if (conflict !== null) throw cannot(conflict);
    if (
      entry.table === "card_capabilities" &&
      returning.some(({ id }) => id === entry.cardId) &&
      worksAlone(entry)
    )
      continue;
    writer.restore(entry);
  }
  writer.placeBack();
  const stands = returning.flatMap((card) => {
    const settings = { request, trial: givers === null, now };
    const back = setUpAgain(loadGraph(sql), card, callerSession, settings);
    for (const [key, config] of [
      ["actions", back.actions],
      ["data", back.active],
    ] as const)
      if (card.capabilities[key])
        writer.capability(card.id, key, {
          ...card.capabilities[key],
          // Settings of a Site that this version cannot read come back as they were.
          config: (config as JsonObject | null) ?? card.capabilities[key].config,
        });
    return back.stands;
  });
  if (request !== null && stands.length > 0) standsFor(sql, request, stands);
  awaitRoutesAgain(
    sql,
    change.patch.flatMap((entry) => (entry.table === "cards" && entry.before !== null ? [entry.id] : [])),
    now,
  );
  const lost = lostApprovals(sql, graph, loadGraph(sql), now, change.patch);
  if (lost.length > 0)
    throw cannot(
      `nobody could give every approval of the Wires ${lost.join(", ")}. Change their approvers or the Members of those approvers first.`,
    );
  const by = { memberId: caller, gives: givers };
  return { changeId: commit(sql, writer, by, `change.undo ${changeId}`, now, change.id) };
}

/**
 * Who stands behind a call, or a code that lets somebody in later: its caller, and whoever approved the request that it
 * runs on, with the passkeys that they proved for it.
 */
export const behindCode = (sql: SqlStorage, caller: Giver, request: string | undefined): readonly Giver[] => {
  return request === undefined ? [caller] : giversOf(sql, request, caller);
};
const behind = (sql: SqlStorage, { memberId, passkey }: Caller, request: string | null) =>
  behindCode(sql, { memberId, passkey }, request ?? undefined);
/** Throws where nobody behind easier conditions holds all of kitshn (`holdsKitshn`). An owner can say yes to them (`dispatch`). */
function holdAll(graph: Graph, givers: readonly Giver[], now: number): void {
  if (holdsKitshn(graph, givers, now)) return;
  const proved = givers.map((giver) => ({ ...giver, passkey: true }));
  if (holdsKitshn(graph, proved, now))
    throw new OpFailure("passkey", "Confirm with your passkey.", [ALL_OF_KITSHN]);
  throw new MoreThanHeld([]);
}
/** Throws where a change gives more than anybody behind it holds. */
function giveNoMore(before: Graph, after: Graph, givers: readonly Giver[], back: boolean, now: number): void {
  const gifts = moreThanHeld(before, after, givers, back, now);
  if (gifts.length === 0) return;
  const proved = givers.map((giver) => ({ ...giver, passkey: true }));
  if (moreThanHeld(before, after, proved, back, now).length === 0)
    throw new OpFailure("passkey", "Confirm with your passkey.", giftsNeed(gifts));
  throw new MoreThanHeld(gifts);
}
/** The changes that can give somebody access. `commit` checks every change, so this only finds the right approver sooner. */
const givesAccess = (op: string) =>
  (COMPARES_MAP.has(op) || op === "member.set") && !Object.hasOwn(OWN_RULES, op);

// ── The ops ─────────────────────────────────────────────────────────────────

/**
 * `access/view`: whatever changes a Screen, one stays, and exactly one is the start. A new one comes for the last that goes.
 * The one that a change names as the start takes that from the one before, in the same change.
 */
function screenStays(sql: SqlStorage, writer: Writer): void {
  const touched = writer.patch.flatMap((entry) =>
    entry.table === "card_capabilities" && entry.capability === "screen" ? [entry] : [],
  );
  if (touched.length === 0) return;
  const screens = store.screenConfigs(sql);
  const starts = (config: JsonObject | undefined) => config?.["start"] === true;
  if (screens.size > 0) {
    const named = touched.findLast(
      ({ cardId, before }) => starts(screens.get(cardId)) && !starts(before?.config),
    );
    const ids = [...screens.keys()];
    const start = named?.cardId ?? ids.find((id) => starts(screens.get(id))) ?? ids[0];
    for (const [id, { start: old, ...config }] of screens)
      if ((old === true) !== (id === start))
        writer.capability(id, "screen", {
          config: id === start ? { ...config, start: true } : config,
          grantedBy: null,
        });
    return;
  }
  const id = `screen-${crypto.randomUUID()}`;
  writer.card(id, {
    id,
    placeId: null,
    roomId: PRIVATE_ROOM_ID,
    name: "Screen",
    icon: null,
    notes: "",
    links: [],
    tags: [],
    capabilities: {
      screen: { version: 1, config: { tiles: FIRST_TILES, start: true }, grantedBy: null },
    },
  });
}

/**
 * A card that was only on the local network before 3.0 stays without an address wherever it moves, because the move does
 * not say that it would open it. Its machine holds the mark (`lanCardsOfMachine`), so the next one gets it.
 */
function lanStays(sql: SqlStorage, writer: Writer): void {
  for (const entry of writer.patch) {
    if (entry.table !== "cards" || entry.before === null) continue;
    const from = entry.before.placeId;
    const to = store.getCard(sql, entry.id)?.placeId;
    if (from === null || to === undefined || to === from) continue;
    const id = entry.id as CardId;
    if (!lanCardsOfMachine(store.getCard(sql, from) ?? undefined).includes(id)) continue;
    const place =
      to === null || to === PLACE_EDGE_ID ? undefined : store.getCard(sql, to)?.capabilities.place;
    if (place === undefined) throw invalid(LAN_STAYS_ON_MACHINE);
    // No part of the change, because an Undo does not take it back: the machine from before still has it.
    const lanCards = [...new Set([...lanCardsOfMachine({ capabilities: { place } }), id])];
    store.patchCapabilityConfig(sql, to!, "place", (config) => ({ ...config, lanCards }));
  }
}

/**
 * Checks the graph that the writes left and records the change. A `GraphError` or a K-105 failure throws, so the
 * transaction around it rolls every write back.
 */
export function commit(
  sql: SqlStorage,
  writer: Writer,
  /** A Member alone stands behind it with what they hold and no passkey. Only what `OWN_RULES` names has another rule. */
  by: MemberId | ChangedBy,
  summary: ChangeSummary,
  now: number,
  undoes: number | null,
  undoBlocked: string | null = null,
  /** The app whose connection this change makes (`checkOAuthChanges`). */
  connects?: MemberId,
): ChangeId {
  const { memberId: caller, gives } =
    typeof by === "string" ? { memberId: by, gives: [{ memberId: by, passkey: false }] } : by;
  writer.dropWithoutShare();
  screenStays(sql, writer);
  lanStays(sql, writer);
  const graph = wholeGraph(sql);
  // Before Resume, one of the owners that the installer named has to stay too.
  for (const each of new Set([graph, loadGraph(sql)])) {
    const k105 = checkK105(each, now);
    if (!k105.ok) throw new OpFailure("k105", `K-105: this change locks the owner out (${k105.reason}).`);
  }
  if (writer.before && gives !== null) {
    if (typeof gives !== "string") giveNoMore(writer.before, graph, gives, undoes !== null, now);
    const through = actingView();
    if (through !== null) viewGivesNoMore(writer.before, graph, through, now);
  }
  endAppsOfMovedLogins(sql, writer, caller, now);
  const oauth = checkOAuthChanges(graph, writer.patch, connects);
  if (oauth === "invalid") throw invalid(oauthRefusal);
  if (oauth === "ended") undoBlocked ??= "The app is disconnected. Connect it again from the app.";
  if (retireChangedGrants(sql, graph, writer)) undoBlocked ??= RECONNECT;
  return recordChange(sql, writer, caller, summary, now, undoes, undoBlocked);
}

/**
 * The login that connected an app stands for its person no more once their address is another one. So the apps end, as
 * they do with "This wasn't me". It runs for every change of the map, because an Undo moves a login too.
 */
function endAppsOfMovedLogins(sql: SqlStorage, writer: Writer, caller: MemberId, now: number): void {
  for (const entry of writer.patch) {
    if (entry.table !== "members" || !movedLogin(entry.before?.member, store.getMember(sql, entry.id)))
      continue;
    endRequestsOf(sql, entry.id);
    for (const app of appsOf(sql, entry.id as MemberId)) {
      const rows = new Writer(sql);
      const done = (summary: ChangeSummary) => commit(sql, rows, caller, summary, now, null);
      deleteMemberRows(sql, rows, loadGraph(sql), app as MemberId, now, done);
    }
  }
}

export function recordChange(
  sql: SqlStorage,
  writer: Writer,
  caller: MemberId,
  summary: ChangeSummary,
  now: number,
  undoes: number | null,
  undoBlocked: string | null,
) {
  const id = store.addChange(sql, {
    at: now,
    member: caller,
    summary,
    patch: encodePatch(writer.patch),
    undoBlocked,
    undoes,
  });
  return String(id) as ChangeId;
}

const found = <T>(value: T | null, noun: string, id: string): T => {
  if (value === null) throw new OpFailure("not-found", `No ${noun} ${id}.`);
  return value;
};

const invalid = (message: string) => new OpFailure("invalid", message);

function topLevelRoom(graph: Graph, id: RoomId) {
  const room = getRoom(graph, id);
  if (room.parentRoomId !== null) throw invalid(`Room ${id} is a folder; a folder holds no folders.`);
  return room;
}

/** Whether a call would change the top Room itself or put something in it. It only holds Wires. */
function changesTopRoom(call: AnyCall): boolean {
  const input: Readonly<Record<string, unknown>> = call.input;
  return ["roomId", "toRoomId", "parentRoomId", "toParentRoomId"].some(
    (field) => input[field] === KITSHN_ROOM_ID,
  );
}

/** Which Rooms take a new page of this caller, when the chosen one is all that stands in the way. Else null. */
function pageRoomHint(
  graph: Graph,
  { memberId, passkey }: Pick<Caller, "memberId" | "passkey">,
  chosen: RoomId,
  verdict: ReturnType<typeof askableVerdict>,
  now: number,
): string | null {
  const key = targetKey(roomTarget(chosen));
  if (
    verdict.verdict !== "refuse" ||
    verdict.reason !== "missing" ||
    !verdict.missing.every(({ requirement }) => targetKey(requirement) === key)
  )
    return null;
  const takes = (id: RoomId) => {
    const requirements = [{ ...roomTarget(id), level: "control", op: "card.create" } as const];
    return evaluateRule(graph, { caller: memberId, passkey, requirements }, now).verdict !== "refuse";
  };
  const others = [...graph.rooms.values()]
    .filter(({ id }) => id !== chosen && id !== KITSHN_ROOM_ID)
    .filter(({ id }) => seesTarget(graph, memberId, roomTarget(id), now) && takes(id))
    .map(({ name }) => showValue(name));
  const room = seesTarget(graph, memberId, roomTarget(chosen), now)
    ? `the Room ${showValue(graph.rooms.get(chosen)?.name ?? chosen)}`
    : "that Room";
  return others.length === 0
    ? `You may not put a page into ${room}. Ask an owner for control of a Room.`
    : `You may not put a page into ${room}. Choose one that takes it: ${others.slice(0, 5).join(", ")}.`;
}

function knownMachine(graph: Graph, placeId: CardId) {
  if (!placeMachines(graph).has(placeId)) throw new OpFailure("not-found", `No machine ${placeId}.`);
}

/**
 * `machine.join` after the one rule: a code for a machine whose place card lands in `roomId` (default Private), or for
 * the card of the machine `placeId`.
 */
function joinMachine(
  sql: SqlStorage,
  graph: Graph,
  caller: Caller,
  input: OpInput<"machine.join">,
  code: { readonly token: string; readonly hash: string },
  /** What let it run, an approval of one person or the request of several, and the login that gets the code. */
  by: Pick<Parameters<typeof storeJoin>[3], "request" | "login" | "signIn">,
  now: number,
): { readonly data: OpOutput<"machine.join">; readonly changeId: ChangeId | null } {
  const roomId = input.roomId ?? null;
  if (roomId !== null) getRoom(graph, roomId);
  if (input.placeId !== undefined) {
    const { placeId } = input;
    knownMachine(graph, placeId);
    const changeId = input.cutOff ? cutOffComputer(sql, graph, placeId, caller.memberId, now) : null;
    const clientId = input.cutOff ? null : (placeMachines(graph).get(placeId)?.clientId ?? null);
    const { roomId } = getCard(graph, placeId);
    const expiresAt = storeJoin(
      sql,
      code,
      placeId,
      {
        name: null,
        roomId: null,
        createdBy: caller.memberId,
        createdPasskey: caller.passkey,
        ...by,
        again: { clientId },
      },
      now,
    );
    return { data: { token: code.token, expiresAt, roomId, placeId }, changeId };
  }
  // Known before the machine trades the code, so the map can follow the new place card as it lands.
  const placeId = crypto.randomUUID() as CardId;
  const expiresAt = storeJoin(
    sql,
    code,
    placeId,
    {
      name: input.name ?? null,
      roomId,
      createdBy: caller.memberId,
      createdPasskey: caller.passkey,
      ...by,
    },
    now,
  );
  return {
    data: { token: code.token, expiresAt, roomId: roomId ?? PRIVATE_ROOM_ID, placeId },
    changeId: null,
  };
}

/** The grants of the creator that reach a new top-level Room. `everyone` has none here, so no Room turns public. */
function creatorGrants(graph: Graph, caller: Caller, roomId: RoomId, now: number): readonly Grant[] {
  if (caller.memberId === EVERYONE_MEMBER_ID) return [];
  const leaves = callerLeaves(graph, caller.memberId);
  return effectiveAudience(graph, roomTarget(roomId), now).grants.filter((grant) => leaves.has(grant.leafId));
}

/** `ops: null` or `ops: ["*"]` at `control`. */
const runsEveryOp = (grant: Grant) =>
  covers(grant, { ...roomTarget(KITSHN_ROOM_ID), level: "control", op: EVERY_OP }, true);

type CreatorWire = Pick<Wire, "needsPasskey" | "endsAt" | "asks"> & {
  readonly requirements?: readonly WireRequirement[];
};

/**
 * The direct `control` Wire that the creator of a new top-level Room gets, or null. It is capped to one grant that
 * actually covered `room.create` in this session: its approver, `needsPasskey` and `endsAt` all come from that grant, so
 * mixed grants never add up to more than one of them gives. Without a request it is one that asks nobody, and
 * with one it asks whom the request asks.
 *
 * The Wire keeps every condition of that grant, also one that only combined requirements can say.
 *
 * A creator gets none when the top Room gives as much already: without a request any access to every op, timed or not,
 * and with one only the right to ask the same approver for every op, for as long and with no stricter passkey.
 */
function creatorWire(
  graph: Graph,
  caller: Caller,
  roomId: RoomId,
  now: number,
  /** Whom the request asks. A login verifies in it, so a share that needs a passkey counts too. null: there is none. */
  asked: readonly MemberId[] | null,
): CreatorWire | null {
  const mine = creatorGrants(asked ? reviewGraph(graph) : graph, caller, roomId, now);
  const create: Requirement = { ...roomTarget(KITSHN_ROOM_ID), level: "control", op: "room.create" };
  const authorizing = mine.filter((grant) =>
    covers(grant, create, caller.passkey || (asked !== null && !!caller.login)),
  );
  const used = authorizing.filter((grant) =>
    asked ? grant.asks !== null && asked.some((id) => id === grant.asks) : grant.asks === null,
  );
  if (used.length === 0) return null;
  const best = used.reduce((a, b) => {
    if (a.endsAt === null && b.endsAt !== null) return a;
    if (b.endsAt === null && a.endsAt !== null) return b;
    if (a.endsAt !== b.endsAt) return (a.endsAt ?? Infinity) > (b.endsAt ?? Infinity) ? a : b;
    return !a.needsPasskey ? a : b;
  });
  const { needsPasskey, endsAt, asks, self } = best;
  const reaches = (grant: Grant) =>
    grant.asks === asks &&
    runsEveryOp(grant) &&
    (asks === null ||
      ((self === false || grant.self !== false) &&
        (needsPasskey || !grant.needsPasskey) &&
        (grant.endsAt ?? Infinity) >= (endsAt ?? Infinity)));
  if (mine.some(reaches)) return null;
  const requirements =
    combinedRequirements(graph, best.source.wireId) ??
    normalizeWireRequirements({ needsPasskey, asks, ...(self === false && { self }) });
  return {
    needsPasskey,
    endsAt,
    asks,
    ...(legacyConditions({ requirements }) === null && { requirements }),
  };
}

function approvedCreatorWire(sql: SqlStorage, approvalId: string): ReturnType<typeof creatorWire> {
  const { creatorWire: wire } = found(operationReference(sql, approvalId), "Ask", approvalId).review.spec;
  if (wire === undefined) return null;
  const { requirements, ...rest } = wire;
  return {
    ...rest,
    asks: wire.asks as MemberId | null,
    ...(requirements && { requirements: parseWireRequirements(requirements) }),
  };
}

/** What the approver of a `room.create` reads about the access of its creator to the new Room. */
function creatorEffects(
  graph: Graph,
  caller: Caller,
  extra: ReturnType<typeof creatorWire>,
  now: number,
): AskLine[] {
  if (extra === null) return [];
  const rows =
    extra.requirements ?? normalizeWireRequirements({ asks: extra.asks, needsPasskey: extra.needsPasskey });
  // A new Room is never made on a page alone, so its creator asks a Member.
  const asks = rows.flatMap((row) => (row.kind === "approval" ? [row] : []));
  if (asks.length === 0) return [];
  const name = (id: MemberId) => showValue(nameOf(graph, id));
  const from = asks.map(({ memberId, self }) => approverText(name(memberId), self)).join(" and one from ");
  const end = extra.endsAt === null ? ", permanently" : ` until ${new Date(extra.endsAt).toISOString()}`;
  return [
    line.change(
      `The creator can ask to do anything in the new Room${end}. Each request needs ${extra.needsPasskey ? "a passkey and " : ""}an approval from ${from}.`,
    ),
    ...asks
      .filter(({ memberId, self }) => !answersEveryOp(graph, caller, memberId, self, now))
      .map(({ memberId }) =>
        line.change(
          `${name(memberId)} does not control the new Room and can approve only what their own access allows. An owner can change this on the map.`,
        ),
      ),
  ];
}

/** Whether anybody can answer for `approver` whatever `caller` asks in a new top-level Room, which only inherits. */
function answersEveryOp(
  graph: Graph,
  { memberId: caller, passkey: proved }: Caller,
  approver: MemberId,
  self: boolean,
  now: number,
): boolean {
  const requirements = [
    { ...roomTarget(KITSHN_ROOM_ID), level: "control", op: EVERY_OP },
  ] as const satisfies readonly Requirement[];
  const approvers = leavesOf(graph, approver);
  return [...(approvers.has(EVERYONE_MEMBER_ID) ? graph.members.keys() : approvers)].some((id) => {
    const leaf = graph.members.get(id);
    if (id === EVERYONE_MEMBER_ID || leaf?.kind !== "leaf") return false;
    if (!self && principalOf(graph, id).id === principalOf(graph, caller).id) return false;
    const ask = { caller, passkey: proved, approverId: approver, requirements };
    const passkey = canUsePasskey(leaf.verifier);
    return evaluateAnswer(graph, { approver: id, passkey, ask, grant: null }, now).verdict === "run";
  });
}

/** The view that this call gives a card, with the shares that it does not have yet. */
function viewOfCall(graph: Graph, call: AnyCall): ViewAsked | null {
  if (call.op === "card.create") {
    const { capabilities, placeId, roomId } = call.input;
    const view = viewOfConfig(capabilities["view"]);
    const served = capabilities["workload"]?.["driver"] === "site" && placeId === null;
    return view && { view, needs: newNeeds(null, view), on: { roomId }, served };
  }
  if (call.op !== "card.set_capability" || call.input.capability !== "view") return null;
  const view = viewOfConfig(call.input.config);
  const card = graph.cards.get(call.input.cardId);
  if (view === null || card === undefined) return null;
  const before = cardView(card);
  return {
    view,
    needs: newNeeds(cardView(viewBefore(graph, card.id)), view),
    on: { cardId: card.id },
    served: servesView(card),
    had: before !== null,
  };
}

/** The lines of a change. They ask for its icon too, so a request ends when that icon is gone. */
const changeInputs =
  (call: AnyCall, contract: Parameters<typeof inputsOf>[0]): Inputs =>
  (names, titled) => {
    if (call.op === "card.set_data" && call.input.icon) names.icon(call.input.cardId, call.input.icon);
    return inputsOf(contract, call.input)(names, titled);
  };

/** What no approval of these calls can grant. Checked before anybody is asked, and again before the write. */
function checkMetadata(sql: SqlStorage, call: AnyCall) {
  if (call.op === "room.rename" && call.input.roomId === PRIVATE_ROOM_ID)
    throw invalid("The Private room keeps its name.");
  if (call.op !== "card.set_data") return;
  const { cardId, icon } = call.input;
  const problem = icon ? iconProblem(sql, cardId, icon) : null;
  if (problem !== null) throw invalid(problem);
}

function writeMetadata(
  sql: SqlStorage,
  writer: Writer,
  call: Extract<LocalCall, { op: "card.set_data" | "card.set_tags" | "room.rename" }>,
  done: (summary: ChangeSummary) => ChangeId,
) {
  checkMetadata(sql, call);
  switch (call.op) {
    case "card.set_data": {
      // Only the card row: the capabilities and values of a card are other tables, which this op cannot reach.
      const { cardId, was = {}, ...fields } = call.input;
      const card = found(store.getCard(sql, cardId), "card", cardId);
      for (const each of ["name", "notes"] as const)
        if (was[each] !== undefined && was[each] !== card[each])
          throw refused({ reason: "settings-changed" });
      writer.cardRow(cardId, {
        ...card,
        ...(fields.name === undefined ? {} : { name: fields.name }),
        ...(fields.icon === undefined ? {} : { icon: fields.icon }),
        ...(fields.notes === undefined ? {} : { notes: fields.notes }),
      });
      return { changeId: done(`card.set_data ${cardId} ${Object.keys(fields).sort().join(",")}`) };
    }
    case "card.set_tags": {
      const { cardId, tags } = call.input;
      const card = found(store.getCard(sql, cardId), "card", cardId);
      writer.cardRow(cardId, { ...card, tags: [...tags].sort() });
      return { changeId: done(`card.set_tags ${cardId} ${tags.join(",") || "none"}`) };
    }
    case "room.rename": {
      const { roomId, name } = call.input;
      writer.room(roomId, { ...found(store.getRoom(sql, roomId), "room", roomId), name });
      return { changeId: done(`room.rename ${roomId}`) };
    }
  }
}
// The Changed contract requires a string. SQLite change ids start at one, and Undo rejects zero.
export const NO_CHANGE = "0" as ChangeId;
export const unchanged = (data: unknown) => isRecord(data) && data["changeId"] === NO_CHANGE;

function execute(
  sql: SqlStorage,
  graph: Graph,
  callerSession: Caller,
  call: AnyCall,
  now: number,
  rulesFor: (key: CapabilityKey) => CapabilityRules,
  planned: OrganizeEffects | null,
  /** What `writeShare` needs of the installation. */
  installation: { readonly host: string | null; readonly key: Uint8Array },
  /** Who stands behind what it gives. null: a trial. */
  givers: readonly Giver[] | null = [callerSession],
  /** The request that several people approved. */
  request: string | null = null,
): OpOutput<OpName> {
  const caller = callerSession.memberId;
  const writer = new Writer(sql);
  const done = (summary: ChangeSummary, undoBlocked: string | null = null) => {
    if (!writer.patch.length) return NO_CHANGE;
    const gives = call.op === "wire.set" || call.op === "wire.share" ? call.op : givers;
    return commit(sql, writer, { memberId: caller, gives }, summary, now, null, undoBlocked);
  };
  switch (call.op) {
    case "organize.createRoomAndMove": {
      if (planned === null) throw new Error("Missing organization plan.");
      const roomId = writeOrganization(graph, writer, planned);
      return {
        roomId,
        changeId: done(
          `organize.createRoomAndMove ${roomId} ${planned.cards.length} ${planned.wires.length}`,
        ),
      };
    }
    case "card.move": {
      const { cardId, toRoomId } = call.input;
      writer.card(cardId, { ...found(store.getCard(sql, cardId), "card", cardId), roomId: toRoomId });
      // Private safety (section 2.1): a card that enters Private loses its direct Wires; Undo brings them back.
      if (toRoomId === PRIVATE_ROOM_ID) writer.dropWires("cards", cardId);
      const changeId = done(`card.move ${cardId} to ${toRoomId}`);
      // The move is right for the card, so it goes on. Its page and Health say the same.
      const warning = missedIn(sql, graph, { ...getCard(graph, cardId), roomId: toRoomId });
      return { changeId, ...(warning && { warning }) };
    }
    case "card.set_place": {
      const { cardId, placeId } = call.input;
      const card = found(store.getCard(sql, cardId), "card", cardId);
      if (card.capabilities.place !== undefined)
        throw invalid(`Card ${cardId} is a place: it runs no workload.`);
      if (!isPlaceCard(getCard(graph, placeId))) throw invalid(`Card ${placeId} is not a place.`);
      const driver = card.capabilities.workload?.config["driver"];
      if (driver === undefined) throw invalid(`Card ${cardId} has no workload to move.`);
      checkWorkloadPlace(driver, placeId);
      const problem = moveProblem(sql, card, placeId);
      if (problem) throw invalid(problem);
      writer.cardRow(cardId, { ...card, placeId });
      // K-818: the host access that an owner of one machine approved never follows the card to another machine.
      const workload = card.capabilities.workload;
      if (placeId !== card.placeId && workload !== undefined && workload.config["hostAccess"] !== undefined) {
        const { hostAccess: _hostAccess, ...config } = workload.config;
        writer.capability(cardId, "workload", { config, grantedBy: workload.grantedBy });
      }
      return { changeId: done(`card.set_place ${cardId} ${placeId}`) };
    }
    case "card.create": {
      const { name, roomId, notes, capabilities } = call.input;
      const placeId = call.input.placeId ?? (defaultPlaceOf(capabilities) as CardId | null);
      getRoom(graph, roomId);
      if (placeId !== null && !isPlaceCard(getCard(graph, placeId)))
        throw invalid(`Card ${placeId} is not a place.`);
      checkNewCard(placeId, capabilities, rulesFor);
      // K-818: hostAccess is approved only through deploy with full machine control, never through card.create.
      if (
        Array.isArray(capabilities["workload"]?.["hostAccess"]) &&
        capabilities["workload"]["hostAccess"].length > 0
      )
        throw invalid("card.create sets no hostAccess: approve host access through deploy instead.");
      if (capabilities["workload"]?.["ingress"] !== undefined) throw invalid("card.create sets no ingress.");
      for (const [key, config] of Object.entries(capabilities)) keepsDeployer(key, null, config);
      checkWorkerScriptClaim(sql, null, capabilities["workload"]);
      if (capabilities["values_meta"] !== undefined)
        validateValuesMetaActions(null, capabilities["values_meta"]);
      if (capabilities["screen"] !== undefined) withTiles(graph, undefined, capabilities["screen"]);
      const cardId = crypto.randomUUID() as CardId;
      writer.card(cardId, {
        id: cardId,
        placeId,
        roomId,
        name,
        icon: null,
        notes: notes ?? "",
        links: [],
        tags: [],
        capabilities: Object.fromEntries(
          Object.entries(capabilities).map(([key, config]) => [key, { version: 1, config, grantedBy: null }]),
        ),
      });
      if (capabilities["workload"]?.["driver"] === "site" && placeId === PLACE_EDGE_ID)
        reserveSite(sql, cardId);
      const keys = Object.keys(capabilities).sort().join(",") || "plain";
      return { cardId, changeId: done(`card.create ${keys} ${cardId} in ${roomId}`) };
    }
    case "card.delete": {
      const { cardId } = call.input;
      const card = found(store.getCard(sql, cardId), "card", cardId);
      checkCardGoes(sql, graph, caller, cardId, now);
      writer.card(cardId, null);
      return { changeId: done(`card.delete ${cardTitle(card)} ${cardId}`, neverComesBack(card)) };
    }
    case "card.look":
    case "card.look_end":
      throw new Error("A look changes no map.");
    case "card.set_data":
    case "card.set_tags":
    case "room.rename":
      return writeMetadata(sql, writer, call, done);
    case "card.set_capability": {
      const { cardId, capability, version } = call.input;
      if (callerSession.preview)
        keepsItsAddress(graph.cards.get(cardId), configsHostnames([call.input.config]));
      found(store.getCard(sql, cardId), "card", cardId);
      const card = graph.cards.get(cardId);
      if (version !== undefined && version !== (card?.capabilities[capability]?.version ?? 0))
        throw refused({ reason: "settings-changed" });
      const config =
        capability === "screen"
          ? withTiles(graph, card, call.input.config)
          : capability === "values_meta" && card !== undefined
            ? keyMetaWrite(graph, callerSession, card, call.input.config, now)
            : call.input.config;
      if (capability === "values_meta" && card !== undefined) validateValuesMetaActions(card, config);
      // K-818: hostAccess is approved only through deploy with full machine control, never through card.set_capability.
      if (capability === "workload") {
        const beforeAccess = JSON.stringify(
          Array.isArray(card?.capabilities.workload?.config["hostAccess"])
            ? card.capabilities.workload.config["hostAccess"]
            : [],
        );
        const nextAccess = JSON.stringify(Array.isArray(config["hostAccess"]) ? config["hostAccess"] : []);
        if (nextAccess !== beforeAccess)
          throw new OpFailure(
            "refused",
            "hostAccess changes only through deploy with full machine control (K-818).",
          );
        // Leaving the local network would open the workload through Cloudflare.
        if ((card?.capabilities.workload?.config["ingress"] ?? null) !== (config["ingress"] ?? null))
          throw new OpFailure(
            "refused",
            "No call changes the ingress of a card. One from before 3.0 that is only on the local network stays off the internet.",
          );
      }
      setCapability(sql, writer, cardId, capability, { config, grantedBy: null }, rulesFor);
      keepsDeployer(capability, card === undefined ? null : capabilityConfig(card, capability), config);
      return { changeId: done(`card.set_capability ${cardId} ${capability}`) };
    }
    case "card.remove_capability": {
      const { cardId, capability } = call.input;
      found(store.getCard(sql, cardId), "card", cardId);
      const card = graph.cards.get(cardId);
      if (capability === "values_meta" && card !== undefined)
        requireSeesChangedMetaKeys(
          graph,
          callerSession,
          card,
          capabilityConfig(card, "values_meta"),
          null,
          now,
        );
      if (capability === "workload" && card && ownWorkloadIngress(card) === "lan")
        throw new OpFailure(
          "refused",
          "This app was only on the local network, and without its workload the card would forget that. Delete the card instead.",
        );
      const waits =
        capability === "workload" ? unfinishedMove(sql, cardId, machineFor(graph, caller, now)) : null;
      if (waits !== null) throw invalid(`This card cannot lose its app yet: ${waits}.`);
      removeCapability(sql, writer, cardId, capability, rulesFor);
      return { changeId: done(`card.remove_capability ${cardId} ${capability}`) };
    }
    case "place.set_mesh":
    case "place.set_local_network":
    case "place.set_build_cache": {
      const { placeId, ...setting } = call.input;
      if (placeId === PLACE_EDGE_ID)
        throw invalid(
          "place-edge is the Cloudflare edge: it has no loopback mesh, no local network and no build cache.",
        );
      const card = found(store.getCard(sql, placeId), "card", placeId);
      const place = card.capabilities.place;
      if (place === undefined) throw invalid(`Card ${placeId} is not a place.`);
      writer.capability(placeId, "place", {
        config: withPlaceSetting(place.config, setting),
        grantedBy: place.grantedBy,
      });
      return { changeId: done(`${call.op} ${placeId} ${Object.values(setting)[0]}`) };
    }
    case "room.delete": {
      const { roomId } = call.input;
      if (roomId === PRIVATE_ROOM_ID) throw invalid("The Private room stays.");
      const room = found(store.getRoom(sql, roomId), "room", roomId);
      if ([...graph.cards.values()].some((card) => card.roomId === roomId))
        throw invalid(`Room ${roomId} holds cards. Move them out first.`);
      if ([...graph.rooms.values()].some((each) => each.parentRoomId === roomId))
        throw invalid(`Room ${roomId} holds folders. Move them out first.`);
      writer.room(roomId, null);
      return { changeId: done(`room.delete ${room.name} ${roomId}`) };
    }
    case "room.create": {
      const { name, parentRoomId } = call.input;
      if (parentRoomId !== null) topLevelRoom(graph, parentRoomId);
      const roomId = crypto.randomUUID() as RoomId;
      writer.room(roomId, { id: roomId, parentRoomId, name });
      // A Folder inherits its parent Room, which the creator controls; a top-level Room inherits only the top Room.
      // After an approval the creator gets the Wire that the approver read about, whatever this session could ask for.
      const extra =
        parentRoomId !== null
          ? null
          : request
            ? approvedCreatorWire(sql, request)
            : creatorWire(loadGraph(sql), callerSession, roomId, now, null);
      if (extra !== null) {
        const wireId = crypto.randomUUID() as WireId;
        writer.wire(wireId, {
          id: wireId,
          targetKind: "room",
          targetId: roomId,
          who: caller,
          level: "control",
          ops: null,
          ...extra,
        });
      }
      return { roomId, changeId: done(`room.create ${name}`) };
    }
    case "room.move": {
      const { roomId, toParentRoomId } = call.input;
      if (roomId === PRIVATE_ROOM_ID) throw invalid("The Private room stays a top-level room.");
      if (roomId === toParentRoomId) throw invalid("A room cannot hold itself.");
      topLevelRoom(graph, toParentRoomId);
      if ([...graph.rooms.values()].some((room) => room.parentRoomId === roomId))
        throw invalid(`Room ${roomId} has folders, so it cannot become a folder.`);
      writer.room(roomId, {
        ...found(store.getRoom(sql, roomId), "room", roomId),
        parentRoomId: toParentRoomId,
      });
      return { changeId: done(`room.move ${roomId} into ${toParentRoomId}`) };
    }
    case "room.turn_into_room": {
      const { roomId } = call.input;
      if (getRoom(graph, roomId).parentRoomId === null)
        throw invalid(`Room ${roomId} is already a top-level room.`);
      writer.room(roomId, { ...found(store.getRoom(sql, roomId), "room", roomId), parentRoomId: null });
      return { changeId: done(`room.turn_into_room ${roomId}`) };
    }
    case "wire.set": {
      const input = call.input;
      if (input.targetKind === "room" && input.targetId === PRIVATE_ROOM_ID)
        throw invalid("The Private room holds no Wires.");
      const unknown = unknownMember(graph, input);
      if (unknown) throw new OpFailure("not-found", noMember(unknown));
      if (input.wireId === null && stricterTwin(graph, input, input.who) !== null)
        throw invalid(refusalSentence({ reason: "already-shared" }));
      const wireId = input.wireId ?? (crypto.randomUUID() as WireId);
      // With all conditions named, none can go away unseen.
      if (input.requirements === undefined) editableWire(sql, wireId);
      writer.wire(wireId, {
        id: wireId,
        targetKind: input.targetKind,
        targetId: input.targetId,
        who: input.who,
        level: input.level,
        ops: input.ops,
        endsAt: input.endsAt,
        // The columns say what they can. An older kitshn reads those, too.
        ...(writtenConditions({ requirements: normalizeWireRequirements(input) }) ??
          describedConditions(input)),
      });
      return { wireId, changeId: done(`wire.set ${wireId} on ${targetKey(asTarget(input))}`) };
    }
    case "wire.share": {
      const share = call.input;
      const reads = addressReader(graph, callerSession, now);
      const written = writeShare(sql, writer, graph, share, installation, reads);
      return {
        ...written,
        // One person goes by name, as far as the reader sees them.
        changeId: done(
          `wire.share ${targetKey(asTarget(share))} ${written.wires.length}${written.wires.length === 1 ? ` ${written.wires[0]!.memberId}` : ""}`,
        ),
      };
    }
    case "wire.delete": {
      const { wireId } = call.input;
      writer.wire(wireId, null);
      return { changeId: done(`wire.delete ${wireId}`) };
    }
    case "member.set":
      return memberSet(
        sql,
        writer,
        graph,
        call.input,
        now,
        done,
        call.input.kind !== "leaf" ||
          call.input.verifier !== "person" ||
          readsAddresses(graph, callerSession.memberId, now),
      );
    case "member.delete":
      return deleteMemberRows(sql, writer, graph, call.input.memberId, now, done);
    case "pause.set": {
      const { paused, lockdown = false } = call.input;
      if (lockdown && !paused) throw invalid("Lockdown is a pause: send paused: true with it.");
      // The lockdown may have started after the request passed as a plain Pause.
      if (callerSession.passkeyUnchecked && !lockdown && pauseModeOf(sql) === "lockdown")
        throw new OpFailure("refused", "kitshn went into lockdown meanwhile. Nothing changed.");
      store.putMeta(sql, PAUSE_MODE_KEY, lockdown ? "lockdown" : paused ? "pause" : "off");
      // After it, everybody verifies again.
      if (paused) sql.exec("DELETE FROM verification_proofs");
      if (!paused) {
        endReturn(sql, now);
        afterPause(sql);
      }
      return { paused };
    }
    case "verification.set": {
      const before = trustSettings(sql);
      const after = trustAfter(before, call.input);
      if (givers && easesTrust(before, after)) {
        const through = actingView();
        if (through !== null) viewHoldsKitshn(graph, through, now);
        holdAll(graph, givers, now);
      }
      putTrust(sql, after);
      const again = "Change the settings for verification again instead.";
      return { changeId: recordChange(sql, writer, caller, "verification.set", now, null, again) };
    }
    case "change.undo":
      return undo(sql, graph, callerSession, call.input.changeId, now, rulesFor, givers, request);
    case "client.propose":
    case "client.status":
    case "client.disconnect":
    case "client.preview":
    case "client.review":
    case "client.grant":
    case "client.revoke":
    case "ask.cancel":
    case "command.status":
    case "ask.read":
    case "card.stage_icon":
    case "machine.join":
      throw new Error(`${call.op} has its own path`);
  }
}

/** Left out, the login stays: whoever may rename a person need not see their address (`state/addresses`). */
function loginGiven(
  { externalId, verifier }: Extract<OpInput<"member.set">, { readonly kind: "leaf" }>,
  existing: Member | undefined,
): string {
  if (externalId !== undefined) return externalId;
  if (existing?.kind === "leaf" && existing.verifier === verifier) return existing.externalId;
  throw invalid("A new Member needs externalId, such as an email address.");
}

function memberSet(
  sql: SqlStorage,
  writer: Writer,
  graph: Graph,
  input: OpInput<"member.set">,
  now: number,
  done: (summary: ChangeSummary) => ChangeId,
  /** The caller may read that somebody has this address. */
  tellsTaken: boolean,
): OpOutput<"member.set"> {
  const memberId = input.memberId ?? (crypto.randomUUID() as MemberId);
  if (memberId === EVERYONE_MEMBER_ID) throw invalid("The built-in everyone Member does not change.");
  if (input.kind === "leaf" && input.verifier === "everyone")
    throw invalid("Only the built-in everyone Member has the everyone verifier.");
  const existing = graph.members.get(memberId);
  if (input.memberId !== null && existing === undefined)
    throw new OpFailure("not-found", `No member ${memberId}.`);
  if (existing?.kind === "set" && existing.managedBy !== undefined) throw managedSetRefusal(existing);
  if (isView(existing))
    throw invalid("A view is neither a person nor a login, so member.set does not change it.");
  if (existing !== undefined && existing.kind !== input.kind)
    throw invalid(`Member ${memberId} is a ${existing.kind}; a member keeps its kind.`);
  const guest = input.kind === "leaf" && isGuest(existing) && input.guest !== false;
  if (guest && input.verifier !== "person") throw invalid(`${publicName(graph, memberId)} ${GUEST_MESSAGE}.`);
  const name = input.name ?? existing?.name;
  if (name === undefined) throw invalid("A new group or account needs a name.");
  const children = input.kind === "leaf" ? [] : childrenAfter(existing, input);
  const next: Member =
    input.kind === "leaf"
      ? {
          kind: "leaf",
          id: memberId,
          name,
          verifier: input.verifier,
          externalId: loginGiven(input, existing),
          ...(guest ? { guest } : {}),
        }
      : input.kind === "identity"
        ? { kind: "identity", id: memberId, name, leafIds: children }
        : { kind: "set", id: memberId, name, memberIds: children };
  const view = childrenOf(next).find((id) => isView(graph.members.get(id)));
  if (view !== undefined) throw invalid(`${publicName(graph, view)} is a view, so it joins no group.`);
  if (next.kind === "identity") checkIdentityLeaves(graph, next);
  const visitor = childrenOf(next)
    .map((id) => graph.members.get(id))
    .find(isGuest);
  if (visitor !== undefined) throw invalid(`${publicName(graph, visitor.id)} ${GUEST_MESSAGE}.`);
  // A set that holds a `place` set would make its self-reported members a security boundary.
  const reported = childrenOf(next).find((id) => isSelfReportedSet(graph.members.get(id)));
  if (reported !== undefined) throw invalid(`${publicName(graph, reported)} ${SELF_REPORTED_SET_MESSAGE}.`);
  // Its Wires mean something on a Site only, so inside another set it would promise access that nobody gets.
  if (childrenOf(next).includes(KERNEL_SETS.signedIn.id))
    throw invalid(`${KERNEL_SETS.signedIn.name} sits in no set.`);
  if (input.kind === "leaf" && loginTaken(graph, input))
    throw invalid(
      tellsTaken
        ? `Another member already holds ${input.verifier} ${input.externalId}.`
        : "This change cannot be made. Ask somebody who manages the Members of this kitshn why.",
    );
  const issues = validateGraph({
    rooms: [...graph.rooms.values()],
    cards: [...graph.cards.values()],
    wires: [...graph.wires.values()],
    members: [...[...graph.members.values()].filter((member) => member.id !== memberId), next],
  });
  if (issues.length > 0) throw invalid(`Invalid member: ${issues.map((issue) => issue.issue).join(", ")}.`);
  const body = { name, ...tokenBody(sql, existing, input), ...(guest ? { guest } : {}) };
  writer.member(memberId, {
    member:
      next.kind === "leaf"
        ? { id: memberId, kind: "leaf", verifier: next.verifier, externalId: next.externalId, body }
        : { id: memberId, kind: next.kind, body },
    memberIds: childrenOf(next),
  });
  const lost = lostApprovals(sql, graph, wholeGraph(sql), now);
  if (lost.length > 0)
    throw invalid(
      `With this change, nobody could give every approval of the Wires ${lost.join(", ")}. Change their approver first.`,
    );
  return { memberId, changeId: done(`member.set ${memberId}`) };
}

/** The identity rules of `buildGraph`, as messages that name the leaf: only leaves, and each in one identity at most. */
function checkIdentityLeaves(graph: Graph, identity: IdentityMember): void {
  for (const leafId of identity.leafIds) {
    const held = graph.members.get(leafId);
    if (held === undefined) throw new OpFailure("not-found", `No member ${leafId}.`);
    if (held.kind !== "leaf" || held.id === EVERYONE_MEMBER_ID)
      throw invalid(
        `An identity holds only leaves, and ${publicName(graph, leafId)} is ${held.kind === "leaf" ? "everyone" : `a ${held.kind}`}.`,
      );
    const other = graph.identityOf.get(leafId);
    if (other !== undefined && other !== identity.id)
      throw invalid(
        `${publicName(graph, leafId)} is in the identity ${publicName(graph, other)}. Take it out there first.`,
      );
  }
}

/** Each Screen has tiles of its own, so nobody says that it shows those of another one. */
function withTiles(graph: Graph, card: Card | undefined, config: JsonObject): JsonObject {
  if (card && config["start"] !== true) startStays(graph, card.id);
  const now = card && capabilityConfig(card, "screen")?.["tiles"];
  if (config["tiles"] !== undefined && config["tiles"] !== now)
    throw invalid("kitshn says where a Screen keeps its tiles. Send its settings without them.");
  return now === undefined ? config : { ...config, tiles: now };
}

/**
 * The tiles of the Map and the List are on a Screen, so without any they would have no place to stay. And a device that chose
 * none starts with one that somebody named, so no other one takes that over by itself.
 */
function lastScreenStays(graph: Graph, cardId: CardId): void {
  const isScreen = (card: Card | undefined) => card !== undefined && screenTiles(card) !== null;
  if (!isScreen(graph.cards.get(cardId))) return;
  if (![...graph.cards.values()].some((card) => card.id !== cardId && isScreen(card)))
    throw invalid("This is the only Screen. It holds the places of the Rooms and cards, so it stays.");
  startStays(graph, cardId);
}
function startStays(graph: Graph, cardId: CardId): void {
  const starts = [...graph.cards.values()].filter((card) => screenOf(card)?.start);
  if (starts.length === 1 && starts[0]!.id === cardId)
    throw invalid("Devices that chose no Screen show this one. Let them show another one first.");
}

/** Refuses a Wire for, or asked of, a `place` set: what a daemon reports of itself grants nothing (`isSelfReportedSet`). */
function selfReportedRefusal(graph: Graph, ...memberIds: readonly (MemberId | null)[]): void {
  for (const memberId of memberIds)
    if (memberId !== null && isSelfReportedSet(graph.members.get(memberId)))
      throw invalid(`${publicName(graph, memberId)} ${SELF_REPORTED_SET_MESSAGE}.`);
}

/** An automated set takes no edit: its keeper (the kernel or a plugin) holds its members, name and life. */
const managedSetRefusal = (set: SetMember) =>
  invalid(
    isSelfReportedSet(set)
      ? `${set.name} (${set.id}) is an automated set that the ${set.managedBy?.plugin} plugin keeps. Use it in runOn or runsOn; it cannot hold Wires or sit in another set.`
      : set.id === KERNEL_SETS.signedIn.id
        ? `${set.name} (${set.id}) is built in and holds nobody. Wire it to a Site on Cloudflare.`
        : `${set.name} (${set.id}) is an automated set that ${set.managedBy?.plugin === "kernel" ? "kitshn" : `the ${set.managedBy?.plugin} plugin`} keeps. Wire it, or put it in a set of your own; its members change on their own.`,
  );

const REMOVED_AGENT = "removed-agent";
/**
 * An attested subject of a machine, such as an agent, gets a Member at its first call, in the set of its group. Its
 * machine can go on signing for it, so a deleted one gets a new Member later, but no place in the group: whoever deleted
 * it took that away. An owner can put it back.
 */
const rememberRemovedAgent = (sql: SqlStorage, externalId: string) =>
  store.putPluginKv(sql, REMOVED_AGENT, externalId, new ArrayBuffer(0));
export const isRemovedAgent = (sql: SqlStorage, externalId: string): boolean =>
  store.getPluginKv(sql, REMOVED_AGENT, externalId) !== null;

/**
 * Deletes a Member with its Wires and its edges in identities and Member sets, all through the Writer so Undo brings those rows back.
 * A machine's place leaf goes with its place card, a token goes through `device.revoke`, and a Member that approves a
 * Wire, or the last leaf of a set that does, stays until the Wire names another approver. K-105 runs in `commit`.
 * Like `device.revoke`, the Asks of the Member go with it (ON DELETE CASCADE), and Undo does not bring them back.
 */
export function deleteMemberRows(
  sql: SqlStorage,
  writer: Writer,
  graph: Graph,
  memberId: MemberId,
  now: number,
  done: (summary: ChangeSummary) => ChangeId,
): OpOutput<"member.delete"> {
  if (memberId === EVERYONE_MEMBER_ID) throw invalid("The built-in everyone Member stays.");
  const member = found(graph.members.get(memberId) ?? null, "member", memberId);
  if (member.kind === "set" && member.managedBy !== undefined) throw managedSetRefusal(member);
  if (isView(member) && isOwnView(member))
    throw invalid(
      `${member.name} is a view that kitshn brings, so it stays. Change or remove its share instead: then it may do less.`,
    );
  if (memberId === DEPLOY_SET_ID)
    throw invalid(
      `${publicName(graph, memberId)} is the set of the machines that deploys may use (K-610), so it stays. Take machines out of it instead.`,
    );
  if (member.kind === "leaf" && member.verifier === "place" && graph.cards.has(member.externalId))
    throw invalid(
      `${publicName(graph, memberId)} is the identity of the machine ${member.externalId}. Remove the machine instead.`,
    );
  // device.revoke also deletes the Access service token of a paired device, which a delete would leave behind.
  if (member.kind === "leaf" && member.verifier === "token")
    throw invalid(
      `${publicName(graph, memberId)} is a token. Revoke it with device.revoke, which also deletes its Access service token.`,
    );
  const asked = approvedWires(sql, graph).filter((wire) =>
    wire.approvals.some((each) => each.memberId === memberId),
  );
  // The apps of this person end with them, so what these apps may ask them for goes too, and holds nobody back.
  const apps = appsOf(sql, memberId);
  for (const { id, who } of asked) if (apps.has(who)) writer.wire(id, null);
  const approves = asked.filter(({ who }) => !apps.has(who));
  if (approves.length > 0)
    throw invalid(
      `${publicName(graph, memberId)} approves the Wires ${approves.map((wire) => wire.id).join(", ")}. Change their approver first.`,
    );
  for (const holder of graph.members.values()) {
    const children = childrenOf(holder);
    // The edges of an automated set go with the row, and its keeper puts them back; History holds none of them.
    if (!children.includes(memberId) || (holder.kind === "set" && holder.managedBy !== undefined)) continue;
    writer.member(holder.id, {
      member: found(store.getMember(sql, holder.id), "member", holder.id),
      memberIds: children.filter((id) => id !== memberId),
    });
  }
  writer.member(memberId, null);
  if (member.kind === "leaf" && member.verifier === "place") rememberRemovedAgent(sql, member.externalId);
  const lost = lostApprovals(sql, graph, wholeGraph(sql), now);
  if (lost.length > 0)
    throw invalid(
      `Without ${publicName(graph, memberId)}, nobody could give every approval of the Wires ${lost.join(", ")}. Change their approver first.`,
    );
  const app = member.kind === "leaf" && member.verifier === "oauth";
  return { changeId: done(`${app ? "oauth.disconnect" : "member.delete"} ${memberId} ${member.name}`) };
}

/**
 * The service token id of a `token` leaf (K-402), and the mark of a device token that an invite made (devices.ts). An
 * edit that keeps the client id keeps both: a rename never drops the token from Access policies, and
 * `device.revoke` still deletes the service token of a renamed device. A new client id is another token, so both go.
 */
function tokenBody(
  sql: SqlStorage,
  existing: Member | undefined,
  input: OpInput<"member.set">,
): { serviceTokenId?: string; device?: true } {
  if (input.kind !== "leaf") return {};
  if (input.verifier !== "token") {
    if (input.serviceTokenId !== undefined) throw invalid("Only a token member has a service token id.");
    return {};
  }
  const same =
    existing?.kind === "leaf" && existing.verifier === "token" && existing.externalId === input.externalId;
  const stored = same ? found(store.getMember(sql, existing.id), "member", existing.id).body : null;
  const kept = input.serviceTokenId ?? (stored === null ? null : serviceTokenIdOf(stored));
  return {
    ...(kept === null ? {} : { serviceTokenId: kept }),
    ...(stored !== null && madeByInvite(stored) ? { device: true as const } : {}),
  };
}
