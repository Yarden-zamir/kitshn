import type { ChangeSummary } from "@kitshn/core/history";
import { isNo, noesFor } from "./noes.ts";
import { MAX_CALL_BYTES, MAX_PUBLIC_CALL_BYTES, memoryText, operationSet } from "@kitshn/core/client";
import { readLimited } from "../shared/read-limited.ts";
import { PLAN_LIMIT_CLOSE, type OperationSource, type PlanView, type StorageParts } from "@kitshn/core/usage";
import { planOf, planView } from "./cloudflare-plan.ts";
import { publicName, viewName } from "./shown-members.ts";
import { FAILED_JOB_STATES } from "@kitshn/core/history";
import { OperationUsage, builtinOperations } from "./operation-usage.ts";
import { dailyLimit, nextReset, type Notes } from "../plan-limit.ts";
import { digest, passkeyEnded } from "../identity/session.ts";
import { hasProof } from "../identity/proof.ts";
import { noRequest } from "@kitshn/core";
import { pruneAsks } from "./ask-prune.ts";
import { onTopRoom } from "./top-room.ts";
import { SSH_IDENTITIES_OP, type SshIdentity } from "../../../../kitshn/src/ssh-agent.ts";
import { ACCESS_JWT_HEADER } from "../plugins/cf-access.ts";
import { CloudflareError } from "../plugins/cloudflare.ts";
import { countSeats, holdsSignedInWire, seatsDue, seatsMissed, seatsUsed, signInStatus } from "./seats.ts";
import { SHARING_SYNC_KEY } from "../db/identity-migration.ts";
import { PageWriter, dirtyPages, nextPage, pagesPending } from "./public-pages.ts";
import { HOST_TTL_MS } from "../public-page.ts";
import { control, replaceControl } from "../page-control.ts";
import { isMembers, liveAudience } from "./live-audience.ts";
import { pushGraph, unattendedGraph } from "./unattended.ts";
import { nextPromptDue, requestMessage } from "../requests/notifications.ts";
import { backoffMs, CALLS_PER_RUN } from "../reconcile/engine.ts";
import { operations, operationRequest, runtimeRequests } from "../identity/runtime.ts";
import {
  currentProjection,
  expiredForReconcile,
  externalFacts,
  type TimedWire,
} from "./external-projection.ts";
import { uuid } from "../sharing/proposal.ts";
import { isMapOperation, isSharing, operationReference } from "./operation-references.ts";
import {
  pressed,
  requestedAt,
  openRequests,
  requestAsAsk,
  requestStatus,
  deployRequests,
  prepareCall,
  inTime,
  type OperationRequest,
  type DeployRequests,
  newRequestFor,
  startsLater,
} from "./operation-requests.ts";
import {
  hasLoginCookie,
  identityHttp,
  namedLogin,
  operationSession,
  pageSession,
  readingSession,
} from "../identity/http.ts";
import { invalidate, transport, type IdentityBindings } from "../identity/transport.ts";
import { audiencesFor, isFor } from "../requests/history-index.ts";
import { recordDeployment, recoverServiceCalls, SERVICE_PUBLISH_OP } from "./workload-placement.ts";
import { severalState, SiteAction } from "./site-actions.ts";
import { identitySwitchedOn } from "./identity-on.ts";
import {
  completeIdentitySwitch,
  offByInstaller,
  identityPlugin,
  identitySwitchDue,
  type IdentitySwitchSource,
} from "./identity-switch.ts";
import { moveAtOnce, moveByItself, movedFor, moveWaits } from "./identity-move.ts";
import { POLICY_READS } from "../identity/access-policy.ts";
import { passkeyTrustedFrom, PROVIDER_STANDS_IN } from "../identity/passkey-trust.ts";
import { Copies, within } from "./copies.ts";
import { awaitsResume, CLOSED_MESSAGE, returnedCopy, waitsForResume, type Returned } from "./closed.ts";
import {
  Returns,
  returnState,
  reviewReturn,
  type Asked,
  type ImportStatus,
  type ReviewSource,
} from "./return.ts";
import { ADD_OP, InfrastructureManager, runtimeZones, within as inDomain } from "./infrastructure.ts";
import { dueDefaultShares } from "./default-shares.ts";
import type { Installation } from "./infra-provider.ts";
// The v3 Durable Object: one SQLite graph, one alarm, and one Hibernatable WebSocket per open tab.
import { forgetPublished } from "./site-file.ts";
import type { CheckSiteFiles } from "./workload-placement.ts";
import {
  HOSTNAME,
  jobExecution,
  type RecipeEvents,
  EVERYONE_MEMBER_ID,
  type KeyRef,
  KITSHN_ROOM_ID,
  screenTiles,
  startScreen,
  SCREEN_PAGE_PARAM,
  decodeTiles,
  patchSeen,
  targetKey,
  patchTiles,
  type ViewTilesPatch,
  ASK_DURATIONS,
  INTENT_HEADER,
  INTENT_MAX_CHARS,
  NO_ASK_HEADER,
  callerLeaves,
  cardTarget,
  effectiveAudience,
  everyoneViews,
  isOpName,
  isEventOpName,
  type EventOpOutput,
  type OpOutput,
  eventOps,
  proxySetupProblem,
  secretReadOp,
  type AskId,
  type ChangeId,
  type Card,
  type CardId,
  type JobId,
  type Graph,
  cardHostnames,
  isIncluded,
  machinePlace,
  opWords,
  type MemberId,
  type Outcome,
  type Requirement,
  REPEAT_HEADER,
  VIEW_HEADER,
  PAGE_HEADER,
  YES_HEADER,
  refusalSentence,
  CLIENT_HEADER,
  MEMBER_HEADER,
  REQUEST_HEADER,
  type OpError,
  type OpInput,
  type RouteOpName,
  type Verifier,
  checkK105,
  kernelOps,
  isPlaceCard,
  workloadDriver,
  workloadIngress,
  siteFile,
  isJsonObject,
  capabilityConfig,
  deployingRepo,
  repoIdOf,
  keyMetas,
  externalCapability,
  runtimeCapability,
  hasFullControl,
  type JsonObject,
  canonicalJson,
  PLACE_EDGE_ID,
  base64url,
  BUILT_IN_EVENTS,
  decodeEventPayload,
  type EventEnvelope,
  type EventPayload,
  type Printed,
  type EventType,
  evaluateProxyTokenRule,
  holdsGrant,
  type Member,
  type Wire,
  signedInOpen,
  previewOf,
  withHostnames,
  isRecord,
  LOCAL_ROUTE_HEADER,
  atLeast,
  DEFAULT_DEPLOY_REFS,
} from "@kitshn/core";
import { ACCESS_WINDOW_MS, type CopiesForMachine } from "@kitshn/core/client";
import { NOT_REGISTERED } from "@kitshn/core/discovery";
import { ADDRESS_IN_USE } from "@kitshn/core/publish";
import { DurableObject } from "cloudflare:workers";
import {
  ATTEST_HEADER,
  CARD_CALL_HEADER,
  PLUGIN_HEADER,
  attestedExternalId,
  attestedGroupName,
  verifyAttestation,
  verifyPluginCall,
  verifyCardCall,
  type AttestPayload,
} from "@kitshn/core/attest";
import { Option, Schema } from "effect";
import { migrateV3 } from "../db/schema.ts";
import type { SiteSubmission, SubmissionReply } from "../site/submissions.ts";
import { meterStorageSql, sampleSql } from "../db/cost.ts";
import {
  USAGE_META_KEY,
  addSample,
  USAGE_TICK_MS,
  UsageMeter,
  alertKind,
  alertMessage,
  alertUrgency,
  analyticsDue,
  cardOfInput,
  decodeUsage,
  emptyUsage,
  pollAnalytics,
  onlyCards,
  routeOp,
  usageSummary,
  usageTick,
  zonesDue,
  type AnalyticsResult,
  type UsageAnalyticsConfig,
  type UsageTag,
} from "./usage.ts";
import { hookClientKey, hookTokenSecret, pruneForgotten } from "./forgotten.ts";
import * as store from "../db/store.ts";
import type { GoBackReply, GoBackStep } from "../site/go-back.ts";
import { CHANGES_TIME, type SiteTime } from "../plugins/site-time.ts";
import type { SiteBlocks } from "../plugins/site-visitors.ts";
import { block, blockedVisitors, forgetBlocks, isBlocked, unblock } from "./visitors.ts";
import { SiteGoBacks, lastChange, noEarlierTimes, timeout, type GoBackRecord } from "./site-go-back.ts";
import {
  claimSitePurge,
  deletedSites,
  sitesToPurge,
  dueMovedCopies,
  forgetMovedCopy,
  forgetPurgedSite,
  nextSitePurge,
  releaseSites,
  wasOnMachine,
} from "./site-retention.ts";
import type { ContentAudiences, ContentLogin } from "../plugins/cf-access.ts";
import { CardIdSchema, PluginError, isPluginOff, type Plugin, type PluginOff } from "../plugins/contract.ts";
import { isLibraryCard, singleFileKey } from "./library.ts";
import { pullRequestTrusted, type AuthorTrust, type WebhookFact } from "../plugins/github-webhook.ts";
import {
  evaluatePreviewTrust,
  repoPolicyFromBody,
  refRefusal,
  runIsPreview,
  type RepoData,
  type PreviewTrustMode,
  type RepoPreviewPolicy,
} from "../plugins/github.ts";
import { RegistryError, createRegistry, retiredOp, type Registry } from "../plugins/registry.ts";
import { sqlAllowedRuns, sqlCards, sqlValues } from "../plugins/sql.ts";
import { releasesOn, endHandover, nextHandover, releasePlugin, type MovingSite } from "./release.ts";
import {
  activeSiteRevision,
  nextLook,
  pendingSiteRoutes,
  reserveSite,
  saysWhyNow,
  unconfirmed,
  unconfirmedWaits,
} from "./release-store.ts";
import {
  COMPOSE_BUNDLE_OP,
  beginBringing,
  endOldStarts,
  endStart,
  landingOf,
  startOf,
  startedOn,
  workerBrings,
  type StartRow,
} from "./starts.ts";
import { nextPrune, pruneSites } from "./site-prune.ts";
import { askAudience, readsAsk, askUrl, askView, sha256Hex, decodeSpec, markUsed } from "./asks.ts";
import { isPerson } from "./person-gate.ts";
import { memberGeneration } from "../db/identity-store.ts";
import { answerableAsks, askState, callerAsks, endOf } from "./ask-state.ts";
import { askBindingKey, readSecret, secretOnce, secretsKey, writeSecret } from "./secrets.ts";
import { CONNECT_PING, CONNECT_PONG } from "../../../../daemon/src/v3/protocol.ts";
import { ACTIVE_JOB_STATES } from "../db/schema.ts";
import {
  ANOTHER_SHARE,
  actionsOf,
  definitionOf,
  deployOf,
  endJob,
  isExecOp,
  jobEvent,
  type ExecRuntime,
} from "./exec.ts";
import { isStatsOp, seesCard, withoutAdvice } from "./stats.ts";
import { nextCheck, runsOfChecks, tellGitHub } from "./commit-checks.ts";
import { standingName, EventEngine, EventError, LEASE_MS, type EndedDelivery } from "./pubsub.ts";
import { eventInput } from "@kitshn/core/subscription-rules";
import { isMachineEventOp, opHandlerOutcome, subscriberCaller, type SubscriberRead } from "./event-ops.ts";
import { lookEnds, looksToEnd } from "./looks.ts";
import { standsFor, closedAt, endLostStanding } from "./standing.ts";
import { dropAppRights } from "./app-rights.ts";
import { approvedPreviews, endOnce, endPreviews } from "./preview-access.ts";
import { askReason, requestEnds } from "./same-computer.ts";
import {
  approvedEntries,
  buttonName,
  approvedHooks,
  entryApproval,
  entryCovers,
  hookName,
  secretNeed,
  siteEntries,
  webhookName,
} from "./site-standing.ts";
import {
  allOf,
  type EndedAccess,
  type RunsOn,
  prunePasses,
  redeemPass,
  type StoreEnv,
  provenBy,
} from "./passes.ts";
import { isPasskeyCliPath, nextPasskeyCliExpiry, passkeyCliRoute, sweepPasskeyCli } from "./passkey-cli.ts";
import {
  passHash,
  sessionHostname,
  isMachineCard,
  disconnected,
  visibleConnection,
  canCheckRoute,
  type CardWaits,
  type MachineConnection,
  type AddressWait,
} from "@kitshn/core";
import { evaluateRule } from "./acting.ts";
import { openJobs, updateWait } from "./waits.ts";
import { caPublicLine, machineCa, newSshCa, signUserCertificate, type StoredCa } from "./ssh.ts";
import {
  accessAudiences,
  ownFiles,
  resolveActiveSite,
  siteHolds,
  siteVisit,
  resolveContent,
  resolvePublicHost,
  signedOutAt,
  signedOutSince,
  type ActiveSiteAnswer,
  type ContentAnswer,
  type ContentRequest,
} from "./content.ts";
import {
  BACKUP_PLUGIN,
  BUCKET_BYTES_KEY,
  BUCKET_PARTS_KEY,
  backupAccess,
  backups,
  measureBucket,
  hasDailyBackupCards,
  type BackupAccess,
  type Backups,
  type BucketLister,
} from "./backup.ts";
import { broughtEvents, landEvents, type BroughtEvent } from "./brought-events.ts";
import {
  approveBrought,
  deployPlugin,
  endedActions,
  liveOf,
  writeActions,
  type DeployPluginConfig,
} from "./deploy.ts";
import { claimedHostnames, includedRefusal, includedZone } from "./hosts.ts";
import {
  syncZoneCards,
  zoneClaimRefusal,
  zoneRequirements,
  type HostClaim,
  type HostClaimant,
} from "./zones.ts";
import { MAX_ENV_CHECK_CARDS } from "../shared/store-env.ts";
import { envBindings, envOfCard, recipeCards, recipeMap } from "./recipes.ts";
import {
  checkStoredEnvs,
  passiveEnvInputs,
  callerProdEnv,
  type StoreApps,
  type StoresConfig,
} from "../plugins/stores.ts";
import { deployed, envChanged, removed, type DriftDeps } from "./drift.ts";
import { EnvBindings, type EnvBindings as EnvBindingsType } from "../../../../kitshn/src/v3/env.ts";
import {
  needsAccessRevocation,
  addressWaits,
  leftoverWaits,
  reconcileCloudflare,
  RELAY_TOKEN_NAME,
  relayServiceToken,
  type AccountApi,
  type CloudflareConfig,
  cfWaits,
  endCfWaits,
} from "./cloudflare.ts";
import { Writer } from "./changes.ts";
import { projectionImpact } from "./projections.ts";
import {
  DEFAULT_MAX_ATTEMPTS,
  type OpButtonConfig,
  activeConfigOf,
  hasSiteSockets,
  cronPayload,
  envelopeOf,
  hookBody,
  hookTokenCards,
  hookTokenName,
  inboundStore,
  opButtonInput,
  opButtonOpProblem,
  secretsEqual,
  type ActiveConfig,
  rowShapes,
  siteIndexes,
  type SiteSettings,
  machineDataProblem,
  type RowShape,
  type ShapeChange,
  type CronFire,
  type HookMessage,
  type SiteCall,
  type HookResolution,
  type Json,
  type SecretRef,
  type SiteOpAnswer,
  nextCronTime,
  grantRuns,
  MAX_INPUT_DEPTH,
  nestsDeeper,
} from "@kitshn/core/active-site";
import { queueSitesOnPlace, resolveHook } from "./hooks.ts";
import {
  notAllowed,
  proxyCallRefusal,
  proxyTarget,
  resolveProxy,
  type ProxyCall,
  type ProxyResolveDeps,
  type ProxyTarget,
  type ProxyTokenClaim,
} from "./proxy.ts";
import { newProxyTokenNonce, signProxyGrant } from "./proxy-tokens.ts";
import {
  PROXY_CALL_OP,
  decodeProxyTokenBody,
  proxyConfigOf,
  proxyPlugin,
  type IssueProxyToken,
  type IssuerOf,
  type IssuedProxyToken,
  type ProxyConfig,
  type ProxyTokenView,
} from "../plugins/proxy.ts";
import { removeCapability, setCapability, writeDeployedCapability } from "./capability-hooks.ts";
import { builtInServes, capabilityRulesFrom } from "./plugin-capabilities.ts";
import { nextReceiptSweep, sweepReceipts, tracks } from "./commands.ts";
import {
  captureCapabilitySync,
  dataSync,
  failCapabilitySync,
  noteHandOver,
  saysNotTaken,
  settleCapabilitySync,
} from "./capability-sync.ts";
import { actionsPlugin } from "../plugins/actions.ts";
import { nextExpiryDue, sweepExpiry } from "./expiry.ts";
import {
  ofService,
  actionKindOf,
  BACKUP_SCHEDULE,
  hasScheduleRow,
  nextScheduleAt,
  recordHealth,
  runDueSchedules,
  runRetest,
  runTriggers,
  runWebhook,
  approvedActions,
  scheduleViews,
  tellOnce,
  syncBackupSchedule,
  syncSchedules,
  type Actions,
  type HealthStep,
  type ScheduleDeps,
} from "./schedules.ts";
import type { HttpActionRuntime, ReservedTargets } from "./http-action.ts";
import type { FileAnswer, FileLease } from "../delivery-file.ts";
import { cardPrefix, type Bucket } from "../plugins/files.ts";
import type { PendingDrop } from "kitshn/beam";
import { deleteDrop, dropKey, hasDrop, nextDropDue, readyDrop, readyDrops, staleDrops } from "./drops.ts";
import {
  ConnectBridge,
  DAEMON_TAG,
  OFFLINE,
  machineMember,
  placeKey,
  isSessionHost,
  placeOfClient,
  linkedProxyCalls,
  tunnelHostProblem,
  type ConnectConfig,
} from "./connect.ts";
import {
  executionContext,
  jobCause,
  runOfJob,
  type ExecutionCause,
  type Broadcast,
  type LiveEvent,
} from "./events.ts";
import {
  cardTitle,
  findLeaf,
  loadGraph,
  omittedWires,
  readingGraph,
  threadName,
  wholeGraph,
} from "./graph.ts";
import { linkedRepos, settingsOf, type RepoDefaults, type WorkerEntry } from "./repo-settings.ts";
import { identitySnapshot } from "../db/identity-store.ts";
import { readsAsOwner } from "./owners.ts";
import { policyMap } from "../sharing/map.ts";
import { askingApp } from "../oauth/asking.ts";
import { AppAddresses } from "../oauth/addresses.ts";
import type { mcpInventory } from "../reconcile/mcp-inventory.ts";
import { NOT_FOR_APPS } from "../reconcile/mcp-oauth.ts";
import {
  AppConnections,
  appsOn,
  nextConnectionEnd,
  sweepConnections,
  loginsOfPerson,
} from "../oauth/connections.ts";
import type { TokenAnswer } from "../oauth/connections.ts";
import type { AppReply, AppsKernel, AppsState } from "../oauth/http.ts";
import { readAuthorization } from "../oauth/authorization.ts";
import { oauthPlugin } from "../oauth/plugin.ts";
import { registrationKey } from "../oauth/tokens.ts";
import { APP_INSTRUCTIONS, APP_OPS, negotiate } from "../oauth/tools.ts";
import {
  diagnoseSystem,
  introspectionPlugins,
  listPlugins,
  policyAccess,
  readStateSummary,
  type Deployment,
  type IntrospectSource,
} from "./introspect.ts";
import { newerRequest } from "./first-deploy.ts";
import {
  awaitsCall,
  hastenCommands,
  nextRestart,
  NotStarted,
  restartOf,
  prunePresses,
  settlePress,
  runRestarts,
  type CommandCall,
  type PressCall,
} from "./run-restarts.ts";
import { runWait } from "./run-waits.ts";
import { awaitsRetry } from "../requests/lifecycle.ts";
import {
  dispatchWorkflow,
  findCheckRun,
  type GitHubApp,
  type Tokens,
  workflowRun,
  type WorkflowRun,
  writeCheckRun,
} from "../plugins/github-app.ts";
import type { PlaceRuntimeInfo } from "./placement.ts";
import { discoveryScope, handleMcp, mcpCall, mcpTools, rawBodyTools } from "./mcp.ts";
import {
  NO_ASK_HINT,
  NO_CHANGE,
  unchanged,
  commit,
  PAUSED_MESSAGE,
  hostTakenText,
  pauseModeOf,
  retainedSiteHosts,
  requestsPassive,
  runOp,
  refusalOf,
  type MapLimits,
  askAtPage,
  refused,
  toOpError,
  type AnyOpResult,
  type AskHint,
  type Caller,
  OpFailure,
  type OpOutcome,
  type PluginCaller,
  startGoesOn,
  ownRepoOf,
  noAsk,
  isRemovedAgent,
} from "./op.ts";
import { deviceMachines, devicePlugin, exchangeDevice, type DeviceMachine } from "./devices.ts";
import {
  DEVICE_JOIN_PATH,
  JOIN_EXCHANGE_PATH,
  cleanJoins,
  codeHolds,
  codeRequests,
  endCode,
  exchangeJoin,
  nextJoinDue,
  prewarmJoin,
  isJoinTokenPath,
  type JoinAnswer,
  type JoinContext,
} from "./join.ts";
import { KERNEL_NAMESPACES as KERNEL_OP_NAMESPACES } from "@kitshn/core";
import type { DeployedWorker } from "../plugins/cf-app.ts";
import { KITSHN2_PLUGIN, pluginNameProblem } from "@kitshn/core/plugin-names";
import {
  VAPID_META_KEY,
  MAX_ISSUE_PUSH_TARGETS,
  actionFailingPush,
  failureTells,
  askPushes,
  deliveryPush,
  devicesOf,
  jobEndPush,
  ownerIssueTargets,
  ownersPush,
  keyExpiryPush,
  nextOfflineDue,
  noteMachineOffline,
  parityRoute,
  notePush,
  removePushDevice,
  signOutAll,
  takeOfflineDue,
  type PushDeviceTarget,
  failedJobPushes,
  issuePushes,
  machinePushes,
  reminders,
  type PushBatch,
} from "./parity.ts";
import { Quiet, nextQuietEnd, quietHours, ringing } from "./quiet.ts";
import {
  pushTopic,
  sendPush,
  vapidKey,
  type PushOptions,
  type PushResult,
  type PushTarget,
  type VapidKey,
} from "./push.ts";
import {
  ASKS_ALIAS_PREFIX,
  ASKS_PREFIX,
  CALLER_HEADER,
  CONNECT_PATH,
  DEPLOY_OP_PREFIX,
  DEVICE_MACHINES_PATH,
  DIAGNOSTICS_PATH,
  INSTALLATION_PATH,
  PUBLIC_OP_PREFIX,
  ForwardedCaller,
  LAYOUT_PATH,
  PASSKEY_LAYOUT_PATH,
  PASSKEY_CLI_PATH,
  PASSKEY_CLI_POLL_PATH,
  PASSKEY_PREFIX,
  identityPath,
  HELD_READ_PREFIX,
  PROOF_PREFIX,
  PLUGINS_PATH,
  STATE_PATH,
  STORE_CHECKS_PATH,
  USAGE_PATH,
  error,
  isParityPath,
  isSignOutPath,
  siteRoute,
  type SiteRoute,
} from "./router.ts";
import { approveTakeover, takeoverHost, TakeoverInput } from "./takeover.ts";
import { cardIcon } from "./card-icons.ts";
import { GitHubHook, subscribesToGitHub } from "./github-hook.ts";
import { historyRead, lastBackups, newestVersion } from "./installation.ts";
import { olderProgram, OutdatedCalls } from "./outdated-calls.ts";
import type { InstallationRead, MachineInfo } from "../shared/reads.ts";
import {
  cachedMeta,
  cardAddress,
  faviconBlobId,
  faviconResponse,
  refreshMeta,
  type Fetcher,
} from "./site-meta.ts";
import {
  LAYOUT_MAX_CHARS,
  LayoutWrite,
  READ_MAP,
  canReadState,
  holdsTopRoom,
  readState,
  topRoomGrants,
  seenMembers,
  seenTargets,
  seesTarget,
} from "./state.ts";
import { ARRANGE, arranges, movesTiles } from "./screens.ts";
import { checkView, IN_ITS_STATE, viewReadRefusal } from "./through-view.ts";
import { quietWays } from "./quiet-ways.ts";
import { SCREEN_TAG, ScreenPages } from "./screen-pages.ts";
import { screenPlugin } from "../plugins/screen.ts";

/** A failed alarm step runs again after a minute, so one bad run never stops expiry for good. */
export const ALARM_RETRY_MS = 60 * 1000;
/** How long kitshn waits for the storage of one Site to take its settings, and how many Sites one wake asks at most. */
const HAND_OVER_MS = 10_000;
const HAND_OVERS = 10;
/** Whether the object of a Site needs its settings. Most Sites have no object, and a hand-over would make one. */
const needsHandOver = (card: store.Card, active = activeConfigOf(card) ?? {}) =>
  Object.keys(active.crons ?? {}).length > 0 ||
  // A machine keeps its own rows with their indexes.
  (machinePlace(card) === null && siteIndexes(active).length > 0);
/** The deliveries of `op` handlers that one drain runs at most; the alarm runs the rest. */
const OP_RUNS_PER_DRAIN = 25;
interface GitHubTurn {
  /** Something was due. */
  readonly told: boolean;
  /** It changed more than the time when GitHub hears the next thing, so the alarm needs a whole plan. */
  readonly more: boolean;
}
/** Whether an op that succeeded may have made a delivery due now: a publish that wrote one, a replay, a Resume. */
const startsDeliveries = (name: string, data: unknown) =>
  name === "events.publish"
    ? (data as { readonly deliveries: number }).deliveries > 0
    : name === "deliveries.replay" ||
      // The machine can have given its run back. The end of a run leaves room for the next one.
      name === "deliveries.complete" ||
      name === "deliveries.cancel" ||
      // An edit starts a build again, and its old runs leave room.
      name === "subscriptions.update" ||
      name === "subscriptions.replace" ||
      name === "subscriptions.delete" ||
      name === "deliveries.stopped" ||
      (name === "pause.set" && (data as { readonly paused: boolean }).paused === false);

/** Every tab socket has this tag, so live events never go to daemon sockets. A colon cannot be part of a Member id. */
export const TAB_TAG = "kitshn:tab";
/** The held reads of one request. */
const askTag = (id: string) => "ask:" + id;
/** So many reads of one request are held at once. Any other one answers at once, and its caller pauses. */
export const HELD_MOST = 20;
/** Somebody still has to answer it. */
const REQUEST_WAITS = `SELECT 1 FROM request_rows r JOIN request_parents p ON p.id=r.parent
  WHERE r.parent=? AND p.closed IS NULL
    AND NOT EXISTS (SELECT 1 FROM request_answers a WHERE a.parent=r.parent AND a.row_id=r.id) LIMIT 1`;
/** The release of the Worker that a tab socket last heard of (`tellTabs`). */
interface TabAttachment {
  readonly release: string;
}

/** The name of the sealed SSH CA in the `secrets` table. */
const SSH_CA_SECRET = "ssh-ca";
/** The name of the sealed Access service token of the session relay in the `secrets` table. */
const RELAY_TOKEN_SECRET = "session-relay-token";
/** The Access service token of the session relay, as the `secrets` table keeps it. */
const RelayToken = Schema.Struct({ id: Schema.String, clientId: Schema.String, clientSecret: Schema.String });
type RelayToken = typeof RelayToken.Type;
/**
 * Per service token (its name in `secrets`) that Cloudflare failed to make: how often, and when to try again. One
 * `meta` row (`TOKEN_WAITS_KEY`), so it survives a restart.
 */
const TokenWaits = Schema.Record(
  Schema.String,
  Schema.Struct({ attempts: Schema.Number, retryAt: Schema.Number }),
);
type TokenWaits = typeof TokenWaits.Type;
const decodeTokenWaits = Schema.decodeUnknownOption(Schema.fromJsonString(TokenWaits));

/** So long the lists of open requests can miss that a share ended by its time. */
const LISTS_KEPT_MS = 30_000;

/** The JSON input of an op with a raw body (`body: "bytes"`, such as `release.upload`): the body holds the bytes. */
export const INPUT_HEADER = "x-kitshn-input";
/** The window (`ASK_DURATIONS`) that the caller asks for, if the call makes an Ask. */
export const ASK_DURATION_HEADER = "x-kitshn-ask-duration";

/** The Ask hint of an `/op` request, or a message that says what is wrong with its headers. */
function askHint(request: Request): AskHint | string {
  // Why the caller asks, URI-encoded. The approver sees it as the caller's own words.
  const rawIntent = request.headers.get(INTENT_HEADER);
  let intent: string | null = null;
  if (rawIntent !== null) {
    try {
      intent = decodeURIComponent(rawIntent).trim() || null;
    } catch {
      return `${INTENT_HEADER} is not URI-encoded text.`;
    }
    if (intent !== null && intent.length > INTENT_MAX_CHARS)
      return `${INTENT_HEADER} holds at most ${INTENT_MAX_CHARS} characters.`;
  }
  const rawDuration = request.headers.get(ASK_DURATION_HEADER);
  const requestedDuration =
    rawDuration === null ? "once" : ASK_DURATIONS.find((each) => each === rawDuration);
  if (requestedDuration === undefined) return `${ASK_DURATION_HEADER} is one of ${ASK_DURATIONS.join(", ")}.`;
  const noAsk = request.headers.get(NO_ASK_HEADER);
  if (noAsk !== null && noAsk !== "1") return `${NO_ASK_HEADER} is 1 when it is set.`;
  const repeats = request.headers.get(REPEAT_HEADER) === "1";
  return { intent, requestedDuration, labels: null, noAsk: noAsk === "1", ...(repeats ? { repeats } : {}) };
}

/**
 * The page of kitshn that sent this call, whatever login opened it. Only a login that reads the map opens one, and a program
 * has no page, so there a share that asks the person at the page gives nothing.
 */
function callPage(request: Request, graph: Graph, memberId: MemberId): Pick<Caller, "page"> {
  const [id, sent, yes] = [PAGE_HEADER, REQUEST_HEADER, YES_HEADER].map((name) => request.headers.get(name));
  if (!uuid(id) || !sent || !request.headers.has("origin") || !canReadState(graph, memberId)) return {};
  return { page: { id, yes: yes ?? null, request: sent } };
}

/** The view through which somebody calls, as the page of kitshn names it (`access/through-view`). */
const callView = (request: Request): Pick<Caller, "view"> => {
  const view = request.headers.get(VIEW_HEADER);
  return view === null ? {} : { view: view as MemberId };
};

/** For a token address that the Worker still held for open. The app tries again, and nothing ends. */
const APPS_CLOSED: TokenAnswer = {
  status: 503,
  body: { error: "temporarily_unavailable", error_description: "No app can connect to this kitshn now." },
};

/** A caller that `admit` let in. For a run of a repository also what its refs may do, by the card of the repository. */
type AdmittedCaller = typeof ForwardedCaller.Type & Pick<Caller, "deploysFrom" | "wrongRef">;

/**
 * Who calls `/op`, `/mcp` or an Ask read: the leaf, the labels of an attested subject, and the plugin of a bare
 * plugin call (`pluginCardRefusal` in op.ts checks what it may do).
 */
interface OpCaller {
  /** null: an attested subject that has no leaf yet, on a request that makes none (an Ask read, an MCP read). */
  readonly memberId: MemberId | null;
  readonly labels: Readonly<Record<string, string>> | null;
  readonly plugin: PluginCaller | null;
  /** The client id of the machine that signed in, when the Member is this machine or an agent that it attests. */
  readonly machineClient?: string;
}

/**
 * The Member id of the set of an attested group: the same id for the same `<placeId>/<plugin>:<group>`, so an owner
 * can rename the set or remove a leaf from it and kitshn still finds it. It has the form of a core Member id.
 */
export const attestedGroupId = async (placeId: string, plugin: string, group: string) =>
  `grp-${(await sha256Hex(attestedGroupName(placeId, plugin, group))).slice(0, 40)}` as MemberId;

const STATUS: Record<OpError["code"], number> = {
  invalid: 400,
  refused: 403,
  approval: 403,
  confirm: 409,
  passkey: 403,
  k105: 409,
  paused: 423,
  offline: 503,
  budget: 429,
  "not-found": 404,
  internal: 500,
};

/** The refusal of an identity that no leaf holds: it names the identity, so an owner knows which Member to add. */
const noMemberMessage = (identity: { readonly verifier: Verifier; readonly externalId: string }) =>
  `No member holds ${identity.verifier}:${identity.externalId}. Add it as a Member on the kitshn map.`;
/** The one refusal after which an open tab drops its map: the login works, and kitshn has nobody for it. */
const noMember = (identity: Parameters<typeof noMemberMessage>[0]) => {
  const answer = error(403, "refused", noMemberMessage(identity));
  answer.headers.set(MEMBER_HEADER, "none");
  return answer;
};

/**
 * Why an owner route refuses the viewer, or null: it needs `control` on the top Room for `op`, with a passkey login
 * where the Wire asks one.
 */
function topRoomRefusal(
  graph: Graph,
  viewer: MemberId,
  op: string,
  passkey: boolean,
  now: number,
): Response | null {
  const grants = topRoomGrants(graph, viewer, op, now);
  if (grants.length === 0)
    return error(403, "refused", `Only a member with control on the Room ${KITSHN_ROOM_ID} does this.`);
  return grants.some((grant) => !grant.needsPasskey || passkey)
    ? null
    : error(
        403,
        "passkey",
        `Your Wire on the Room ${KITSHN_ROOM_ID} needs a passkey login for this: retry under ${PASSKEY_PREFIX}.`,
      );
}

/** The Site knows the person of a passkey login, and has no evidence yet that it was one (`withPasskeyEvidence`). */
const unproven = (answer: ActiveSiteAnswer) =>
  answer.kind === "site" && answer.caller.signedIn && !answer.caller.passkey;

const statusOf = (result: AnyOpResult) =>
  result.ok ? 200 : "askId" in result ? 202 : STATUS[result.error.code];

const nested = (value: unknown) => (nestsDeeper(value, MAX_INPUT_DEPTH) ? Option.none() : Option.some(value));
const NO_JSON = `The body is not JSON, or it nests deeper than ${MAX_INPUT_DEPTH} levels.`;

/** A call without a login goes to `/public/op` only. */
const callLimit = (request: Request) =>
  new URL(request.url).pathname.startsWith(PUBLIC_OP_PREFIX) ? MAX_PUBLIC_CALL_BYTES : MAX_CALL_BYTES;
class CallTooLarge extends Error {}

/** The body as text. It stops at the limit, so a large one never fills the memory of the map. */
async function readText(request: Request): Promise<string> {
  const bytes = await readLimited(request.body, callLimit(request));
  if (bytes === null) throw new CallTooLarge();
  return new TextDecoder().decode(bytes);
}
const readJson = async (request: Request) => parseJson(await readText(request));

const parseJson = (text: string | null): Option.Option<unknown> => {
  if (text === null) return Option.none();
  try {
    return nested(JSON.parse(text));
  } catch {
    return Option.none();
  }
};

/** R2 needs the length of a streamed upload. */
const unsized = (request: Request) => request.body === null || request.headers.get("content-length") === null;
const UNSIZED = "An upload needs a body with a Content-Length.";

/** A call that ended without an answer. A refusal says why, and nobody knows how far anything else came. */
function failedCall(cause: unknown): OpOutcome {
  const error = toOpError(cause);
  const message =
    error.code === "internal"
      ? "kitshn failed at this call and does not know how far it came. Check the map before you send it again."
      : error.message;
  return { result: { ok: false, error: { ...error, message } }, events: [] };
}
/** No cache keeps an answer: one can hold a secret or the recovery key. */
const answer = (outcome: OpOutcome) =>
  Response.json(outcome.result, {
    status: statusOf(outcome.result),
    headers: { "cache-control": "no-store" },
  });

const noSuchCall = () => error(403, "refused", "Everyone holds no such call. Sign in and call /op instead.");
/**
 * The answer of an op that a visitor with no login called on `/public/op` as `everyone`. A refusal names no Room,
 * Wire or Member, so a probe learns nothing about the map, and says where a signed-in caller goes instead.
 */
const anonymousAnswer = (outcome: OpOutcome) =>
  !outcome.result.ok &&
  !("askId" in outcome.result) &&
  (outcome.result.error.code === "refused" ||
    outcome.result.error.code === "passkey" ||
    outcome.result.error.code === "not-found")
    ? noSuchCall()
    : answer(outcome);

/** The answer of `actionWebhook`: a started Job, or why none started. */
export type WebhookAnswer = {
  readonly status: number;
  readonly body:
    | { readonly ok: true; readonly data: { readonly jobId: string | null } }
    | { readonly ok: false; readonly error: { readonly code: string; readonly message: string } };
};

const tellsIdentity = (path: string) =>
  path === STATE_PATH || path === STORE_CHECKS_PATH || identityPath(path);

const UNDO_ON_PAGE = "Use Undo on the page of the app.";
const BLOCK_ON_PAGE = "Block or unblock the visitor on the page of the app.";

/** The operations that can give a page a new address. */
const NAMES_ADDRESS = operationSet(
  "card.create",
  "card.set_capability",
  "deploy.ensure_card",
  "deploy.preview_ensure",
  "release.deploy",
);

function checkIssuer(graph: Graph, { cardId, issuer, endsAt, now }: IssuerOf): void {
  const call = { level: "use", ops: [PROXY_CALL_OP], needsPasskey: false, asks: null, endsAt } as const;
  if (!holdsGrant(graph, issuer, false, { ...cardTarget(cardId), ...call }, now))
    throw new PluginError(
      "refused",
      `A token calls ${cardId} as you do: you need use with ${PROXY_CALL_OP} on it with no Ask or passkey, until the token ends. Ask for a shorter expiresInDays, or for that Wire.`,
    );
}

/** What `proxyTarget` asks on each call. */
function checkReader(graph: Graph, memberId: MemberId, vaultId: CardId, key: string): void {
  const op = secretReadOp(key);
  if (!grantRuns(graph, memberId, vaultId, "control", op, Date.now()))
    throw new PluginError(
      "refused",
      `The proxy reads ${key} of ${vaultId} as you on each call: you need control with ${op} there with no Ask or passkey. Ask for that Wire first.`,
    );
}

/** The reconciler runs again after this time with the next alarm, also when nothing changed here. */
const RECONCILE_AGAIN_MS = 60 * 60_000;
/** So long after its connection a card may say that the address of its machine is on its way. */
const SESSION_OPENING_MS = 10 * 60_000;
const SESSION_OPENING: AddressWait = {
  text: "kitshn makes its address at Cloudflare now. Commands, terminals and copies wait for that.",
};

/** Whether this call closes kitshn. An ordinary Pause gives access back when it replaces a lockdown. */
const pausesNow = (sql: SqlStorage, op: string, input: unknown) =>
  op === "pause.set" &&
  isJsonObject(input) &&
  input["paused"] === true &&
  (input["lockdown"] === true || pauseModeOf(sql) !== "lockdown");

const siteOpError = (httpStatus: number, code: string, message: string): SiteOpAnswer => ({
  status: "error",
  httpStatus,
  code,
  message,
});

/**
 * A heartbeat of a run that goes on. At most it moves the end of its lease to later, so nothing is due earlier than
 * before. Each machine sends one every 30 seconds, and to plan the alarm reads about 35 rows.
 */
const keepsLease = (name: string, input: unknown, data: unknown) =>
  name === "deliveries.heartbeat" &&
  isRecord(data) &&
  data["status"] === "ok" &&
  // The check at GitHub says that the machine still gets the code, and the alarm sends that.
  !(isRecord(input) && input["gettingCode"] !== undefined);

export class KitshnV3<Env = Cloudflare.Env> extends DurableObject<Env> {
  protected identityBindings(): IdentityBindings | null {
    return null;
  }
  identityUiEnabled(): Promise<boolean> {
    return this.usage.run("identity.ui", null, () => this.identityUiEnabledServed());
  }

  private async identityUiEnabledServed(): Promise<boolean> {
    return this.identityOn();
  }

  /** What the marker of a new page says. */
  private identityOn(): boolean {
    return store.identityEnabled(this.ctx.storage.sql) && !!this.identityBindings()?.runtime;
  }

  /** What this Worker lacks for identity, and the live check of its passkey policy; the base class has no Access. */
  protected identitySetup(): Pick<IdentitySwitchSource, "setup" | "passkeyPolicy"> {
    return {
      setup: () => [{ code: "setup", message: "This kitshn has no Cloudflare Access login." }],
      passkeyPolicy: () => Promise.resolve(null),
    };
  }

  private identitySwitch(): IdentitySwitchSource {
    const { setup, passkeyPolicy } = this.identitySetup();
    return {
      storage: this.ctx.storage,
      setup,
      passkeyPolicy,
      copy: this.copies.keeps ? () => this.copies.beforeMove() : null,
      machine: (placeId) => this.bridge()?.speaksIdentity(placeId) ?? null,
      maybeOld: (placeId) => this.bridge()?.maybeOld(placeId) ?? false,
      changed: async () => {
        this.publish([{ event: { type: "graph.changed", changeId: null }, to: "all" }]);
        this.pushGrants();
        await this.reconcileSoon();
        await this.scheduleAlarm(null);
      },
    };
  }

  /** Made with the plugins, before any machine connects. */
  private release: ReturnType<typeof releasePlugin> | undefined;

  /** null while combined approvals are off. */
  private combined() {
    // Where they never ran, nothing else is read.
    const runtime = store.identityEnabled(this.ctx.storage.sql) ? this.identityRuntime() : null;
    const policy = runtime?.bindings.runtime;
    return runtime && policy?.enabled() ? { runtime, hooks: operations(runtime.sessions, policy) } : null;
  }
  /** Combined approvals for a deploy, whoever starts it. */
  private deployRequests(login?: OperationRequest["login"]): DeployRequests | null {
    const combined = this.combined();
    if (!combined) return null;
    const { runtime, hooks } = combined;
    const requests = deployRequests(hooks, login);
    const announced = <T>(work: () => T): T => {
      try {
        return work();
      } finally {
        // It empties the list, so nobody after it knows that a request has a new due time.
        if (this.changedRequests.size > 0) this.planInBackground(null);
        this.announceRequests(runtime);
      }
    };
    return {
      ...requests,
      gate: (...call) => announced(() => requests.gate(...call)),
      endRecipe: (...call) => announced(() => requests.endRecipe(...call)),
      takeBack: (...call) => announced(() => requests.takeBack(...call)),
    };
  }
  /** The lists of the last readers, until something is written. Agents read the map often, and each request costs rows. */
  private listed = { changes: -1, until: 0, of: new Map<MemberId, ReturnType<typeof openRequests>>() };
  /** The open requests that combined approvals keep, as `state.read` lists them. */
  private async openRequestsOf(viewer: MemberId): Promise<ReturnType<typeof openRequests>> {
    const none = { mine: [], toAnswer: [] };
    const { sql } = this.ctx.storage;
    const requests = this.combined()?.runtime.requests;
    if (
      !requests?.shown ||
      !sql.exec("SELECT 1 FROM request_parents WHERE closed IS NULL LIMIT 1").toArray().length
    )
      return none;
    await inTime(requests.prepare?.());
    const now = Date.now();
    const changes = store.totalChanges(sql);
    // A share or a verification can also end by its time alone.
    if (this.listed.changes !== changes || this.listed.until <= now)
      this.listed = { changes, until: now + LISTS_KEPT_MS, of: new Map() };
    const known = this.listed.of.get(viewer);
    if (known) return known;
    const show = requests.shown(viewer, null);
    const found = show ? openRequests(sql, viewer, now, show) : none;
    this.listed.of.set(viewer, found);
    this.listed.until = Math.min(
      this.listed.until,
      ...[...found.mine, ...found.toAnswer].map(({ expiresAt }) => expiresAt),
    );
    return found;
  }
  /**
   * For what History reads of the requests of several people. null: combined approvals are off, or there are none. It
   * comes before the map is read, because it can wait for the login settings.
   */
  private async requestPages() {
    const combined = this.combined();
    if (!combined || !this.ctx.storage.sql.exec("SELECT 1 FROM request_history LIMIT 1").toArray().length)
      return null;
    await inTime(combined.runtime.requests?.prepare?.());
    return combined.runtime;
  }
  /** The requests that changed since the open windows heard of it, whoever changed them. */
  private readonly changedRequests = new Set<string>();
  /**
   * After a call: tells the open windows of the people of each request that changed. A read must never tell them, because
   * each window reads again when it hears of a change. `members`: something else changed for these people too.
   */
  private tellWindows(runtime: ReturnType<typeof transport>, members: readonly string[] = []): void {
    const requests = [...this.changedRequests];
    this.changedRequests.clear();
    invalidate(this.ctx, runtime, { requests, members });
    for (const id of requests)
      for (const socket of this.ctx.getWebSockets(askTag(id))) socket.close(1000, "Changed");
    this.tellHistory(runtime, requests);
    // Who shows it on the Member of the repository.
    if (requests.some((id) => isNo(this.ctx.storage.sql, id)))
      this.publish([{ event: { type: "graph.changed", changeId: null }, to: "all" }]);
  }
  private announceRequests(runtime: ReturnType<typeof transport>): void {
    this.tellWindows(runtime);
    this.pushLater("identity request", () => this.pushRequests(runtime));
  }
  /**
   * An open History reads again after a request of several people changed. Only the tabs of those who may open its page
   * hear of it, so nobody notices a request that is hidden from them. The event names no request.
   */
  private tellHistory(runtime: ReturnType<typeof transport>, changed: readonly string[]): void {
    if (changed.length === 0) return;
    const { sql } = this.ctx.storage;
    try {
      const tabs = this.ctx.getWebSockets(TAB_TAG);
      const members = new Set(tabs.flatMap((socket) => this.personOfTab(socket) ?? [])) as Set<MemberId>;
      const graph = members.size === 0 ? null : loadGraph(sql);
      const to = [...members].filter((member) => {
        const audiences = graph === null ? [] : audiencesFor(sql, graph, member);
        const mine = changed.filter((id) => isFor(sql, id, audiences));
        const page = mine.length === 0 ? null : (runtime.requests?.shown?.(member, null) ?? null);
        return page !== null && mine.some((id) => page(id) !== null);
      });
      if (to.length > 0) this.broadcast([{ event: { type: "requests.changed" }, to }]);
    } catch (failure) {
      if (dailyLimit(failure)) throw failure;
      // History shows it at its next read.
      console.error("v3 open tabs not told of a request", failure);
    }
  }
  /** Cloudflare sends the live logs of a Worker itself, so it has to stop them. */
  private endTails({ outside }: EndedAccess): void {
    const account = this.accountApi();
    for (const each of outside)
      if (account && "tail" in each)
        this.ctx.waitUntil(
          account
            .call(
              "DELETE",
              `/accounts/${account.accountId}/workers/scripts/${each.tail.script}/tails/${each.tail.id}`,
            )
            .catch((error: unknown) => console.error("v3 live logs of a Worker not ended", error)),
        );
  }
  private identityRuntime() {
    const bindings = this.identityBindings();
    if (!bindings || !store.identityEnabled(this.ctx.storage.sql)) return null;
    const { runtime } = bindings;
    if (!runtime) return transport(this.ctx.storage, bindings);
    const policy: typeof runtime = {
      ...runtime,
      stage: (change) => {
        this.changedRequests.add(change.requestId);
        return runtime.stage(change);
      },
    };
    return transport(this.ctx.storage, {
      ...bindings,
      runtime: policy,
      requests: (s) => runtimeRequests(s, policy, () => this.askKey()),
      dispatch: async (s, actor, caller, name, input, body, requestId, parentId) => {
        const identity = operationRequest(s, policy, actor, parentId);
        if (
          !identity.enabled() ||
          actor.member !== caller.memberId ||
          (parentId !== undefined && (isSharing(name) || IN_ITS_STATE.has(name)))
        )
          throw refused({ reason: "malformed" });

        if (name === READ_MAP || name === "state.access") {
          // Before the map is read, because it can wait for the login settings.
          const requests = name === READ_MAP ? await this.openRequestsOf(caller.memberId) : undefined;
          const now = s.now();
          const map = policyMap(identitySnapshot(s.sql), caller.memberId, now);
          if (
            !canReadState(map.authority, caller.memberId) ||
            !isJsonObject(input) ||
            (name === READ_MAP && Object.keys(input).some((k) => k !== "_passive" || input[k] !== true))
          )
            throw refused({ reason: "malformed" });
          const data =
            name === READ_MAP
              ? readStateSummary(
                  {
                    sql: s.sql,
                    registry: () => this.registry(),
                    machine: (id) => this.bridge()?.report(id) ?? OFFLINE,
                    deployment: () => this.deployment(),
                  },
                  map.authority,
                  caller.memberId,
                  now,
                  map,
                  undefined,
                  requests,
                )
              : policyAccess(s.sql, caller, now, input, map);
          return { result: { ok: true, data }, events: [] };
        }
        // It reads what is there and asks nobody.
        if (requestsPassive(input, name)) return this.op(caller, name, input, body, requestId);
        return this.runOperation(caller, name, input, body, requestId, identity);
      },
    });
  }
  private registryOnce: Registry | undefined;
  private offOnce: readonly PluginOff[] = [];
  /** The publishing domains and the Site storage (infrastructure.ts). */
  private readonly infrastructure = new InfrastructureManager({
    storage: this.ctx.storage,
    installation: () => {
      const installation = this.installation();
      if (!installation) return null;
      const included = this.addedZones().flatMap(({ name }) => (isIncluded(name) ? [name] : []));
      return {
        ...installation,
        installed: [...installation.installed, ...included],
        enabled: this.cloudflare() !== null,
      };
    },
    changed: () => {
      this.cachedZones = undefined;
      this.cloudflareOnce = undefined;
      this.publish([{ event: { type: "graph.changed", changeId: null }, to: "all" }]);
      this.pushGrants();
      this.ctx.waitUntil(this.scheduleAlarm(Date.now()));
    },
  });
  /** A message to every owner about what somebody did. No mute stops it (`ownersPush`). */
  private tellOwners(memberId: MemberId, did: string): void {
    this.pushLater("a message to the owners", async () => {
      const sql = this.ctx.storage.sql;
      const { targets, message } = ownersPush(sql, loadGraph(sql), memberId, did, Date.now());
      await this.deliverPush(targets, message, { urgency: "high", event: message.id });
    });
  }
  /** The copies of the installation itself (copies.ts). */
  protected readonly copies = new Copies({
    sql: () => this.ctx.storage.sql,
    bucket: () => this.releaseBucket(),
    masterKey: () => this.masterKey(),
    origin: () => {
      const installation = this.installation();
      return { address: installation?.host ?? "", account: installation?.account ?? "" };
    },
    left: (names) =>
      this.ctx.storage.transactionSync(() => releaseSites(this.ctx.storage.sql, names, Date.now())),
    background: (work) => this.ctx.waitUntil(work),
    record: (memberId, did) => void this.recordChange(memberId, { says: did }),
    tellOwners: (memberId, did) => this.tellOwners(memberId, did),
    live: (cardId) => this.bridge()?.copiesLive(cardId) ?? null,
    wake: (cardId) => this.bridge()?.wakeCopies(cardId),
  });
  private gitHubTurn: Promise<GitHubTurn> = Promise.resolve({ told: false, more: false });
  private readonly gitHubTokens: Tokens = new Map();
  /** What runs printed, until GitHub has it. */
  private readonly printed = new Map<string, Printed>();
  private readonly githubHook = new GitHubHook({
    sql: () => this.ctx.storage.sql,
    app: () => this.githubApp(),
    host: () => this.deployment()?.host ?? null,
    subscriptions: () => this.events().allSubscriptions(),
    graph: () => loadGraph(this.ctx.storage.sql),
    ready: () => this.returned === null,
    plan: () => this.scheduleAlarm(null),
  });
  /** A copy of kitshn that comes back (return.ts). */
  private readonly returns = new Returns({
    storage: () => this.ctx.storage,
    bucket: () => this.releaseBucket(),
    masterKey: () => this.masterKey(),
    copyKey: () => this.copyKey(),
    account: () => this.installation()?.account ?? "",
    copies: () => this.copies,
    owners: () => this.namedOwners(),
    background: (work) => this.ctx.waitUntil(work),
  });
  /** What came back and waits for Resume: until then only its owners get in. Only Resume and a start change it. */
  private returned: Returned | null = null;
  /** Work of the return can still be left. Else no read of the map looks for it. */
  private returnOpen = false;
  protected installation(): Omit<Installation, "enabled"> | null {
    return null;
  }
  private reviewSource(): ReviewSource {
    return {
      sql: this.ctx.storage.sql,
      now: Date.now(),
      heard: (placeId, since) => this.bridge()?.heardSince(placeId, since) ?? null,
      managesCloudflare: this.cloudflare() !== null,
    };
  }
  /** The request of the installer to bring a copy back, `KITSHN_IMPORT`. */
  protected importSetting(): string | undefined {
    return undefined;
  }
  /** The installer turns combined approvals off, `KITSHN_APPROVALS_OFF`: another value for each time. */
  protected offSetting(): string | undefined {
    return undefined;
  }
  /** The recovery key of the kitshn that made that copy, `KITSHN_IMPORT_KEY`. */
  protected copyKey(): string | null {
    return null;
  }
  /** The owners that the installer names, `OWNER_EMAILS`. */
  protected namedOwners(): readonly string[] {
    return [];
  }
  protected cloudflareOnce: CloudflareConfig | null | undefined;
  private connectOnce: ConnectBridge | null | undefined;
  private backupsOnce: Backups | null | undefined;
  private askKeyOnce: Promise<Uint8Array<ArrayBuffer>> | undefined;
  private secretsKeyOnce: Promise<CryptoKey> | undefined;
  /** When the reconciler comes back for the service tokens that its last run could not make; null when none waits. */
  private tokenRetryAt: number | null = null;
  /** A graph change came in while the alarm ran the reconciler, so the alarm runs it once more. */
  private reconcileAgain = false;
  /** Worker route keys whose backoff must clear on the next reconcile after a fresh `cf-app.deploy`. */
  private readonly retryWorkerRoutes = new Set<string>();
  /** The pages that show a Screen, for a call from outside. It asks them when it comes. */
  private readonly screenPages = new ScreenPages(this.ctx, (socket) => this.personOfTab(socket));
  private readonly personOfTab = (socket: WebSocket) =>
    this.ctx.getTags(socket).find((tag) => tag !== TAB_TAG && tag !== SCREEN_TAG) as MemberId | undefined;
  /** Site button claims this isolate still runs (`SiteAction`). A restart drops them, so their `checking` reads unknown. */
  private readonly siteActions = new Set<string>();
  /** Events, subscriptions and deliveries (pubsub.ts), with the subscriptions cached in RAM. */
  private eventsOnce: EventEngine | undefined;
  /** The run of due `op` handler deliveries, one at a time (`drainOpDeliveries`), and whether it looks once more. */
  private opDrain: Promise<void> | null = null;
  private opDrainAgain = false;
  /** The free-plan counters of this object, in memory until the next usage tick (usage.ts). */
  protected readonly usage = new UsageMeter();
  private readonly operationUsage = new OperationUsage();
  /**
   * The earliest run of the reconciler that `scheduleAlarm` was asked for since the last one; null: none. It stands in
   * the row of the promised alarm, so it survives a sleep. `unknown` after a new version, a change of the settings, a
   * stop in the middle of a run, or a change of the map that no run saw: then the next alarm runs the reconciler.
   */
  private alarmOwed: number | null | "unknown" = "unknown";
  /** When the reconciler last ran through, and the revision of the map that it read. */
  private reconciled = { at: 0, revision: "" };
  /** A full alarm serves what is owed. If it stops in the middle, nobody knows what is left. */
  private serving = false;
  /** An alarm run is under way. `getAlarm` reads null until it sets the next time. */
  private alarmRuns = false;
  /**
   * When the last full alarm run of this instance began. What was due by then had its try. It starts at 0, because a due
   * time of 0 is no moment but a mark for work, such as changed pages, and that waits a retry time.
   */
  private alarmBegan = 0;
  /** The last usage tick (`flushedAt` of the row), read once. */
  private usageTickAt: number | undefined;
  /** When this instance started: the first usage tick waits a whole tick after it, never a wake at once. */
  private readonly startedAt = Date.now();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Each statement counts for the request that runs it (usage.ts); in memory only.
    meterStorageSql(ctx.storage, this.usage.outside);
    this.usage.log = (line) => console.log(line);
    this.usage.sample = (cause, counts) => {
      const { sql } = ctx.storage;
      const now = Date.now();
      store.putMeta(
        sql,
        USAGE_META_KEY,
        JSON.stringify(addSample(this.storedUsage(sql, now), now, cause, counts)),
      );
    };
    // A daemon's keepalive on `/connect` gets its answer without waking the object. Tabs send none.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(CONNECT_PING, CONNECT_PONG));
    // A copy comes back before anything else, because it needs an empty database.
    const asked = this.returns.pending(this.importSetting());
    // Else synchronous, so it ends before the object takes any event; no blockConcurrencyWhile is needed.
    const before = asked === null ? this.begin() : null;
    // A deploy restarts the object and may drop an alarm that was set. Arm it again before the first event; the await
    // lets a subclass set its fields first, since `scheduleAlarm` reads its settings.
    void ctx.blockConcurrencyWhile(async () => {
      await Promise.resolve();
      if (asked === null) await this.arm(before!);
      else await this.bringBack(asked);
    });
  }

  /** The object takes no other event meanwhile. An empty kitshn whose copy did not come back stays shut. */
  private async bringBack(asked: Asked | "unreadable"): Promise<void> {
    await this.returns.run(asked);
    if (this.returns.shut) return;
    await this.arm(this.begin());
    // Cloudflare still admits whom it admitted before.
    if (this.returned !== null) await this.reconcileSoon();
  }

  /**
   * RPC of the Worker for `GET /join/import-status`, and before every other request while the installer asks for a copy.
   * `asked`: the request as the Worker has it.
   */
  async importStatus(asked: string | undefined): Promise<ImportStatus> {
    const setting = this.importSetting();
    // The object still runs the version of before, and knows nothing of this request.
    if (setting !== asked) return { state: "waiting", code: null };
    if (this.returns.retries)
      await this.ctx.blockConcurrencyWhile(async () => {
        const asked = this.returns.retries ? this.returns.pending(setting) : null;
        if (asked !== null) await this.bringBack(asked);
      });
    return this.returns.status(setting);
  }

  /** Brings the stored data to the form of this version. Returns the changes of the database before it. */
  private begin(): number {
    const { ctx } = this;
    const before = store.totalChanges(ctx.storage.sql);
    // Startup work uses rows, but adds no billable request and must not schedule its own usage tick.
    this.usage.run(
      "alarm.start",
      null,
      () =>
        sampleSql(ctx.storage.sql, "wake", (sql) => {
          let keepCopy: (() => void) | null = null;
          migrateV3({ sql, transactionSync: (fn) => ctx.storage.transactionSync(fn) }, undefined, () => {
            keepCopy = this.copies.beforeUpdate();
          });
          (keepCopy as (() => void) | null)?.();
          recoverServiceCalls(sql, Date.now());
          const returned = this.returns.started();
          this.returned = returned?.resumedAt === null ? returned : null;
          this.returnOpen = returned?.settled === false;
          syncZoneCards(sql, this.effectiveZones());
          dueDefaultShares(ctx.storage, Date.now());
          this.turnedOff = this.offAsked();
        }),
      0,
    );
    return before;
  }

  private turnedOff = false;
  /** A failure here must not keep kitshn from starting. The next start tries again. */
  private offAsked(): boolean {
    try {
      return offByInstaller(this.ctx.storage, this.offSetting(), Date.now());
    } catch (offError) {
      console.error("v3 combined approvals not turned off for the installer", offError);
      return false;
    }
  }

  private async arm(before: number): Promise<void> {
    this.tellTabs();
    // Machines and open tabs hear of it as after the button.
    if (this.turnedOff)
      await this.identitySwitch()
        .changed()
        .catch(() => this.planInBackground(Date.now()));
    try {
      await this.usage.run("alarm.start", null, () => this.repairAlarm(before), 0);
    } catch (alarmError) {
      console.error("v3 alarm not armed on start", alarmError);
    }
  }

  /**
   * RPC of the Worker, once a day after the free-plan limits reset. At the daily limit an alarm cannot plan the next one,
   * because that is a written row too, and then nothing else wakes a quiet kitshn. With an alarm it does nothing.
   */
  wakeAfterLimit(): Promise<void> {
    return this.usage.run("alarm.midnight", null, async () => {
      // A copy that did not come back stays shut.
      if (this.returns.shut || (await this.ctx.storage.getAlarm()) !== null) return;
      await this.scheduleAlarm(this.alarmOwed === "unknown" ? Date.now() : null);
    });
  }

  /**
   * map/open-tab-version: tells each tab once per release that the Worker changed. A tab socket that hibernated stays
   * connected through a deploy, so nothing else reaches the tab. The attachment keeps the last release a tab knows,
   * so a wake reads no rows for this.
   */
  private tellTabs(): void {
    const release = this.deployment()?.version;
    if (!release) return;
    for (const socket of this.ctx.getWebSockets(TAB_TAG)) {
      try {
        const known = socket.deserializeAttachment() as TabAttachment | null;
        if (known?.release === release) continue;
        socket.send(JSON.stringify({ type: "release.changed" } satisfies LiveEvent));
        socket.serializeAttachment({ release } satisfies TabAttachment);
      } catch {
        // A socket that closes now: its tab connects again and checks then.
      }
    }
  }

  /** The event engine of this object. */
  protected events(): EventEngine {
    this.eventsOnce ??= new EventEngine(this.ctx.storage);
    return this.eventsOnce;
  }

  /**
   * A delivery may be due now (a publish that wrote some, a replay, a Resume): the daemons that may run it get
   * `deliveries.wake`, and the `op` handlers run. It never throws.
   */
  private deliveriesDue(): void {
    try {
      this.wakeDaemons(Date.now());
    } catch (wakeError) {
      console.error("v3 daemons not woken for their deliveries", wakeError);
    }
    this.ctx.waitUntil(
      this.drainOpDeliveries().catch((drainError: unknown) => {
        console.error("v3 op handler deliveries not run", drainError);
      }),
    );
  }

  /**
   * Publishes an event that kitshn itself publishes (`publishedBy: "kernel"`): a GitHub webhook, the end of a Job, a
   * new row or upload of an Active Site. `cause` is the delivery of an `op` handler behind it, so the event carries that delivery
   * at `depth + 1` and the loop guard stops a chain (K-2106). Site submissions propagate failures to the outbox for retry.
   * Other publishers only log a failed attempt. Returns the number of deliveries,
   * or `"budget"` when the day's row budget refused the fan-out (K-2102), so a webhook asks GitHub to send it again.
   */
  protected publishKernelEvent<E extends EventType>(
    type: E,
    subject: CardId,
    id: string,
    data: EventPayload<E>,
    cause: (store.JobCause & Partial<ExecutionCause>) | null,
    origin?: ExecutionCause,
    eventTime?: number,
  ): number | "budget" {
    const now = Date.now();
    try {
      // K-2101: an event that no subscription takes costs no read.
      if (!this.events().subscribed(type)) return 0;
      const def = BUILT_IN_EVENTS[type];
      if (def.publishedBy !== "kernel") throw new Error(`${type} is an event that a machine publishes.`);
      const event: EventEnvelope = {
        id,
        source: "kitshn",
        type,
        v: def.version,
        subject,
        time: eventTime ?? now,
        seq: 0,
        causationId: cause?.deliveryId ?? null,
        depth: cause === null ? 0 : cause.depth + 1,
        data: decodeEventPayload(type, data) as EventEnvelope["data"],
      };
      const sql = this.ctx.storage.sql;
      const { deliveries } = this.events().publish(
        unattendedGraph(sql),
        event,
        now,
        (placeId) => this.machineStatus(placeId).online,
        origin ??
          (cause?.parentExecutionId
            ? { parentExecutionId: cause.parentExecutionId, commandId: cause.commandId ?? null }
            : undefined),
      );
      this.notifyEnded();
      if (deliveries > 0) {
        this.deliveriesDue();
        // A debounce, a retry or a startTimeout of a new row comes due later: the alarm must know it.
        this.planInBackground(null);
      }
      return deliveries;
    } catch (publishError) {
      console.error(`v3 event ${type} of ${subject} not published`, publishError);
      if (publishError instanceof EventError && publishError.code === "budget") return "budget";
      if (type === "site.submitted" || type === "site.uploaded") throw publishError;
      return 0;
    }
  }

  /** Whoever presses "Re-run" on GitHub may push to the repo, so the same commit runs again. */
  private buildAgain(key: string, { repoId, check, sha }: Extract<WebhookFact, { kind: "again" }>) {
    const { sql } = this.ctx.storage;
    const isOnline = (placeId: CardId) => this.machineStatus(placeId).online;
    let deliveries = 0;
    for (const run of runsOfChecks(sql, repoId, sha, check))
      try {
        this.events().again(unattendedGraph(sql), run, key, Date.now(), isOnline);
        deliveries += 1;
      } catch (error) {
        // It still goes on, or nobody may run it any more.
        if (!(error instanceof EventError)) throw error;
      }
    if (deliveries > 0) {
      this.notifyEnded();
      this.deliveriesDue();
      this.planInBackground(null);
    }
    return { cards: 0, deliveries, budget: false };
  }

  /** RPC of the Worker: GitHub sent a message with a correct signature that says nothing about a repo. */
  githubHeard(): void {
    this.githubHook.heard(Date.now());
  }

  /**
   * RPC of the Worker: one GitHub webhook delivery that the Worker proved with its signature (K-2118). It publishes the
   * fact as a typed event about each card that the repo of the delivery deploys or that is linked to it: by the numeric
   * id only, so a rename, a transfer or a new repo with an old name reaches no card. A pull request says whether its
   * author and whoever pushed pass the trust rules of that card, else those of another card that is linked to the repo. The delivery id
   * of GitHub is the event id, so a redelivery reaches no subscriber twice. Returns the cards that it reached and the
   * deliveries that it wrote.
   */
  githubWebhook(...args: Parameters<KitshnV3["githubWebhookServed"]>) {
    return this.usage.run("github.webhook", null, () => this.githubWebhookServed(...args));
  }

  private githubWebhookServed(
    deliveryId: string,
    fact: WebhookFact,
  ): { readonly cards: number; readonly deliveries: number; readonly budget: boolean } {
    this.githubHeard();
    if (fact.kind === "again") return this.buildAgain(deliveryId, fact);
    const type =
      fact.kind === "pushed"
        ? "github.pushed"
        : fact.kind === "tagged"
          ? "github.tagged"
          : "github.pr_synced";
    if (!this.events().subscribed(type)) return { cards: 0, deliveries: 0, budget: false };
    const graph = unattendedGraph(this.ctx.storage.sql);
    const repo = { repo: fact.repo, repoId: fact.repoId };
    let cards = 0;
    let deliveries = 0;
    let budget = false;
    for (const card of graph.cards.values()) {
      if (repoIdOf(card) !== fact.repoId && deployingRepo(card) !== fact.repoId) continue;
      cards += 1;
      const published =
        fact.kind === "pushed"
          ? this.publishKernelEvent(
              "github.pushed",
              card.id,
              deliveryId,
              {
                ...repo,
                ref: fact.ref,
                branch: fact.branch,
                sha: fact.sha,
                before: fact.before,
                pusher: fact.pusher,
              },
              null,
            )
          : fact.kind === "tagged"
            ? this.publishKernelEvent(
                "github.tagged",
                card.id,
                deliveryId,
                { ...repo, tag: fact.tag, sha: fact.sha },
                null,
              )
            : this.publishKernelEvent(
                "github.pr_synced",
                card.id,
                deliveryId,
                {
                  ...repo,
                  pr: fact.pr,
                  action: fact.action,
                  baseRef: fact.baseRef,
                  headRef: fact.headRef,
                  headSha: fact.headSha,
                  fork: fact.fork,
                  author: fact.author,
                  ...(fact.sender && { sender: fact.sender.login }),
                  trusted: pullRequestTrusted(
                    fact,
                    this.authorTrust(),
                    this.repoPolicy(this.ctx.storage.sql, repo),
                  ),
                },
                null,
              );
      if (published === "budget") budget = true;
      else deliveries += published;
    }
    return { cards, deliveries, budget };
  }

  /**
   * The trust rules of kitshn for the people of a pull request (K-2118): `DEPLOY_PREVIEW_TRUST` and
   * `DEPLOY_TRUSTED_ACTORS` apply also on a kitshn with no `DEPLOY_OWNER_IDS`, where the preview gate is off.
   */
  protected authorTrust(): AuthorTrust | null {
    return this.previewGateConfig();
  }

  /** SiteDO retains the event on a budget hold or an exception. No subscribers or a removed card need no delivery. */
  publishSiteSubmission(event: SiteSubmission): SubmissionReply {
    return this.usage.run("site.submission", { card: event.siteId }, () =>
      this.publishSiteSubmissionServed(event),
    );
  }

  private publishSiteSubmissionServed(event: SiteSubmission): SubmissionReply {
    const type = event.upload === undefined ? "site.submitted" : "site.uploaded";
    if (!this.events().subscribed(type)) return "ack";
    const siteId = event.siteId as CardId;
    if (!unattendedGraph(this.ctx.storage.sql).cards.has(siteId)) return "ack";
    const data = event.upload ?? { collection: event.collection, rowId: event.rowId };
    const result = this.publishKernelEvent(type, siteId, event.id, data, event.cause, undefined, event.time);
    return result === "budget" ? "budget" : "ack";
  }

  /** `job.ended` of a Job that ended, with the delivery of the `op` handler that started it as its cause. */
  private jobEnded(jobId: string): void {
    try {
      if (!this.events().subscribed("job.ended")) return;
      const sql = this.ctx.storage.sql;
      const job = store.getJob(sql, jobId);
      // Never its machine: a Job whose card is gone stays with its caller (`jobs/follow-card`).
      const subject = (job?.cardId ?? null) as CardId | null;
      if (job === null || subject === null) return;
      this.publishKernelEvent(
        "job.ended",
        subject,
        job.id,
        {
          jobId: job.id,
          kind: job.kind,
          state: job.state,
          exitCode: job.exitCode ?? null,
          placeId: (job.placeId ?? null) as CardId | null,
          ...this.events().buildOf(job.id),
        },
        store.getJobCause(sql, job.id),
        jobCause(job),
      );
    } catch (readError) {
      // `publish` calls it for every Job that ends: an event that it cannot read must never stop the broadcast.
      console.error(`v3 job.ended of ${jobId} not published`, readError);
    }
  }

  /**
   * The end of an `action` Job writes the health of its Action (`recordHealth`) when the Action has a schedule row, and
   * announces what it changed. A canceled Job tells nothing about health. Answers how it was started when the
   * Job itself pushes no failure, because people hear of the Action instead (`pushFailingAction`). That also holds for
   * an `http` one that somebody started, so one network blip pushes nothing. It never throws.
   */
  private actionJobEnded(jobId: string, givenUp = false): "by-hand" | "by-itself" | null {
    try {
      const sql = this.ctx.storage.sql;
      const job = store.getJob(sql, jobId);
      if (job === null || job.kind !== "action" || job.cardId === null || job.state === "canceled")
        return null;
      if (typeof job.progress !== "object" || job.progress === null || Array.isArray(job.progress))
        return null;
      const progress = job.progress as Readonly<Record<string, store.Json>>;
      const actionName = progress["action"];
      if (typeof actionName !== "string") return null;
      const graph = unattendedGraph(sql);
      const card = graph.cards.get(job.cardId as CardId);
      const action = card === undefined ? undefined : actionsOf(card)[actionName];
      if (card === undefined || action === undefined || !hasScheduleRow(sql, card.id, actionName))
        return null;
      const kind = actionKindOf(action);
      const byHand = jobExecution(job).origin === "request";
      const told = !byHand ? "by-itself" : kind === "http" ? "by-hand" : null;
      // Somebody replaced the Action while it ran, so its end says nothing about the new one.
      const ran = progress["definition"];
      if (typeof ran === "string" && ran !== definitionOf(action)) return told;
      // `health` marks a Job whose end counted already, so a second broadcast of the same end counts nothing.
      if (progress["health"] === true) return told;
      const passed = job.state === "succeeded";
      const authError = progress["authError"] === true;
      /** What an `http` call answered, or why a run never started (`endUnheard`). */
      const said = progress["error"];
      const error = passed
        ? null
        : kind === "http"
          ? typeof said === "string"
            ? said
            : null
          : job.state === "lost"
            ? typeof said === "string"
              ? said
              : "The machine lost the Job."
            : typeof job.exitCode === "number"
              ? `The command ended with exit code ${job.exitCode}.`
              : "The Job did not start.";
      const step = recordHealth(sql, {
        cardId: card.id,
        actionName,
        kind,
        byHand,
        passed,
        authError,
        error,
        // Nobody knows when it ended, so a run that came after it says more.
        at: givenUp ? job.createdAt : (job.endedAt ?? Date.now()),
      });
      store.putJob(sql, { ...job, progress: { ...progress, health: true } });
      const cause = store.getJobCause(sql, job.id);
      this.announceActionHealth(card, actionName, action, step, authError, job.id, cause);
      return told;
    } catch (healthError) {
      console.error(`v3 health of the Action of job ${jobId} not written`, healthError);
      return null;
    }
  }

  /**
   * A run by itself that never came to its machine is a missed run, so it counts as a failure of its Action. Not when the
   * Action started anew at the same connect: then that run decides.
   */
  private missedStarts(jobIds: readonly JobId[]): void {
    const { sql } = this.ctx.storage;
    for (const id of jobIds) {
      const job = store.getJob(sql, id);
      if (job === null || !isRecord(job.progress) || jobExecution(job).origin === "request") continue;
      const [last] = sql.exec("SELECT 1 FROM action_schedules WHERE last_job_id = ?", id).toArray();
      if (last === undefined) continue;
      const { health: _, ...progress } = job.progress;
      store.putJob(sql, { ...job, progress });
      this.actionJobEnded(id, true);
    }
  }

  /** Publishes `action.failed` or `action.recovered` for a change of the health, and tells people when it `rings`. */
  private announceActionHealth(
    card: Card,
    actionName: string,
    action: Actions[string],
    { change, rings }: HealthStep,
    authError: boolean,
    jobId: string | null,
    cause: store.JobCause | null,
  ): void {
    if (rings) this.pushFailingAction(card, actionName, action);
    if (change === null) return;
    const sql = this.ctx.storage.sql;
    const kind = actionKindOf(action);
    const job = jobId === null ? null : store.getJob(sql, jobId);
    const origin = job ? jobCause(job) : undefined;
    if (change.kind === "failed") {
      this.publishKernelEvent(
        "action.failed",
        card.id,
        crypto.randomUUID(),
        {
          action: actionName,
          kind,
          consecutiveFailures: change.consecutiveFailures,
          authError,
          error: change.error === null ? null : change.error.slice(0, 256),
        },
        cause,
        origin,
      );
    } else
      this.publishKernelEvent(
        "action.recovered",
        card.id,
        crypto.randomUUID(),
        { action: actionName, kind },
        cause,
        origin,
      );
    this.publish([{ event: { type: "card.alerts", cardId: card.id }, to: { card: card.id } }]);
  }

  /** Tells whoever controls the card that one of its Actions fails: once, or each time if they chose that in Settings. */
  private pushFailingAction(card: Card, actionName: string, action: Actions[string]): void {
    const sql = this.ctx.storage.sql;
    this.pushLater(`the failing Action ${actionName} of ${card.id}`, async () => {
      const batch = actionFailingPush(sql, pushGraph(sql), card, actionName, action, Date.now());
      if (batch === null) return;
      const who = [...new Set(batch.targets.map(({ viewer }) => viewer))];
      const told = sql
        .exec<{ id: string }>(
          "SELECT who.value AS id FROM action_schedules, json_each(told, '$.who') who WHERE card_id = ? AND action_name = ? AND told->>'$.of' = ?",
          card.id,
          actionName,
          definitionOf(action),
        )
        .toArray();
      // Whoever chose "Each time" hears of each failing run, so nobody has to remember that they heard.
      const once = who.filter((viewer) => quietHours(sql, viewer) !== 0);
      const known = new Set(once.filter((viewer) => told.some(({ id }) => id === viewer)));
      const targets = batch.targets.filter(({ viewer }) => !known.has(viewer));
      const heard = await this.sendRinging((quiet, now) =>
        ringing({ ...batch, targets }, now, (viewer) => quiet.happened({ viewer, about: batch.message.tag })),
      );
      // Only now, because a push can fail. If the Action worked meanwhile, its next failure is a new one.
      const fails =
        "SELECT 1 FROM action_schedules WHERE card_id = ? AND action_name = ? AND consecutive_failures > 0";
      if (sql.exec(fails, card.id, actionName).toArray().length > 0)
        tellOnce(
          sql,
          card.id,
          actionName,
          action,
          once.filter((viewer) => heard.includes(viewer)),
        );
    });
  }

  /** Marks any `place-edge` action Job stuck in `running` after a Durable Object restart (older than 60 s) as `lost`. */
  private sweepStuckEdgeActionJobs(now: number): void {
    const sql = this.ctx.storage.sql;
    const stuck = sql
      .exec<{ id: string }>(
        "SELECT id FROM jobs WHERE place_id = ? AND kind = 'action' AND state = 'running' AND created_at <= ?",
        PLACE_EDGE_ID,
        now - 60_000,
      )
      .toArray();
    const ended = stuck.flatMap(({ id }) => endJob(sql, id, "lost", now) ?? []);
    if (ended.length > 0) this.publish(ended.map(jobEvent));
  }

  /**
   * Ends the runs that no machine is left for, and sends `deliveries.wake` to each connected daemon that may have a due
   * delivery.
   */
  private wakeDaemons(now: number): void {
    const graph = () => unattendedGraph(this.ctx.storage.sql);
    // A machine can give a run back that may not start again.
    this.events().dropEnded(now);
    if (pauseModeOf(this.ctx.storage.sql) === "off")
      this.events().endStranded(now, graph, (placeId) => this.machineStatus(placeId).online);
    this.notifyEnded();
    this.wakeForRuns(now);
  }

  private wakeForRuns(now: number): void {
    const bridge = this.bridge();
    if (bridge === null) return;
    const graph = () => unattendedGraph(this.ctx.storage.sql);
    try {
      for (const placeId of this.events().wakePlaces(now, graph)) bridge.wakeDeliveries(placeId);
    } catch (wakeError) {
      console.error("v3 daemons not woken for their deliveries", wakeError);
    }
  }

  /** Runs the due deliveries of `op` handlers, one drain at a time; a call during a drain makes it look once more. */
  private drainOpDeliveries(): Promise<void> {
    this.opDrainAgain = true;
    this.opDrain ??= (async () => {
      try {
        while (this.opDrainAgain) {
          this.opDrainAgain = false;
          await this.runOpDeliveries();
        }
      } finally {
        this.opDrain = null;
      }
    })();
    return this.opDrain;
  }

  /**
   * Leases due deliveries of `op` handlers to `place-edge`, through the same fenced claim as a machine, and runs each op
   * as its subscriber. At most `OP_RUNS_PER_DRAIN` run in one drain; the alarm takes the rest, so a burst never holds
   * the object.
   */
  private async runOpDeliveries(): Promise<void> {
    // A drain that ran a delivery may leave work (a retry, a snooze, the rest of a burst): it arms the alarm, so that
    // work runs on a quiet kitshn too. A drain that ran nothing changed nothing, and leaves the alarm as it is.
    const ran = await this.runDueOpDeliveries();
    if (ran === OP_RUNS_PER_DRAIN) await this.scheduleAlarm(Date.now() + ALARM_RETRY_MS);
    else if (ran > 0) await this.scheduleAlarm(null);
  }

  /** The drain of `runOpDeliveries`: how many deliveries it ran, at most `OP_RUNS_PER_DRAIN`. */
  private async runDueOpDeliveries(): Promise<number> {
    const sql = this.ctx.storage.sql;
    const engine = this.events();
    let holds: Awaited<ReturnType<KitshnV3["requestHolds"]>> | undefined;
    const rests = () =>
      engine.restsDue(
        () => unattendedGraph(sql),
        () => PLACE_EDGE_ID,
        Date.now(),
      );
    for (let runs = 0; runs < OP_RUNS_PER_DRAIN; runs += 1) {
      // K-1504: a Pause halts dispatch; the Resume drains again.
      if (pauseModeOf(sql) !== "off") return runs;
      const leased = engine.claim(
        unattendedGraph(sql),
        PLACE_EDGE_ID,
        Date.now(),
        (place) => place === PLACE_EDGE_ID,
        true,
        undefined,
        undefined,
        holds,
      );
      if (leased === null) {
        if (holds || !rests()) return runs;
        holds = await this.requestHolds();
        runs -= 1;
        continue;
      }
      const lease = {
        deliveryId: leased.row.id,
        attempt: leased.row.attempt,
        parentExecutionId: leased.execution.id,
        commandId: leased.execution.commandId,
      };
      // GitHub Actions runs it. `tellGitHub` starts the workflow and follows it.
      if (leased.target.kind !== "edge-op") {
        this.notifyEnded();
        continue;
      }
      const run = leased.target.handler;
      // The op runs with the delivery as its cause, so a Job that it starts or an event that it publishes carries the
      // delivery at `depth + 1` and the loop guard sees the chain (K-2106). A subscription stored before a rule change
      // must not run an op that an op handler may no longer run.
      const outcome: Outcome =
        opButtonOpProblem(run.op) === null
          ? await this.runOpHandler(
              leased.sub.owner,
              run.op,
              // `{event.<field>}` in a string of the input takes that field of the event (`eventInput`).
              eventInput(run.input, (JSON.parse(leased.row.event) as EventEnvelope).data),
              lease,
              leased.row.depth,
            )
          : { _tag: "term", reason: `An op handler may not run ${run.op}.` };
      try {
        engine.complete(PLACE_EDGE_ID, lease, outcome, Date.now());
      } catch (completeError) {
        if (!(completeError instanceof EventError)) throw completeError;
        console.warn(`v3 delivery ${lease.deliveryId} not ended: ${completeError.message}`);
      }
      this.notifyEnded();
    }
    return OP_RUNS_PER_DRAIN;
  }

  /** Runs one op as the subscriber, and keeps its lease while the op runs, so a slow op never runs twice. */
  private async runOpHandler(
    owner: MemberId,
    op: string,
    input: unknown,
    lease: { readonly deliveryId: string; readonly attempt: number } & ExecutionCause,
    depth: number,
  ): Promise<Outcome> {
    const sql = this.ctx.storage.sql;
    const keep = setInterval(() => {
      try {
        this.events().heartbeat(unattendedGraph(sql), PLACE_EDGE_ID, lease, Date.now());
      } catch (heartbeatError) {
        console.warn(`v3 lease of delivery ${lease.deliveryId} not kept`, heartbeatError);
      }
    }, LEASE_MS / 4);
    try {
      const cause = { ...lease, depth };
      return opHandlerOutcome((await this.internalOp(subscriberCaller(owner, cause), op, input)).result);
    } catch (opError) {
      console.error(`v3 op handler of delivery ${lease.deliveryId} failed`, opError);
      return { _tag: "retry" };
    } finally {
      clearInterval(keep);
    }
  }

  /** Shows each Job of a run that changed, and pushes each delivery that ended to its subscriber (`deliveryPush`). */
  private notifyEnded(tell = true): void {
    if (tell && (this.checkDue() ?? Infinity) <= Date.now())
      this.ctx.waitUntil(
        this.tellGitHub().then(({ more }) =>
          more ? this.scheduleAlarm(null) : this.planBy(this.checkDue()),
        ),
      );
    const jobs = [...new Set(this.eventsOnce?.takeJobs() ?? [])];
    if (jobs.length > 0)
      this.publish(jobs.flatMap((id) => store.getJob(this.ctx.storage.sql, id) ?? []).map(jobEvent));
    for (const ended of this.eventsOnce?.takeEnded() ?? [])
      this.pushLater(`the end of delivery ${ended.deliveryId}`, () => this.pushDelivery(ended));
  }

  /** When GitHub has something to hear about a commit. A copy that waits for Resume leaves GitHub to the other kitshn. */
  private checkDue(): number | null {
    return this.returned !== null || this.githubApp() === null ? null : nextCheck(this.ctx.storage.sql);
  }

  /**
   * Tells GitHub how the runs go, one turn at a time. It never throws.
   */
  private tellGitHub(): Promise<GitHubTurn> {
    this.gitHubTurn = this.gitHubTurn
      .then(async () => {
        const app = this.githubApp();
        if (app === null || (this.checkDue() ?? Infinity) > Date.now()) return { told: false, more: false };
        const { sql } = this.ctx.storage;
        const tokens = this.gitHubTokens;
        const engine = this.events();
        const holds = await this.requestHolds(engine.restsAtGitHub());
        /** The next run of its queue or of its tag can start. */
        let room = false;
        /** A run ended here because nobody may run it any more. */
        let ended = false;
        const attemptOf = (run: string) => ({
          deliveryId: run,
          attempt: engine.delivery(run)?.row.attempt ?? 0,
        });
        await tellGitHub({
          sql,
          clock: Date.now,
          calls: {
            writeCheck: (repoId, request) => writeCheckRun(app, repoId, request, tokens),
            findCheck: (repoId, sha, name, id) => findCheckRun(app, repoId, sha, name, id, tokens),
            start: async (repoId, { file, ref, inputs }, before) =>
              (await dispatchWorkflow(app, repoId, ref, file, inputs, tokens, before)).run,
            run: (repoId, id) => workflowRun(app, repoId, String(id), tokens),
          },
          paused: () => pauseModeOf(sql) !== "off",
          waitsFor: (run) =>
            runWait(
              sql,
              unattendedGraph(sql),
              engine,
              run,
              Date.now(),
              (placeId) => this.machineStatus(placeId).online,
              (placeId) => this.bridge()?.heardAt(placeId) ?? null,
            ),
          page: (run) => {
            const host = this.deployment()?.host;
            return host ? `https://${host}/#run/${run}` : null;
          },
          printed: this.printed,
          wrote: (rows) => engine.count(Date.now(), rows),
          deliveries: {
            keep: (run) => {
              const kept = engine.keepWorkflow(unattendedGraph(sql), attemptOf(run), Date.now(), holds);
              ended ||= !kept;
              return kept;
            },
            end: (run, state, error, built) => {
              engine.endWorkflow(run, state, error, Date.now(), built);
              room = true;
            },
            nextRound: (run) => {
              const again = engine.nextRound(run, Date.now());
              room ||= again;
              return again;
            },
            stopped: (run) => {
              engine.stopped(PLACE_EDGE_ID, attemptOf(run), Date.now());
              room = true;
            },
          },
        });
        this.notifyEnded(false);
        if (room) this.deliveriesDue();
        // Its own rows can reach the daily limit, and then what waits needs an alarm at midnight.
        return { told: true, more: room || ended || engine.budgetSpent(Date.now()) };
      })
      .catch((error: unknown) => {
        console.error("v3 GitHub not told of the runs", error);
        return { told: false, more: true };
      });
    return this.gitHubTurn;
  }

  private async pushDelivery(ended: EndedDelivery): Promise<void> {
    const sql = this.ctx.storage.sql;
    const batch = deliveryPush(sql, pushGraph(sql), ended, Date.now());
    if (batch === null) return;
    // Somebody asked to hear of these runs. The others hear of a failure only because nobody said anything.
    if (ended.asked)
      return void (await this.deliverPush(batch.targets, batch.message, {
        urgency: "normal",
        event: `delivery:${ended.deliveryId}`,
      }));
    const about = `handler:${ended.subscriptionId}`;
    const message = { ...batch.message, id: about, tag: about };
    await this.sendRinging((quiet, now) =>
      ringing({ ...batch, message }, now, (viewer) => quiet.happened({ viewer, about })),
    );
  }

  /**
   * The edge plugins of this object, built once with its SQLite, and the ones that stay off with their reason. The
   * base has none: the Worker entry, the demo and the tests override it with the plugins that their bindings allow.
   */
  protected createPlugins(_sql: SqlStorage): readonly (Plugin | PluginOff)[] {
    return [];
  }

  /**
   * The Worker secret KITSHN_STORES_KEY, from which the kernel derives its own keys (secrets.ts). null in the base
   * class: the Ask binding key then comes from a seed in `meta`, and the kernel keeps no secret (no SSH CA, no relay).
   */
  protected masterKey(): string | null {
    return null;
  }

  /** What the `stores` plugin and the drift check read; null without KITSHN_STORES_KEY. */
  protected storesConfig(sql: SqlStorage): StoresConfig | null {
    const masterKey = this.masterKey();
    if (masterKey === null) return null;
    return {
      masterKey,
      cards: sqlCards(sql),
      rows: sqlValues(sql),
      graph: () => loadGraph(sql),
      sees: (memberId) => {
        const { cards } = policyMap(identitySnapshot(sql), memberId, Date.now()).visible;
        const seen = new Set<string>(cards.map(({ id }) => id));
        return (cardId) => seen.has(cardId);
      },
      apps: this.storeApps(sql),
      onEnvChange: (change) => envChanged(this.driftDeps(), change),
      onKeyWritten: (change) => this.keyWritten(change),
    };
  }

  /** A key edit can change env badges even when the graph and expiry status stay the same. */
  private keyWritten(change: {
    readonly commandId?: string;
    readonly storeId: CardId;
    readonly key: string;
    readonly deleted: boolean;
    readonly preview: boolean;
    readonly cause: store.JobCause | null;
  }): void {
    const sql = this.ctx.storage.sql;
    store.valueWritten(sql, change.storeId);
    this.publish([
      {
        event: { type: "card.alerts", cardId: change.storeId },
        to: { card: change.storeId, key: change.key },
      },
    ]);
    if (change.preview || change.deleted) return;
    const card = unattendedGraph(sql).cards.get(change.storeId);
    const testAction = card && keyMetas(capabilityConfig(card, "values_meta"))[change.key]?.testAction;
    if (testAction === undefined) return;
    this.ctx.waitUntil(
      runRetest(
        this.scheduleDeps(),
        change.storeId,
        change.key,
        testAction,
        Date.now(),
        change.cause,
        change.commandId,
      )
        .then(() => this.scheduleAlarm(null))
        .catch((retestError: unknown) => {
          console.error(`v3 retest ${testAction} of ${change.storeId} not started`, retestError);
        }),
    );
  }

  /**
   * The expiry step of the alarm (expiry.ts): records each key that entered a stage, publishes `value.expiring` or
   * `value.expired` about its card, pushes the people who may name the key, and refreshes the alerts of the card. Tests
   * call it with a chosen time.
   */
  sweepKeyExpiry(now: number): void {
    const sql = this.ctx.storage.sql;
    const crossings = this.ctx.storage.transactionSync(() => sweepExpiry(sql, now));
    for (const { cardId, key, expiry } of crossings) {
      const expired = expiry.stage === "expired";
      if (expired)
        this.publishKernelEvent(
          "value.expired",
          cardId,
          crypto.randomUUID(),
          { cardId, key, expiresAt: expiry.expiresAt },
          null,
        );
      else
        this.publishKernelEvent(
          "value.expiring",
          cardId,
          crypto.randomUUID(),
          { cardId, key, expiresAt: expiry.expiresAt, daysLeft: expiry.daysLeft },
          null,
        );
      this.pushLater(`the expiry of a key of ${cardId}`, async () => {
        const graph = pushGraph(sql);
        const card = graph.cards.get(cardId);
        const batch = card === undefined ? null : keyExpiryPush(sql, graph, card, key, expired, Date.now());
        if (batch !== null)
          await this.deliverPush(batch.targets, batch.message, {
            urgency: "normal",
            event: `key:${cardId}:${key}`,
          });
      });
    }
    this.publish(
      crossings.map(({ cardId, key }) => ({
        event: { type: "card.alerts", cardId },
        to: { card: cardId, key },
      })),
    );
  }

  private driftDeps(): DriftDeps {
    const sql = this.ctx.storage.sql;
    return {
      sql,
      stores: this.storesConfig(sql),
      now: () => Date.now(),
      changed: () => this.publish([{ event: { type: "graph.changed", changeId: null }, to: "all" }]),
    };
  }

  /**
   * A Job ended. A deploy or rollback of an app that succeeded stores the release that runs now and the fingerprint of
   * its env, which clears its drift (#384); a teardown drops them. A failure here only logs: the Job itself succeeded.
   */
  protected async jobDone(job: store.Job): Promise<void> {
    if (job.cardId === null) return;
    const { sql } = this.ctx.storage;
    try {
      const brings = job.summary === COMPOSE_BUNDLE_OP || job.summary === SERVICE_PUBLISH_OP;
      const start = job.state === "succeeded" && brings ? endStart(sql, job.id) : undefined;
      if (start?.approval) this.deployRequests()?.confirm(start.approval);
      const { says } = landingOf(start);
      const wrote = this.landStart(start);
      if (recordDeployment(this.ctx.storage.sql, job) === false || job.state !== "succeeded") return;
      if (brings || job.kind === "deploy") endOnce(sql, job.cardId as CardId, Date.now());
      if (job.kind === "teardown") removed(this.driftDeps(), job.cardId as CardId);
      else if (job.kind === "deploy" || job.kind === "rollback")
        await deployed(this.driftDeps(), job.cardId as CardId, deployOf(job.progress), says);
      if (wrote) await this.reconcileSoon();
    } catch (error) {
      console.error(`v3 deploy state of ${job.cardId} not saved`, error);
    }
  }

  /** The subscriptions of a deploy that several people decide about. */
  protected brought(caller: MemberId, events: RecipeEvents, verifies?: false) {
    const { sql } = this.ctx.storage;
    const engine = this.events();
    const combined = this.deployRequests();
    return broughtEvents(sql, loadGraph(sql), engine, caller, events, combined, Date.now(), verifies);
  }

  /** The app is live, so its card gets the Actions that came with it. Whether that changed the card. */
  private landStart(start: StartRow | undefined): boolean {
    if (start === undefined) return false;
    const { storage } = this.ctx;
    let wrote = false;
    try {
      wrote = storage.transactionSync(() => writeActions(storage.sql, start, landingOf(start), Date.now()));
    } catch (error) {
      // The app is live either way, and kitshn notes that next.
      console.error(`v3 Actions of ${start.card_id} not written after its deploy`, error);
    }
    // Each of the two lands without the other.
    const { events = [] } = landingOf(start);
    const stored =
      start.approval !== null && this.landEvents(start.card_id, start.caller, start.approval, events);
    if (wrote || stored) this.publish([{ event: { type: "graph.changed", changeId: null }, to: "all" }]);
    return wrote;
  }
  /** From its start on, a Pause or a lost share ends what a Worker brings, as for a Compose app (`approveBrought`). */
  protected noteBrought(request: string, events: readonly BroughtEvent[]): void {
    if (events.length > 0)
      standsFor(
        this.ctx.storage.sql,
        request,
        events.map(({ id, needs }) => ({ name: standingName(id), needs })),
      );
  }
  protected landWorker(job: string): void {
    const start = startOf(this.ctx.storage.sql, job);
    if (start?.approval) this.landEvents(start.card_id, start.caller, start.approval, workerBrings(start));
  }
  private landEvents(
    cardId: CardId,
    caller: MemberId,
    request: string,
    events: readonly BroughtEvent[],
  ): boolean {
    const { storage } = this.ctx;
    const { sql } = storage;
    const now = Date.now();
    if (events.length === 0) return false;
    try {
      const stored = storage.transactionSync(() => {
        const isOnline = (placeId: CardId) => this.machineStatus(placeId).online;
        const count = landEvents(
          this.events(),
          sql,
          caller,
          request,
          events,
          now,
          unattendedGraph(sql),
          isOnline,
        );
        if (count > 0)
          commit(sql, new Writer(sql), caller, `subscriptions.replace ${count} changes`, now, null);
        return count;
      });
      if (stored === 0) return false;
    } catch (error) {
      // `kitshn deploy` compares them once more, and says what is missing.
      console.error(`v3 subscriptions of ${cardId} not stored after its deploy`, error);
      this.events().invalidate();
      return false;
    }
    const bridge = this.bridge();
    if (bridge) this.ctx.waitUntil(bridge.pushSubscriptions(loadGraph(sql), now));
    // An edit can have started a build again.
    this.notifyEnded();
    this.deliveriesDue();
    this.planInBackground(null);
    return true;
  }

  /** K-1714: the key of `askBinding`, derived once per instance. */
  protected askKey(): Promise<Uint8Array<ArrayBuffer>> {
    this.askKeyOnce ??= askBindingKey(this.ctx.storage.sql, this.masterKey());
    return this.askKeyOnce;
  }

  /** The key of the `secrets` table; null without a master key, so the kernel keeps no secret. */
  private secretsKey(): Promise<CryptoKey> | null {
    const master = this.masterKey();
    if (master === null) return null;
    this.secretsKeyOnce ??= secretsKey(master);
    return this.secretsKeyOnce;
  }

  /** The SSH user CA of `exec.ssh`, made on first use (ssh.ts); null without a master key. */
  private async sshCa(): Promise<StoredCa | null> {
    const key = this.secretsKey();
    if (key === null) return null;
    const text = await secretOnce(this.ctx.storage.sql, await key, SSH_CA_SECRET, async () =>
      JSON.stringify(await newSshCa()),
    );
    return JSON.parse(text) as StoredCa;
  }

  /** Whether what runs on a used request may go on. Null requests: combined approvals are off, so nothing does. */
  private async requestHolds(waits = true) {
    const requests = this.deployRequests();
    if (waits) await inTime(requests?.prepare());
    return (on: RunsOn, at: number) => requests?.holds(on, at) === true;
  }

  /** The requests whose check failed: kitshn prepares it, or did and asks once more. One that works leaves. */
  private readonly holdsFailed = new Map<string, "prepares" | "prepared">();
  /**
   * The check of an open Session, in one turn. After a restart nothing may be prepared yet. Then a Session stays open
   * while kitshn prepares, for half a minute at most, and one more check decides. An error after that counts as no.
   */
  private sessionHolds(on: RunsOn, at: number): boolean {
    // Each entry of a request can fail for itself, so a healthy one renews nothing for another one.
    const id = JSON.stringify([on.request, on.part]);
    try {
      const holds = this.deployRequests()?.holds(on, at) === true;
      this.holdsFailed.delete(id);
      return holds;
    } catch (error) {
      console.error("v3 request of a Session not checked", error);
      if (!this.holdsFailed.has(id)) {
        this.holdsFailed.set(id, "prepares");
        const prepared = this.deployRequests()?.prepare() ?? Promise.resolve();
        this.ctx.waitUntil(
          Promise.race([prepared, new Promise((resolve) => setTimeout(resolve, 30_000))])
            .catch(() => undefined)
            .then(() => {
              this.holdsFailed.set(id, "prepared");
              if (this.endLooks())
                this.publish([{ event: { type: "graph.changed", changeId: null }, to: "all" }]);
              else this.pushGrants();
            }),
        );
      }
      return this.holdsFailed.get(id) === "prepares";
    }
  }

  /**
   * The values of the stores that a process gets (`--secrets`), through `secrets.inject` as the caller, so the preview
   * rules of the stores apply. The one rule ran on the call already.
   */
  private async injectStores(
    caller: { readonly memberId: MemberId; readonly preview: boolean },
    stores: readonly CardId[],
  ): Promise<StoreEnv> {
    const registry = this.registry();
    if (!registry.ops.has("secrets.inject"))
      throw new PluginError(
        "refused",
        "The stores plugin is off (KITSHN_STORES_KEY), so no process gets store keys.",
      );
    const values: Record<string, string> = {};
    const secretKeys = new Set<string>();
    for (const cardId of stores) {
      const call = registry.prepare("secrets.inject", { cardId, keys: null });
      const output = (await registry.run(call, { caller, now: Date.now(), body: null })) as StoreEnv;
      // A later store wins a key, and with it whether the key is a secret.
      for (const [key, value] of Object.entries(output.values)) {
        values[key] = value;
        secretKeys.delete(key);
      }
      for (const key of output.secretKeys) secretKeys.add(key);
    }
    return { values, secretKeys: [...secretKeys] };
  }

  /** A sealed service token of kitshn (`RELAY_TOKEN_SECRET`, `hookTokenSecret`), or null while it has none. */
  private async storedToken(secret: string): Promise<RelayToken | null> {
    const key = this.secretsKey();
    if (key === null) return null;
    const text = await readSecret(this.ctx.storage.sql, await key, secret);
    return text === null ? null : Schema.decodeUnknownSync(Schema.fromJsonString(RelayToken))(text);
  }

  /** The service token of the session relay, or null while kitshn has none. */
  private relayToken(): Promise<RelayToken | null> {
    return this.storedToken(RELAY_TOKEN_SECRET);
  }

  private tokenWaits(): TokenWaits {
    return Option.getOrElse(
      decodeTokenWaits(store.getMeta(this.ctx.storage.sql, store.TOKEN_WAITS_KEY)),
      () => ({}),
    );
  }

  /** Keeps the waits of the tokens that `needed` names. */
  private putTokenWaits(waits: TokenWaits, needed: (secret: string) => boolean): void {
    const kept = Object.entries(waits).filter(([secret]) => needed(secret));
    const { sql } = this.ctx.storage;
    this.unlessRefused("wait of a service token", () => {
      if (kept.length > 0)
        store.putMeta(sql, store.TOKEN_WAITS_KEY, JSON.stringify(Object.fromEntries(kept)));
      else store.deleteMeta(sql, store.TOKEN_WAITS_KEY);
    });
  }

  /**
   * A service token of kitshn, made once through the API token. It lives sealed in `secrets`, never in the state
   * export. The reconciler calls it before each run. A failure is logged, and what needs the token stays off until the
   * reconciler comes back for it (`tokenRetryAt`) with the growing wait of its other objects.
   */
  private async ensureToken(secret: string, name: string): Promise<RelayToken | null> {
    const key = this.secretsKey();
    const account = this.accountApi();
    if (key === null) return null;
    const stored = await this.storedToken(secret);
    if (stored !== null || account === null) return stored;
    const { sql } = this.ctx.storage;
    const waited = this.tokenWaits()[secret];
    const now = Date.now();
    let retryAt = waited?.retryAt ?? now;
    if (retryAt <= now)
      try {
        const value: RelayToken = await relayServiceToken(account, name);
        await writeSecret(sql, await key, secret, JSON.stringify(value));
        if (waited !== undefined) this.putTokenWaits(this.tokenWaits(), (other) => other !== secret);
        return value;
      } catch (tokenError) {
        console.error(`v3 made no service token "${name}"; what needs it stays off`, tokenError);
        const attempts = (waited?.attempts ?? 0) + 1;
        retryAt = now + backoffMs(tokenError instanceof CloudflareError ? tokenError.status : 0, attempts);
        this.putTokenWaits({ ...this.tokenWaits(), [secret]: { attempts, retryAt } }, () => true);
      }
    this.tokenRetryAt = Math.min(this.tokenRetryAt ?? retryAt, retryAt);
    return null;
  }

  /**
   * The service token of the session relay (section 3), so the Worker reaches session hosts behind the `kitshn
   * sessions` app.
   */
  private ensureRelayToken(): Promise<RelayToken | null> {
    return this.ensureToken(RELAY_TOKEN_SECRET, RELAY_TOKEN_NAME);
  }

  private hookCards(graph: Graph, now: number): CardId[] {
    const { sql } = this.ctx.storage;
    return hookTokenCards(graph, now, pauseModeOf(sql), approvedHooks(sql, graph, now));
  }

  /**
   * K-414: the hook token client id of each card that a hook may call now. A token that kitshn keeps for a card that
   * no hook calls any more is left out, so its receiver stops trusting the token at its next kitshn deploy or rollback (a container restart keeps its env). A client
   * id is no secret, so it lives in `meta` next to the sealed token (`ensureHookTokens`).
   */
  protected hookClientIds(graph: Graph, now: number): Map<CardId, string> {
    const sql = this.ctx.storage.sql;
    const ids = new Map<CardId, string>();
    for (const cardId of this.hookCards(graph, now)) {
      const clientId = store.getMeta(sql, hookClientKey(cardId));
      if (clientId !== null) ids.set(cardId, clientId);
    }
    return ids;
  }

  /** K-414: `hookClientIds` of one card, or null. */
  protected hookClientId(cardId: CardId): string | null {
    return this.hookClientIds(loadGraph(this.ctx.storage.sql), Date.now()).get(cardId) ?? null;
  }

  /**
   * K-414: one hook token per private card that a hook may call now (`hookTokenCards`), made once. Returns the token
   * id of each; a card whose token could not be made yet is missing, so its hooks wait (`token-pending`).
   * Known limit: a token whose card no longer needs it stays in Access, unused by any app. Revisit if they pile up.
   */
  private async ensureHookTokens(graph: Graph, now: number): Promise<Map<string, string>> {
    const sql = this.ctx.storage.sql;
    const ids = new Map<string, string>();
    const cards = this.hookCards(graph, now);
    const needed = new Set([RELAY_TOKEN_SECRET, ...cards.map(hookTokenSecret)]);
    const waits = this.tokenWaits();
    if (Object.keys(waits).some((secret) => !needed.has(secret)))
      this.putTokenWaits(waits, (secret) => needed.has(secret));
    for (const cardId of cards) {
      const token = await this.ensureToken(hookTokenSecret(cardId), hookTokenName(cardId));
      if (token === null) continue;
      ids.set(cardId, token.id);
      // One write when the token is new, or once for a token made before K-414 kept its client id.
      if (store.getMeta(sql, hookClientKey(cardId)) !== token.clientId)
        this.unlessRefused("client of a hook", () =>
          store.putMeta(sql, hookClientKey(cardId), token.clientId),
        );
    }
    return ids;
  }

  /** Resolve a HEAD for the current viewer without creating an identity, Ask, Pass or Job. */
  checkRelay(...args: Parameters<KitshnV3["checkRelayServed"]>) {
    return this.usage.run("relay", { card: args[1] }, () => this.checkRelayServed(...args));
  }

  private async checkRelayServed(
    verified: typeof ForwardedCaller.Type,
    placeId: CardId,
    viewer: MemberId,
    generation: string,
  ) {
    const sql = this.ctx.storage.sql;
    const admission = this.admit(sql, verified, true);
    if (!admission.ok)
      return admission.status === 401
        ? ({ outcome: "login", http: 401 } as const)
        : ({ outcome: "refused" } as const);
    const identity = admission.caller;
    const token = await this.relayToken();
    const graph = loadGraph(sql);
    const caller = findLeaf(graph, identity.verifier, identity.externalId);
    const now = Date.now();
    if (
      !caller ||
      caller !== viewer ||
      caller === EVERYONE_MEMBER_ID ||
      !seesCard(graph, caller, placeId, now) ||
      !canCheckRoute(graph, caller, placeId, now)
    )
      return { outcome: "refused" } as const;
    if (pauseModeOf(sql) === "lockdown") return { outcome: "lockdown" } as const;
    const card = graph.cards.get(placeId);
    const zone = this.deployment()?.zone;
    const host = zone && sessionHostname(placeId, zone);
    if (
      !card ||
      !isMachineCard(card) ||
      !host ||
      !token ||
      !generation ||
      this.bridge()?.connection(placeId).generation !== generation
    )
      return { outcome: "unavailable" } as const;
    return { host, clientId: token.clientId, clientSecret: token.clientSecret } as const;
  }

  /** Resolve only the original caller’s Pass. Redemption and proof still decide. */
  sessionRelay(...args: Parameters<KitshnV3["sessionRelayServed"]>) {
    return this.usage.run("relay", null, () => this.sessionRelayServed(...args));
  }

  private async sessionRelayServed(
    verified: typeof ForwardedCaller.Type,
    passId: string,
  ): Promise<
    | { readonly ok: true; readonly host: string; readonly clientId: string; readonly clientSecret: string }
    | { readonly ok: false; readonly status: number; readonly message: string }
  > {
    const sql = this.ctx.storage.sql;
    const admission = this.admit(sql, verified);
    if (!admission.ok) return admission;
    const identity = admission.caller;
    const graph = loadGraph(sql);
    const memberId = findLeaf(graph, identity.verifier, identity.externalId);
    const pass = store.getPass(sql, await passHash(passId));
    const now = Date.now();
    if (
      memberId === null ||
      pass === null ||
      pass.caller !== memberId ||
      pass.expiresAt <= now ||
      pass.usedNonce !== null
    )
      return { ok: false, status: 404, message: "No such Pass for you." };
    const zone = this.deployment()?.zone ?? null;
    const host = zone === null ? null : sessionHostname(pass.placeId, zone);
    const token = await this.relayToken();
    if (host === null || token === null)
      return { ok: false, status: 503, message: "This kitshn has no session relay. Open the direct URL." };
    return { ok: true, host, clientId: token.clientId, clientSecret: token.clientSecret };
  }

  /** What the exec ops need (exec.ts); undefined without `/connect`. */
  private execRuntime(): ExecRuntime | undefined {
    const bridge = this.bridge();
    if (bridge === null) return undefined;
    const deployment = this.deployment();
    return {
      zone: deployment?.zone ?? null,
      host: deployment?.host ?? null,
      connected: (placeId) => bridge.connected(placeId),
      startJob: (placeId, jobId, spec, wait, startTimeoutMs) =>
        bridge.startJob(placeId, jobId, spec, wait, startTimeoutMs),
      stopJob: (placeId, jobId) => bridge.stopJob(placeId, jobId),
      jobOutput: (placeId, jobId, from, maxBytes) => bridge.jobOutput(placeId, jobId, from, maxBytes),
      osUser: (placeId) => bridge.osUser(placeId),
      sshAgain: (placeId) => bridge.sshAgain(placeId),
      checksInput: (placeId) => bridge.checksInput(placeId),
      scriptProblem: (placeId) => bridge.scriptProblem(placeId),
      update: (placeId) => bridge.update(placeId, Date.now()),
      closeForUpdate: (placeId, jobIds) => bridge.closeForUpdate(placeId, jobIds),
      inject: (caller, stores) => this.injectStores(caller, stores),
      holds: () => this.requestHolds(),
      sshKeys: async (placeId, memberId) => {
        const answer = await bridge.machineCall(placeId, placeId, SSH_IDENTITIES_OP, memberId, {});
        return (answer as { readonly identities: readonly SshIdentity[] }).identities;
      },
      sshCertificate:
        this.secretsKey() === null
          ? null
          : async (request) => {
              const ca = await this.sshCa();
              if (ca === null) throw new PluginError("refused", "This kitshn has no SSH CA.");
              return signUserCertificate(await machineCa(ca, request.placeId), request);
            },
    };
  }

  /** The release, admin host and zone of this kitshn, for `plugins.list` and the frame check of site metadata. */
  protected deployment(): Deployment | null {
    return null;
  }

  /** The host of the Approval links: the deployment's admin host, else the host that the request came to. */
  private adminHost(url: URL): string {
    return this.deployment()?.host ?? url.host;
  }

  /** The `Content-Type` that the Worker serves for an R2 object key. null: no R2 or no such object. */
  protected objectType(_key: string): Promise<string | null> {
    return Promise.resolve(null);
  }

  /** The outbound fetch of site metadata. Tests replace it, so no test reaches the internet. */
  protected siteFetch(): Fetcher {
    return (input, init) => fetch(input, init);
  }

  /** The Cloudflare reconciler. null leaves Cloudflare alone, as in the demo and in local development. */
  protected createCloudflare(): CloudflareConfig | null {
    return null;
  }

  /** Every Access application and policy of the account, for `AppAddresses`. */
  protected accessInventory(_budget: number): ReturnType<typeof mcpInventory> {
    return Promise.resolve({ calls: 0, inventory: null });
  }

  /** K-1815: the key of the backup passwords. null turns the `backup.*` ops and the daily run off. */
  protected backupKey(): string | null {
    return null;
  }

  /** K-1818: the R2 bucket that kitshn measures once a day. null: nothing to measure. */
  protected backupBucket(): BucketLister | null {
    return null;
  }

  private readonly checkSiteFiles: CheckSiteFiles = async (id) => {
    const page = await this.filesBucket()
      ?.list({ prefix: cardPrefix(id), limit: 1 })
      .catch(() => null);
    return page?.objects.length === 0 && !page.truncated;
  };

  protected filesBucket(): Pick<Bucket, "list"> | null {
    return this.releaseBucket();
  }

  /** Immutable Site artifacts. Staging needs both a conditional write and a complete inventory. */
  protected releaseBucket(): Pick<R2Bucket, "list" | "put" | "get" | "delete"> | null {
    return null;
  }

  /** The R2 bucket of the files that still wait for a machine (drops.ts). null: no files plugin, so no drop to delete. */
  protected dropBucket(): Pick<Bucket, "delete"> | null {
    return null;
  }

  /** The name of a Member for a text that anybody may read. */
  protected readonly publicName = (id: MemberId) => publicName(loadGraph(this.ctx.storage.sql), id);

  /**
   * Worker-level preview trust settings (`DEPLOY_OWNER_IDS`, `DEPLOY_PREVIEW_TRUST`, `DEPLOY_TRUSTED_ACTORS`).
   * When non-null, the Durable Object enforces the PR preview actor gate with per-repo `repo` card overrides and
   * `allowed_runs` (`github.rerun_on_allow`), returning 403 with an actionable reason instead of 401.
   */
  protected previewGateConfig(): {
    readonly ownerIds: readonly string[];
    readonly defaultTrust: PreviewTrustMode;
    readonly trustedActors: (repo: string) => readonly string[];
  } | null {
    return null;
  }

  /** Whether this one login signed out. Its token stays valid for Cloudflare until it ends. */
  loginEnded(login: string | undefined): boolean {
    const { sql } = this.ctx.storage;
    return (
      login !== undefined &&
      store.identityEnabled(sql) &&
      sql.exec("SELECT 1 FROM auth_signouts WHERE digest=?", login).toArray().length > 0
    );
  }

  /**
   * The caller as the kernel trusts it, for every route and RPC that takes a verified caller. K-110: a person token
   * from before the last "Sign out everywhere" acts as no one, and so does a login that signed out. H4: a GitHub run is
   * a preview unless its event and ref are trusted, by the `trustedRefs` of its `repo` card (else `DEFAULT_DEPLOY_REFS`).
   * Then the PR preview actor gate.
   */
  private admit(
    sql: SqlStorage,
    caller: typeof ForwardedCaller.Type,
    discovery = false,
  ):
    | { readonly ok: true; readonly caller: AdmittedCaller }
    | { readonly ok: false; readonly status: 401 | 403; readonly message: string } {
    // Recognizing a stored connection or proxy token must never admit it to generic routes or RPCs.
    if (caller.verifier === "oauth" || caller.verifier === "proxy_token")
      return {
        ok: false,
        status: 403,
        message: `${caller.verifier === "oauth" ? "OAuth connections" : "Proxy tokens"} cannot use this route.`,
      };
    if (caller.verifier === "person" && (caller.issuedAt ?? 0) * 1000 < signedOutAt(sql))
      return {
        ok: false,
        status: 401,
        message: "This login is older than the last sign-out everywhere. Sign in again.",
      };
    if (this.loginEnded(caller.login)) return { ok: false, status: 401, message: "Sign in again." };
    if (caller.verifier !== "repo") return { ok: true, caller };
    const moved = this.repoIdRefusal(sql, caller, discovery);
    if (moved !== null) return { ok: false, status: 403, message: moved };
    const policy = this.repoPolicy(sql, { repoId: caller.oidcRepoId ?? "", repo: caller.externalId });
    const { oidcEvent: event, oidcRef: ref } = caller;
    const deploysFrom =
      policy?.trustedRefs ?? (caller.oidcScopedRef ? [caller.oidcScopedRef] : DEFAULT_DEPLOY_REFS);
    const wrongRef =
      event == null
        ? null
        : refRefusal(
            { repo: caller.externalId, eventName: event, ref: ref ?? "" },
            deploysFrom,
            policy !== null,
            caller.oidcScopedRef,
          );
    const admitted: AdmittedCaller =
      event == null
        ? caller
        : {
            ...caller,
            preview: runIsPreview(event, ref ?? "", deploysFrom),
            deploysFrom,
            ...(wrongRef === null ? {} : { wrongRef }),
          };
    const blocked = this.checkPreviewGate(sql, admitted, policy);
    return blocked === null
      ? { ok: true, caller: admitted }
      : { ok: false, status: 403, message: wrongRef ?? blocked };
  }

  /** What an owner has to repair at Cloudflare before a passkey counts, or null. An outage repairs itself. */
  private async passkeyLogin(): Promise<InstallationRead["passkeyLogin"]> {
    const { sql } = this.ctx.storage;
    const problem = await this.identitySetup().passkeyPolicy();
    // The same cases as `passkeyRefusal`, so Health never stays quiet about a passkey that kitshn refuses.
    if (problem?.code === "passkey-token") {
      if (store.identityEnabled(sql) || passkeyTrustedFrom(sql) === Infinity)
        return { text: problem.message, at: "token" };
    } else if (passkeyTrustedFrom(sql) === Infinity) return { text: PROVIDER_STANDS_IN, at: "account" };
    else if (problem && problem.code !== "passkey-policy-unknown" && store.identityEnabled(sql))
      return { text: problem.message, at: "app" };
    return null;
  }
  /** Only whoever manages the map reads what is wrong at Cloudflare. */
  private passkeyDoesNotCount(email: string, detail: string | null): Response {
    const { sql } = this.ctx.storage;
    const member = store.leafIdOf(sql, "person", email);
    const owner =
      member !== null &&
      holdsTopRoom(readingGraph(sql, loadGraph(sql)), member as MemberId, READ_MAP, Date.now());
    return error(403, "refused", (owner && detail) || refusalSentence({ reason: "passkey-unconfirmed" }));
  }

  /**
   * Why a passkey login does not count, null if it does, or `unchecked` for a call that works without the check. From
   * the identity storage version on, a Wire can ask for the bounds that `ordinaryConditions` takes as given: a login of
   * the last ten minutes, by the policy that kitshn expects.
   * Pause and turning identity off must work without that proof, or a broken Access app would lock its owner out.
   */
  private async passkeyRefusal(
    caller: typeof ForwardedCaller.Type,
    op: string,
    input: unknown,
  ): Promise<Response | "unchecked" | null> {
    const { sql } = this.ctx.storage;
    const enabled = store.identityEnabled(sql);
    const recovers =
      op === "identity.status" ||
      pausesNow(sql, op, input) ||
      (op === "identity.set" && isJsonObject(input) && input["enabled"] === false);
    if (recovers) return enabled ? "unchecked" : null;
    // While the account let a sign-in provider stand in for the passkey, this login proved none.
    const early = () => (caller.issuedAt ?? 0) * 1000 < passkeyTrustedFrom(sql);
    // No other code: a browser would ask for the passkey at once, and Cloudflare would hand out the same login.
    const wait = () => error(403, "refused", refusalSentence({ reason: "passkey-from-before" }));
    const never = () => passkeyTrustedFrom(sql) === Infinity;
    if (!enabled) {
      // The approvals from before promise no more than the passkey itself, so only a login that proves none is refused.
      const problem = await this.identitySetup().passkeyPolicy();
      if (never()) return this.passkeyDoesNotCount(caller.externalId, problem?.message ?? PROVIDER_STANDS_IN);
      return early() ? wait() : null;
    }
    const old = () => Math.abs(Date.now() - (caller.issuedAt ?? 0) * 1000) > ACCESS_WINDOW_MS;
    // Without one passkey app and the Cloudflare access to read it, there is nothing to compare: only the age counts.
    const problem = old() ? null : await this.identitySetup().passkeyPolicy();
    if (problem !== null)
      return problem.code === "passkey-policy-unknown"
        ? error(503, "offline", problem.message)
        : this.passkeyDoesNotCount(caller.externalId, problem.message);
    if (never()) return this.passkeyDoesNotCount(caller.externalId, PROVIDER_STANDS_IN);
    if (!old() && early()) return wait();
    return old()
      ? error(
          403,
          "passkey",
          "This passkey login is older than ten minutes. Confirm with your passkey again.",
        )
      : null;
  }

  /**
   * H4: a repo leaf holds the GitHub id of its repo (`repoId` in its body), so a repo that was deleted and made again
   * under the same name (another id) gets none of the old leaf's Wires. A leaf from before this rule takes the id of
   * its first verified run. Returns refusal text or null.
   */
  private repoIdRefusal(
    sql: SqlStorage,
    caller: typeof ForwardedCaller.Type,
    discovery: boolean,
  ): string | null {
    const repoId = caller.oidcRepoId ?? "";
    if (repoId === "") return null;
    const leafId = store.leafIdOf(sql, "repo", caller.externalId);
    const leaf = leafId === null ? null : store.getMember(sql, leafId);
    if (leaf === null || leaf.kind !== "leaf") return null;
    const body = isJsonObject(leaf.body) ? leaf.body : {};
    const bound = body["repoId"];
    if (typeof bound === "string" && bound !== "")
      return bound === repoId
        ? null
        : `The repo ${caller.externalId} has another GitHub id (${repoId}) than the repo Member ${leaf.id} (${bound}): it was made again. An owner deletes the old Member first.`;
    if (discovery)
      return "Passive discovery requires an existing repository identity with a verified GitHub id.";
    if (pauseModeOf(sql) !== "off") return null;
    const changeId = this.ctx.storage.transactionSync(() => {
      const writer = new Writer(sql);
      writer.member(leaf.id, { member: { ...leaf, body: { ...body, repoId } }, memberIds: [] });
      return commit(
        sql,
        writer,
        leaf.id as MemberId,
        `member.repo_id ${caller.externalId}`,
        Date.now(),
        null,
      );
    });
    this.publish([{ event: { type: "graph.changed", changeId }, to: "all" }]);
    return null;
  }

  /** The settings of a GitHub repository from its cards (`settingsOf`), or null with no card. */
  private repoPolicy(
    sql: SqlStorage,
    repo: { readonly repoId: string; readonly repo: string },
  ): RepoPreviewPolicy | null {
    const numbered: RepoPreviewPolicy[] = [];
    let unnumbered: RepoPreviewPolicy | null = null;
    for (const row of sql.exec<{ config: string }>(
      "SELECT config FROM card_capabilities WHERE capability = 'repo'",
    )) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.config);
      } catch {
        continue;
      }
      const found = repoPolicyFromBody(parsed, repo);
      if (found === null) continue;
      if (isRecord(parsed) && parsed["repoId"] !== undefined) numbered.push(found);
      else unnumbered = found;
    }
    return numbered.length > 0 ? settingsOf(numbered).policy : unnumbered;
  }

  /** Enforces the PR preview actor gate for verified GitHub Actions OIDC preview callers. Returns refusal text or null. */
  private checkPreviewGate(
    sql: SqlStorage,
    caller: typeof ForwardedCaller.Type,
    repoPolicy: RepoPreviewPolicy | null,
  ): string | null {
    if (caller.verifier !== "repo" || !caller.preview) return null;
    if (!caller.oidcActor || !caller.oidcEvent || !caller.oidcOwner || !caller.oidcRunId) return null;
    const gate = this.previewGateConfig();
    if (gate === null) return null;
    const runAllowed = sqlAllowedRuns(sql).has(caller.externalId, caller.oidcRunId);
    const check = evaluatePreviewTrust(
      {
        repo: caller.externalId,
        owner: caller.oidcOwner,
        actor: caller.oidcActor,
        actorId: caller.oidcActorId ?? "",
        eventName: caller.oidcEvent,
        runId: caller.oidcRunId,
        preview: caller.preview,
      },
      {
        ownerIds: gate.ownerIds,
        defaultTrust: gate.defaultTrust,
        trustedActors: gate.trustedActors(caller.externalId),
        repoPolicy,
        runAllowed,
      },
    );
    return check.allowed ? null : check.reason;
  }

  /**
   * The Cloudflare account API: the service token and the tunnel of a joining machine (K-602). null: no machine
   * joins.
   */
  protected accountApi(): AccountApi | null {
    return null;
  }

  /** The daemon link (`/connect`). null turns `/connect` off, as in the kernel tests. */
  protected createConnect(): ConnectConfig | null {
    return null;
  }

  // Lazy, so a subclass's own fields exist before its hooks run.
  private registry(): Registry {
    if (this.registryOnce === undefined) {
      const slots = this.createPlugins(this.ctx.storage.sql);
      this.offOnce = [
        ...slots.filter(isPluginOff),
        ...(this.backupKey() === null
          ? [
              {
                kind: BACKUP_PLUGIN,
                off: "Set KITSHN_V3_BACKUP=1 and KITSHN_BACKUP_KEY on the Worker (K-1815).",
              },
            ]
          : []),
      ];
      this.registryOnce = createRegistry([
        ...slots.filter((slot): slot is Plugin => !isPluginOff(slot)),
        ...this.kernelPlugins(),
      ]);
    }
    return this.registryOnce;
  }

  /** Rejects reserved, out-of-zone, or already-claimed hostnames before a deploy mutates a card. */
  /**
   * The DNS zones of this kitshn (`KITSHN_ZONE`, `KITSHN_ZONES`), each with a zone card. None in the base class. The
   * constructor reads it, so an override reads only `env`.
   */
  protected zones(): readonly string[] {
    return [];
  }

  /** The domain that Cloudflare gives the account, when the map is there. As `zones`, it reads only `env`. */
  protected includedDomain(): string | null {
    return null;
  }

  /** `use` on the zone card of each hostname that the card does not hold yet (zones.ts), for an op that can Ask. */
  protected deployZoneRequirements(claim: HostClaim, op: string): Requirement[] {
    const sql = this.ctx.storage.sql;
    const graph = loadGraph(sql);
    return zoneRequirements(graph, claimedHostnames(sql, graph), claim, op);
  }

  /** `edge`: kitshn serves it itself, not a machine or a Worker of its own. */
  private validateCardHostname(
    host: string,
    managed: boolean,
    retainedSite = false,
    edge = true,
    /** Domains that this call adds itself. */
    adds: readonly string[] = [],
  ): void {
    const cf = this.cloudflare();
    // Only the daemon of a machine holds its session host (K-637), also where the reconciler is off.
    if (isSessionHost(host))
      throw new PluginError("refused", `Hostname ${host} is a session host of a machine (kitshn-s-*).`);
    const connect = cf === null ? this.createConnect() : null;
    const reserved =
      cf?.reservedHosts ??
      new Set(
        [...(connect?.hosts ?? []), ...(connect?.reservedHosts ?? [])].map((name) => name.toLowerCase()),
      );
    if (host === this.deployment()?.host.toLowerCase() || reserved.has(host))
      throw new PluginError("refused", `Hostname ${host} is a reserved host of kitshn itself.`);
    const zone = cf?.zone ?? connect?.zone;
    // An upgrade may retain the primary apex of an existing Site. Reserved and session hosts always fail above.
    const extraZoneNames = cf?.extraZones?.map((zone) => zone.name) ?? [
      ...(connect?.extraZones ?? []),
      ...this.addedZones().map((z) => z.name),
    ];
    if (managed && adds.some((name) => inDomain(host, name))) return;
    const known = [...extraZoneNames, ...(zone ? [zone.toLowerCase()] : [])];
    const manages = known.length > 0 || cf?.zoneId === "" || zone === "";
    if (managed && manages && HOSTNAME.test(host) && !known.some((name) => inDomain(host, name)))
      throw this.unknownDomain(host);
    if (managed && (zone || extraZoneNames.length) && !(retainedSite && host === zone?.toLowerCase())) {
      const problem = tunnelHostProblem(host, zone || null, reserved, extraZoneNames);
      if (problem !== null) throw new PluginError("refused", `Hostname ${host} is not allowed: ${problem}.`);
    }
    if (!managed || !isIncluded(host)) return;
    const refusal = includedRefusal(host, edge) ?? (this.takenNames.has(host) ? ADDRESS_IN_USE : null);
    if (refusal !== null) throw new PluginError("refused", refusal);
  }

  /**
   * An address in a domain that its caller may not use. It says the same whether kitshn has the domain or not, because only
   * whoever may list them learns that. Whoever may add domains just makes the call that it names.
   */
  private unknownDomain(host: string, mayAdd = false): PluginError {
    const what = mayAdd
      ? `kitshn does not have the domain of ${host} yet.`
      : `You may not use the domain of ${host} here yet.`;
    const next = mayAdd ? "Add it with domains.add." : "Ask for it with domains.add.";
    return new PluginError("refused", `${what} ${next}`, undefined, {
      what,
      where: `https://${this.deployment()?.host ?? "kitshn.com"}/`,
      next: mayAdd
        ? "After that, make the same call again."
        : "Once you may use the domain, make the same call again.",
      call: { op: ADD_OP, input: { hostname: host } },
    });
  }

  /** The included domain, when pages of this kitshn can live there. */
  protected includedName(): string | undefined {
    return this.cloudflare()?.extraZones?.find(({ name }) => isIncluded(name))?.name;
  }

  /** New addresses in the included domain whose name another Worker of the account has. */
  private readonly takenNames = new Set<string>();
  /**
   * Asks Cloudflare about each new address of a call in the included domain, so nobody approves one that is taken. Without
   * an answer the call goes on: the Worker of a page never replaces another one.
   */
  private async lookUpNames(caller: Caller, name: string, input: unknown): Promise<void> {
    if (!NAMES_ADDRESS.has(name) || caller.memberId === EVERYONE_MEMBER_ID) return;
    const config = this.cloudflare();
    const zone = this.includedName();
    if (!config || !zone) return;
    const sql = this.ctx.storage.sql;
    const claimed = claimedHostnames(sql, loadGraph(sql));
    const named = JSON.stringify(input ?? null).toLowerCase();
    const hosts = [...new Set(named.match(/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.workers\.dev/g))].filter(
      (host) => host.endsWith("." + zone) && !claimed.has(host),
    );
    for (const host of hosts.slice(0, 5)) {
      if (includedRefusal(host, true) !== null) continue;
      const found = await config.client.pageWorker(host.split(".")[0]!).catch(() => null);
      if (found && !found.ours) this.takenNames.add(host);
      else this.takenNames.delete(host);
    }
  }

  /**
   * Refuses a hostname that `cardId` may not claim: outside the zones, a host of kitshn, held by another card, or, with
   * `claimant`, new in a zone where the claimant holds no `use` on the zone card for its op. `viewer`: who reads the
   * refusal (`hostTakenText`).
   */
  protected validateDeployHostnames(
    cardId: CardId,
    hostnames: readonly string[],
    claimant?: HostClaimant,
    siteRelease = false,
    lan?: boolean,
    viewer: MemberId | undefined = claimant?.memberId,
    /** kitshn will serve it itself, as a page. Missing: as the card is. */
    edge?: boolean,
    adds?: readonly string[],
  ): void {
    const sql = this.ctx.storage.sql;
    const graph = loadGraph(sql);
    const claimed = claimedHostnames(sql, graph);
    const retained = siteRelease ? retainedSiteHosts(graph, cardId) : [];
    // A `lan` card makes no Cloudflare object, so its hostnames may live outside the zones, with DNS and TLS elsewhere.
    const existing = graph.cards.get(cardId);
    const external = lan ?? (existing !== undefined && workloadIngress(graph, existing) === "lan");
    const page =
      edge ??
      (existing === undefined || (workloadDriver(existing) === "site" && machinePlace(existing) === null));
    for (const raw of hostnames) {
      const host = raw.toLowerCase();
      this.validateCardHostname(host, !external, retained.includes(host), page, adds);
      const owner = claimed.get(host);
      if (owner !== undefined && owner !== cardId)
        throw new PluginError("refused", hostTakenText(graph, { host, holder: owner }, viewer, Date.now()));
    }
    if (claimant === undefined) return;
    const claim = { cardId, hostnames, previewOf: claimant.previewOf ?? null };
    const { memberId, passkey, op, now } = claimant;
    const refused = zoneClaimRefusal(graph, claimed, [{ memberId, passkey }], claim, op, now);
    if (refused === null) return;
    const held = new Set([...claimed].filter(([, holder]) => holder === cardId).map(([host]) => host));
    throw this.unknownDomain(hostnames.map((raw) => raw.toLowerCase()).find((host) => !held.has(host)) ?? "");
  }

  /** The GitHub App of this kitshn, or null. */
  protected githubApp(): GitHubApp | null {
    return null;
  }

  /**
   * The GitHub Actions run that made an Ask, to start it again after the approval. null: no GitHub App is configured,
   * so the run stays failed and its owner starts it by hand.
   */
  protected workflowRun(_repoId: string, _runId: string): WorkflowRun | null {
    return null;
  }

  /**
   * #384: starts the `kitshn.yml` workflow of a repo for a redeploy. null: no GitHub App is configured, so the caller
   * runs `kitshn deploy` itself.
   */
  protected startsWorkflows(): boolean {
    return false;
  }
  protected dispatchWorkflow(
    _repoId: string,
    _branch: string | null,
    /** Asked before each request that has an effect. It throws when the right ended. */
    _allowed?: () => void,
  ): Promise<{ repo: string; branch: string; url: string }> | null {
    return null;
  }

  /**
   * #384: the production env of an app as the caller may read it from the stores, for a rollback or a redeploy.
   * `elsewhere`: kitshn cannot give every key (no stored recipe, or a key that no store gives, a `KITSHN_<KEY>` param of
   * the workflow), so the env must come from the repo. A store that the caller may not use throws `refused`, and a
   * value or binding that is wrong throws `invalid`: neither may fall back to the workflow, which runs as the repo.
   */
  private async appEnvOf(
    cardId: CardId,
    caller: { readonly memberId: MemberId; readonly passkey: boolean },
  ): Promise<StoreEnv | { readonly elsewhere: string }> {
    const sql = this.ctx.storage.sql;
    const stores = this.storesConfig(sql);
    const env = stores === null ? null : await callerProdEnv(stores, cardId, { ...caller, now: Date.now() });
    if (env === null)
      return {
        elsewhere: `kitshn holds no stored recipe of ${cardId}, so it cannot tell its env. Run kitshn rollback from its repo, or pass env.`,
      };
    if (env.problems.length > 0)
      throw new PluginError(
        env.denied ? "refused" : "invalid",
        `The env of ${cardId} is not ready: ${env.problems.join("; ")}.`,
      );
    if (env.required.length > 0) {
      const named = env.required.map((key) => (env.reasons[key] ? `${key} (${env.reasons[key]})` : key));
      // A key on the card does not help while the workflow has a param for it.
      const add = env.required.some((key) => !env.fromParams.includes(key))
        ? "Add each key where the recipe takes it from, by default the card of the app, or run"
        : "Run";
      return {
        elsewhere: `No store gives ${named.join(", ")} of ${cardId}. ${add} kitshn rollback from its workflow.`,
      };
    }
    return { values: env.values, secretKeys: env.secretKeys };
  }

  /** `appEnvOf` for a rollback, which has no workflow to fall back to: `elsewhere` throws `invalid`. */
  private async appEnvFor(
    cardId: CardId,
    caller: { readonly memberId: MemberId; readonly passkey: boolean },
  ): Promise<StoreEnv> {
    const env = await this.appEnvOf(cardId, caller);
    if ("elsewhere" in env) throw new PluginError("invalid", env.elsewhere);
    return env;
  }

  /**
   * #384: `deploy.redeploy` on the machine: the active release starts again with the current store values, as a
   * `rollback` Job, so a blue/green app switches only after its health check.
   */
  private async machineRedeploy(
    cardId: CardId,
    placeId: CardId,
    caller: {
      readonly memberId: MemberId;
      readonly passkey: boolean;
      readonly commandId?: string;
      readonly cause?: store.JobCause;
    },
    input: { readonly releaseTag: string } & StoreEnv,
  ): Promise<{ jobId: string; releaseTag: string }> {
    const bridge = this.bridge();
    if (bridge === null) throw new PluginError("offline", "This kitshn takes no daemon connections.");
    const sql = this.ctx.storage.sql;
    const save = (job: store.Job) => {
      store.putJob(sql, job);
      const { id: jobId, state, kind } = job;
      this.publish([
        { event: { type: "job.updated", jobId, state, cardId, kind, progress: null }, to: { job } },
      ]);
    };
    const context = executionContext(sql, caller);
    const job: store.Job = {
      id: crypto.randomUUID(),
      placeId,
      cardId,
      kind: "rollback",
      caller: caller.memberId,
      state: "running",
      progress: context,
      summary: "redeploy with the current store values",
      createdAt: Date.now(),
    };
    save(job);
    // K-2106: a redeploy that a recipe callback starts is part of its chain, so the loop guard sees it.
    if (caller.cause !== undefined) store.putJobCause(sql, job.id, caller.cause);
    let output: unknown;
    try {
      output = await bridge.machineCall(placeId, cardId, "compose.rollback", caller.memberId, {
        releaseTag: input.releaseTag,
        env: input.values,
        secretKeys: input.secretKeys,
      });
    } catch (error) {
      save({
        ...job,
        state: "failed",
        endedAt: Date.now(),
        summary: error instanceof Error ? error.message : "The redeploy failed.",
      });
      throw error;
    }
    const deploy = deployOf({
      deploy: (typeof output === "object" && output !== null
        ? (output as { deploy?: unknown }).deploy
        : null) as store.Json,
    });
    const done: store.Job = {
      ...job,
      state: "succeeded",
      endedAt: Date.now(),
      progress: { ...context, deploy: deploy as unknown as store.Json },
    };
    save(done);
    await this.jobDone(done);
    return { jobId: job.id, releaseTag: deploy?.releaseTag ?? input.releaseTag };
  }

  /** Sends one Web Push message (K-1907). Tests override it, so they never reach a push service. */
  protected sendPush(
    target: PushTarget,
    message: object,
    key: VapidKey,
    subject: string,
    options: PushOptions,
  ): Promise<PushResult> {
    return sendPush(target, message, key, subject, options);
  }

  private async pushRequests(runtime: ReturnType<typeof transport>) {
    const requests = runtime.requests;
    if (!requests?.deliveries || (nextPromptDue(this.ctx.storage.sql) ?? Infinity) > Date.now()) return;
    await requests.prepare?.();
    const groups = new Map<string, PushDeviceTarget[]>();
    for (const { id, target } of requests.deliveries(
      CALLS_PER_RUN - (runtime.bindings.preparePolicy ? POLICY_READS : 0),
    )) {
      const group = groups.get(id) ?? [];
      group.push(target);
      groups.set(id, group);
    }
    await Promise.all(
      [...groups].map(([id, targets]) => {
        const message = requestMessage(id);
        return this.deliverPush(targets, message, { urgency: "high", event: message.id });
      }),
    );
  }

  /**
   * Sends one message to each device (K-1907). A device that the push service no longer takes goes; any other failure
   * of a device is logged, and the event still shows in the bell. No VAPID key or no admin host: no push. `event`
   * names the event and becomes the topic, so a newer push of the same event replaces one that still waits. It answers
   * whose device it was, for each one whose push service took the message.
   */
  private async deliverPush(
    targets: readonly PushDeviceTarget[],
    message: object,
    { urgency, event }: { readonly urgency: PushOptions["urgency"]; readonly event: string },
  ): Promise<readonly MemberId[]> {
    if (targets.length === 0) return [];
    const sql = this.ctx.storage.sql;
    const jwk = store.getMeta(sql, VAPID_META_KEY);
    const host = this.deployment()?.host;
    if (jwk === null || host === undefined) return [];
    const key = await vapidKey(jwk);
    if (key === null) return [];
    const options: PushOptions = { urgency, topic: await pushTopic(event) };
    const taken = await Promise.all(
      targets.map(async ({ viewer, device }) => {
        const target = { endpoint: device.endpoint, p256dh: device.keys.p256dh, auth: device.keys.auth };
        try {
          const result = await this.sendPush(target, message, key, `https://${host}`, options);
          if (result === "gone") removePushDevice(sql, viewer, device.id);
          else if (result === "refused")
            console.warn(`The push service refused the VAPID key for device ${device.id} (401 or 403).`);
          notePush(sql, viewer, device.id, result === "delivered");
          return result === "delivered" ? [viewer] : [];
        } catch (pushError) {
          console.warn(`v3 push to device ${device.id} failed`, pushError);
          notePush(sql, viewer, device.id, false);
          return [];
        }
      }),
    );
    return taken.flat();
  }

  /** Runs a push in `waitUntil`, after the caller answered. A push that fails is logged and breaks nothing else. */
  private pushLater(what: string, push: () => Promise<void>): void {
    this.ctx.waitUntil(
      push().catch((pushError: unknown) => {
        console.error(`v3 push of ${what} failed`, pushError);
      }),
    );
  }

  /** Pushes a new Ask to the devices of its approvers (`askPushes`), so a tap opens `/ask/<askId>` on a phone. */
  private async pushAsk(askId: AskId): Promise<void> {
    const sql = this.ctx.storage.sql;
    const ask = store.getAsk(sql, askId);
    if (ask === null) return;
    const graph = loadGraph(sql);
    await Promise.all(
      askPushes(sql, graph, ask, Date.now()).map(({ targets, message }) =>
        this.deliverPush(targets, message, { urgency: "high", event: `ask:${askId}` }),
      ),
    );
  }

  /** Pushes a failed job, or a backup or restore that got lost, to the people who see it in the bell (`jobPushes`). */
  private async pushFailedJob(jobId: string): Promise<void> {
    const sql = this.ctx.storage.sql;
    const job = store.getJob(sql, jobId);
    if (job === null || !FAILED_JOB_STATES.has(job.state)) return;
    await this.sendRinging((quiet, now) => failedJobPushes(sql, pushGraph(sql), job, quiet, now));
  }

  /** Sends the pushes that `make` lets through the quiet time (quiet.ts), which it writes before the first one goes out. */
  private async sendRinging(
    make: (quiet: Quiet, now: number) => readonly PushBatch[],
    urgency: (batch: PushBatch) => PushOptions["urgency"] = () => "normal",
    now = Date.now(),
  ): Promise<readonly MemberId[]> {
    const quiet = new Quiet(this.ctx.storage.sql, now);
    const batches = make(quiet, now);
    // Its end needs an alarm, for the reminder.
    if (quiet.save()) this.planInBackground(null);
    const heard = await Promise.all(
      batches.map((batch) =>
        this.deliverPush(batch.targets, batch.message, { urgency: urgency(batch), event: batch.message.tag }),
      ),
    );
    return heard.flat();
  }

  /** Reminds each person of what is still bad at the end of its quiet time. The alarm calls it; tests choose the time. */
  async remindOfPushes(now: number): Promise<void> {
    const { sql } = this.ctx.storage;
    if ((nextQuietEnd(sql) ?? Infinity) > now) return;
    await this.sendRinging(
      (quiet) => reminders(sql, pushGraph(sql), quiet, now, (id) => this.isGone(id)),
      undefined,
      now,
    );
  }
  /** Its connection closed. One that is only silent sleeps, perhaps. */
  private isGone(placeId: CardId): boolean {
    const { online, silent } = this.machineStatus(placeId);
    return !online && !silent;
  }

  /** Pushes the end of a Job to its caller or the person behind it, when the run asked for it (`jobEndPush`). */
  private async pushJobEnd(jobId: string): Promise<void> {
    const sql = this.ctx.storage.sql;
    const job = store.getJob(sql, jobId);
    if (job === null) return;
    const batch = jobEndPush(sql, pushGraph(sql), job, Date.now());
    if (batch !== null)
      await this.deliverPush(batch.targets, batch.message, { urgency: "normal", event: `job:${jobId}` });
  }

  /**
   * The daemon of a place disconnected: the place waits for `MACHINE_OFFLINE_GRACE_MS`, and the alarm then pushes it
   * when it is still offline. Its work goes to the others now. A daemon that starts again is away for a moment too, so
   * this ends no run that only it could take. It never throws, because a socket close calls it.
   * Known limit: a socket that ends with no close event, such as on a deploy of the Worker, starts no episode, so a
   * machine that never connects again after it pushes nothing; the bell still shows it.
   */
  machineWentOffline(placeId: CardId, now: number): void {
    try {
      noteMachineOffline(this.ctx.storage.sql, placeId, now);
    } catch (noteError) {
      console.error(`v3 offline episode of ${placeId} not recorded`, noteError);
      return;
    }
    this.wakeForRuns(now);
    this.planInBackground(null);
  }

  /** A machine fell silent. It counts as offline, but it pushes nothing: a laptop sleeps and wakes many times. */
  machineFellSilent(): void {
    this.deliveriesDue();
    this.planInBackground(null);
  }

  /**
   * Pushes each machine whose grace time ended at `now` and that is still offline (`machinePush`). A machine that
   * connected again, also one that is silent now, or whose place card went away, pushes nothing. The alarm calls it; tests call it with a chosen
   * time. Known limit: these pushes share the subrequests of the alarm run with the reconciler (K-406), so a push
   * over the limit fails and is logged. Revisit if offline pushes get lost.
   */
  async pushOfflineMachines(now: number): Promise<void> {
    const sql = this.ctx.storage.sql;
    const due = takeOfflineDue(sql, now).filter((placeId) => this.isGone(placeId));
    if (due.length === 0) return;
    const graph = pushGraph(sql);
    const places = due.flatMap((placeId) => {
      const place = graph.cards.get(placeId);
      return place !== undefined && isPlaceCard(place) ? [place] : [];
    });
    await this.sendRinging(
      (quiet) =>
        machinePushes(sql, graph, places, now, (viewer, id) =>
          quiet.happened({ viewer, about: `machine:${id}` }),
        ),
      undefined,
      now,
    );
  }

  // ── Free-plan usage (usage.ts) ────────────────────────────────────────────

  /** The Cloudflare analytics of the account (usage.ts). null: kitshn shows only what it counts itself. */
  protected usageAnalytics(): UsageAnalyticsConfig | null {
    return null;
  }

  /** Where the Worker notes that Cloudflare refused (plan-limit.ts). */
  protected planBucket(): Pick<Notes, "head"> | null {
    return null;
  }

  /** How a usage poll reaches the analytics API; tests fake it. */
  protected usageFetch(): typeof fetch {
    return fetch;
  }

  /** How Settings asks GitHub for the newest version; the kernel tests fake it. */
  protected releaseFetch(): typeof fetch {
    return fetch;
  }
  private readonly outdated = new OutdatedCalls(() => this.ctx.storage.sql);
  private readonly newestVersion = newestVersion(() => this.releaseFetch());

  /** The size of the R2 bucket that the last daily measure found (K-1818), or null. */
  private measuredR2Bytes(sql: SqlStorage): number | null {
    const raw = store.getMeta(sql, BUCKET_BYTES_KEY);
    const bytes = raw === null ? NaN : Number(raw);
    return Number.isFinite(bytes) ? bytes : null;
  }

  private storedUsage(sql: SqlStorage, now: number) {
    const state =
      decodeUsage(store.getMeta(sql, USAGE_META_KEY)) ??
      emptyUsage(now, this.usageAnalytics() === null ? "unconfigured" : "pending");
    const { accessSeats: _, ...cloud } = state.cloud ?? {};
    const seats = seatsUsed(sql, now);
    if (seats === null) return { ...state, cloud: state.cloud && cloud };
    return { ...state, cloud: { ...cloud, accessSeats: seats } };
  }

  /** The name that a call counts under. An Action has the name of its app, so all of them count as one. */
  private usageName(name: string): string {
    if (this.registry().ops.has(name) || builtinOperations.has(name)) return name;
    return isExecOp(name) ? "action.run" : "op.unknown";
  }

  /** `GET /api/usage`: daily quota estimates and the installation's last use of each operation. */
  usageRead(now: number, plan?: PlanView) {
    const sql = this.ctx.storage.sql;
    const graph = loadGraph(sql);
    const pending = onlyCards(this.usage.peek(now), (id) => graph.cards.has(id as CardId));
    const hostCards: ReadonlyMap<string, string> =
      pending.hosts.size > 0 ? claimedHostnames(sql, graph) : new Map();
    const summary = usageSummary(
      this.storedUsage(sql, now),
      pending,
      hostCards,
      now,
      this.measuredR2Bytes(sql),
      this.usageAnalytics() !== null,
      JSON.parse(store.getMeta(sql, BUCKET_PARTS_KEY) ?? "null") as StorageParts | null,
      plan,
    );
    const signIn = signInStatus(sql, graph, now);
    return {
      ...summary,
      ...(signIn === null ? {} : { signIn }),
      operationUsage: this.operationUsage.report(sql, now),
    };
  }

  /**
   * The usage tick: folds the counters into the one `meta` row, polls the analytics when they are due, and pushes the
   * owners each quota tier once a UTC day and each anomaly once in its cooldown. A cold object still honors an active tick after `USAGE_TICK_MS`.
   * The tick writes the row once. A push leaves its tier or cooldown before it is sent, so it never repeats.
   */
  async usageTickNow(now: number, force = false): Promise<void> {
    const sql = this.ctx.storage.sql;
    const stored = this.storedUsage(sql, now);
    if (!force && now - stored.flushedAt < USAGE_TICK_MS) {
      this.usageTickAt = stored.flushedAt;
      return;
    }
    // Set first, so a tick that fails waits a whole tick and never spins the alarm.
    this.usageTickAt = now;
    const graph = loadGraph(sql);
    const pending = onlyCards(this.usage.take(now), (id) => graph.cards.has(id as CardId));
    if (holdsSignedInWire(graph, now)) await this.countSeatsNow(now, true);
    const config = this.usageAnalytics();
    const analytics: AnalyticsResult | null =
      config !== null && analyticsDue(stored, now)
        ? await pollAnalytics(config, now, this.usageFetch(), {
            zones: zonesDue(stored, now),
            names: stored.names,
          })
        : null;
    const hostCards: ReadonlyMap<string, string> =
      pending.hosts.size > 0 || analytics?.zones === "ok" ? claimedHostnames(sql, graph) : new Map();
    // The poll awaited: read the row again, so a tick that a read or another wake ran meanwhile is not undone.
    const latest = this.storedUsage(sql, now);
    const { state, alerts } = usageTick({
      state: latest,
      pending,
      hostCards,
      now,
      r2Bytes: this.measuredR2Bytes(sql),
      analytics,
      plan: planOf(sql),
    });
    store.putMeta(sql, USAGE_META_KEY, JSON.stringify(state));
    if (alerts.length === 0) return;
    const title = (cardId: string) => {
      const card = graph.cards.get(cardId as CardId);
      return card === undefined ? null : cardTitle(card);
    };
    const targets = new Map<string, readonly PushDeviceTarget[]>();
    for (const alert of alerts) {
      const kind = alertKind(alert);
      // An anomaly of a card is the Health issue of that card, so an Ignore on that card silences its push too.
      const culprit = alert.kind === "anomaly" ? alert.anomaly.culprit : null;
      const cardId = culprit?.kind === "card" && graph.cards.has(culprit.id as CardId) ? culprit.id : null;
      const key = `${kind}:${cardId ?? ""}`;
      if (!targets.has(key)) targets.set(key, ownerIssueTargets(sql, pushGraph(sql), kind, now, cardId));
      const to = targets.get(key)!.slice(0, MAX_ISSUE_PUSH_TARGETS);
      if (to.length === 0) continue;
      const message = alertMessage(alert, title);
      try {
        // Each step of a quota warns once a day already (`usageTick`).
        if (alert.kind === "quota")
          await this.deliverPush(to, message, { urgency: alertUrgency(alert), event: message.tag });
        else
          await this.sendRinging(
            (quiet, at) =>
              ringing({ targets: to, message }, at, (viewer) =>
                quiet.happened({ viewer, about: message.tag }),
              ),
            () => alertUrgency(alert),
          );
      } catch (pushError) {
        console.error(`v3 usage push ${message.id} failed`, pushError);
      }
    }
  }

  /** `access/signed-in`: counts the sign-in seats, and runs the reconciler when that opens or closes the Sites. */
  private countSeatsNow(now: number, reconcile: boolean): Promise<void> {
    // One count at a time: requests that arrive while Cloudflare answers wait for that answer.
    return (this.seatCount ??= this.countSeatsOnce(now, reconcile).finally(() => (this.seatCount = null)));
  }
  private seatCount: Promise<void> | null = null;

  private async countSeatsOnce(now: number, reconcile: boolean): Promise<void> {
    const sql = this.ctx.storage.sql;
    const account = this.accountApi();
    if (account === null || !seatsDue(sql, now)) return;
    const before = signedInOpen(seatsUsed(sql, now));
    // Nobody new signs in while the count is unknown, so one that Cloudflare did not answer comes again soon.
    // At the daily limit nobody can note the count, and a share still has to end at Cloudflare.
    try {
      const again = await countSeats(sql, account, now);
      if (again !== null) await this.scheduleAlarm(again);
    } catch (countError) {
      console.error("v3 sign-in seats not noted", countError);
    }
    if (reconcile && before !== signedInOpen(seatsUsed(sql, now)) && holdsSignedInWire(loadGraph(sql), now))
      await this.reconcileSoon();
  }

  /**
   * A login that is newer than the last count may have taken a seat. A person with a Member could sign in anyway, so
   * only one that a Wire to `Anyone who signs in` let in makes a new count, at most once a minute.
   */
  private noteSignIn(login: ContentLogin | null): void {
    if (login === null) return;
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    if (!seatsMissed(sql, login.issuedAt) || !seatsDue(sql, now) || this.accountApi() === null) return;
    const graph = loadGraph(sql);
    if (findLeaf(graph, "person", login.email.toLowerCase()) !== null || !holdsSignedInWire(graph, now))
      return;
    this.ctx.waitUntil(this.countSeatsNow(now, true));
  }

  /** Whether counts in memory alone wake the alarm for a tick. The kernel tests that pin alarm times turn it off. */
  protected usageWakes(): boolean {
    return true;
  }

  /**
   * When the next usage tick is due: while analytics are set up, or while the memory holds counts. null: none. A tick
   * is due a whole tick after the last one, or after this instance started.
   */
  private usageDue(sql: SqlStorage): number | null {
    if (this.usageAnalytics() === null && !(this.usage.dirty && this.usageWakes())) return null;
    this.usageTickAt ??= Math.max(
      decodeUsage(store.getMeta(sql, USAGE_META_KEY))?.flushedAt ?? 0,
      this.startedAt,
    );
    return this.usageTickAt + this.usage.interval;
  }

  /** What a run of the reconciler works from: the map, and the Pause, which changes no revision of it. */
  private mapState(): string {
    const { sql } = this.ctx.storage;
    return `${store.getMeta(sql, "graph_revision")}/${pauseModeOf(sql)}`;
  }

  /**
   * Whether the reconciler has to run now: a run or a retry is due, nobody knows what is owed, the map or the Pause
   * changed since the last run, or that run is an hour old. The last one finds what changed at Cloudflare alone. A retry
   * that was due before the last run is one that this run left, for example for a tunnel that waits for its machine.
   */
  private reconcilerDue(now: number, owed = this.alarmOwed): boolean {
    const { sql } = this.ctx.storage;
    return (
      owed === "unknown" ||
      (owed !== null && owed <= now) ||
      this.reconcileAgain ||
      now - this.reconciled.at >= RECONCILE_AGAIN_MS ||
      this.mapState() !== this.reconciled.revision ||
      sql
        .exec(
          `SELECT 1 FROM cf_objects WHERE retry_at>? AND retry_at<=? AND ${NOT_FOR_APPS} LIMIT 1`,
          this.reconciled.at,
          now,
        )
        .toArray().length > 0
    );
  }

  /**
   * Whether this wake is only for the usage tick, so the alarm skips the reconciler and the sweeps: the reconciler has
   * nothing to do, and nothing else is due now.
   */
  private usageOnlyWake(now: number): boolean {
    const owed = this.alarmOwed;
    const sql = this.ctx.storage.sql;
    const usage = this.usageDue(sql);
    if (usage === null || usage > now || owed === "unknown" || this.reconcilerDue(now)) return false;
    const regular = this.nextAlarm(sql, now, owed, false, now);
    return regular === null || regular > now;
  }

  /** The live status of a machine's daemon, for place matching. Offline when this kitshn takes no daemons. */
  protected machineStatus(placeId: CardId): PlaceRuntimeInfo {
    // place-edge is the Worker itself: always online, with no daemon version or OS.
    if (placeId === PLACE_EDGE_ID) return { online: true, version: null, os: null };
    return this.bridge()?.status(placeId) ?? { online: false, version: null, os: null };
  }

  /**
   * Sends the call of a request again, with the login that asked. Its approvals and its Job commit together, so a second
   * try after a lost answer starts nothing.
   */
  private commandRun({ op, input, caller, provenBy: asked }: CommandCall, request: string): WorkflowRun {
    const start = async () => {
      const combined = this.combined();
      if (!combined) throw new NotStarted("Combined approvals are off.");
      const { sessions, bindings } = combined.runtime;
      await sessions.preparePlanning();
      const by = sessions.sql
        .exec<{ login: string | null }>(
          "SELECT json_extract(frozen,'$.startedBy.login') AS login FROM request_parents WHERE id=?",
          request,
        )
        .toArray()[0]?.login;
      const actor = () => {
        try {
          const live = by && sessions.liveLogin(by);
          return live ? sessions.current(live.id) : null;
        } catch {
          return null;
        }
      };
      const session = by ? actor() : null;
      // The login of a person, or the token or computer of anybody else.
      const sentAt = requestedAt(sessions.sql, request) ?? 0;
      const proven = () => {
        const graph = loadGraph(sessions.sql);
        if (provenBy(graph, caller.memberId) !== asked || (by && actor() === null)) return false;
        return !isPerson(graph, caller.memberId) || !signedOutSince(sessions.sql, sentAt);
      };
      const end = (why: string) => {
        this.deployRequests()?.end(request);
        return new NotStarted(why, true);
      };
      if (!proven()) throw end("The login that asked has ended. Somebody has to ask again.");
      const why = requestEnds(sessions.sql, loadGraph(sessions.sql), request);
      if (why !== null) throw end(why);
      const until = restartOf(sessions.sql, request)?.until ?? 0;
      const { view, proved } = operationReference(sessions.sql, request) ?? {};
      // As for a call by hand: its device was removed, or no passkey login of that time counts any more.
      if (by && proved) {
        const { device, passkeyAt = 0 } = proved;
        if (!(device ? sessions.keeps(by, device) : passkeyAt >= passkeyTrustedFrom(sessions.sql)))
          throw end("The passkey that was given for it does not count any more. Somebody has to ask again.");
      }
      const as: Caller = {
        ...caller,
        // `proven` has checked that the login which verified goes on. Without a login, nobody could say so.
        ...(proved && session ? { ...proved, passkey: true } : { passkey: false }),
        plugin: null,
        ask: NO_ASK_HINT,
        // Each check before the start takes time, and the hour can end meanwhile.
        current: () => Date.now() < until && proven(),
        onlyOn: request,
        ...(view ? { view } : {}),
        ...(session ? { login: sessions.starter(session.id) } : {}),
      };
      // It finds the one open request of exactly this caller and call. If something changed, it ends that one and asks anew.
      const identity = session ? operationRequest(sessions, bindings.runtime!, session) : undefined;
      if (!awaitsRetry(sessions.sql, request, Date.now())) throw new NotStarted("Its request ended.", true);
      const { result, events } = await this.runOperation(as, op, input, null, undefined, identity);
      this.publish(events);
      if (result.ok || ("error" in result && result.error.unconfirmed)) return true;
      if ("askId" in result)
        throw new NotStarted(
          result.askId === request
            ? "Somebody has to verify again. Then it starts."
            : "Something changed, so a new request waits for approval.",
          true,
        );
      if (result.error.message === ANOTHER_SHARE) throw end(ANOTHER_SHARE);
      throw new NotStarted(
        result.error.code === "offline" ? startsLater(result.error.message) : result.error.message,
      );
    };
    return {
      read: async () => ({ attempt: 0, ended: true, succeeded: false, conclusion: null }),
      start,
      cancel: async () => {},
    };
  }
  /** Whether the approvals of a request still wait for their call. */
  private approvalWaits(request: string): { readonly lasting: boolean } | null {
    const sql = this.ctx.storage.sql;
    const ask = store.getAsk(sql, request);
    if (!ask)
      return store.identityEnabled(sql) && awaitsRetry(sql, request, Date.now()) ? { lasting: false } : null;
    const spec = decodeSpec(ask.spec);
    return awaitsCall(ask, spec, Date.now()) ? { lasting: spec.answer?.duration !== "once" } : null;
  }
  /** Ends the approval of a press that nobody needs any more. false: it was used, or it ended before. */
  private endPressApproval(request: string, needed: boolean): boolean {
    const { sql } = this.ctx.storage;
    const waits = this.approvalWaits(request);
    if (!waits) return false;
    if (store.getAsk(sql, request) === null) this.deployRequests()?.end(request);
    else if (waits.lasting || !needed) markUsed(sql, request as AskId, Date.now());
    // As a request whose call would do something else now: the next press asks anew.
    else
      sql.exec(
        "UPDATE asks SET state='expired', spec=json_set(spec,'$.changed',json('true')) WHERE id=?",
        request,
      );
    return true;
  }
  /**
   * Presses a prepared button of a Site again after the last approval, whether its page is still open or not. What
   * counts is what is true now: the person, their right to press, the button, and whoever set it up.
   */
  private pressRun(
    { press, leaf, provenBy: asked, at, generation }: PressCall,
    request: string,
  ): WorkflowRun {
    const { site, button, id, config, input } = press;
    const person = leaf as MemberId;
    const { sql } = this.ctx.storage;
    /** Why its person may not press it now, or null. */
    const refusal = () => {
      const graph = loadGraph(sql);
      if (
        provenBy(graph, leaf) !== asked ||
        // null: nobody had one yet at the press, before combined approvals started for the first time.
        (generation !== null && memberGeneration(sql, leaf) !== generation) ||
        signedOutSince(sql, at)
      )
        return "The login that pressed the button has ended.";
      const why = requestEnds(sql, graph, request);
      if (why !== null) return why;
      const level = this.siteConfig(site)?.ops?.[button]?.level ?? "use";
      const login = isPerson(graph, leaf);
      const held = graph.cards.has(site as CardId)
        ? siteHolds(sql, site as CardId, Date.now()).held(person, { login, passkey: true })
        : null;
      return held !== null && atLeast(held, level)
        ? null
        : "Whoever pressed the button may not use its page any more.";
    };
    const start = async () => {
      const { host = null } = this.deployment() ?? {};
      const action = new SiteAction(sql, this.siteActions, id, person, site, button, host);
      const over = (why: string) => {
        action.notStarted(request, "failed");
        this.endPressApproval(request, true);
        settlePress(sql, request, { why });
        this.requestChanged(request);
        return new NotStarted(why, true);
      };
      await this.combined()?.runtime.sessions.preparePlanning();
      const refused = refusal();
      if (refused !== null) throw over(refused);
      const caller = { leafId: person, passkey: false };
      const again = { request, current: () => refusal() === null };
      const pressed = await this.pressButton(site, button, caller, input as Json, { id, config }, again);
      if ("status" in pressed) {
        // Its page presses it at this moment.
        if (pressed.status !== "error") throw new NotStarted("Its page starts it.");
        throw over(pressed.message);
      }
      const { result } = pressed;
      if (result.ok || !this.approvalWaits(request)) return true;
      if ("askId" in result) throw new NotStarted("Somebody has to verify again. Then it starts.", true);
      if (result.error.code !== "offline" && result.error.code !== "paused")
        throw over(refusal() ?? result.error.message);
      action.notStarted(request, "ask");
      throw new NotStarted(startsLater(result.error.message));
    };
    return {
      read: async () => ({ attempt: 0, ended: true, succeeded: false, conclusion: null }),
      start,
      cancel: async () => {},
    };
  }
  /** What became of a press that used its approval, for the page of its request. */
  private settlePressed(request: string, result: OpOutcome["result"]): void {
    if (this.approvalWaits(request)) return;
    const { sql } = this.ctx.storage;
    const end = (): Parameters<typeof settlePress>[2] => {
      if (result.ok) {
        const { data } = result;
        const job = isJsonObject(data) && data["kind"] === "started" ? data["jobId"] : undefined;
        return { started: true, ...(typeof job === "string" ? { job } : {}) };
      }
      if ("askId" in result) return { why: "Something changed, so a new request waits for approval." };
      const { code, message: why, unconfirmed } = result.error;
      if (unconfirmed) return { started: true, unsure: true, why };
      // Its machine went away at that moment.
      if (code === "offline") return { why: `${why} Nothing ran. Press the button again.` };
      return { started: true, failed: true, why };
    };
    settlePress(sql, request, end());
    this.requestChanged(request);
  }
  /** The open pages of a request read it again. */
  private requestChanged(request: string): void {
    const { sql } = this.ctx.storage;
    const ask = store.getAsk(sql, request);
    if (!ask) return invalidate(this.ctx, this.identityRuntime(), { requests: [request], members: [] });
    const to = askAudience(loadGraph(sql), ask, Date.now());
    this.publish([{ event: { type: "graph.changed", changeId: null }, to }]);
  }
  /**
   * Starts the workflow runs again that wait for it, after an approval and at each due time (run-restarts.ts). It
   * never throws, and the page of a request that is open reads it again when the state of its run changes.
   */
  private restartRuns(): void {
    const sql = this.ctx.storage.sql;
    this.ctx.waitUntil(
      runRestarts(sql, {
        clock: () => Date.now(),
        paused: () => pauseModeOf(sql) !== "off",
        waiting: (request) => this.approvalWaits(request),
        workflowRun: (run, request) =>
          "op" in run
            ? this.commandRun(run, request)
            : "press" in run
              ? this.pressRun(run, request)
              : this.workflowRun(run.repoId, run.runId),
        changed: (request) => this.requestChanged(request),
      })
        .then((served) => (served ? this.scheduleAlarm(null) : undefined))
        .catch((error: unknown) => console.error("v3 workflow runs not started again", error)),
    );
  }

  /** Clears backoff on `worker_route` rows whose Worker script was just uploaded (avoids 1-hour 522 on new apps/previews). */
  private clearWorkerRouteBackoff(hostnames: Iterable<string>): void {
    const sql = this.ctx.storage.sql;
    for (const hostname of hostnames) {
      const row = store.getCfObject(sql, "worker_route", hostname.toLowerCase());
      if (row !== null && (row.error !== null || row.retryAt !== null)) {
        store.putCfObject(sql, { ...row, error: null, retryAt: null });
      }
    }
  }

  /**
   * What the env ops of the `stores` plugin read and write of app cards (K-808): the `envBindings` of the runtime
   * config of a card (its workload, or its external capability) and the env of its stored recipe. A write publishes
   * the change, so the map redraws its store links.
   */
  protected storeApps(sql: SqlStorage): StoreApps {
    return {
      bindings: (cardId) => {
        const card = store.getCard(sql, cardId);
        if (card === null) return null;
        return envBindings(card);
      },
      setBindings: (cardId, bindings: EnvBindingsType) => {
        const card = store.getCard(sql, cardId);
        const key = card === null ? null : runtimeCapability(card);
        if (key === null) throw new PluginError("invalid", `Card ${cardId} runs nothing that reads an env.`);
        store.patchCapabilityConfig(sql, cardId, key, (config) => ({
          ...config,
          envBindings: Schema.encodeSync(EnvBindings)(bindings) as JsonObject,
        }));
        this.publish([{ event: { type: "graph.changed", changeId: null }, to: "all" }]);
      },
      envOf: (cardId) => envOfCard(sql, cardId),
      isPreview: (cardId) => {
        const card = store.getCard(sql, cardId);
        return card !== null && previewOf(card) !== null;
      },
      appCards: () => recipeCards(sql).filter((cardId) => store.getCard(sql, cardId) !== null),
    };
  }

  /**
   * Updates the `cf-worker` workload of a card after a deploy, and schedules Cloudflare reconciliation. An imported
   * kitshn 2 static site (`external:kitshn2`) becomes a `cf-worker` workload here.
   */
  protected deployCardUpdated(cardId: CardId, { script, hostnames, named, version }: DeployedWorker): void {
    const sql = this.ctx.storage.sql;
    const card = store.getCard(sql, cardId);
    if (card === null) return;
    const legacy = externalCapability(KITSHN2_PLUGIN);
    const previous = capabilityConfig(card, "workload") ?? capabilityConfig(card, legacy) ?? {};
    const { type: _type, version: _version, ...rest } = previous;
    this.ctx.storage.transactionSync(() => {
      if (card.capabilities[legacy] !== undefined) writeDeployedCapability(sql, cardId, legacy, null);
      writeDeployedCapability(sql, cardId, "workload", {
        config: {
          ...(named ? withHostnames(rest, hostnames) : rest),
          driver: "cf-worker",
          script,
          hostnames: [...hostnames],
          ...(hostnames[0] === undefined ? {} : { address: hostnames[0] }),
          status: "online",
          ...(version === null ? {} : { version }),
        },
        grantedBy: card.capabilities.workload?.grantedBy ?? null,
      });
    });
    this.clearWorkerRouteBackoff(hostnames);
    for (const hostname of hostnames) this.retryWorkerRoutes.add(hostname.toLowerCase());
    this.publish([{ event: { type: "graph.changed", changeId: null }, to: "all" }]);
    if (this.cloudflare() !== null) {
      this.reconcileAgain = true;
      this.planInBackground(Date.now());
    }
  }

  /**
   * What the introspection ops read, and all that the map reads of plugins and diagnostics need. The kernel plugins add
   * the release lookup.
   */
  private introspectSource(): IntrospectSource {
    return {
      repos: () => this.repoDefaults(),
      sql: this.ctx.storage.sql,
      registry: () => this.registry(),
      off: () => this.offOnce,
      machine: (placeId) => this.bridge()?.report(placeId) ?? OFFLINE,
      update: (graph, viewer, placeId, now) =>
        this.connectionsFor(placeId, disconnected(), now)(graph, viewer).update,
      deployment: () => this.deployment(),
      refusal: (caller, call, approved) => this.refusal(caller, call, approved),
      map: (viewer, now) =>
        identitySwitchedOn(this.ctx.storage.sql)
          ? policyMap(identitySnapshot(this.ctx.storage.sql), viewer, now)
          : undefined,
      requests: (viewer) => this.openRequestsOf(viewer),
      flags: () => ({
        reconcileEnabled: this.cloudflare() !== null,
        daemonUpgradeEnabled: this.bridge() !== null && this.createConnect()?.upgradeLegacy !== false,
        backupConfigured: this.backupKey() !== null,
        cloudflareApiConfigured: this.accountApi() !== null,
      }),
    };
  }

  /**
   * The plugins that the kernel itself serves: introspection, deploy/preview orchestration, and backups.
   */
  private kernelPlugins(): Plugin[] {
    const sql = this.ctx.storage.sql;
    const introspection = introspectionPlugins({
      ...this.introspectSource(),
      inspectRelease: (caller, input) => release.inspect(caller, input),
      tellOwners: (memberId, did) => this.tellOwners(memberId, did),
      settingChanged: (memberId, summary) => void this.recordChange(memberId, summary),
      planChanged: (memberId, plan) => {
        this.recordChange(memberId, `diagnostics.set_plan ${plan}`);
        this.ctx.waitUntil(this.scheduleAlarm(Date.now()));
      },
    });
    const publish = (events: readonly Broadcast[]) => this.publish(events);
    const deployConfig: DeployPluginConfig = {
      sql,
      storage: this.ctx.storage,
      askKey: () => this.askKey(),
      machineStatus: (placeId) => this.machineStatus(placeId),
      bridge: this.deployBridge(),
      publish,
      scheduleReconcile: () => this.reconcileSoon(),
      validateHostnames: (cardId, hostnames, claimant, lan, viewer, edge, adds) =>
        this.validateDeployHostnames(cardId, hostnames, claimant, false, lan, viewer, edge, adds),
      domains: this.infrastructure,
      unknownDomain: (host) => this.unknownDomain(host),
      zoneRequirements: (claim, op) => this.deployZoneRequirements(claim, op),
      context: () => {
        const zone = this.deployment()?.zone ?? null;
        const extra = this.effectiveZones();
        return {
          zone,
          zones: zone === null ? extra : [zone, ...extra.filter((each) => each !== zone)],
          host: this.deployment()?.host ?? null,
          trustedOwners: this.previewGateConfig()?.ownerIds ?? [],
        };
      },
      machinePlugins: (placeId) => this.bridge()?.report(placeId).plugins ?? [],
      reservedTargets: () => this.reservedTargets(),
      combined: () => this.deployRequests(),
      brought: (...by) => this.brought(...by),
      redeploy: {
        env: async (cardId, caller) => {
          const env = await this.appEnvOf(cardId, caller);
          return "elsewhere" in env ? null : env;
        },
        machine: (cardId, placeId, caller, input) => this.machineRedeploy(cardId, placeId, caller, input),
        startsWorkflows: () => this.startsWorkflows(),
        dispatch: (repoId, branch, allowed) => this.dispatchWorkflow(repoId, branch, allowed),
      },
    };
    const deploy = deployPlugin(deployConfig);
    const release = (this.release = releasePlugin({
      ...deployConfig,
      landEvents: (...landed) => void this.landEvents(...landed),
      validateHostnames: (cardId, hostnames, claimant, lan, viewer, edge) =>
        this.validateDeployHostnames(cardId, hostnames, claimant, true, lan, viewer, edge),
      tunnelOf: (placeId) => this.cloudflare()?.tunnelOf(placeId) ?? null,
      account: () => this.accountApi(),
      bucket: this.releaseBucket(),
      uploads: this.siteUploads,
      wake: (at) => this.scheduleAlarm((this.handoverDue = Math.min(at, this.handoverDue ?? at))),
      object: (id) => this.siteObject(id),
      changesTime: (id) => this.goBacks.closed(id),
      checkShapes: (id, place, member, active) => this.checkSiteShapes(id, place, member, active),
      applyData: async (cardId) => {
        const active = this.siteConfig(cardId);
        if (!active?.live || !active.visitorChoices) await this.closeSiteSockets(cardId, false);
        if (!(await this.handOver(cardId))) throw new Error("The storage of the app gave no answer.");
      },
    }));
    const device = devicePlugin({
      storage: this.ctx.storage,
      host: () => this.deployment()?.host ?? null,
      account: () => this.accountApi(),
      deviceApp: () => this.deviceApp(),
      publish,
      scheduleReconcile: () => this.reconcileSoon(),
    });
    const endpoint = proxyPlugin({
      cards: sqlCards(sql),
      reservedHosts: () => this.reservedEndpointHosts(),
      reservedZones: () => this.managedZones(),
      configure: (cardId, config, memberId, vaultId) =>
        this.configureProxy(cardId, config, memberId, vaultId),
      checkReader: (memberId, vaultId, key) => checkReader(loadGraph(sql), memberId, vaultId, key),
      ...(this.masterKey() === null
        ? {}
        : {
            issueToken: (issue: IssueProxyToken) => this.issueProxyToken(issue),
            checkIssuer: (issue: IssuerOf) => checkIssuer(loadGraph(sql), issue),
            revokeToken: (cardId: CardId, memberId: MemberId, caller: MemberId) =>
              this.revokeProxyToken(cardId, memberId, caller),
          }),
      listTokens: (cardId, now) => proxyTokenViews(sql, loadGraph(sql), cardId, now),
    });
    const screen = screenPlugin({
      graph: () => loadGraph(sql),
      pages: this.screenPages,
      personOf: (caller) => loginsOfPerson(sql, loadGraph(sql), caller),
      nameOf: this.publicName,
      seesTarget: (viewer, target) => seesTarget(loadGraph(sql), viewer, target, Date.now()),
      seesMember: (viewer, memberId) => {
        const graph = loadGraph(sql);
        return (
          graph.members.has(memberId) &&
          (viewer === memberId || seenMembers(sql, viewer, Date.now()).has(memberId))
        );
      },
      quiet: (person, caller, need) =>
        quietWays(loadGraph(sql), { memberId: person, view: caller }, [need], Date.now()),
    });
    const actions = actionsPlugin({
      sql,
      userOf: (placeId) => this.bridge()?.osUser(placeId) ?? null,
      graph: () => loadGraph(sql),
      reservedTargets: () => this.reservedTargets(),
      configure: (cardId, configured, memberId) => this.configureActions(cardId, configured, memberId),
      schedules: (cardId, viewer) =>
        scheduleViews(sql, cardId, () => failureTells(sql, pushGraph(sql), cardId, viewer, Date.now())),
      seen: (memberId) => seenMembers(sql, memberId, Date.now()),
      webhookToken: (cardId, actionName, grantedBy, nonce) =>
        this.webhookToken(cardId, actionName, grantedBy, nonce),
    });
    const identity = identityPlugin(this.identitySwitch());
    const backupJobs = this.backups();
    const oauth = oauthPlugin({
      storage: this.ctx.storage,
      connections: this.apps,
      several: (person, now) => {
        if (!identitySwitchedOn(sql)) return () => false;
        const map = policyMap(identitySnapshot(sql), person, now);
        return (cardId) => map.canReview(cardTarget(cardId), "wire.set");
      },
      waits: () => this.appAddresses.waits(),
      changed: (changeId) => {
        this.appsRest = false;
        this.appsChanged(changeId);
        if (changeId === null) this.ctx.waitUntil(this.reconcileSoon());
      },
    });
    const kernel = [
      ...introspection,
      identity,
      oauth,
      deploy,
      release,
      device,
      endpoint,
      screen,
      actions,
      this.copies.plugin(() => reviewReturn(this.reviewSource())),
      this.infrastructure.domains(),
      this.infrastructure.siteStorage(),
    ];
    return backupJobs === null ? kernel : [...kernel, backupJobs.plugin];
  }

  /**
   * Whether the `/device` Access application exists, which lets any service token reach `/device/*`. Without it, a
   * device token cannot read its list, so no app pairs. Off in the base class.
   */
  protected deviceApp(): boolean {
    return false;
  }

  /** Runs the Cloudflare reconciler soon, when it is on. */
  private async reconcileSoon(): Promise<void> {
    if (this.cloudflare() === null) return;
    this.reconcileAgain = true;
    await this.scheduleAlarm(Date.now());
  }

  /** K-1815: the backup ops and the daily run; null without the key or without `/connect`. */
  private backups(): Backups | null {
    if (this.backupsOnce === undefined) {
      const key = this.backupKey();
      const bridge = this.bridge();
      this.backupsOnce =
        key === null || bridge === null
          ? null
          : backups({ key, sql: this.ctx.storage.sql, bridge, publish: (events) => this.publish(events) });
    }
    return this.backupsOnce;
  }

  /** K-1817: the daily run; its row of `action_schedules` starts it. Tests call it with a chosen time. */
  async dailyBackups(now: number): Promise<readonly CardId[] | null> {
    await this.measureStorage(now);
    return (await this.backups()?.daily(now)) ?? null;
  }

  /** K-1818: the first 03:00 UTC after the last measure of the bucket, or 0 before the first one. null: no bucket. */
  private measureDue(sql: SqlStorage): number | null {
    if (this.backupBucket() === null) return null;
    const last = store.getMeta(sql, store.BUCKET_MEASURED_KEY);
    return last === null ? 0 : nextCronTime(BACKUP_SCHEDULE.schedule, Number(last));
  }

  /**
   * K-1818: once a day, also without backups, so a notice about storage ends with its cause. Answers whether this was
   * the run of the day.
   */
  private async measureStorage(now: number): Promise<boolean> {
    const { sql } = this.ctx.storage;
    const bucket = this.backupBucket();
    const due = this.measureDue(sql);
    if (bucket === null || due === null || due > now) return false;
    // Before the calls: a bucket that does not answer waits for the next day and never spins the alarm.
    store.putMeta(sql, store.BUCKET_MEASURED_KEY, String(now));
    try {
      // Schedules and the daily copy wait for this, so a bucket that hangs holds them up for seconds only.
      const { bytes, ...parts } = await measureBucket({ list: (options) => within(bucket.list(options)) });
      // The backups subtract a part from the size, so both come from one day.
      this.ctx.storage.transactionSync(() => {
        store.putMeta(sql, BUCKET_BYTES_KEY, String(bytes));
        store.putMeta(sql, BUCKET_PARTS_KEY, JSON.stringify(parts));
      });
    } catch (error) {
      // The last measure stays, so the guard of the backups still has a size.
      console.error("v3 the size of the bucket (K-1818) was not measured", error);
    }
    return true;
  }

  private cachedZones: ReturnType<typeof runtimeZones> | undefined;
  private addedZones() {
    if (this.cachedZones) return this.cachedZones;
    const installed = this.zones();
    const { sql } = this.ctx.storage;
    // The included domain comes last, so an own domain is the first suggestion.
    return (this.cachedZones = [...runtimeZones(sql), ...includedZone(sql, this.includedDomain())].filter(
      (zone) => !installed.includes(zone.name),
    ));
  }
  private effectiveZones() {
    return [...this.zones(), ...this.addedZones().map((zone) => zone.name)];
  }
  private cloudflare(): CloudflareConfig | null {
    if (this.cloudflareOnce === undefined) {
      const config = this.createCloudflare();
      this.cloudflareOnce = config && {
        ...config,
        extraZones: [...(config.extraZones ?? []), ...this.addedZones()],
      };
    }
    return this.cloudflareOnce;
  }

  /** The daemon calls of the deploy ops; the kernel tests, which have no `/connect`, fake them. */
  protected deployBridge(): DeployPluginConfig["bridge"] {
    return this.bridge();
  }

  private bridge(): ConnectBridge | null {
    if (this.connectOnce === undefined) {
      const config = this.createConnect();
      const currentZones = () => [
        ...(config?.extraZones ?? []),
        // Behind an address of the included domain is a Worker, never the tunnel of a machine.
        ...this.addedZones().flatMap(({ name }) => (isIncluded(name) ? [] : [name])),
      ];
      this.connectOnce =
        config === null
          ? null
          : new ConnectBridge(
              this.ctx,
              {
                ...config,
                get extraZones() {
                  return currentZones();
                },
                listAccessApps: () => this.cloudflare()?.client.listAccessApps() ?? Promise.resolve([]),
                hookClientIds: (graph, now) => this.hookClientIds(graph, now),
                reservedTargets: () => this.reservedTargets(),
                brings: {
                  begin: (start, actions, events) => {
                    const { sql } = this.ctx.storage;
                    const card = store.getCard(sql, start.card_id)!;
                    const before = actionsOf(card);
                    approveBrought(sql, start.card_id, start.caller, actions ?? {}, events, start.approval);
                    const ended = endedActions(sql, before);
                    const landing = {
                      actions: actions && JSON.stringify(actions),
                      before,
                      ended,
                      events,
                      ...(ofService(loadGraph(sql), card, start.caller, Date.now())
                        ? { ofApp: true as const }
                        : {}),
                    };
                    beginBringing(sql, start, landing, Date.now());
                  },
                  events: (caller, events) => this.brought(caller, events),
                  land: (job) => void this.landStart(endStart(this.ctx.storage.sql, job)),
                  end: (job) => void endStart(this.ctx.storage.sql, job),
                },
                validateHostnames: (cardId, hostnames, viewer) =>
                  this.validateDeployHostnames(cardId, hostnames, undefined, false, undefined, viewer),
              },
              (events) => this.publish(events),
              () =>
                void this.exposuresChanged().catch((scheduleError: unknown) => {
                  console.error("v3 reconcile after a daemon exposure change not scheduled", scheduleError);
                }),
              (placeId) => this.machineWentOffline(placeId, Date.now()),
              {
                redeem: (placeId, message, protocol) =>
                  redeemPass(
                    this.ctx.storage,
                    placeId,
                    message,
                    Date.now(),
                    {
                      inject: (caller, stores) => this.injectStores(caller, stores),
                      holds: () => this.requestHolds(),
                      goesOn: async (job, { start: approved, passkey }) => {
                        const { sql } = this.ctx.storage;
                        const requests = this.deployRequests();
                        await requests?.prepare();
                        // A message can wake kitshn, and then nothing else has made the plugins yet.
                        this.registry();
                        return () => {
                          const start = startOf(sql, job);
                          if (!start) return this.release!.goesOn(job, passkey);
                          const live = liveOf(sql, start.card_id);
                          const [graph, at] = [loadGraph(sql), Date.now()];
                          return startGoesOn(sql, start, approved, live, graph, at, () => requests);
                        };
                      },
                    },
                    protocol,
                  ),
                holds: (on, at) => this.sessionHolds(on, at),
                opens: (id, from) => {
                  const until = this.deployRequests()!.openLook(id, from);
                  this.publish([{ event: { type: "graph.changed", changeId: null }, to: "all" }]);
                  return until;
                },
                sshCaPublicKey: async (placeId) => {
                  const ca = await this.sshCa();
                  return ca === null ? null : caPublicLine(await machineCa(ca, placeId));
                },
              },
              (job) => void this.jobDone(job),
              (cardId, caller) => this.appEnvFor(cardId, caller),
              (placeId, connected, missed) => this.machineCameOnline(placeId, connected, missed),
              (placeId) => this.machineBooted(placeId),
              this.events(),
              (entries) => {
                if (pauseModeOf(this.ctx.storage.sql) !== "off") return;
                this.pushLater(`issues on ${entries.length} card(s)`, async () => {
                  const { sql } = this.ctx.storage;
                  const critical = new Set<PushBatch>();
                  await this.sendRinging(
                    (quiet, now) =>
                      issuePushes(sql, pushGraph(sql), entries, quiet, now).map(({ batch, urgency }) => {
                        if (urgency === "high") critical.add(batch);
                        return batch;
                      }),
                    (batch) => (critical.has(batch) ? "high" : "normal"),
                  );
                });
              },
              {
                connected: (placeId, computer) => this.copies.machineConnected(placeId, computer),
                said: (placeId, says) => this.copies.machineSaid(placeId, says),
              },
              () => this.machineFellSilent(),
            );
      // K-627: the first use after a wake. A socket that hibernated through a deploy sends no new `status`.
      this.connectOnce?.updateDaemons();
    }
    return this.connectOnce;
  }

  /**
   * Why an op of a machine is not there: the machine is offline, or it does not offer it. Only for who sees the card:
   * anybody else gets the answer of an op that nobody knows, and does not learn that the card exists.
   */
  private saysWhyMissing(caller: Caller, name: string, input: unknown, outcome: OpOutcome): OpOutcome {
    const { result } = outcome;
    if (result.ok || !("error" in result) || result.error.message !== `No op ${name}.`) return outcome;
    const { sql } = this.ctx.storage;
    const cardId = isRecord(input) ? input["cardId"] : null;
    const card = typeof cardId === "string" ? loadGraph(sql).cards.get(cardId as CardId) : undefined;
    const placeId = card && machinePlace(card);
    if (!card || !placeId || !builtInServes(name, card)) return outcome;
    const { cards } = policyMap(identitySnapshot(sql), caller.memberId, Date.now()).visible;
    if (!cards.some(({ id }) => id === card.id)) return outcome;
    const place = cards.find(({ id }) => id === placeId);
    const machine = place ? cardTitle(place) : "The machine of " + cardTitle(card);
    const what = `${opWords(name)[0]} ${cardTitle(card)}`;
    const error = this.machineStatus(placeId).online
      ? {
          code: "not-found" as const,
          message: `${machine} is online, but it does not offer ${name}. Its kitshn may be older than this one.`,
        }
      : { code: "offline" as const, message: `${machine} is offline, so kitshn cannot ${what} now.` };
    return { ...outcome, result: { ok: false, error } };
  }

  /**
   * The registry of one call: the edge plugins, or the machine op that a connected daemon serves for the target card.
   * An edge plugin or a kernel op of the same name always wins. In a namespace of an edge plugin (`site`: an Active
   * Site on the edge, a site on a machine), only a built-in plugin of the daemon serves the ops that the edge has not.
   */
  private registryFor(name: string, input: unknown, caller: Caller): Registry {
    const edge = this.registry();
    if (isOpName(name) || isExecOp(name) || isStatsOp(name) || isEventOpName(name) || edge.ops.has(name))
      return edge;
    const builtInOnly = edge.plugins.has(name.slice(0, name.indexOf(".")));
    const machine =
      this.bridge()?.machinePlugin(loadGraph(this.ctx.storage.sql), name, input, caller, builtInOnly) ?? null;
    if (machine === null) return edge;
    try {
      return createRegistry([machine]);
    } catch (registryError) {
      // A daemon that reports an op in a kernel namespace gets no route; the call reads as an unknown op.
      if (registryError instanceof RegistryError) return edge;
      throw registryError;
    }
  }

  /**
   * RPC of the Worker: the R2 objects that answer a request on a host that is not the admin host. `login` is the person
   * that the Worker verified from an Access token, or null. `service` is the client id of a verified service token.
   */
  content(
    request: ContentRequest,
    login: ContentLogin | null,
    service: string | null = null,
  ): Promise<ContentAnswer> {
    return this.usage.run("content", { host: request.kind === "host" ? request.hostname : null }, () =>
      this.withPasskeyEvidence(
        login,
        () => this.contentServed(request, login, service),
        (answer) => answer.kind === "private" && answer.unprovenLogin === true,
      ),
    );
  }

  /**
   * Once identity is on, a passkey login of a site counts only inside an observed interval of its Access app. That
   * login is often newer than the last observation, so look again before the answer sends the person back to sign in.
   */
  private async withPasskeyEvidence<T>(
    login: ContentLogin | null,
    serve: () => T,
    unproven: (answer: T) => boolean,
  ): Promise<T> {
    const first = serve();
    if (!login?.passkey || !store.identityEnabled(this.ctx.storage.sql) || !unproven(first)) return first;
    const access = this.bridge()?.machineAccess;
    if (!access) return first;
    // An observation covers only logins of an earlier whole second.
    const wait = (login.issuedAt + 1) * 1000 - Date.now();
    if (wait > 1000) return first;
    if (wait > 0) await scheduler.wait(wait);
    await access.pending;
    access.recheck(Date.now());
    access.refresh(Date.now());
    await access.pending;
    return serve();
  }

  private contentServed(
    request: ContentRequest,
    login: ContentLogin | null,
    service: string | null,
  ): ContentAnswer {
    this.noteSignIn(login);
    return sampleSql(this.ctx.storage.sql, "content", (sql) =>
      resolveContent(sql, request, {
        login,
        service,
        now: Date.now(),
        proofs: login?.passkey ? this.bridge()?.machineAccess : undefined,
      }),
    );
  }

  publicHost(hostname: string) {
    return this.usage.run("content", { host: hostname }, () => this.publicHostServed(hostname));
  }

  private publicHostServed(hostname: string) {
    const now = Date.now();
    const answer = sampleSql(this.ctx.storage.sql, "content", (sql) => resolvePublicHost(sql, hostname, now));
    if (answer.kind === "public-site" || answer.kind === "public-file")
      this.pages.answered.set(hostname, now);
    return answer;
  }

  /** Library audiences come from Worker bindings. Only the sign-out cutoff needs a lookup there. */
  contentAuth(hostname: string | null) {
    return this.usage.run("content.auth", { host: hostname }, () => this.contentAuthServed(hostname));
  }

  private contentAuthServed(hostname: string | null) {
    return {
      audiences: hostname === null ? null : this.contentAudiences(hostname),
      signedOutAt: this.signedOutAt(),
    };
  }

  /**
   * RPC of the Worker: the Active Site of a host and who calls it, for its `/_kitshn/*` routes. `service` is the client
   * id of an Access service token. A Worker of before sent one for a webhook only, without `webhook`.
   */
  activeSite(
    hostname: string,
    login: ContentLogin | null,
    service: string | null = null,
    webhook = true,
  ): Promise<ActiveSiteAnswer> {
    return this.usage.run("activeSite", { host: hostname }, () =>
      this.withPasskeyEvidence(
        login,
        () => this.activeSiteServed(hostname, login, service, webhook),
        unproven,
      ),
    );
  }

  private activeSiteServed(
    hostname: string,
    login: ContentLogin | null,
    service: string | null,
    webhook: boolean,
  ): ActiveSiteAnswer {
    const proofs = login?.passkey ? this.bridge()?.machineAccess : undefined;
    const answer = resolveActiveSite(
      this.ctx.storage.sql,
      hostname,
      { login, service, now: Date.now(), proofs },
      webhook,
    );
    this.noteSignIn(login);
    return answer.kind === "site" && this.goBacks.closed(answer.cardId) ? { kind: "closed" } : answer;
  }

  // ── A Site on a machine (`/connect/site`) ──────────────────────────────────

  /** The Site `cardId`, if the machine of `clientId` runs it now. */
  private siteOfMachine(clientId: string, cardId: string): Card | null {
    const placeId = this.dropPlace(clientId);
    const card = loadGraph(this.ctx.storage.sql).cards.get(cardId as CardId);
    const runs = card !== undefined && placeId !== null && machinePlace(card) === placeId;
    return runs && workloadDriver(card) === "site" ? card : null;
  }

  /**
   * RPC of the Worker: the Site and who calls it. The Worker checked `login` for `hostname`, so it counts only at an
   * address of this Site. The machine proves itself and never its visitor.
   */
  machineSite(
    clientId: string,
    cardId: string,
    hostname: string,
    login: ContentLogin | null,
  ): Promise<ActiveSiteAnswer> {
    return this.usage.run("activeSite", { card: cardId }, () =>
      this.withPasskeyEvidence(
        login,
        () => this.machineSiteServed(clientId, cardId, hostname, login),
        unproven,
      ),
    );
  }

  private machineSiteServed(
    clientId: string,
    cardId: string,
    hostname: string,
    login: ContentLogin | null,
  ): ActiveSiteAnswer {
    const card = this.siteOfMachine(clientId, cardId);
    if (card === null) return { kind: "none" };
    if (!cardHostnames(card).some((host) => host.toLowerCase() === hostname)) login = null;
    this.noteSignIn(login);
    const proofs = login?.passkey ? this.bridge()?.machineAccess : undefined;
    return siteVisit(this.ctx.storage.sql, card, hostname, { login, now: Date.now(), proofs });
  }

  /** RPC of the Worker: whether `token` is the secret of a webhook that the machine got. Null for another machine. */
  machineSiteSecret(...args: Parameters<KitshnV3["machineSiteSecretServed"]>) {
    return this.usage.run("siteOp", { card: args[1] }, () => this.machineSiteSecretServed(...args));
  }

  private async machineSiteSecretServed(
    clientId: string,
    cardId: string,
    { name, token }: NonNullable<SiteCall["webhook"]>,
  ) {
    return this.siteOfMachine(clientId, cardId) && this.inboundSecretMatches(cardId, name, token);
  }

  /** RPC of `SiteDO`: the pages of a Site on a machine have their live sockets there. */
  async siteHookChanged(siteId: string, ...args: [message: HookMessage, principal: string | null]) {
    const graph = loadGraph(this.ctx.storage.sql);
    const card = graph.cards.get(siteId as CardId);
    const placeId = card && machinePlace(card);
    // In the name of the machine itself, because the hook and whoever made it can be gone.
    const machine = placeId ? findLeaf(graph, "place", placeId) : null;
    if (!placeId || machine === null || !this.machineStatus(placeId).online) return;
    const input = { call: "hookChanged", args };
    await this.deployBridge()?.machineCall(placeId, card.id, "site.data", machine, input);
  }

  /** The `active` config of a site card now, or null. */
  private siteConfig(siteId: string): ActiveConfig | null {
    const card = store.getCard(this.ctx.storage.sql, siteId as CardId);
    return card !== null && workloadDriver(card) === "site" ? activeConfigOf(card) : null;
  }

  /**
   * RPC of the Worker: one op button call (`/_kitshn/op/<name>`). The op runs as the caller's own leaf, under their own
   * Wires, Asks and passkey, and may reach only the card of the button while its configurer still holds the call
   * (`siteButtonRefusal`). The router checked CSRF, Pause and the level on the site.
   */
  siteOpProgress(siteId: string, button: string, leaf: MemberId, id: string) {
    return this.usage.run("siteOp", { card: siteId }, () =>
      this.siteOpProgressServed(siteId, button, leaf, id),
    );
  }

  private siteOpProgressServed(siteId: string, button: string, leaf: MemberId, id: string) {
    return new SiteAction(
      this.ctx.storage.sql,
      this.siteActions,
      id,
      leaf,
      siteId,
      button,
      this.deployment()?.host ?? null,
    ).progress();
  }
  // A Worker must fail against a kernel predating recoverable buttons, even during a rolling rollback.
  async siteOpWithReceipt(
    siteId: string,
    button: string,
    caller: { readonly leafId: MemberId; readonly passkey: boolean },
    given: Json,
    recovery: { id: string; config: string },
  ) {
    return this.siteOp(siteId, button, caller, given, recovery);
  }
  siteOp(...args: Parameters<KitshnV3["siteOpServed"]>) {
    return this.usage.run("siteOp", { card: args[0] }, () => this.siteOpServed(...args));
  }

  private async siteOpServed(
    siteId: string,
    button: string,
    caller: { readonly leafId: MemberId; readonly passkey: boolean },
    given: Json,
    recovery?: { id: string; config: string },
  ): Promise<SiteOpAnswer> {
    const pressed = await this.pressButton(siteId, button, caller, given, recovery);
    if ("status" in pressed) return pressed;
    const { action, result } = pressed;
    if (action) return { status: "progress", progress: action.progress() };
    if (result.ok) return { status: "ok", data: result.data };
    if ("askId" in result)
      return {
        status: "ask",
        askId: result.askId,
        url: askUrl(this.deployment()?.host ?? null, result.askId),
      };
    if (result.error.code === "passkey")
      return siteOpError(
        STATUS.passkey,
        "passkey",
        `This needs your passkey again, and only the map asks for it. Run it there: ${this.deployment()?.host ? `https://${this.deployment()!.host}` : "open kitshn"}.`,
      );
    return siteOpError(STATUS[result.error.code], result.error.code, result.error.message);
  }

  /** `again`: the request whose last approval presses it again, without its page (`pressRun`). */
  private async pressButton(
    siteId: string,
    button: string,
    caller: { readonly leafId: MemberId; readonly passkey: boolean },
    given: Json,
    recovery?: { id: string; config: string },
    again?: { readonly request: string; readonly current: () => boolean },
  ): Promise<SiteOpAnswer | { readonly action: SiteAction | null; readonly result: OpOutcome["result"] }> {
    const fail = siteOpError;
    const key = buttonName(button);
    let found = siteEntries(this.siteConfig(siteId)).get(key);
    const rests = found?.config.approval !== undefined;
    const holds = rests ? await this.requestHolds() : () => false;
    if (rests) found = siteEntries(this.siteConfig(siteId)).get(key);
    if (found === undefined) return fail(404, "not-found", `This site has no op button ${button}.`);
    const config = found.config as OpButtonConfig;
    const { approval: request } = config;
    this.recordOperation(config.op, "kitshn");
    if (caller.leafId === EVERYONE_MEMBER_ID) return fail(401, "sign-in", "Sign in to use this button.");
    const forbidden = opButtonOpProblem(config.op);
    if (forbidden !== null) return fail(403, "refused", forbidden);
    if (config.grantedBy === undefined)
      return fail(403, "refused", `The op button ${button} has no grant; run site.configure again.`);
    if (!isJsonObject(given)) return fail(400, "invalid", "The input of an op button is a JSON object.");
    if (recovery && canonicalJson(config) !== recovery.config)
      return fail(409, "changed", "The button changed.");
    const input = opButtonInput(config, given);
    const as: Caller = {
      memberId: caller.leafId,
      passkey: caller.passkey,
      preview: false,
      ask: { intent: null, requestedDuration: "once", labels: null, noAsk: false },
      plugin: null,
      pressed: { site: siteId as CardId, button },
      siteButton: { cardId: config.cardId as CardId, grantedBy: config.grantedBy as MemberId },
    };
    const action = recovery
      ? new SiteAction(
          this.ctx.storage.sql,
          this.siteActions,
          recovery.id,
          caller.leafId,
          siteId,
          button,
          this.deployment()?.host ?? null,
          // Nobody stores a secret value. Its page has it, and sends it again after the approval.
          this.hidesInput(config.op, input, as)
            ? undefined
            : {
                press: { site: siteId, button, ...recovery, input: given },
                leaf: caller.leafId,
                provenBy: provenBy(loadGraph(this.ctx.storage.sql), caller.leafId),
                generation: memberGeneration(this.ctx.storage.sql, caller.leafId),
                at: Date.now(),
              },
        )
      : null;
    const approval = again ? action!.claimAgain(again.request) && again.request : action?.claim();
    if (approval === false && action) return { status: "progress", progress: action.progress() };
    const outcome = await this.op(
      {
        ...(action
          ? {
              siteAction: {
                action,
                approval: approval || null,
                notNeeded: (request: string) => this.endPressApproval(request, false),
              },
            }
          : {}),
        ...(again ? { current: again.current } : {}),
        ...as,
        ...(request !== undefined && {
          buttonApproved: () => entryApproval(this.ctx.storage.sql, holds, Date.now())(request, key),
        }),
      },
      config.op,
      input,
    ).finally(() => action?.release()); // Every later write below leaves `checking`.
    const { result } = outcome;
    if (action) {
      if (result.ok) {
        const data = result.data;
        const job =
          isJsonObject(data) && data["kind"] === "started" && typeof data["jobId"] === "string"
            ? data["jobId"]
            : undefined;
        action.finish("completed", job);
      } else if ("askId" in result) action.asked(result.askId);
      else action.finish(result.error.unconfirmed ? "unknown" : "failed");
      if (approval) this.settlePressed(approval, result);
    }
    return { action, result };
  }
  /** Whether a call brings a value that the page of a request hides, such as the variables of a command. */
  private hidesInput(op: string, input: JsonObject, caller: Caller): boolean {
    const known = isOpName(op) ? kernelOps[op] : this.registryFor(op, input, caller).ops.get(op)?.op;
    const { secret = [] } = (known?.ask ?? {}) as { readonly secret?: readonly string[] };
    const empty = (value: unknown) =>
      value === undefined || value === "" || (isJsonObject(value) && Object.keys(value).length === 0);
    return ["env", "stdin", ...secret].some((key) => !empty(input[key]));
  }

  /** RPC of the Worker: the state of an Ask, only for the leaf that made it (`/_kitshn/ask/<askId>`); else null. */
  siteAskState(askId: string, leafId: MemberId): store.Ask["state"] | null {
    return this.usage.run("siteOp.ask", null, () => this.siteAskStateServed(askId, leafId));
  }

  private siteAskStateServed(askId: string, leafId: MemberId): store.Ask["state"] | null {
    if (leafId === EVERYONE_MEMBER_ID) return null;
    const { sql } = this.ctx.storage;
    const ask = store.getAsk(sql, askId as AskId);
    if (ask === null) {
      // As for one approver, an approval that ran stays one.
      const state = severalState(sql, askId, leafId);
      return state === "consumed" ? "approved" : state;
    }
    return ask.caller !== leafId ? null : askState(sql, loadGraph(sql), ask, Date.now());
  }

  /**
   * RPC of the Worker: whether `token` is the secret of the inbound webhook `name`, read from its store as the Member
   * who configured it, while that Member still uses the store. Pause and any failure count as no. The secret never
   * leaves the kernel.
   */
  inboundSecretMatches(siteId: string, name: string, token: string): Promise<boolean> {
    return this.usage.run("site.inbound", { card: siteId }, () =>
      this.inboundSecretMatchesServed(siteId, name, token),
    );
  }

  private async inboundSecretMatchesServed(siteId: string, name: string, token: string): Promise<boolean> {
    const sql = this.ctx.storage.sql;
    const key = webhookName(name);
    let active = this.siteConfig(siteId);
    const rests = siteEntries(active).get(key)?.config.approval !== undefined;
    // A hook without approvals waits for nothing and reads nothing more.
    const holds = rests ? await this.requestHolds() : () => false;
    // Only approvals wait for something, and the map can change meanwhile.
    if (rests) active = this.siteConfig(siteId);
    const inbound = active?.inbound;
    if (inbound === undefined || !Object.hasOwn(inbound, name) || pauseModeOf(sql) !== "off") return false;
    const config = inbound[name]!;
    const ref = inboundStore(config);
    if (ref === null) return false;
    const now = Date.now();
    const approved =
      config.approval === undefined ? undefined : entryApproval(sql, holds, now)(config.approval, key);
    if (approved === null || approved?.stands === false) return false;
    if (!entryCovers(loadGraph(sql), config.grantedBy, [secretNeed(ref)], now, approved?.needs)) return false;
    let secret: string;
    try {
      secret = await this.readSecret(config.grantedBy as MemberId, ref);
    } catch (readError) {
      if (readError instanceof PluginError) return false;
      throw readError;
    }
    return secretsEqual(token, secret);
  }

  /**
   * RPC of the Worker: a Web Push from an Active Site (`/_kitshn/notify`) to the devices of its configured recipients
   * only. The title names the site, so a site cannot pass for kitshn itself. Returns how many devices took it.
   */
  siteNotify(...args: Parameters<KitshnV3["siteNotifyServed"]>) {
    return this.usage.run("site.notify", { card: args[0] }, () => this.siteNotifyServed(...args));
  }

  private async siteNotifyServed(
    siteId: string,
    message: { readonly title: string; readonly body: string; readonly path: string },
  ): Promise<number> {
    const sql = this.ctx.storage.sql;
    const graph = loadGraph(sql);
    const card = graph.cards.get(siteId as CardId);
    const notify =
      card !== undefined && workloadDriver(card) === "site" ? activeConfigOf(card)?.notify : undefined;
    if (card === undefined || notify?.enabled !== true) return 0;
    const address = cardAddress(card);
    if (typeof address === "string") return 0;
    const leaves = notify.recipients.flatMap((id) => {
      const member = graph.members.get(id as MemberId);
      if (member === undefined) return [];
      return member.kind === "leaf" ? [member.id] : [...(graph.leavesOf.get(member.id) ?? [])];
    });
    const host = address.url.hostname;
    const tag = `site:${siteId}`;
    const taken = await this.deliverPush(
      devicesOf(sql, leaves),
      {
        id: `${tag}:${crypto.randomUUID()}`,
        tag,
        title: `${host}: ${message.title}`,
        body: message.body,
        // The service worker opens only paths of the kitshn host; `url` is the page of the site.
        path: "/",
        url: `${address.url.origin}${message.path}`,
      },
      { urgency: "normal", event: tag },
    );
    return taken.length;
  }

  /**
   * RPC of `SiteDO`: what the cron `name` of a site sends now, read fresh from the map. `paused` while kitshn is paused
   * (the run is skipped, never queued), null when the cron or its hook went.
   */
  resolveCron(siteId: string, name: string, scheduledAt: number): CronFire | "paused" | null {
    return this.usage.run("site.cron", { card: siteId }, () =>
      this.resolveCronServed(siteId, name, scheduledAt),
    );
  }

  private resolveCronServed(siteId: string, name: string, scheduledAt: number): CronFire | "paused" | null {
    const config = this.siteConfig(siteId);
    const crons = config?.crons;
    const hooks = config?.hooks;
    if (crons === undefined || hooks === undefined || !Object.hasOwn(crons, name)) return null;
    const cron = crons[name]!;
    if (!Object.hasOwn(hooks, cron.hook)) return null;
    if (pauseModeOf(this.ctx.storage.sql) !== "off") return "paused";
    const hook = hooks[cron.hook]!;
    const body = hookBody(hook.envelope, {
      actor: { principalId: null, name: null, kind: "cron", sets: [] },
      cardId: siteId,
      hook: cron.hook,
      at: Date.now(),
      payload: cronPayload(name, scheduledAt, cron.payload as Json | undefined),
    });
    return {
      schedule: cron.schedule,
      hook: cron.hook,
      delivery: hook.delivery ?? "sync",
      body: JSON.stringify(body),
      envelope: envelopeOf(hook.envelope),
      maxAttempts: hook.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
    };
  }

  siteRowShapes(id: string) {
    return this.usage.run("site.shapes", { card: id }, () => this.siteRowShapesServed(id));
  }

  private siteRowShapesServed(id: string) {
    return { shapes: this.currentRowShapes(id), observed: Date.now() };
  }
  private currentRowShapes(id: string): Record<string, RowShape> {
    return rowShapes(this.siteConfig(id) ?? {});
  }
  protected async checkEdgeShapes(_id: CardId, _shapes: ShapeChange): Promise<string | null> {
    throw new PluginError("offline", "Site storage is unavailable.");
  }

  private async checkSiteShapes(cardId: CardId, place: CardId, member: MemberId, active: ActiveConfig) {
    if (this.goBacks.closed(cardId)) throw new PluginError("offline", CHANGES_TIME);
    const before = this.currentRowShapes(cardId);
    const after = rowShapes(active);
    if (canonicalJson(before) === canonicalJson(after)) return Infinity;
    const startedAt = Date.now();
    const shapes = {
      siteId: cardId,
      before,
      after,
      startedAt,
      deadline: startedAt + 30_000,
      ...(place === PLACE_EDGE_ID ? {} : { policyRevision: this.bridge()?.policyRevision(place) ?? 0 }),
    };
    const result =
      place === PLACE_EDGE_ID
        ? { problem: await this.checkEdgeShapes(cardId, shapes) }
        : ((await this.deployBridge()?.machineCall(place, cardId, "site.check_shapes", member, shapes)) as
            { problem?: unknown } | undefined);
    if (typeof result?.problem === "string") throw new PluginError("invalid", result.problem);
    if (result?.problem !== null)
      throw new PluginError("offline", "The Site could not verify existing rows.");
    return shapes.deadline;
  }

  /** Subclasses with a `SITE_DO` binding hand the settings of a Site to its `SiteDO`. false: its indexes failed. */
  protected async syncSiteSettings(_cardId: CardId, _settings: SiteSettings): Promise<boolean> {
    return true;
  }

  /** The hand-overs that are on their way. Those of one Site come one after the other. */
  private readonly handing = new Map<CardId, { readonly work: Promise<boolean>; next?: Promise<boolean> }>();
  private settingsAt = 0;
  /**
   * Hands the settings of a Site to its storage, as its card has them at that moment. The row of the change in
   * `capability_sync` waits until the storage took them. false: the storage gave no answer.
   */
  private handOver(cardId: CardId): Promise<boolean> {
    const running = this.handing.get(cardId);
    if (running) {
      // It reads the card only when it starts, so one serves everybody who comes until then.
      const again = () => this.handOver(cardId);
      return (running.next ??= running.work.then(again, again));
    }
    const work = this.sendSettings(cardId).finally(() => this.handing.delete(cardId));
    this.handing.set(cardId, { work });
    return work;
  }

  private async sendSettings(cardId: CardId): Promise<boolean> {
    const { sql } = this.ctx.storage;
    const card = store.getCard(sql, cardId);
    if (card === null) return true;
    const active = activeConfigOf(card) ?? {};
    const change = dataSync(sql, cardId)?.generation;
    const indexes = siteIndexes(active);
    const crons = Object.entries(active.crons ?? {}).map(([name, { schedule }]) => ({ name, schedule }));
    this.settingsAt = Math.max(this.settingsAt + 1, Date.now());
    const sent = this.syncSiteSettings(cardId, {
      at: this.settingsAt,
      indexes: machinePlace(card) === null ? indexes : null,
      crons,
    });
    const took = await timeout(sent, HAND_OVER_MS).catch((error: unknown) => {
      console.error(`v3 settings of site ${cardId} not handed over; kitshn tries again`, error);
      return null;
    });
    const both = [crons.length > 0 && "timed runs", indexes.length > 0 && "searches"]
      .filter(Boolean)
      .join(" and ");
    const missing = took ? null : took === false ? "searches" : both || "timed runs and searches";
    try {
      // Only the words on the card change, so no page and no machine has to connect again.
      if (noteHandOver(sql, cardId, change, missing))
        this.broadcast([{ event: { type: "graph.changed", changeId: null }, to: "all" }]);
    } catch (error) {
      console.error(`v3 hand-over of site ${cardId} not noted`, error);
    }
    if (missing !== null)
      await this.scheduleAlarm(null).catch((error: unknown) => console.error("v3 alarm not planned", error));
    // It can arrive after all. When the Site restarted meanwhile, that replaces whatever came after it.
    const late = async () => {
      if ((await sent) && dataSync(sql, cardId)?.generation !== change) await this.handOver(cardId);
    };
    if (took === null) void late().catch(() => {});
    return took !== null;
  }

  /** Hands over what is due. Beside the alarm, so a Site that gives no answer holds up nothing. */
  private handOverSettings(now: number): void {
    const { sql } = this.ctx.storage;
    const due = captureCapabilitySync(sql, "site").filter((row) => {
      if ((row.retryAt ?? 0) > now || this.handing.has(row.cardId as CardId)) return false;
      const card = store.getCard(sql, row.cardId)!;
      if (workloadDriver(card) === "site" && (row.appliedVersion !== null || needsHandOver(card)))
        return true;
      // Its storage needs none and never had any.
      settleCapabilitySync(sql, [row]);
      return false;
    });
    // The longest waiting first, so that ten which always fail hold up no other.
    due.sort((a, b) => (a.retryAt ?? 0) - (b.retryAt ?? 0));
    for (const { cardId } of due.slice(0, Math.max(0, HAND_OVERS - this.handing.size)))
      this.ctx.waitUntil(this.handOver(cardId as CardId));
  }

  /**
   * `site.configure`: the `active` key of a site card, written as a recorded change (History, Undo), then the
   * reconciler, which adds or drops the split login app.
   */
  protected async configureSite(
    cardId: CardId,
    active: ActiveConfig,
    memberId: MemberId,
    authorize: (commit: () => string) => string,
  ): Promise<string> {
    const sql = this.ctx.storage.sql;
    let deadline = Infinity;
    let predecessor: string | undefined;
    const target = store.getCard(sql, cardId);
    const machine = target && machinePlace(target);
    if (machine) this.deployBridge()?.requireSiteCalls(machine, active);
    if (
      Object.values(active.collections ?? {}).some((c) => c.shape) ||
      Object.keys(this.currentRowShapes(cardId)).length
    ) {
      const before = store.getCard(sql, cardId);
      if (!before?.placeId) throw new PluginError("invalid", "The Site has no placement.");
      const problem = before.placeId === PLACE_EDGE_ID ? null : machineDataProblem(active);
      if (problem) throw new PluginError("invalid", problem);
      predecessor = JSON.stringify(before);
      deadline = await this.checkSiteShapes(cardId, before.placeId as CardId, memberId, active);
    }
    const now = Date.now();
    let needed = false;
    let applied: ReturnType<typeof commit> | null = null;
    const changeId = this.ctx.storage.transactionSync(() =>
      authorize(() => {
        if (Date.now() >= deadline)
          throw new PluginError("refused", "Row validation expired. Retry the change.");
        const card = store.getCard(sql, cardId);
        if (predecessor !== undefined && JSON.stringify(card) !== predecessor)
          throw new PluginError("refused", "The Site changed during validation. Review it again.");
        if (this.goBacks.closed(cardId)) throw new PluginError("offline", CHANGES_TIME);
        if (card === null) throw new PluginError("not-found", `No card ${cardId}.`);
        needed =
          needsHandOver(card, active) || needsHandOver(card) || dataSync(sql, cardId)?.appliedVersion === 0;
        const writer = new Writer(sql);
        // Each hook and button of the config names the Member whose grant it spends, checked at each delivery.
        setCapability(sql, writer, cardId, "data", { config: active as JsonObject, grantedBy: null });
        applied = commit(sql, writer, memberId, `site.configure ${cardId}`, now, null);
        return applied;
      }),
    );
    if (!applied) return changeId;
    this.publish([{ event: { type: "graph.changed", changeId: applied }, to: "all" }]);
    if (!needed) noteHandOver(sql, cardId, dataSync(sql, cardId)?.generation, null);
    const handed = needed ? this.handOver(cardId) : undefined;
    // Planned before the first wait: when this object stops now, the alarm hands over what the change left waiting.
    await this.reconcileSoon();
    await handed;
    return changeId;
  }

  /**
   * RPC of the Worker and of `SiteDO`: where a hook of an Active Site goes now (kernel/hooks.ts). `withTurnstile` also
   * reads its Turnstile secret.
   */
  resolveHook(siteId: string, hook: string, withTurnstile: boolean): Promise<HookResolution> {
    return this.usage.run("site.hook", { card: siteId }, () =>
      this.resolveHookServed(siteId, hook, withTurnstile),
    );
  }

  private async resolveHookServed(
    siteId: string,
    hook: string,
    withTurnstile: boolean,
  ): Promise<HookResolution> {
    const sql = this.ctx.storage.sql;
    const host = this.deployment()?.host ?? null;
    const key = hookName(hook);
    let site = store.getCard(sql, siteId as CardId);
    const requestOf = () => siteEntries(activeConfigOf(site)).get(key)?.config.approval;
    let request = requestOf();
    const holds = request === undefined ? () => false : await this.requestHolds();
    // Only approvals wait for something, and the map can change meanwhile.
    if (request !== undefined) {
      site = store.getCard(sql, siteId as CardId);
      request = requestOf();
    }
    const now = Date.now();
    const resolution = await resolveHook(
      {
        graph: loadGraph(sql),
        pauseMode: pauseModeOf(sql),
        now,
        approved: entryApproval(sql, holds, now),
        reservedHosts: host === null ? [] : [host],
        hookToken: (cardId) => this.storedToken(hookTokenSecret(cardId)),
        managedHost: (cardId, host) => this.managedHost(sql, cardId, host),
        isPlaceOnline: (placeId) => this.machineStatus(placeId).online,
        readSecret: (memberId, ref) => this.readSecret(memberId, ref),
      },
      siteId,
      hook,
      withTurnstile,
    );
    // Between the approval and going live, the hook from before still took calls.
    const own = activeConfigOf(site)?.hooks?.[hook]?.since;
    const since = request === undefined ? own : Math.max(own ?? 0, closedAt(sql, request));
    return {
      ...resolution,
      ...(site !== null && machinePlace(site) !== null && { onMachine: true as const }),
      ...(since !== undefined && { since }),
    };
  }

  // ── Going back in time (#674) ───────────────────────────────────────────────

  private goBacksMade: SiteGoBacks | null = null;
  private get goBacks(): SiteGoBacks {
    return (this.goBacksMade ??= new SiteGoBacks({
      sql: this.ctx.storage.sql,
      transaction: (body) => this.ctx.storage.transactionSync(body),
      now: () => Date.now(),
      send: (cardId, step) => this.siteStep(cardId, step),
      site: (cardId) => {
        const card = store.getCard(this.ctx.storage.sql, cardId);
        const active = this.siteConfig(cardId);
        if (card?.placeId !== PLACE_EDGE_ID || active === null) return null;
        const crons = Object.entries(active.crons ?? {});
        return {
          shapes: rowShapes(active),
          indexes: siteIndexes(active),
          crons: crons.map(([name, cron]) => ({ name, schedule: cron.schedule })),
        };
      },
      ended: (cardId, record) => this.siteTimeEnded(cardId, record),
      // Open tabs read each step, so none of them has to ask again and again.
      changed: () => this.publish([{ event: { type: "graph.changed", changeId: null }, to: "all" }]),
      wake: (at) => this.scheduleAlarm(at),
    }));
  }

  /** Subclasses with a `SITE_DO` binding send the step to the app. */
  protected siteStep(_cardId: CardId, _step: GoBackStep): Promise<GoBackReply> {
    return Promise.reject(new Error("Site storage is unavailable."));
  }

  /** History says who asked when it starts, and what came of it only now. */
  private siteTimeEnded(cardId: CardId, record: GoBackRecord): void {
    const { state, to } = record;
    const summary: ChangeSummary =
      state === "open"
        ? `site.went_back ${cardId} ${new Date(to).toISOString()}`
        : `site.${state === "undone" ? "undid_go_back" : "go_back_failed"} ${cardId}`;
    const sql = this.ctx.storage.sql;
    try {
      commit(sql, new Writer(sql), record.by as MemberId, summary, Date.now(), null, UNDO_ON_PAGE);
    } catch (error) {
      // An app must not stay closed for a line in History.
      console.error(`v3 site ${cardId}: History has no result of the change of the time`, error);
    }
  }

  /** RPC of `SiteDO`, once per start of its object: whether its data may send and run its schedules by itself. */
  siteMayAct(siteId: string, change: number): boolean {
    return this.usage.run("site.wake", { card: siteId }, () => !this.goBacks.closed(siteId, change));
  }

  /**
   * When the next move runs out of time, as the last alarm found it. An object that starts again needs no look: the alarm
   * is planned already, and only an alarm that ran plans a later one.
   */
  private handoverDue: number | null = null;
  private endHandovers(now: number): void {
    const { sql } = this.ctx.storage;
    try {
      this.handoverDue = nextHandover(sql);
      if (this.handoverDue === null || this.handoverDue > now) return;
      endHandover(sql, null, now);
      this.handoverDue = nextHandover(sql);
    } catch (error) {
      console.error("v3 moves of Sites not ended; the next alarm tries it again", error);
      // Past due, so `nextAlarm` waits its retry time.
      this.handoverDue = now;
    }
  }

  /** When the alarm looks again at the live versions without a confirmed address. undefined: not read since then. */
  private releaseLook: number | null | undefined;
  private nextReleaseLook(sql: SqlStorage): number | null {
    // A restart is no look, and must not count as one that failed either.
    if (this.releaseLook === undefined)
      this.releaseLook = nextLook(unconfirmed(sql), Math.max(this.alarmBegan, this.startedAt));
    return this.releaseLook;
  }
  /** Whether the reconciler of this alarm saw one, so an idle kitshn reads them once. */
  private unconfirmedLive = true;
  /** It never throws. The reconciler confirms, so this adds only what comes before that, and tells the open maps. */
  private lookAtReleases(now: number): void {
    // A version that goes live after that plans an alarm of its own.
    this.releaseLook = this.unconfirmedLive ? undefined : null;
    if (!this.unconfirmedLive) return;
    try {
      const rows = unconfirmed(this.ctx.storage.sql);
      if (rows.length === 0) return;
      if (saysWhyNow(rows, now))
        this.broadcast([{ event: { type: "graph.changed", changeId: null }, to: "all" }]);
      this.registry();
      let asked = false;
      let next = 0;
      // Not awaited, so an app that does not answer holds up no other work of the alarm.
      this.ctx.waitUntil(
        this.release!.setUpData(rows, async (ready) => {
          if (ready) {
            // The first one goes on at once. One run of the reconciler serves all that follow within two seconds.
            if (asked) return;
            asked = true;
            await new Promise((resolve) => setTimeout(resolve, Math.max(0, next - Date.now())));
            asked = false;
            next = Date.now() + 2_000;
            return this.reconcileSoon();
          }
          // The failure said when to look again.
          this.releaseLook = undefined;
          await this.scheduleAlarm(null);
        }),
      );
    } catch (error) {
      console.error("v3 live versions not looked at", error);
    }
  }

  /** RPC of `SiteDO`: who owns its data. The one place that ends a move, so no switch can come after this answer. */
  siteOwner(siteId: string): "cloudflare" | "machine" | "wait" {
    const { sql } = this.ctx.storage;
    const card = store.getCard(sql, siteId);
    // The releases of a deleted Card are gone, so nothing can switch it.
    if (card === null ? wasOnMachine(sql, siteId) : machinePlace(card) !== null) return "machine";
    return endHandover(sql, siteId, Date.now()) ? "cloudflare" : "wait";
  }

  /** RPC of the Worker: whether this machine may read the data of the Site that moves there. */
  siteMovesTo(...args: Parameters<KitshnV3["siteMovesToServed"]>) {
    return this.usage.run("site.move", { card: args[1] }, () => this.siteMovesToServed(...args));
  }

  private async siteMovesToServed(clientId: string, cardId: string, revision: string): Promise<boolean> {
    const placeId = this.dropPlace(clientId);
    // A message can wake kitshn, and then nothing else has made the plugins yet.
    this.registry();
    return placeId !== null && this.release!.takes(placeId, { cardId, revision });
  }

  /** Subclasses with a `SITE_DO` binding reach the object of the Site. */
  protected siteObject(_cardId: CardId): MovingSite | null {
    return null;
  }

  /** What the `site` plugin asks and starts. */
  protected siteTime(): SiteTime {
    return {
      unable: (cardId) => {
        return noEarlierTimes(store.getCard(this.ctx.storage.sql, cardId));
      },
      goesOn: (cardId, change, memberId) => this.goBacks.goesOn(cardId, change, memberId),
      closed: (cardId) => this.goBacks.closed(cardId),
      problem: (cardId, change, now) => this.goBacks.problem(cardId, change, now),
      last: (cardId, now) => {
        const graph = loadGraph(this.ctx.storage.sql);
        return lastChange(this.goBacks.read(cardId), now, (id) => publicName(graph, id));
      },
      start: (cardId, change, memberId) => {
        const sql = this.ctx.storage.sql;
        const { seq, changeId } = this.goBacks.start(cardId, change, memberId, (record) => {
          const op = record.kind === "undo" ? "site.undo_go_back" : "site.go_back";
          return {
            seq: record.seq,
            changeId: commit(
              sql,
              new Writer(sql),
              memberId,
              `${op} ${cardId} ${new Date(record.to).toISOString()}`,
              record.startedAt,
              null,
              UNDO_ON_PAGE,
            ),
          };
        });
        this.publish([{ event: { type: "graph.changed", changeId }, to: "all" }]);
        this.ctx.waitUntil(this.goBacks.drive(cardId));
        return seq;
      },
    };
  }

  /** What the `site` plugin asks and writes about blocked visitors (`access/signed-in`). */
  protected siteBlocks(): SiteBlocks {
    const { sql } = this.ctx.storage;
    return {
      list: (cardId) => blockedVisitors(sql, cardId),
      set: async (cardId, visitorId, blocked, memberId) => {
        let changeId = NO_CHANGE;
        if (isBlocked(sql, cardId, visitorId) !== blocked) {
          const now = Date.now();
          const op = blocked ? "site.block_visitor" : "site.unblock_visitor";
          changeId = this.ctx.storage.transactionSync(() => {
            if (blocked) block(sql, cardId, visitorId, now);
            else unblock(sql, cardId, visitorId);
            const summary: ChangeSummary = `${op} ${cardId} ${visitorId}`;
            return commit(sql, new Writer(sql), memberId, summary, now, null, BLOCK_ON_PAGE);
          });
          this.publish([{ event: { type: "graph.changed", changeId }, to: "all" }]);
        }
        // A Site without live updates has no connection, and a plain one has no object to ask.
        const live = hasSiteSockets(activeConfigOf(store.getCard(sql, cardId)));
        const closed =
          !live ||
          (await this.closeSiteVisitor(cardId, visitorId, blocked).then(
            () => true,
            (error: unknown) => {
              console.error(`v3 site ${cardId}: the connections of a blocked visitor may be open`, error);
              return false;
            },
          ));
        return { changeId, closed };
      },
    };
  }

  /** Subclasses with a `SITE_DO` binding override this to end the live connections of a blocked visitor. */
  protected closeSiteVisitor(_cardId: CardId, _visitorId: string, _blocked: boolean): Promise<void> {
    return Promise.resolve();
  }

  /** The DNS zones that kitshn manages: its primary zone and any extra zones (K-1111). */
  private managedZones(): readonly string[] {
    return [this.deployment()?.zone ?? "", ...this.effectiveZones()]
      .map((zone) => zone.toLowerCase())
      .filter((zone) => zone !== "");
  }

  /** The hosts and zones of kitshn itself, which no `http` Action calls. */
  private reservedTargets(): ReservedTargets {
    return { hosts: this.reservedEndpointHosts(), zones: this.managedZones() };
  }

  /** What an `http` Action needs: the keys of its card, read as the Member who runs it, and kitshn's own hosts. */
  private httpActionRuntime(): HttpActionRuntime {
    return {
      readKey: (memberId, cardId, ref, preview) => this.readKey(memberId, cardId, ref, preview),
      reserved: () => this.reservedTargets(),
      holds: () => this.requestHolds(),
    };
  }

  /** During a host move, the one from before. */
  private oldHost(): string | null {
    if (this.formerHost === undefined)
      this.formerHost = this.createConnect()?.hosts[1]?.toLowerCase() ?? null;
    return this.formerHost;
  }
  private formerHost?: string | null;

  /** The hosts that no endpoint calls: the admin host of kitshn, and the old one during a host move (K-1209). */
  private reservedEndpointHosts(): readonly string[] {
    const host = this.deployment()?.host ?? null;
    return [...(host === null ? [] : [host]), ...(this.createConnect()?.hosts ?? [])];
  }

  /**
   * `proxy.configure`: the `proxy` capability of the card with the caller as `grantedBy`, and its `uses` link to the
   * vault (none: the card reads its own secret), written as a recorded change (History, Undo).
   */
  private async configureProxy(
    cardId: CardId,
    proxy: ProxyConfig,
    memberId: MemberId,
    vaultId: CardId | null,
  ): Promise<string> {
    const sql = this.ctx.storage.sql;
    const changeId = this.ctx.storage.transactionSync(() => {
      const card = store.getCard(sql, cardId);
      if (card === null) throw new PluginError("not-found", `No card ${cardId}.`);
      const problem = proxySetupProblem(card);
      if (problem) throw new PluginError("invalid", problem);
      const writer = new Writer(sql);
      const others = card.links.filter((link) => link.relation !== "uses");
      writer.cardRow(cardId, {
        ...card,
        links: vaultId === null ? others : [...others, { relation: "uses", toCardId: vaultId, config: {} }],
      });
      setCapability(sql, writer, cardId, "proxy", { config: proxy as JsonObject, grantedBy: memberId });
      if (!writer.patch.length) return NO_CHANGE;
      return commit(sql, writer, memberId, `proxy.configure ${cardId}`, Date.now(), null);
    });
    if (changeId !== NO_CHANGE) this.publish([{ event: { type: "graph.changed", changeId }, to: "all" }]);
    return changeId;
  }

  /**
   * A History change with an empty patch, for an op that writes no row but must leave a record, such as
   * `github.delete_run_logs` (K-1836). Nothing to undo.
   */
  protected recordChange(memberId: MemberId, summary: ChangeSummary): string {
    const sql = this.ctx.storage.sql;
    const changeId = this.ctx.storage.transactionSync(() =>
      commit(sql, new Writer(sql), memberId, summary, Date.now(), null),
    );
    this.publish([{ event: { type: "graph.changed", changeId }, to: "all" }]);
    return changeId;
  }

  /** What `DEPLOY_REPOSITORIES` names. */
  protected workerEntries(): readonly WorkerEntry[] {
    return [];
  }
  private repoDefaults(): RepoDefaults {
    return { previewTrust: this.authorTrust()?.defaultTrust ?? "same-repo", entries: this.workerEntries() };
  }

  /**
   * `github.link_repo`: the `repo` capability of a card (null removes it), as a recorded change. Its settings belong to
   * the repository, so each other card of the repository gets them in the same change. Whoever may call this holds
   * `control` of the top Room for it, and so of each card.
   */
  protected async linkRepo(cardId: CardId, repo: RepoData | null, memberId: MemberId): Promise<string> {
    const sql = this.ctx.storage.sql;
    const changeId = this.ctx.storage.transactionSync(() => {
      const card = store.getCard(sql, cardId);
      if (card === null) throw new PluginError("not-found", `No card ${cardId}.`);
      const writer = new Writer(sql);
      if (repo === null) {
        if (card.capabilities.repo === undefined)
          throw new PluginError("invalid", `Card ${cardId} has no repo.`);
        removeCapability(sql, writer, cardId, "repo");
      } else {
        const others = linkedRepos(loadGraph(sql).cards.values()).filter(
          (each) => each.repoId === repo.repoId && each.cardId !== cardId,
        );
        for (const id of [cardId, ...others.map((each) => each.cardId)])
          setCapability(sql, writer, id, "repo", { config: repo as JsonObject, grantedBy: null });
      }
      if (!writer.patch.length) return NO_CHANGE;
      return commit(
        sql,
        writer,
        memberId,
        `github.link_repo ${cardId} ${repo?.repo ?? "none"}`,
        Date.now(),
        null,
      );
    });
    if (changeId !== NO_CHANGE) this.publish([{ event: { type: "graph.changed", changeId }, to: "all" }]);
    return changeId;
  }

  /**
   * `actions.configure`: the `actions` key of the card body (removed for null), written as a recorded change (History,
   * Undo), with the schedules of the card in the same transaction.
   */
  private async configureActions(
    cardId: CardId,
    actions: Actions | null,
    memberId: MemberId,
  ): Promise<string> {
    const sql = this.ctx.storage.sql;
    const changeId = this.ctx.storage.transactionSync(() => {
      const card = store.getCard(sql, cardId);
      if (card === null) throw new PluginError("not-found", `No card ${cardId}.`);
      const writer = new Writer(sql);
      // The capability config holds at most CAPABILITY_CONFIG_MAX_CHARS of JSON, so free-text Actions stay bounded.
      if (actions === null) {
        if (card.capabilities.actions !== undefined) writer.capability(cardId, "actions", null);
      } else
        setCapability(sql, writer, cardId, "actions", { config: actions as JsonObject, grantedBy: null });
      const now = Date.now();
      const id = !writer.patch.length
        ? NO_CHANGE
        : commit(sql, writer, memberId, `actions.configure ${cardId}`, now, null);
      syncSchedules(sql, loadGraph(sql), now);
      return id;
    });
    if (changeId !== NO_CHANGE) this.publish([{ event: { type: "graph.changed", changeId }, to: "all" }]);
    return changeId;
  }

  /**
   * The alarm step of scheduled Actions (kernel/schedules.ts) at `now`. The alarm calls it; tests call it with a chosen
   * time.
   */
  async runActionSchedules(now: number): Promise<void> {
    await runDueSchedules(this.scheduleDeps(), now);
  }

  /** What the scheduler and the triggers of Actions need; the daily backup runs from its row (K-1817). */
  private scheduleDeps(): ScheduleDeps {
    const sql = this.ctx.storage.sql;
    return {
      sql,
      isPaused: () => pauseModeOf(sql) !== "off",
      runtime: this.execRuntime(),
      onOperation: (name) => this.recordOperation(name, "kitshn"),
      http: this.httpActionRuntime(),
      publish: (events) => this.publish(events),
      holds: () => this.requestHolds(),
      dailyBackups: this.backups() === null ? null : (now) => this.dailyBackups(now),
      onHealth: (card, actionName, action, step, authError) =>
        this.announceActionHealth(card, actionName, action, step, authError, null, null),
    };
  }

  /** The `login` Actions of a machine whose daemon started (a new boot id). */
  private machineBooted(placeId: CardId): void {
    this.ctx.waitUntil(
      runTriggers(this.scheduleDeps(), placeId, "login", Date.now()).catch((error: unknown) => {
        console.error(`v3 login Actions of ${placeId} failed`, error);
      }),
    );
  }

  /**
   * The token of the webhook of one Action: an HMAC of the card, the Action, the Member who defined it and its
   * `webhookNonce`, under the ask binding key. kitshn stores no token; a new `grantedBy` or a new nonce
   * (`actions.webhook_token` with `rotate`) ends the old one.
   */
  async webhookToken(
    cardId: CardId,
    actionName: string,
    grantedBy: MemberId,
    nonce: string,
  ): Promise<string> {
    const key = await crypto.subtle.importKey(
      "raw",
      await this.askKey(),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const mac = await crypto.subtle.sign(
      "HMAC",
      key,
      new TextEncoder().encode(`kitshn action webhook\n${cardId}\n${actionName}\n${grantedBy}\n${nonce}`),
    );
    return `kwh_${base64url(new Uint8Array(mac))}`;
  }

  /**
   * RPC of the Worker (`POST /join/hooks/actions/<card>/<action>`): checks the token of an Action with trigger webhook
   * and starts it as a Job of its `grantedBy`. Every refusal reads the same, so the route tells nothing about cards.
   */
  actionWebhook(cardId: string, actionName: string, token: string): Promise<WebhookAnswer> {
    return this.usage.run("action.webhook", { card: cardId }, () =>
      this.actionWebhookServed(cardId, actionName, token),
    );
  }

  private async actionWebhookServed(
    cardId: string,
    actionName: string,
    token: string,
  ): Promise<WebhookAnswer> {
    const refused: WebhookAnswer = {
      status: 404,
      body: { ok: false, error: { code: "not-found", message: "No such webhook." } },
    };
    const card = loadGraph(this.ctx.storage.sql).cards.get(cardId as CardId);
    const action = card === undefined ? undefined : actionsOf(card)[actionName];
    if (action?.trigger !== "webhook" || action.grantedBy === undefined || action.webhookNonce === undefined)
      return refused;
    const expected = await this.webhookToken(
      cardId as CardId,
      actionName,
      action.grantedBy as MemberId,
      action.webhookNonce,
    );
    const left = new TextEncoder().encode(expected);
    const right = new TextEncoder().encode(token);
    if (left.byteLength !== right.byteLength || !crypto.subtle.timingSafeEqual(left, right)) return refused;
    const run = await runWebhook(this.scheduleDeps(), cardId as CardId, actionName, Date.now());
    if (run === null) return refused;
    return run.outcome === "started"
      ? { status: 202, body: { ok: true, data: { jobId: run.jobId ?? null } } }
      : {
          status: 409,
          body: {
            ok: false,
            error: {
              code: run.outcome,
              message:
                run.outcome === "unconfirmed"
                  ? "The machine did not confirm the Action. Check its Job before retrying."
                  : `The Action did not start: ${run.outcome}.`,
            },
          },
        };
  }

  /**
   * Brings the schedule rows to the card bodies after a graph change, and moves the alarm when one changed. It never
   * throws, because every publish calls it.
   */
  private syncActionSchedules(graph: Graph): void {
    try {
      const sql = this.ctx.storage.sql;
      const scheduled = captureCapabilitySync(sql, "schedules");
      const changed = syncSchedules(sql, graph, Date.now());
      settleCapabilitySync(sql, scheduled);
      if (!changed) return;
    } catch (syncError) {
      console.error("v3 Action schedules not synced", syncError);
      return;
    }
    this.planInBackground(null);
  }

  /** What `resolveProxy` and `proxyTarget` read of the kernel for one call. */
  private proxyDeps(sql: SqlStorage, graph: Graph, now: number): ProxyResolveDeps {
    return {
      graph,
      pauseMode: pauseModeOf(sql),
      now,
      reservedHosts: this.reservedEndpointHosts(),
      reservedZones: this.managedZones(),
      readSecret: (grantor, ref) => this.readSecret(grantor, ref),
    };
  }

  /**
   * RPC of the Worker: where a call of the endpoint `cardId` goes now and the headers that it adds (kernel/proxy.ts),
   * for a signed-in person, token leaf or machine. A machine's own service token may also call as an attested subject
   * (`ATTEST_HEADER`, K-701) or for one of its Compose cards (`CARD_CALL_HEADER`); then it acts only as that subject or
   * card, never as its own place leaf. The store key leaves the kernel only toward the upstream.
   */
  endpointProxy(verified: typeof ForwardedCaller.Type, call: ProxyCall): Promise<ProxyTarget> {
    return this.usage.run("proxy", { card: call.cardId }, () => this.endpointProxyServed(verified, call));
  }

  private async endpointProxyServed(
    verified: typeof ForwardedCaller.Type,
    call: ProxyCall,
  ): Promise<ProxyTarget> {
    const sql = this.ctx.storage.sql;
    const admission = this.admit(sql, verified);
    if (!admission.ok)
      return { ok: false, status: admission.status, code: "refused", message: admission.message };
    const identity = admission.caller;
    // A pull request run never spends a key of the map.
    if (identity.preview)
      return { ok: false, status: 403, code: "refused", message: "A pull request run calls no endpoint." };
    const graph = loadGraph(sql);
    const now = Date.now();
    const deps = this.proxyDeps(sql, graph, now);
    const { cardId, method, route } = call;
    if (call.attest !== null || call.cardCall !== null) {
      if (call.attest !== null && call.cardCall !== null)
        return {
          ok: false,
          status: 400,
          code: "invalid",
          message: `Send ${ATTEST_HEADER} or ${CARD_CALL_HEADER}, not both.`,
        };
      const own = findLeaf(graph, identity.verifier, identity.externalId);
      const client =
        identity.verifier === "token" && own === null ? placeOfClient(graph, identity.externalId) : null;
      const placeLeaf =
        client === null || client.key === null ? null : findLeaf(graph, "place", client.placeId);
      if (client === null || client.key === null || placeLeaf === null)
        return {
          ok: false,
          status: 403,
          code: "refused",
          message: `Only a machine's own service token, of a machine with a key, sends ${ATTEST_HEADER} or ${CARD_CALL_HEADER}.`,
        };
      if (deps.pauseMode !== "off")
        return { ok: false, status: 503, code: "paused", message: "kitshn is paused, so no proxy answers." };
      const keyOf = (placeId: string) => placeKey(graph, placeId as CardId)?.publicKey ?? null;
      if (call.attest !== null) {
        const check = await verifyAttestation(call.attest, keyOf, now);
        if (!check.ok)
          return {
            ok: false,
            status: 403,
            code: "refused",
            message: `The attestation is not valid: ${check.reason}.`,
          };
        const { payload } = check;
        if (payload.placeId !== client.placeId)
          return {
            ok: false,
            status: 403,
            code: "refused",
            message: "The attestation names another machine than its service token.",
          };
        const subject = await this.attestedSubject(graph, payload);
        const card = graph.cards.get(cardId as CardId);
        if (subject === null || card === undefined) return notAllowed(cardId);
        const refused = proxyCallRefusal(subject.graph, subject.memberId, cardId, now);
        return refused ?? proxyTarget(deps, card, method, route, null);
      }
      const check = await verifyCardCall(call.cardCall!, keyOf, now);
      if (!check.ok)
        return {
          ok: false,
          status: 403,
          code: "refused",
          message: `The card call is not valid: ${check.reason}.`,
        };
      const refusal = cardCallRefusal(graph, check.payload, client.placeId, placeLeaf, cardId, now);
      if (refusal !== null) return refusal;
      return proxyTarget(deps, graph.cards.get(cardId as CardId)!, method, route, null);
    }
    const memberId =
      findLeaf(graph, identity.verifier, identity.externalId) ??
      (identity.verifier === "token" ? machineMember(graph, identity.externalId) : null);
    if (memberId === null || memberId === EVERYONE_MEMBER_ID)
      return { ok: false, status: 403, code: "refused", message: noMemberMessage(identity) };
    return resolveProxy(deps, memberId, cardId, method, route);
  }

  /**
   * The caller of an attested subject on a read path, which makes no Member: its leaf when it has one, else a virtual
   * leaf in the Member set of its `group` (`<placeId>/<plugin>:<group>`), so a new subject already gets the Wires of
   * its group. null: no leaf and no group set yet.
   */
  private async attestedSubject(
    graph: Graph,
    payload: AttestPayload,
  ): Promise<{ readonly graph: Graph; readonly memberId: MemberId } | null> {
    const leaf = await this.attestedLeaf(payload, false);
    if (leaf === "paused") return null;
    if (leaf !== null) return { graph, memberId: leaf };
    const externalId = attestedExternalId(payload.placeId, payload.plugin, payload.subject);
    if (payload.group === undefined || isRemovedAgent(this.ctx.storage.sql, externalId)) return null;
    const groupId = await attestedGroupId(payload.placeId, payload.plugin, payload.group);
    return withVirtualLeaf(graph, groupId, externalId);
  }

  /**
   * RPC of the Worker (`/join/proxy/<proxyCardId>/*`), after it checked the MAC of the token: whether its
   * `proxy_token` Member still calls the proxy now, and where. Every refusal reads the same (K-418), so a token tells
   * nothing about cards, Members or Wires.
   */
  proxyTokenCall(...args: Parameters<KitshnV3["proxyTokenCallServed"]>) {
    return this.usage.run("proxy", { card: args[1].cardId }, () => this.proxyTokenCallServed(...args));
  }

  private async proxyTokenCallServed(
    claim: ProxyTokenClaim,
    call: Omit<ProxyCall, "attest" | "cardCall">,
  ): Promise<ProxyTarget> {
    const denied: ProxyTarget = { ok: false, status: 403, code: "refused", message: "Refused." };
    const sql = this.ctx.storage.sql;
    if (pauseModeOf(sql) !== "off" || call.cardId !== claim.proxyCardId) return denied;
    const graph = loadGraph(sql);
    const now = Date.now();
    const memberId = claim.memberId as MemberId;
    const member = graph.members.get(memberId);
    if (
      member?.kind !== "leaf" ||
      member.verifier !== "proxy_token" ||
      member.externalId !== `${claim.proxyCardId}:${claim.nonce}`
    )
      return denied;
    // A direct, expiring `use` (`proxy.call`) Wire of the token on the proxy, with no Ask or passkey.
    if (!evaluateProxyTokenRule(graph, memberId, claim.proxyCardId as CardId, now)) return denied;
    const body = Option.getOrNull(decodeProxyTokenBody(store.getMember(sql, memberId)?.body));
    if (body === null || body.proxyCardId !== claim.proxyCardId) return denied;
    // The token spends its issuer's call of the proxy, so it stops when the issuer may no longer call it.
    if (graph.members.get(body.issuedBy as MemberId)?.kind !== "leaf") return denied;
    if (proxyCallRefusal(graph, body.issuedBy as MemberId, claim.proxyCardId, now) !== null) return denied;
    const card = graph.cards.get(claim.proxyCardId as CardId);
    if (card === undefined) return denied;
    const target = await proxyTarget(
      this.proxyDeps(sql, graph, now),
      card,
      call.method,
      call.route,
      body.rules ?? null,
    );
    return target.ok ? target : denied;
  }

  /**
   * `proxy.issue_token`: a `proxy_token` leaf and its `use` (`proxy.call`) Wire on the proxy, ending at `endsAt`, in one
   * recorded change, and the token, which only the issuer's answer holds. The issuer must hold that call itself with no
   * Ask or passkey until `endsAt`, as for any Wire that one passes on.
   */
  private async issueProxyToken(issue: IssueProxyToken): Promise<IssuedProxyToken> {
    const masterKey = this.masterKey();
    if (masterKey === null)
      throw new PluginError("refused", "This kitshn has no KITSHN_STORES_KEY, so it issues no proxy token.");
    const sql = this.ctx.storage.sql;
    const memberId = crypto.randomUUID() as MemberId;
    const wireId = crypto.randomUUID();
    const nonce = newProxyTokenNonce();
    const { cardId, issuer, endsAt, now } = issue;
    const changeId = this.ctx.storage.transactionSync(() => {
      if (pauseModeOf(sql) !== "off")
        throw new PluginError("refused", "kitshn is paused, so it issues no proxy token.");
      const graph = loadGraph(sql);
      const card = graph.cards.get(cardId);
      if (card === undefined) throw new PluginError("not-found", `No card ${cardId}.`);
      if (proxyConfigOf(card) === null)
        throw new PluginError("invalid", `The proxy ${cardId} has no config: run proxy.configure first.`);
      checkIssuer(graph, issue);
      const writer = new Writer(sql);
      writer.member(memberId, {
        member: {
          id: memberId,
          kind: "leaf",
          verifier: "proxy_token",
          externalId: `${cardId}:${nonce}`,
          body: {
            name: issue.name,
            proxyCardId: cardId,
            issuedBy: issuer,
            ...(issue.rules === null ? {} : { rules: issue.rules as unknown as JsonObject[] }),
          },
        },
        memberIds: [],
      });
      writer.wire(wireId, {
        id: wireId,
        targetKind: "card",
        targetId: cardId,
        who: memberId,
        level: "use",
        ops: [PROXY_CALL_OP],
        needsPasskey: false,
        asks: null,
        endsAt,
      });
      return commit(sql, writer, issuer, `proxy.issue_token ${cardId} ${issue.name}`, now, null);
    });
    this.publish([{ event: { type: "graph.changed", changeId }, to: "all" }]);
    return { memberId, wireId, changeId, token: await signProxyGrant(masterKey, cardId, memberId, nonce) };
  }

  /** `proxy.revoke_token`: deletes one token leaf of the proxy and its Wires in one recorded change. */
  private async revokeProxyToken(cardId: CardId, memberId: MemberId, caller: MemberId): Promise<string> {
    const sql = this.ctx.storage.sql;
    const changeId = this.ctx.storage.transactionSync(() => {
      const graph = loadGraph(sql);
      const member = graph.members.get(memberId);
      if (
        member?.kind !== "leaf" ||
        member.verifier !== "proxy_token" ||
        !member.externalId.startsWith(`${cardId}:`)
      )
        throw new PluginError("not-found", `No token ${memberId} of the proxy ${cardId}.`);
      const writer = new Writer(sql);
      writer.member(memberId, null);
      return commit(sql, writer, caller, `proxy.revoke_token ${cardId} ${member.name}`, Date.now(), null);
    });
    this.publish([{ event: { type: "graph.changed", changeId }, to: "all" }]);
    return changeId;
  }

  /** Whether kitshn exposes `host` for the card, in its zone or one of its extra zones (K-1111). */
  private managedHost(sql: SqlStorage, cardId: CardId, host: string): boolean {
    if (!this.managedZones().some((zone) => host === zone || host.endsWith(`.${zone}`))) return false;
    return claimedHostnames(sql, loadGraph(sql)).get(host) === cardId;
  }

  /** One secret through `secrets.read` as the Member that granted a hook or a proxy; the caller checked the rule. */
  private readSecret(memberId: MemberId, ref: SecretRef): Promise<string> {
    return this.readKey(memberId, ref.storeId as CardId, { kind: "secret", key: ref.key });
  }

  /** One key of a card through `secrets.read` or `values.read` as `memberId`; the caller checked the rule. */
  private async readKey(memberId: MemberId, cardId: CardId, ref: KeyRef, preview = false): Promise<string> {
    const registry = this.registry();
    const op = ref.kind === "secret" ? "secrets.read" : "values.read";
    if (!registry.ops.has(op))
      throw new PluginError(
        "refused",
        "The secrets plugin is off (KITSHN_STORES_KEY), so nothing reads a secret.",
      );
    const call = registry.prepare(op, { cardId, key: ref.key });
    const output = (await registry.run(call, {
      caller: { memberId, preview },
      now: Date.now(),
      body: null,
    })) as { readonly value: string };
    return output.value;
  }

  /** Subclasses with a `SITE_DO` binding override this to send the waiting hook calls of a site to a machine now. */
  protected flushSiteHooks(_siteId: CardId, _placeId: CardId): Promise<void> {
    return Promise.resolve();
  }

  /**
   * A machine is back: each site with a `queue` hook to one of its cards sends its waiting calls now instead of at their
   * next retry. No other site wakes. `connected`: on a new connection.
   */
  private machineCameOnline(placeId: CardId, connected: boolean, missed: readonly JobId[] = []): void {
    if (hastenCommands(this.ctx.storage.sql, Date.now())) this.restartRuns();
    // The `wake` Actions of the machine's cards run each time it connects again.
    if (connected)
      this.ctx.waitUntil(
        runTriggers(this.scheduleDeps(), placeId, "wake", Date.now())
          .catch((error: unknown) => {
            console.error(`v3 wake Actions of ${placeId} failed`, error);
          })
          .then(() => this.missedStarts(missed)),
      );
    // It asks for runs by itself when it connects.
    else this.wakeForRuns(Date.now());
    let sites: CardId[];
    try {
      sites = queueSitesOnPlace(loadGraph(this.ctx.storage.sql), placeId);
    } catch (error) {
      // A hook flush never breaks the handshake of a daemon.
      console.error(`v3 hook flush for ${placeId} not planned`, error);
      return;
    }
    if (sites.length === 0) return;
    this.ctx.waitUntil(
      Promise.all(
        sites.map((siteId) =>
          this.flushSiteHooks(siteId, placeId).catch((error: unknown) => {
            console.error(`v3 site ${siteId} hook flush for ${placeId} failed`, error);
          }),
        ),
      ),
    );
  }

  /** The connected apps (oauth/). */
  private readonly apps = new AppConnections({
    storage: this.ctx.storage,
    issuer: () => `https://${this.deployment()?.host ?? ""}`,
    masterKey: () => this.masterKey(),
    changed: (changeId) => this.appsChanged(changeId),
  });
  /** Connected apps are off and nothing of them is left, so no alarm asks for them. Only the switch changes that. */
  private appsRest = false;
  private nextForApps(sql: SqlStorage): readonly (number | null)[] {
    if (this.appsRest) return [];
    const times = [nextConnectionEnd(sql), this.appAddresses.due()];
    this.appsRest = !appsOn(sql) && times.every((time) => time === null);
    return times;
  }
  private readonly appAddresses = new AppAddresses({
    sql: this.ctx.storage.sql,
    config: () => this.cloudflare(),
    address: () => this.apps.address(),
    problem: () =>
      this.masterKey() === null
        ? "This kitshn has no KITSHN_STORES_KEY, so it cannot seal a token for an app. Run the installer again."
        : this.deployment()?.host
          ? null
          : "This kitshn does not know its own address.",
    inventory: (budget) => this.accessInventory(budget),
  });
  private appsChanged(changeId: ChangeId | null): void {
    this.publish([{ event: { type: "graph.changed", changeId }, to: "all" }]);
    this.ctx.waitUntil(this.scheduleAlarm(null));
  }

  /** RPC of the Worker: whether the addresses for apps answer. */
  appsState(): Promise<AppsState> {
    return this.usage.run("oauth.state", null, async () => this.appsNow());
  }
  private appsNow(): AppsState {
    const { sql } = this.ctx.storage;
    if (!appsOn(sql) || this.masterKey() === null || awaitsResume(sql) !== null) return "off";
    return pauseModeOf(sql) === "lockdown" ? "lockdown" : "on";
  }

  /** RPC of the Worker: notes what an app asks a signed-in person for. The page of that ID shows it. */
  appAuthorize(...args: Parameters<KitshnV3["appAuthorizeServed"]>) {
    return this.usage.run("oauth.authorize", null, () => this.appAuthorizeServed(...args));
  }
  protected async appAuthorizeServed(
    forwarded: typeof ForwardedCaller.Type,
    address: string,
  ): Promise<{ ok: true; id: string } | { ok: false; status: number; message: string }> {
    const { sql } = this.ctx.storage;
    const refuse = (status: number, message: string) => ({ ok: false, status, message }) as const;
    const state = this.appsNow();
    if (state === "off") return refuse(404, "No app can connect to this kitshn now.");
    if (state === "lockdown") return refuse(503, "kitshn is in lockdown, so no app connects now.");
    const admitted = this.admit(sql, forwarded);
    if (!admitted.ok) return refuse(admitted.status, admitted.message);
    const issuer = `https://${this.deployment()?.host ?? ""}`;
    const read = await readAuthorization(address, issuer, await registrationKey(this.masterKey()!));
    if (!read.ok) return refuse(400, read.message);
    const person = findLeaf(loadGraph(sql), "person", admitted.caller.externalId);
    if (admitted.caller.verifier !== "person" || person === null)
      return refuse(403, "You are no Member of this kitshn, so you can connect nothing to it.");
    return { ok: true, id: this.apps.start(read.request, person, Date.now()) };
  }

  /** The state of the switch in the Worker can be a minute old, so each of these asks again. */
  private async forApps<T>(name: string, closed: T, run: () => Promise<T>): Promise<T> {
    return this.usage.run(`oauth.${name}`, null, async () =>
      this.appsNow() === "on" ? await run() : closed,
    );
  }

  appExchange(...[claim, code, sent]: Parameters<AppsKernel["appExchange"]>): Promise<TokenAnswer> {
    return this.forApps("token", APPS_CLOSED, () => this.apps.exchange(claim, code, sent, Date.now()));
  }
  appRenew(...[claim, token, clientId]: Parameters<AppsKernel["appRenew"]>): Promise<TokenAnswer> {
    return this.forApps("token", APPS_CLOSED, () => this.apps.renew(claim, token, clientId, Date.now()));
  }
  appRevoke(...[claim, clientId]: Parameters<AppsKernel["appRevoke"]>): Promise<void> {
    return this.forApps("revoke", undefined, async () => this.apps.revoke(claim, clientId, Date.now()));
  }

  /** RPC of the Worker: one MCP message of a connected app. The same `runOp` as `/mcp`, for the Member of its token. */
  appCall(...[claim, message]: Parameters<AppsKernel["appCall"]>): Promise<AppReply> {
    // A lockdown can be younger than what the Worker believes. It says nothing about the token.
    const closed = this.appsNow() === "lockdown" ? "closed" : null;
    return this.forApps<AppReply>("mcp", closed, async () => {
      const app = this.apps.caller(claim, Date.now());
      if (app === null) return null;
      const { memberId, current } = app;
      const host = this.deployment()?.host ?? null;
      const tools = mcpTools(this.registry()).filter(({ name }) => APP_OPS.includes(name));
      return {
        message: await handleMcp(message, tools, {
          instructions: APP_INSTRUCTIONS,
          negotiate,
          call: (name, input, { requestId, ...hint }) =>
            this.op(
              {
                memberId,
                current,
                passkey: false,
                preview: false,
                plugin: null,
                ask: { ...hint, labels: null, noAsk: false },
              },
              name,
              input,
              null,
              requestId,
            ),
          askUrl: (askId) => askUrl(host, askId),
        }),
      };
    });
  }

  /** RPC of the Worker: the last "Sign out everywhere" in ms (K-110), so a content login skips older tokens. */
  signedOutAt(): number {
    return this.usage.run("content.auth", null, () => this.signedOutAtServed());
  }

  private signedOutAtServed(): number {
    return signedOutAt(this.ctx.storage.sql);
  }

  /** RPC of the Worker (K-1814): whether the machine of `clientId` may reach the restic repository `repository` now. */
  authorizeBackup(clientId: string, repository: string): BackupAccess {
    return this.usage.run("backup.authorize", null, () => this.authorizeBackupServed(clientId, repository));
  }

  private authorizeBackupServed(clientId: string, repository: string): BackupAccess {
    const sql = this.ctx.storage.sql;
    return backupAccess(sql, loadGraph(sql), this.backupKey() !== null, clientId, repository, Date.now());
  }

  /** The place of the machine of `clientId`, when it has a key: only that machine reaches its own drops. */
  private dropPlace(clientId: string): CardId | null {
    const place = placeOfClient(loadGraph(this.ctx.storage.sql), clientId);
    return place === null || place.key === null ? null : place.placeId;
  }

  /** Deletes the drops of `stale` from R2, then their rows. A failed R2 delete keeps the rows, so the alarm retries. */
  private async deleteDrops(stale: readonly { readonly id: string; readonly key: string }[]): Promise<void> {
    if (stale.length === 0) return;
    const bucket = this.dropBucket();
    if (bucket === null) return;
    await bucket.delete(stale.map((drop) => drop.key));
    const sql = this.ctx.storage.sql;
    for (const drop of stale) deleteDrop(sql, drop.id);
  }

  /** RPC of the Worker (`GET /connect/copies`): the copies of kitshn, when the machine of `clientId` keeps them. */
  machineCopies(clientId: string): Promise<CopiesForMachine | null> {
    return this.usage.run("copies.machine", null, () => this.copies.forMachine(clientId));
  }

  /** RPC of the Worker (`GET /connect/copies/<name>`): whether this login still gets the copies of kitshn. */
  servesCopies(clientId: string): boolean {
    return this.usage.run("copies.machine", null, () => this.copies.servesMachine(clientId));
  }

  /** RPC of the Worker (`GET /connect/drops`): the drops that wait for the machine of `clientId`, or null for none. */
  machineDrops(clientId: string): Promise<PendingDrop[] | null> {
    return this.usage.run("drops", null, () => this.machineDropsServed(clientId));
  }

  private async machineDropsServed(clientId: string): Promise<PendingDrop[] | null> {
    const placeId = this.dropPlace(clientId);
    if (placeId === null) return null;
    const now = Date.now();
    await this.deleteDrops(staleDrops(this.ctx.storage.sql, now, placeId));
    return readyDrops(this.ctx.storage.sql, placeId, now);
  }

  /** RPC of the Worker (`GET /connect/drops/<id>`): the R2 key of one drop of the machine of `clientId`, or null. */
  machineDrop(...args: Parameters<KitshnV3["machineDropServed"]>) {
    return this.usage.run("drops", null, () => this.machineDropServed(...args));
  }

  private machineDropServed(
    clientId: string,
    dropId: string,
  ): (PendingDrop & { readonly key: string }) | null {
    const placeId = this.dropPlace(clientId);
    if (placeId === null) return null;
    const drop = readyDrop(this.ctx.storage.sql, placeId, dropId, Date.now());
    return drop === null ? null : { ...drop, key: dropKey(placeId, dropId) };
  }

  /**
   * RPC of the Worker (`DELETE /connect/drops/<id>`): the daemon has the file in its inbox, so the drop goes from R2
   * and SQLite. A drop of another machine, or one already gone, changes nothing. False: no machine has `clientId`.
   */
  ackDrop(clientId: string, dropId: string): Promise<boolean> {
    return this.usage.run("drops", null, () => this.ackDropServed(clientId, dropId));
  }

  private async ackDropServed(clientId: string, dropId: string): Promise<boolean> {
    const placeId = this.dropPlace(clientId);
    if (placeId === null) return false;
    if (hasDrop(this.ctx.storage.sql, placeId, dropId))
      await this.deleteDrops([{ id: dropId, key: dropKey(placeId, dropId) }]);
    return true;
  }

  /**
   * RPC of the Worker (`delivery-file.ts`): the upload that the machine of `clientId` may download for the attempt that
   * it holds now. The Worker asks before it reads the file and again right before it sends the first byte.
   */
  deliveryFile(clientId: string, lease: FileLease): FileAnswer {
    return this.usage.run("deliveries.file", null, () => {
      const sql = this.ctx.storage.sql;
      if (pauseModeOf(sql) !== "off") return { kind: "later", reason: PAUSED_MESSAGE };
      const placeId = this.dropPlace(clientId);
      const file =
        placeId === null ? null : this.events().file(unattendedGraph(sql), placeId, lease, Date.now());
      if (file === null) return { kind: "fenced" };
      if ("problem" in file) return { kind: "refused", reason: file.problem };
      // The page can be on its way to a time before or after the upload: only an open page knows what it has.
      return this.goBacks.closed(file.siteId)
        ? { kind: "later", reason: "The page goes back in time now." }
        : { kind: "file", ...file };
    });
  }

  /** RPC of the Worker: the page itself said that it has no such upload, so the run of this attempt ends as `dropped`. */
  dropDeliveryFile(...args: Parameters<KitshnV3["dropDeliveryFileServed"]>) {
    return this.usage.run("deliveries.file", null, () => this.dropDeliveryFileServed(...args));
  }

  private async dropDeliveryFileServed(
    clientId: string,
    lease: FileLease,
  ): Promise<FileAnswer | { readonly kind: "dropped" }> {
    const answer = this.deliveryFile(clientId, lease);
    if (answer.kind !== "file") return answer;
    const dropped = this.events().dropFile(this.dropPlace(clientId)!, lease, Date.now());
    if (dropped) await this.scheduleAlarm(null);
    return { kind: dropped ? "dropped" : "fenced" };
  }

  /** The alarm step of offline drops: expired drops, stale uploads and the drops of deleted machines go. */
  async sweepDrops(now: number): Promise<void> {
    await this.deleteDrops(staleDrops(this.ctx.storage.sql, now));
  }

  /** RPC of the Worker: the AUD tags of the Access apps, for the JWT check of a content request on a card host. */
  contentAudiences(hostname: string): ContentAudiences {
    return this.usage.run("content.auth", { host: hostname }, () => this.contentAudiencesServed(hostname));
  }

  private contentAudiencesServed(hostname: string): ContentAudiences {
    return accessAudiences(this.ctx.storage.sql, hostname);
  }

  /** Whether a first owner came with this start, so that a new kitshn does not wait a day (`moveAtOnce`). */
  protected firstOwner = false;
  /** The first request waits for it, so that nobody sees the map change its rules a moment later. */
  private async freshOwner(): Promise<void> {
    if (!this.firstOwner) return;
    this.firstOwner = false;
    this.unlessRefused("move of a new kitshn", () => moveAtOnce(this.ctx.storage.sql, Date.now()));
    await this.moveStep(Date.now());
    await completeIdentitySwitch(this.identitySwitch(), Date.now()).catch((error: unknown) =>
      console.error("v3 identity start not completed", error),
    );
    this.planInBackground(null);
  }
  private async moveStep(now: number): Promise<void> {
    try {
      const { storage } = this.ctx;
      await moveByItself(
        {
          ...this.identitySwitch(),
          bookmark: async () => storage.getCurrentBookmark(),
        },
        now,
      );
    } catch (error) {
      console.error("v3 move to combined approvals not started", error);
    }
  }
  /** Only ordinary requests may bootstrap a fresh installation. */
  protected bootstrap(_request: Request): Promise<void> | undefined {
    return undefined;
  }

  private async storeChecks(
    sql: SqlStorage,
    graph: Graph,
    viewer: MemberId,
    now: number,
    cardIds: readonly CardId[],
  ) {
    const key = this.masterKey();
    if (!key) return error(503, "refused", "Stores are unavailable.");
    const recipes = recipeMap(sql, []);
    const apps = passiveEnvInputs(graph, viewer, now, cardIds, recipes.inputs);
    const checks = await checkStoredEnvs(graph, viewer, now, apps, key, (ids) =>
      store.valuesForCards(sql, ids),
    );
    return Response.json(checks, { headers: { "cache-control": "no-store" } });
  }

  /** Only an owner can do what is left, so nobody else hears of it. */
  private returnedFor(memberId: MemberId, now: number) {
    const { sql } = this.ctx.storage;
    if (this.returned !== null) return "waits";
    if (!this.returnOpen) return undefined;
    if (!readsAsOwner(sql, memberId, now)) return undefined;
    const state = returnState(this.reviewSource());
    this.returnOpen = state !== undefined || returnedCopy(sql)?.settled === false;
    return state;
  }

  private mapResponse(
    sql: SqlStorage,
    graph: Graph,
    memberId: MemberId,
    now: number,
    map?: ReturnType<typeof policyMap>,
  ) {
    return sampleSql(sql, "map", (measured, json) => {
      const bridge = this.bridge();
      const state = readState(
        measured,
        graph,
        memberId,
        now,
        (placeId) => bridge?.live(placeId) ?? null,
        map,
        this.repoDefaults(),
      );
      return json({
        ...state,
        // `identity.set` runs on the ordinary rules, so its caller may hold the switch and still not read the whole map.
        canSwitchIdentity: holdsTopRoom(loadGraph(sql), memberId, "identity.set", now),
        siteStorageBound: !!this.releaseBucket(),
        ...((noes) => (noes.length > 0 ? { noes } : {}))(noesFor(sql, graph, memberId, state.members, now)),
        ...((changedOver) => (changedOver === null ? {} : { changedOver }))(movedFor(sql, memberId, now)),
        ...((returned) => (returned === undefined ? {} : { returned }))(this.returnedFor(memberId, now)),
        ...(this.pageStop
          ? { pageStop: { ...this.pageStop, canRestart: holdsTopRoom(graph, memberId, "pause.set", now) } }
          : {}),
        connections: Object.fromEntries(
          state.cards
            .filter(isMachineCard)
            .map((card) => [
              card.id,
              this.connectionsFor(
                card.id,
                bridge?.connection(card.id) ?? disconnected(),
                now,
              )(graph, memberId),
            ]),
        ),
        waits: this.waitsFor(
          sql,
          graph,
          memberId,
          now,
          state.cards,
          Object.values(state.siteReleases).some((each) => ["routing", "cleanup"].includes(each.state)),
        ),
      });
    });
  }

  /** The connection of a machine as each viewer may know it, with why its update waits. Its rows are read once. */
  private connectionsFor(placeId: CardId, connection: MachineConnection, now: number) {
    const update = this.bridge()?.update(placeId, now) ?? null;
    const jobs = update === null ? [] : openJobs(this.ctx.storage.sql, placeId, update.open);
    return (graph: Graph, viewer: MemberId): MachineConnection => ({
      ...visibleConnection(connection, canCheckRoute(graph, viewer, placeId, now)),
      ...(update === null ? {} : { update: updateWait(update, jobs, graph, viewer, now) }),
    });
  }

  /** The runs that wait for a machine, and the apps that are closed while they go back in time. */
  private waitsFor(
    sql: SqlStorage,
    graph: Graph,
    viewer: MemberId,
    now: number,
    cards: readonly Card[],
    unconfirmedLive: boolean,
  ): CardWaits {
    const shown = new Set<string>(cards.map((card) => card.id));
    const mayUndo = (cardId: CardId) => {
      const requirements = [{ ...cardTarget(cardId), level: "control", op: "site.undo_go_back" } as const];
      return evaluateRule(graph, { caller: viewer, passkey: true, requirements }, now).verdict === "run";
    };
    const address = addressWaits(sql, graph, this.cloudflare(), now);
    const sessions = this.sessionWaits(graph);
    const failures = cfWaits(sql);
    const { leftovers } = failures;
    const old = leftoverWaits(graph, failures);
    const releases = unconfirmedLive
      ? unconfirmedWaits(
          sql,
          graph,
          now,
          pauseModeOf(sql) !== "off",
          leftovers ? (leftovers.open ?? null) : [],
        )
      : null;
    const files = this.events().missedFiles(graph, viewer, now, cards);
    const settings = store.waitingSettings(sql).flatMap((row) => {
      const what = shown.has(row.cardId) ? saysNotTaken(row) : null;
      return what === null ? [] : [[row.cardId, what]];
    });
    return {
      runs: this.events().waitingRuns(
        sql,
        graph,
        viewer,
        now,
        (id) => this.machineStatus(id).online,
        (id) => shown.has(id),
      ),
      closed: Object.fromEntries(
        this.goBacks
          .waiting(now)
          .filter(([id]) => shown.has(id))
          .map(([id, wait]) => [id, mayUndo(id as CardId) ? wait : { ...wait, undo: null }]),
      ),
      ...(files.length > 0 && { files }),
      ...(settings.length > 0 && { settings: Object.fromEntries(settings) }),
      ...((address || sessions.length > 0 || releases?.size || old.size > 0) && {
        // What Cloudflare refuses about the name of a page says more than that its address is not confirmed.
        address: Object.fromEntries(
          [...old, ...(releases ?? []), ...(address ?? []), ...sessions].filter(([id]) => shown.has(id)),
        ),
      }),
    };
  }

  // Old maps repeatedly ask for the same card. Only reuse successful, value-free checks by the
  // same verified person, on the same connection, before any write or timed Wire boundary.
  private readonly checked = new Map<string, { changes: number; until: number; result: string }>();

  /** One request to the object: counted for its operation and card in memory (usage.ts), then served. */
  override async fetch(request: Request): Promise<Response> {
    // The Worker says it before every request. Here nothing is stored that could answer one.
    if (this.returns.shut) return error(503, "offline", "This kitshn waits for its copy.");
    const { pathname } = new URL(request.url);
    if (pathname.startsWith(HELD_READ_PREFIX))
      return this.holdRead(decodeURIComponent(pathname.slice(HELD_READ_PREFIX.length)));
    return this.usage.run(routeOp(pathname), null, async (tag) => {
      const response = await this.serve(request, tag).catch((cause: unknown) => {
        if (!(cause instanceof CallTooLarge)) throw cause;
        const most = memoryText(callLimit(request));
        return error(
          413,
          "invalid",
          `The input of this call has more than ${most}. That is the most for one call.`,
        );
      });
      // An open tab learns here that an owner turned identity on or off after its page loaded.
      if (response.status !== 101 && tellsIdentity(pathname))
        response.headers.set("Kitshn-Identity", this.identityOn() ? "on" : "off");
      return response;
    });
  }

  /** The Worker read this request for its caller, and waits here for the next change. */
  private holdRead(id: string): Response {
    const held = this.ctx.getWebSockets(askTag(id)).length;
    // One that everybody answered since that read has nothing to wait for.
    if (held >= HELD_MOST || !this.ctx.storage.sql.exec(REQUEST_WAITS, id).toArray().length)
      return error(409, "refused", "Nothing to wait for. Read the request.");
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server, [askTag(id)]);
    return new Response(null, { status: 101, webSocket: client });
  }

  /**
   * Who gets in before Resume: the named owners, and a machine that connects. The closed graph gives a machine no right,
   * and tells it that nobody else has one.
   */
  private getsIn(verifier: Verifier, externalId: string, path: string): boolean {
    if (this.returned === null) return true;
    if (verifier === "token") return path === CONNECT_PATH;
    const leaf = verifier === "person" ? store.leafIdOf(this.ctx.storage.sql, verifier, externalId) : null;
    return leaf !== null && this.named(leaf);
  }
  private named(memberId: string): boolean {
    const owners = checkK105(loadGraph(this.ctx.storage.sql), Date.now());
    return owners.ok && owners.owners.includes(memberId as MemberId);
  }

  private async serve(request: Request, tag: UsageTag): Promise<Response> {
    const forwarded = Schema.decodeUnknownOption(Schema.fromJsonString(ForwardedCaller))(
      request.headers.get(CALLER_HEADER) ?? "",
    );
    if (Option.isNone(forwarded)) return error(401, "refused", "The request has no verified caller.");
    const sql = this.ctx.storage.sql;
    const url = new URL(request.url);
    if (!this.getsIn(forwarded.value.verifier, forwarded.value.externalId, url.pathname))
      return error(403, "refused", CLOSED_MESSAGE);
    // Browser metadata only groups usage. It never grants access.
    tag.caller =
      forwarded.value.verifier === "everyone"
        ? "visitor"
        : url.pathname === "/connect" || forwarded.value.verifier === "place"
          ? "machine"
          : request.headers.has("sec-fetch-site") || request.headers.has("origin") || url.pathname === "/ws"
            ? "browser"
            : "cli";
    if (forwarded.value.verifier !== "everyone" && url.hostname === this.oldHost())
      this.outdated.oldAddress(Date.now());
    const identityCall = identityPath(url.pathname);
    // A script of somebody's own sends no request ID, and a machine updates itself.
    if (
      tag.caller === "cli" &&
      (identityCall ||
        (url.pathname.startsWith("/op/") &&
          request.headers.has(REQUEST_HEADER) &&
          !isMachineEventOp(url.pathname.slice("/op/".length))))
    ) {
      const older = olderProgram(request.headers.get(CLIENT_HEADER));
      if (older !== null) this.outdated.program(forwarded.value, older, Date.now());
    }
    if (identityCall) {
      const runtime = this.identityRuntime();
      if (!runtime) return error(404, "not-found", "Identity is unavailable.");
      const proof = url.pathname.startsWith(PROOF_PREFIX);
      if (forwarded.value.verifier !== "person" || forwarded.value.passkey !== proof)
        return error(403, "refused", "Sign in first.");
      const revision = store.getMeta(sql, "graph_revision");
      let changed = false;
      let ended: EndedAccess | undefined;
      try {
        return await identityHttp(this.ctx, runtime, request, proof, (access) => {
          changed = true;
          ended ??= access;
        });
      } finally {
        // Somebody signed a login out. The machines close what it had open, and its map asks again who it is.
        if (ended) {
          this.endTails(ended);
          this.publish([
            ...ended.jobs.map(jobEvent),
            { event: { type: "graph.changed", changeId: null }, to: "all" },
          ]);
          const member = store.leafIdOf(sql, "person", forwarded.value.externalId);
          for (const socket of member ? this.ctx.getWebSockets(member) : []) socket.close(4001, "Reconnect");
        }
        if (
          revision !== store.getMeta(sql, "graph_revision") &&
          store.getMeta(sql, SHARING_SYNC_KEY) !== null
        ) {
          this.reconcileAgain = true;
          this.publish([{ event: { type: "graph.changed", changeId: null }, to: "all" }]);
        }
        if (changed) {
          const member = store.leafIdOf(sql, "person", forwarded.value.externalId);
          this.tellWindows(runtime, member === null ? [] : [member]);
          this.pushLater("identity request", () => this.pushRequests(runtime));
        }
        // Also after a stop in the middle: the alarm knows a restart that this object did not get to.
        await this.scheduleAlarm(null);
        if (changed) this.restartRuns();
      }
    }
    const checkBody =
      url.pathname === "/op/stores.check" &&
      request.method === "POST" &&
      forwarded.value.verifier === "person" &&
      !forwarded.value.passkey &&
      !forwarded.value.preview &&
      !hasLoginCookie(request.headers) &&
      ![
        ATTEST_HEADER,
        PLUGIN_HEADER,
        CARD_CALL_HEADER,
        "Kitshn-Identity",
        "Kitshn-Login",
        "x-kitshn-request-parent",
        INTENT_HEADER,
        ASK_DURATION_HEADER,
        VIEW_HEADER,
      ].some((h) => request.headers.has(h))
        ? await readText(request)
        : undefined;
    const check = checkBody === undefined ? undefined : parseJson(checkBody);
    let remember: { key: string; changes: number; until: number } | undefined;
    if (
      check &&
      Option.isSome(check) &&
      isJsonObject(check.value) &&
      Object.keys(check.value).every((k) => k === "cardId" || k === "env")
    ) {
      tag.op = "stores.check";
      tag.card = cardOfInput(check.value);
      const key = digest(
        JSON.stringify([
          forwarded.value,
          request.headers.get(ACCESS_JWT_HEADER),
          request.headers.get(NO_ASK_HEADER),
          checkBody,
        ]),
      );
      const changes = store.totalChanges(sql);
      const hit = this.checked.get(key);
      if (hit && hit.changes === changes && Date.now() < hit.until)
        return new Response(hit.result, { headers: { "content-type": "application/json" } });
      // Identity has its own session checks, even if the client omitted a login handle.
      if (!store.identityEnabled(sql))
        remember = { key, changes, until: store.nextWireExpiry(sql) ?? Infinity };
    }
    // A login handle is optional on legacy operations. A signed-out Access assertion stays signed out even when the client
    // omits the handle. `admit` says it too, but some answers below come before it.
    // A Worker from before an update names no login yet, so the token says it.
    const token = forwarded.value.verifier === "person" ? request.headers.get(ACCESS_JWT_HEADER) : null;
    if (this.loginEnded(forwarded.value.login ?? (token === null ? undefined : digest(token))))
      return error(401, "refused", "Sign in again.");
    if (url.pathname === STATE_PATH) {
      try {
        const gate = await control(this.releaseBucket() ?? undefined);
        this.pageStop = gate?.value.stopped
          ? { id: gate.value.id, closesAt: gate.changedAt + HOST_TTL_MS }
          : null;
      } catch {
        /* Keep the last observed state while storage is unavailable. */
      }
    }
    const publicOp = url.pathname.startsWith(PUBLIC_OP_PREFIX);
    const path = url.pathname.startsWith(ASKS_ALIAS_PREFIX)
      ? ASKS_PREFIX + url.pathname.slice(ASKS_ALIAS_PREFIX.length)
      : url.pathname.startsWith(DEPLOY_OP_PREFIX)
        ? "/op/" + url.pathname.slice(DEPLOY_OP_PREFIX.length)
        : publicOp
          ? "/op/" + url.pathname.slice(PUBLIC_OP_PREFIX.length)
          : url.pathname;
    // Classify once before bootstrap, repository binding or attestation enrollment. Never buffer uploads.
    const joinToken = isJoinTokenPath(path);
    const takeover = takeoverHost(path);
    const opCall =
      path.startsWith("/op/") &&
      path !== PASSKEY_CLI_PATH &&
      path !== PASSKEY_LAYOUT_PATH &&
      !isSignOutPath(path) &&
      takeover === null;
    const opName = path.slice(path.startsWith(PASSKEY_PREFIX) ? PASSKEY_PREFIX.length : "/op/".length);
    const postOp = request.method === "POST" && (opCall || joinToken);
    const bytes =
      postOp && (retiredOp(opName) !== null || this.registry().ops.get(opName)?.op.body === "bytes");
    const input = !postOp
      ? Option.none()
      : bytes
        ? parseJson(request.headers.get(INPUT_HEADER))
        : (check ?? (await readJson(request)));
    const mcpBody =
      path === "/mcp" && request.method === "POST" ? Option.getOrNull(await readJson(request)) : null;
    const tool = path === "/mcp" ? mcpCall(mcpBody) : null;
    const olderPasskey = () => {
      if (forwarded.value.login === undefined || !forwarded.value.passkey) return false;
      // Without combined approvals no login of kitshn is left to come with it.
      if (!store.identityEnabled(sql) || this.identityBindings()?.runtime?.enabled() !== true) return false;
      if (pausesNow(sql, tool?.name ?? opName, tool?.arguments ?? Option.getOrNull(input))) return false;
      const member = store.leafIdOf(sql, "person", forwarded.value.externalId);
      const issued = (forwarded.value.issuedAt ?? 0) * 1000;
      const handle = namedLogin(request.headers);
      return member !== null && passkeyEnded(sql, { member, issued, handle }, Date.now());
    };
    if (olderPasskey())
      return error(
        403,
        "passkey",
        "You signed a login out after this passkey login, and this browser or program names no login that goes on. Sign in to kitshn here again, or confirm with your passkey in ten minutes.",
      );
    const passive = requestsPassive(tool?.arguments ?? Option.getOrNull(input), tool?.name ?? opName);
    if (tool !== null) {
      this.recordOperation(tool.name, "mcp");
      tag.op = this.usageName(tool.name);
      tag.card = cardOfInput(tool.arguments);
    } else if (opCall) {
      tag.op = this.usageName(opName);
      tag.card = cardOfInput(Option.getOrNull(input));
    }
    if (postOp) {
      const name = joinToken ? "machine.join" : opName;
      this.recordOperation(
        name,
        forwarded.value.verifier === "repo"
          ? "ci"
          : tag.caller === "browser"
            ? "map"
            : tag.caller === "machine" || (forwarded.value.verifier === "token" && isMachineEventOp(name))
              ? "kitshn"
              : "cli",
      );
    }
    // A truncated request may have lost its marker.
    const incomplete = postOp && Option.isNone(input);
    const parentId = request.headers.get("x-kitshn-request-parent") ?? undefined;
    // Only a machine acting as itself may use the unattended event path.
    const machineEvent =
      forwarded.value.verifier === "token" &&
      postOp &&
      url.pathname === "/op/" + opName &&
      isMachineEventOp(opName) &&
      !forwarded.value.preview &&
      !forwarded.value.passkey &&
      !passive &&
      parentId === undefined &&
      ![ATTEST_HEADER, PLUGIN_HEADER, CARD_CALL_HEADER].some((h) => request.headers.has(h)) &&
      store.identityEnabled(sql) &&
      this.identityRuntime()?.bindings.runtime?.enabled() === true;
    const automated =
      forwarded.value.verifier !== "person" &&
      postOp &&
      (publicOp ? isMapOperation(opName) : parentId !== undefined || opName === "command.status") &&
      store.identityEnabled(sql)
        ? this.identityRuntime()
        : null;
    // Read the body before taking the authority snapshot. Map checks never enroll a caller or create an Ask.
    let checkIds: readonly CardId[] | undefined;
    if (path === STORE_CHECKS_PATH) {
      if (request.method !== "POST") return error(405, "invalid", "Send store checks with POST.");
      const parsed = Option.flatMap(
        await readJson(request),
        Schema.decodeUnknownOption(
          Schema.Struct({
            cardIds: Schema.Array(CardIdSchema).check(Schema.isMaxLength(MAX_ENV_CHECK_CARDS)),
          }),
        ),
      );
      if (Option.isNone(parsed))
        return error(400, "invalid", `Send a list of at most ${MAX_ENV_CHECK_CARDS} card IDs.`);
      checkIds = parsed.value.cardIds;
    }
    // A command line keeps its login when an owner turns combined approvals off. Without them it is an ordinary call.
    const plain = request.headers.has("Kitshn-Login") && parentId === undefined && !this.identityBindings();
    const mapRead =
      !plain &&
      ((url.pathname === STATE_PATH && request.method === "GET") || checkIds !== undefined) &&
      request.headers.get("Kitshn-Identity") === "1";
    const identityDispatch =
      !plain &&
      ((!mapRead && request.headers.has("Kitshn-Identity")) ||
        (parentId !== undefined && !automated) ||
        request.headers.has("Kitshn-Login") ||
        (postOp &&
          forwarded.value.verifier !== "person" &&
          hasLoginCookie(request.headers) &&
          !!this.identityBindings()?.runtime));
    if (identityDispatch && forwarded.value.verifier !== "person")
      return error(403, "refused", "Verified dispatch requires a person.");
    const mapRuntime = mapRead ? this.identityRuntime()?.bindings.runtime : undefined;
    // Only these ways look at the view that a call names. Any other one would answer as if no view had asked. On the way of
    // combined approvals, what `runOperation` runs looks at it, and the reads that it answers itself do not.
    const answersItself = IN_ITS_STATE.has(opName) || isSharing(opName);
    const placesTiles = path === LAYOUT_PATH || path === PASSKEY_LAYOUT_PATH;
    const ofView =
      (postOp && !(identityDispatch && answersItself) && !automated && !machineEvent) ||
      placesTiles ||
      siteRoute(path) !== null;
    if (request.headers.has(VIEW_HEADER) && !ofView)
      return error(403, "refused", refusalSentence({ reason: "view-cannot-ask" }));
    // An open tab still sends the identity marker of its page.
    if (mapRead && !mapRuntime) return error(403, "refused", "Combined approvals are off. Reload the page.");
    const keepIdentity =
      machineEvent ||
      !!automated ||
      !!mapRuntime ||
      checkIds !== undefined ||
      identityDispatch ||
      passive ||
      incomplete ||
      (path === "/mcp" && tool === null);
    if (!keepIdentity) {
      const seed = this.bootstrap(request);
      if (seed) {
        await seed;
        this.startPages();
        await this.freshOwner();
      }
    }
    // The CLI page only hands over the token, which is checked at each use.
    let unchecked = false;
    if (forwarded.value.passkey && !isPasskeyCliPath(path)) {
      const refusal = await this.passkeyRefusal(
        forwarded.value,
        tool?.name ?? opName,
        tool?.arguments ?? Option.getOrNull(input),
      );
      if (refusal instanceof Response) return refusal;
      unchecked = refusal === "unchecked";
    }
    const admission = this.admit(sql, forwarded.value, keepIdentity);
    if (!admission.ok) return error(admission.status, "refused", admission.message);
    const forwardedCaller = admission.caller;
    if (identityDispatch) {
      const runtime = this.identityRuntime();
      const member = store.leafIdOf(sql, "person", forwardedCaller.externalId);
      if (
        request.headers.get("Kitshn-Identity") !== "1" ||
        !runtime?.bindings.dispatch ||
        !(postOp ? url.pathname === "/op/" + opName : mcpBody !== null) ||
        joinToken ||
        forwardedCaller.verifier !== "person" ||
        forwardedCaller.preview ||
        forwardedCaller.passkey ||
        !member ||
        [ATTEST_HEADER, PLUGIN_HEADER, CARD_CALL_HEADER].some((h) => request.headers.has(h)) ||
        (parentId !== undefined && !uuid(parentId))
      )
        return error(403, "refused", "Verified dispatch unavailable.");
      const hint = askHint(request);
      if (typeof hint === "string") return error(400, "invalid", hint);
      if (postOp && Option.isNone(input)) return error(400, "invalid", NO_JSON);
      if (bytes && unsized(request)) return error(411, "invalid", UNSIZED);
      const dispatch = runtime.bindings.dispatch.bind(runtime.bindings);
      const asLogin = async (
        name: string,
        given: unknown,
        ask: AskHint,
        body: ReadableStream<Uint8Array> | null,
        requestId: string | undefined,
      ): Promise<OpOutcome> => {
        try {
          const actor = await operationSession(request, runtime, member);
          const pauses = {
            caller: member as MemberId,
            passkey: false,
            requirements: [onTopRoom("pause.set")],
          };
          // A command that waits for its approval asks again and again, and only looks.
          if (name === "ask.read") runtime.sessions.lookAhead();
          // Whoever may pause alone waits for nothing outside of kitshn. `run` in op.ts prepares it for everybody else.
          else if (name !== "pause.set") await prepareCall(runtime.sessions, name);
          // A verification counts only next to login settings that kitshn read within the last minute.
          else if (
            hasProof(runtime.sessions, actor.id) &&
            evaluateRule(loadGraph(sql), pauses, Date.now()).verdict !== "run"
          )
            await inTime(runtime.sessions.preparePlanning());
          const caller: Caller = {
            memberId: member as MemberId,
            login: runtime.sessions.starter(actor.id),
            ...(forwarded.value.login === undefined ? {} : { signIn: forwarded.value.login }),
            preview: false,
            passkey: false,
            plugin: null,
            ask,
            ...callView(request),
            ...callPage(request, loadGraph(sql), member as MemberId),
          };
          const outcome = await dispatch(
            runtime.sessions,
            actor,
            caller,
            name,
            given,
            body,
            requestId,
            parentId,
          );
          try {
            runtime.sessions.current(actor.id);
          } catch {
            throw refused({ reason: "signed-out-meanwhile" });
          }
          return outcome;
        } catch (cause) {
          return failedCall(cause);
        }
      };
      try {
        if (mcpBody !== null) {
          const reply = await handleMcp(mcpBody, mcpTools(this.registry()), {
            discoveryScope: () =>
              pauseModeOf(sql) === "off"
                ? discoveryScope(loadGraph(sql), member as MemberId, Date.now())
                : null,
            rawBodyTools: () => rawBodyTools(this.registry()),
            call: (name, given, { requestId, ...ask }) =>
              asLogin(name, given, { ...ask, labels: null, noAsk: passive }, null, requestId),
            askUrl: (askId) => askUrl(this.adminHost(url), askId),
          });
          return reply === null ? new Response(null, { status: 202 }) : Response.json(reply);
        }
        const response = answer(
          await asLogin(
            opName,
            Option.getOrNull(input),
            hint,
            bytes ? request.body : null,
            request.headers.get(REQUEST_HEADER) ?? undefined,
          ),
        );
        response.headers.set("cache-control", "no-store");
        return response;
      } finally {
        this.announceRequests(runtime);
        await this.scheduleAlarm(null);
      }
    }
    if (url.pathname === CONNECT_PATH) {
      const bridge = this.bridge();
      if (bridge === null) return error(404, "not-found", "This kitshn takes no daemon connections.");
      // K-604: only the Access service token of a machine connects.
      if (forwardedCaller.verifier !== "token")
        return error(403, "refused", "Only a machine's service token can connect.");
      return bridge.open(request, externalFacts(sql), forwardedCaller.externalId);
    }
    // The initial map precedes browser session creation. Use only the signed
    // Access person admitted above, with no reusable verification evidence.
    if (mapRuntime) {
      const member = store.leafIdOf(sql, "person", forwardedCaller.externalId);
      if (
        !mapRuntime.enabled() ||
        forwardedCaller.verifier !== "person" ||
        forwardedCaller.preview ||
        forwardedCaller.passkey ||
        [ATTEST_HEADER, PLUGIN_HEADER, CARD_CALL_HEADER].some((h) => request.headers.has(h))
      )
        return error(403, "refused", "The map requires a signed-in person.");
      if (!member) return noMember(forwardedCaller);
      const now = Date.now();
      const map = policyMap(identitySnapshot(sql), member as MemberId, now);
      if (checkIds) return this.storeChecks(sql, map.authority, member as MemberId, now, checkIds);
      const response = this.mapResponse(sql, map.authority, member as MemberId, now, map);
      response.headers.set("cache-control", "no-store");
      return response;
    }
    if (
      automated &&
      (forwardedCaller.preview ||
        forwardedCaller.passkey ||
        bytes ||
        passive ||
        !["token", "repo", "everyone"].includes(forwardedCaller.verifier) ||
        path !== "/op/" + opName ||
        request.headers.has(PLUGIN_HEADER) ||
        request.headers.has(CARD_CALL_HEADER) ||
        (parentId !== undefined && !uuid(parentId)))
    )
      return error(403, "refused", "Unsupported automated request.");
    const pages =
      path === "/api/history" && request.method === "GET" && !forwardedCaller.preview
        ? await this.requestPages()
        : null;
    const graph =
      automated || machineEvent
        ? unattendedGraph(sql)
        : // The named owners see who comes back. Nobody else came this far before Resume.
          this.returned === null
          ? loadGraph(sql)
          : wholeGraph(sql);
    if (!automated && !machineEvent && forwardedCaller.verifier === "person") {
      const name = tool?.name ?? opName;
      // A person's map must not hide who else holds access.
      const map = path === STATE_PATH || checkIds !== undefined || IN_ITS_STATE.has(name);
      if (map && this.identityBindings()?.runtime && omittedWires(graph) > 0) {
        const old = error(
          403,
          "refused",
          "Your login is from before combined approvals. Run kitshn login, or reload the page.",
        );
        // A command line gets a new login by itself then.
        old.headers.set("Kitshn-Identity", "on");
        return old;
      }
    }
    // `everyone` calls only on `/public/op`, and nobody else does: the Worker sets the caller of each path so.
    if (publicOp !== (forwardedCaller.verifier === "everyone"))
      return publicOp
        ? error(403, "refused", "Only a visitor with no login calls /public/op.")
        : error(401, "refused", "Sign in first.");
    // K-1504: Lockdown closes `/public/op` here too, before the reconciler drops its Access Bypass.
    if (publicOp && pauseModeOf(sql) === "lockdown")
      return error(423, "paused", "kitshn is in lockdown, so it takes no call from a visitor with no login.");
    const opPath = opCall || path === "/mcp";
    // A machine, or a plugin subject of it, reads the Asks that its calls made (`ask-status` of the plugin socket).
    const askRead = request.method === "GET" && path.startsWith(ASKS_PREFIX) && path !== "/api/asks/pending";
    const makesLeaf = !keepIdentity && (postOp || tool !== null);
    const resolved = await this.callerOf(request, graph, forwardedCaller, { opPath, askRead, makesLeaf });
    if (resolved instanceof Response) return resolved;
    const { labels, plugin } = resolved;
    if (resolved.memberId === null) {
      if (incomplete) return error(400, "invalid", "The op needs JSON input.");
      if (passive) return error(403, "refused", NOT_REGISTERED);
      // An attested subject with no leaf never called an op: it made no Ask, and it runs no MCP tool.
      if (path !== "/mcp") return error(404, "not-found", "No such Ask.");
      if (request.method !== "POST") return error(405, "invalid", "Send MCP messages with POST.");
      const reply = await handleMcp(mcpBody, mcpTools(this.registry()), {
        call: () => {
          throw new Error("an MCP read ran a tool");
        },
        askUrl: (askId) => askUrl(this.adminHost(url), askId),
      });
      return reply === null ? new Response(null, { status: 202 }) : Response.json(reply);
    }
    const memberId = resolved.memberId;
    if (isPasskeyCliPath(path)) {
      const response = await passkeyCliRoute(request, {
        storage: this.ctx.storage,
        caller: forwardedCaller,
        now: Date.now(),
      });
      if (request.method === "POST" && response.ok && path !== PASSKEY_CLI_POLL_PATH)
        await this.scheduleAlarm(null);
      return response;
    }
    const hint = path.startsWith("/op/") ? askHint(request) : NO_ASK_HINT;
    if (typeof hint === "string") return error(400, "invalid", hint);
    const { verifier, externalId } = forwardedCaller;
    const leaf = findLeaf(graph, verifier, externalId);
    let caller: Caller = {
      memberId,
      current: () =>
        !olderPasskey() &&
        this.admit(sql, forwardedCaller, true).ok &&
        store.leafIdOf(sql, verifier, externalId) === leaf,
      ...(resolved.machineClient === undefined ? {} : { machineClient: resolved.machineClient }),
      passkey: forwardedCaller.passkey,
      ...(request.headers.has("origin") ? { from: "browser" as const } : {}),
      ...callPage(request, graph, memberId),

      ...callView(request),
      ...(forwardedCaller.passkey ? { passkeyAt: (forwardedCaller.issuedAt ?? 0) * 1000 } : {}),
      ...(unchecked ? { passkeyUnchecked: true as const } : {}),
      preview: forwardedCaller.preview,
      ...(forwardedCaller.oidcPr === undefined ? {} : { oidcPr: forwardedCaller.oidcPr }),
      ...(forwardedCaller.oidcHeadRef === undefined ? {} : { oidcHeadRef: forwardedCaller.oidcHeadRef }),
      ...(forwardedCaller.oidcEvent === undefined ? {} : { oidcEvent: forwardedCaller.oidcEvent }),
      ...(forwardedCaller.oidcRepoId === undefined ? {} : { oidcRepoId: forwardedCaller.oidcRepoId }),
      ...(forwardedCaller.oidcRunId === undefined ? {} : { oidcRunId: forwardedCaller.oidcRunId }),
      ...(forwardedCaller.oidcRunAttempt === undefined
        ? {}
        : { oidcRunAttempt: forwardedCaller.oidcRunAttempt }),
      ...(forwardedCaller.oidcSha === undefined ? {} : { oidcSha: forwardedCaller.oidcSha }),
      ...(forwardedCaller.deploysFrom === undefined ? {} : { deploysFrom: forwardedCaller.deploysFrom }),
      ...(forwardedCaller.wrongRef === undefined ? {} : { wrongRef: forwardedCaller.wrongRef }),
      ask: { ...hint, labels, noAsk: passive || hint.noAsk },
      plugin,
    };
    const now = Date.now();
    const { login: signIn } = forwardedCaller;
    if (signIn !== undefined && !passive && (postOp || tool !== null)) {
      const { sessions } = this.identityRuntime() ?? {};
      const login = sessions?.sender(memberId, namedLogin(request.headers), signIn);
      // The passkey login has a sign-in of its own, so only the named login says which device this is.
      const unnamed =
        sessions && !login && caller.passkey && sessions.hasLogins(memberId)
          ? request.headers.has("origin")
            ? "This browser has no login of kitshn yet, so kitshn could not close this for you later. Open the Inbox on the map, then try again."
            : "This call names no login of kitshn, so kitshn could not close this for you later. Update kitshn on this computer, then run kitshn login."
          : undefined;
      if (sessions) caller = { ...caller, signIn, ...(login && { login }), ...(unnamed && { unnamed }) };
    }

    // Before the op dispatch: `/op/passkey/machines/join-token` is the passkey path of this route (K-1723), not an op.
    if (joinToken) {
      if (passive) return error(403, "refused", "Machine administration does not support passive discovery.");
      if (request.method !== "POST") return error(405, "invalid", "Send this route with POST.");
      // The route of the map and the CLI for the op `machine.join`: the same rule, Asks and Pause.
      if (Option.isNone(input))
        return error(400, "invalid", "Send { name?, roomId? } or { placeId, cutOff? } as JSON.");
      const outcome = await this.personOp(request, caller, "machine.join", input.value);
      return outcome.result.ok ? Response.json(outcome.result, { status: 201 }) : answer(outcome);
    }
    if (isSignOutPath(path) && request.method === "POST")
      return (
        topRoomRefusal(graph, memberId, "session.sign_out_all" satisfies RouteOpName, caller.passkey, now) ??
        signOutAll(sql, memberId, now, this.cloudflare()?.client ?? null, () => {
          this.startPages();
          this.pushGrants();
          invalidate(this.ctx, this.identityRuntime());
        })
      );
    if (takeover !== null) {
      if (request.method !== "POST") return error(405, "invalid", "Send this route with POST.");
      const refused = topRoomRefusal(
        graph,
        memberId,
        "address.take_over" satisfies RouteOpName,
        caller.passkey,
        now,
      );
      if (refused !== null) return refused;
      const sent = Option.flatMap(await readJson(request), Schema.decodeUnknownOption(TakeoverInput));
      if (Option.isNone(sent)) return error(400, "invalid", "Send { worker } as JSON.");
      const failure = approveTakeover(this.ctx.storage, takeover, sent.value.worker, memberId, now);
      if (failure !== null) return failure;
      this.publish([{ event: { type: "graph.changed", changeId: null }, to: "all" }]);
      this.reconcileAgain = true;
      await this.scheduleAlarm(Date.now());
      return Response.json({ ok: true, data: {} }, { status: 202 });
    }
    if (path === DEVICE_MACHINES_PATH) {
      if (request.method !== "GET") return error(405, "invalid", "Read the machines with GET.");
      // K-1601: as in kitshn 2, only a device token reads this list. A person reads the map.
      if (forwardedCaller.verifier !== "token")
        return error(403, "refused", "The device path takes a service token only.");
      return Response.json({ machines: this.deviceMachines(memberId) });
    }
    if (path.startsWith("/op/") && !placesTiles) {
      if (request.method !== "POST") return error(405, "invalid", "Call an op with POST.");
      // The body of a retired upload is no JSON, and nobody reads it.
      const retired = retiredOp(opName);
      if (retired !== null) return error(404, "not-found", retired);
      if (bytes) {
        if (Option.isNone(input))
          return error(400, "invalid", `Send the op input as JSON in the ${INPUT_HEADER} header.`);
        if (unsized(request)) return error(411, "invalid", UNSIZED);
      }
      if (Option.isNone(input)) return error(400, "invalid", NO_JSON);
      if (automated) {
        const policy = automated.bindings.runtime;
        if (!policy || caller.plugin || caller.preview)
          return error(403, "refused", "Unsupported automated request.");
        try {
          await prepareCall(automated.sessions, opName);
          const hooks = operations(automated.sessions, policy);
          const outcome = await this.runOperation(
            caller,
            opName,
            input.value,
            null,
            request.headers.get(REQUEST_HEADER) ?? undefined,
            {
              ...hooks,
              login: null,
              enabled: () => hooks.enabled() && unattendedGraph(sql) === graph,
              ...(parentId === undefined ? {} : { parentId }),
            },
          );
          const response = publicOp
            ? anonymousAnswer(outcome)
            : answer(this.withRoutes(request, opName, outcome));
          response.headers.set("cache-control", "no-store");
          return response;
        } catch (cause) {
          // The log says why. Somebody without a login hears the same for each failure.
          const failed = answer(failedCall(cause));
          return publicOp ? noSuchCall() : failed;
        } finally {
          this.announceRequests(automated);
          await this.scheduleAlarm(null);
        }
      }
      const outcome = await this.personOp(
        request,
        caller,
        opName,
        input.value,
        bytes ? request.body : null,
        request.headers.get(REQUEST_HEADER) ?? undefined,
      );
      // The file goes from the storage to the caller without a stop in memory.
      if (opName === "copies.read" && outcome.result.ok)
        return (
          (await this.copies.file((outcome.result.data as { readonly name: string }).name)) ??
          error(503, "offline", "The storage did not give the copy. Try again.")
        );
      // A one-use approval, enrollment or concurrent edit writes and disqualifies this result.
      if (remember && outcome.result.ok && remember.changes === store.totalChanges(sql)) {
        const result = JSON.stringify(outcome.result);
        if (result.length <= 16_384) {
          if (this.checked.size >= 256) this.checked.clear();
          this.checked.set(remember.key, { changes: remember.changes, until: remember.until, result });
        }
      }
      if (memberId === EVERYONE_MEMBER_ID) return anonymousAnswer(outcome);
      return answer(this.withRoutes(request, opName, outcome));
    }
    if (path === "/mcp") {
      if (request.method !== "POST") return error(405, "invalid", "Send MCP messages with POST.");
      if (plugin !== null) return error(403, "refused", "A plugin call without a subject goes to /op.");
      const tools = mcpTools(this.registry());
      const reply = await handleMcp(mcpBody, tools, {
        discoveryScope: () =>
          pauseModeOf(sql) === "off" ? discoveryScope(graph, memberId, Date.now()) : null,
        rawBodyTools: () => rawBodyTools(this.registry()),
        call: (name, input, hint) =>
          this.op({ ...caller, ask: { ...hint, labels, noAsk: passive } }, name, input, null, hint.requestId),
        askUrl: (askId) => askUrl(this.adminHost(url), askId),
      });
      return reply === null ? new Response(null, { status: 202 }) : Response.json(reply);
    }
    if (path === "/ws") {
      if (request.headers.get("upgrade")?.toLowerCase() !== "websocket")
        return error(426, "invalid", "Expected a WebSocket.");
      const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
      const shows = url.searchParams.has(SCREEN_PAGE_PARAM);
      this.ctx.acceptWebSocket(server, [TAB_TAG, memberId, ...(shows ? [SCREEN_TAG] : [])]);
      const release = this.deployment()?.version;
      if (release) server.serializeAttachment({ release } satisfies TabAttachment);
      return new Response(null, { status: 101, webSocket: client });
    }
    if (path === STATE_PATH || placesTiles || checkIds) {
      if (!canReadState(graph, memberId))
        return error(403, "refused", "The map is for people; agents call /op and /mcp.");
      if (checkIds) return this.storeChecks(sql, readingGraph(sql, graph), memberId, now, checkIds);
      if (path === STATE_PATH) {
        if (request.method !== "GET") return error(405, "invalid", "Read the state with GET.");
        return this.mapResponse(sql, readingGraph(sql, graph), memberId, now);
      }
      if (request.method !== "PUT") return error(405, "invalid", "Write a layout with PUT.");
      return this.putLayout(request, readingGraph(sql, graph), caller, now);
    }
    if (path === "/api/asks/pending" && request.method === "GET") {
      const asks = answerableAsks(sql, graph, memberId, now);
      const options = { viewer: memberId, machineStatus: (id: CardId) => this.machineStatus(id) };
      const appOf = (ask: store.Ask) => askingApp(sql, graph, ask.caller as MemberId, memberId, now);
      return Response.json({
        asks: asks.map((ask) => askView(ask, graph, now, { ...options, app: appOf(ask) })),
      });
    }
    if (path === "/api/asks/mine" && request.method === "GET") {
      const asks = callerAsks(sql, graph, memberId, now);
      const options = { viewer: memberId, machineStatus: (id: CardId) => this.machineStatus(id) };
      return Response.json({ asks: asks.map((ask) => askView(ask, graph, now, options)) });
    }
    if (path.startsWith(ASKS_PREFIX) && request.method === "GET") {
      const askId = path.slice(ASKS_PREFIX.length);
      const ask = store.getAsk(sql, askId);
      const combined = ask === null ? this.combined() : null;
      const request =
        combined &&
        (await requestStatus(combined.hooks, memberId, askId, this.deployment()?.host ?? null, true));
      if (request) return Response.json(requestAsAsk(request));
      // An Ask that the viewer neither made nor can answer reads as missing, so its existence does not leak.
      if (
        ask === null ||
        memberId === EVERYONE_MEMBER_ID ||
        (ask.caller !== memberId && !readsAsk(graph, ask, memberId, now))
      ) {
        const missing = noAsk(sql, askId as AskId, memberId as MemberId);
        return missing.code === "not-found"
          ? error(404, "not-found", noRequest(store.historyKept(sql).days))
          : error(410, missing.code, missing.message);
      }
      const newer = newerRequest(sql, ask);
      const why = askReason(sql, graph, ask, now);
      return Response.json(
        askView(ask, graph, now, {
          app: askingApp(sql, graph, ask.caller as MemberId, memberId, now),
          viewer: memberId,
          restart: restartOf(sql, ask.id),
          press: pressed(sql, ask.id) ?? (why === null ? null : { why }),
          machineStatus: (id) => this.machineStatus(id),
          ended: endOf(sql, graph, ask, decodeSpec(ask.spec), now, true),
          newer:
            newer !== null && (newer.caller === memberId || readsAsk(graph, newer, memberId, now))
              ? newer.id
              : newRequestFor(sql, ask, memberId),
        }),
      );
    }
    // What a page of a person only reads. Their passkey stands before a change, and each of those is a call of its own.
    const reads = request.method === "GET" && verifier === "person" ? readingGraph(sql, graph) : graph;
    if (path === PLUGINS_PATH) {
      if (request.method !== "GET") return error(405, "invalid", "Read the plugins with GET.");
      // A person who reads the whole map reads its plugins as `/api/state` and `/api/machines` do: on the plain login,
      // without a write. `/op/plugins.list` keeps the passkey rule of its Wire.
      if (canReadState(reads, memberId) && holdsTopRoom(reads, memberId, "plugins.list", now))
        return Response.json(listPlugins(this.introspectSource(), reads, memberId, now));
      // Anyone else: the same op and rule as `/op/plugins.list`, with the bare answer of a read route.
      this.recordOperation("plugins.list", tag.caller === "browser" ? "map" : "cli");
      const outcome = await this.op(caller, "plugins.list", {});
      return outcome.result.ok ? Response.json(outcome.result.data) : answer(outcome);
    }
    if (path === DIAGNOSTICS_PATH) {
      if (request.method !== "GET") return error(405, "invalid", "Read the diagnostics with GET.");
      // The Health view of the map, under the rule of `/api/plugins`. Agents and `/op/diagnostics.read` keep the op rule.
      if (!canReadState(reads, memberId) || !holdsTopRoom(reads, memberId, "diagnostics.read", now))
        return error(
          403,
          "refused",
          `Only a member with control on the Room ${KITSHN_ROOM_ID} reads or does this.`,
        );
      const source = this.introspectSource();
      return sampleSql(sql, "diagnostics.system", (measured, json) =>
        json(diagnoseSystem({ ...source, sql: measured }, reads, memberId, now)),
      );
    }
    if (path === USAGE_PATH || path === INSTALLATION_PATH) {
      if (request.method !== "GET") return error(405, "invalid", "Read it with GET.");
      // For Health and Settings, under the rule of `/api/diagnostics`: a plain owner login reads it.
      if (!canReadState(reads, memberId) || !holdsTopRoom(reads, memberId, "diagnostics.read", now))
        return error(
          403,
          "refused",
          `Only a member with control on the Room ${KITSHN_ROOM_ID} reads or does this.`,
        );
      const newest = path === INSTALLATION_PATH ? await this.newestVersion(now) : null;
      const read =
        path === USAGE_PATH
          ? this.usageRead(now, await planView(sql, this.planBucket()))
          : ({
              version: this.deployment()?.version ?? null,
              backups: lastBackups(sql),
              copies: this.copies.status(),
              history: historyRead(sql),
              github: await this.githubHook.missing(),
              newest: newest?.version ?? null,
              ahead: newest !== null && (this.deployment()?.at ?? 0) > newest.at,
              approvalsWait: moveWaits(sql, now),
              passkeyLogin: await this.passkeyLogin(),
              ...this.outdated.read(this.oldHost(), now),
            } satisfies InstallationRead);
      const response = Response.json(read);
      response.headers.set("cache-control", "no-store");
      return response;
    }
    const site = siteRoute(path);
    if (site !== null) tag.card = site.cardId;
    if (site !== null) return this.site(request, reads, caller, site, now);
    if (isParityPath(path))
      return parityRoute(request, path, {
        sql,
        graph: reads,
        viewer: memberId,
        now,
        machineStatus: (placeId) => this.machineStatus(placeId),
        refusal: (call) => this.refusal({ memberId, passkey: false }, call, true),
        requests: () =>
          pages?.requests?.shown?.(memberId, readingSession(request, pages.sessions, memberId)) ?? null,
      });
    return error(404, "not-found", "No such kernel route.");
  }

  /**
   * RPC of the Worker: the public join routes (K-602). The one-time code is the secret, so no caller is
   * verified.
   */
  publicJoin(request: Request): Promise<Response> {
    return this.usage.run("join", null, () => this.publicJoinServed(request));
  }

  private async publicJoinServed(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    const context: JoinContext = {
      storage: this.ctx.storage,
      now: Date.now(),
      account: this.accountApi(),
      prepare: async () => {
        if (codeRequests(this.ctx.storage.sql).length > 0) await inTime(this.deployRequests()?.prepare());
      },
      holds: (request, at) =>
        codeHolds(
          this.ctx.storage.sql,
          request,
          at,
          (id) => this.deployRequests()?.holds(allOf(id), at) === true,
        ),
    };
    if (path === JOIN_EXCHANGE_PATH) {
      const response = await this.settle(await exchangeJoin(request, context));
      // A trade can leave the pre-made token of a refused code for the alarm to delete.
      await this.scheduleAlarm(null);
      return response;
    }
    if (path === DEVICE_JOIN_PATH)
      return this.settle(
        await exchangeDevice(request, {
          storage: this.ctx.storage,
          holds: context.holds,
          prepare: context.prepare,
          now: context.now,
          account: context.account,
          deviceApp: this.deviceApp(),
          machines: (leaf) => this.deviceMachines(leaf),
        }),
      );
    return error(404, "not-found", `No join route ${path}.`);
  }

  /** K-1617: the cards that a device leaf reaches, with the live status of each machine. */
  private deviceMachines(leaf: MemberId): DeviceMachine[] {
    const sql = this.ctx.storage.sql;
    return deviceMachines(
      sql,
      loadGraph(sql),
      leaf,
      Date.now(),
      (placeId) => this.machineStatus(placeId).online,
    );
  }

  /** Pushes the change of a join route, closes the connection of a computer that lost its place, and reconciles. */
  private async settle(answer: JoinAnswer): Promise<Response> {
    if (answer.reconnect !== null) this.bridge()?.disconnect(answer.reconnect);
    if (answer.changeId !== null) {
      this.publish([{ event: { type: "graph.changed", changeId: answer.changeId }, to: "all" }]);
      // A new machine names its service token in Access policies (K-107) once the reconciler runs.
      if (this.cloudflare() !== null) {
        this.reconcileAgain = true;
        await this.scheduleAlarm(Date.now());
      }
    }
    return answer.response;
  }

  /**
   * The leaf of a kernel request. On `/op`, `/mcp` and an Ask read, a machine's Access service token acts as its place
   * leaf (K-1714), or, with `ATTEST_HEADER`, as the attested subject alone: never as the place leaf, so the subject
   * gets only its own grants. A token leaf of the same client id wins over the machine.
   * `PLUGIN_HEADER` works on `/op` and `/mcp` only.
   */
  private async callerOf(
    request: Request,
    graph: Graph,
    identity: {
      readonly verifier: Verifier;
      readonly externalId: string;
      readonly oidcRepoId?: string | null;
    },
    path: { readonly opPath: boolean; readonly askRead: boolean; readonly makesLeaf: boolean },
  ): Promise<OpCaller | Response> {
    const { opPath, askRead } = path;
    const attest = request.headers.get(ATTEST_HEADER);
    const plugin = request.headers.get(PLUGIN_HEADER);
    const own = findLeaf(graph, identity.verifier, identity.externalId);
    const client =
      identity.verifier === "token" && own === null ? placeOfClient(graph, identity.externalId) : null;
    // K-1708: a machine with no key acts as no one until a computer joins with one.
    const machine = client?.key === null ? null : client;
    const machinePath = opPath || askRead;
    if (attest !== null || plugin !== null) {
      if (!(opPath || (askRead && plugin === null)))
        return error(
          403,
          "refused",
          `${ATTEST_HEADER} works only on /op, /mcp and an Ask read; ${PLUGIN_HEADER} only on /op and /mcp.`,
        );
      if (machine === null)
        return error(
          403,
          "refused",
          `Only a machine's own service token, of a machine with a key, sends ${ATTEST_HEADER} or ${PLUGIN_HEADER}.`,
        );
      if (attest !== null && plugin !== null)
        return error(400, "invalid", `Send ${ATTEST_HEADER} or ${PLUGIN_HEADER}, not both.`);
    }
    if (attest !== null && machine !== null) {
      const check = await verifyAttestation(
        attest,
        (placeId) => placeKey(graph, placeId as CardId)?.publicKey ?? null,
        Date.now(),
      );
      if (!check.ok) return error(403, "refused", `The attestation is not valid: ${check.reason}.`);
      if (check.payload.placeId !== machine.placeId)
        return error(403, "refused", "The attestation names another machine than its service token.");
      const leaf = await this.attestedLeaf(check.payload, path.makesLeaf);
      if (leaf === "paused")
        return error(423, "paused", "kitshn is paused, so it makes no new attested Member.");
      return {
        memberId: leaf,
        labels: check.payload.labels ?? null,
        plugin: null,
        machineClient: identity.externalId,
      };
    }
    let pluginName: string | null = null;
    if (plugin !== null && machine !== null) {
      // The machine key signs the token, so the service token alone cannot name a plugin, and the call needs no
      // report of the plugin over `/connect` first. A name that owns a card kind of kitshn itself never calls.
      const check = await verifyPluginCall(
        plugin,
        (placeId) => placeKey(graph, placeId as CardId)?.publicKey ?? null,
        Date.now(),
      );
      if (!check.ok) return error(403, "refused", `The plugin call is not valid: ${check.reason}.`);
      if (check.payload.placeId !== machine.placeId)
        return error(403, "refused", "The plugin call names another machine than its service token.");
      if (pluginNameProblem(check.payload.plugin, KERNEL_OP_NAMESPACES) !== null)
        return error(403, "refused", `The plugin name ${check.payload.plugin} belongs to kitshn itself.`);
      pluginName = check.payload.plugin;
    }
    if (identity.verifier === "repo" && own === null && path.makesLeaf) {
      const leaf = this.repoLeaf(identity.externalId, identity.oidcRepoId ?? "");
      if (leaf === "paused") return error(423, "paused", "kitshn is paused, so it makes no new repo Member.");
      if (leaf === "invalid")
        return error(403, "refused", `The repo ${identity.externalId} is not owner/name.`);
      return { memberId: leaf, labels: null, plugin: null };
    }
    const memberId =
      own ?? (machinePath && machine !== null ? findLeaf(graph, "place", machine.placeId) : null);
    if (memberId === null) return noMember(identity);
    return {
      memberId,
      labels: null,
      plugin: pluginName === null || machine === null ? null : { name: pluginName, placeId: machine.placeId },
      ...(own === null && machine !== null ? { machineClient: identity.externalId } : {}),
    };
  }

  /**
   * The leaf of a GitHub repo (`owner/name`) that the verifier trusts but that no owner added yet. Its first op call
   * makes the leaf `repo:<owner/name>` with the GitHub id of the repo (`repoId`, H4). The leaf holds no direct Wire and
   * joins only the automated `all:repos` set ("Repos"), so unless an owner wires `all:repos` or puts the leaf in a set
   * such as `github:<owner>`, a new repo of a trusted owner gets nothing by itself. A pause makes no leaf (K-1504).
   */
  private repoLeaf(rawExternalId: string, repoId: string): MemberId | "paused" | "invalid" {
    const sql = this.ctx.storage.sql;
    // GitHub names ignore case, and the verifier and the v2 importer store repo leaves in lower case.
    const externalId = rawExternalId.toLowerCase();
    const parts = externalId.split("/");
    const [owner, name] = parts;
    if (parts.length !== 2 || !owner || !name) return "invalid";
    const leafId = `repo:${externalId}` as MemberId;
    const created = this.ctx.storage.transactionSync(() => {
      // Read again: another request may have made the leaf meanwhile.
      const found = findLeaf(loadGraph(sql), "repo", externalId);
      if (found !== null) return { memberId: found, changeId: null };
      if (pauseModeOf(sql) !== "off") return { memberId: "paused" as const, changeId: null };
      if (store.getMember(sql, leafId) !== null)
        throw new Error(`member ${leafId} exists with another identity`);
      const writer = new Writer(sql);
      writer.member(leafId, {
        member: {
          id: leafId,
          kind: "leaf",
          verifier: "repo",
          externalId,
          body: repoId === "" ? { name: externalId } : { name: externalId, repoId },
        },
        memberIds: [],
      });
      return {
        memberId: leafId,
        changeId: commit(
          sql,
          writer,
          { memberId: leafId, gives: "member.repo" },
          `member.repo ${externalId}`,
          Date.now(),
          null,
        ),
      };
    });
    if (created.changeId !== null) {
      this.publish([{ event: { type: "graph.changed", changeId: created.changeId }, to: "all" }]);
      // The leaf joins `all:repos` so the Access plan runs again as for any change of a set.
      if (this.cloudflare() !== null) {
        this.reconcileAgain = true;
        this.planInBackground(Date.now());
      }
    }
    return created.memberId;
  }

  /**
   * The `place` leaf of an attested subject. Its first call makes it, with a History entry by the machine, so Asks and
   * the Who panel name it and an owner can wire it. A token with a `group` also puts the new leaf in the Member set
   * of that group (`attestedGroupId`), which the first such leaf makes. Only the first call does this, so a leaf that
   * an owner took out of the set stays out, and so does one that somebody deleted (`isRemovedAgent`). A read (`create`
   * false) makes no leaf and gets null; a pause makes none either (K-1504), as a new Member can raise access. Known
   * limit: the leaf stays after its last token expires; an owner deletes it like any other Member.
   */
  private async attestedLeaf(payload: AttestPayload, create: boolean): Promise<MemberId | null | "paused"> {
    const sql = this.ctx.storage.sql;
    const externalId = attestedExternalId(payload.placeId, payload.plugin, payload.subject);
    const thread = payload.plugin === "t3" && payload.subject.startsWith("thread-");
    const title = thread
      ? payload.labels?.["displayName"]?.replace(/\p{Bidi_Control}/gu, "").trim()
      : undefined;
    const stamp = Number(payload.labels?.["displayNameAt"]);
    const titleAt = Number.isSafeInteger(stamp) && stamp > 0 && stamp <= payload.exp ? stamp : 0;
    const { group } = payload;
    const groupId =
      group === undefined ? null : await attestedGroupId(payload.placeId, payload.plugin, group);
    const created = this.ctx.storage.transactionSync(() => {
      // Read again: another request may have made the leaf while the signature was checked.
      const graph = create ? loadGraph(sql) : unattendedGraph(sql);
      const found = findLeaf(graph, "place", externalId);
      if (found !== null && (!create || !title)) return { memberId: found, changeId: null };
      if (!create) return { memberId: null, changeId: null };
      if (pauseModeOf(sql) !== "off") return { memberId: found ?? ("paused" as const), changeId: null };
      const place = graph.cards.get(payload.placeId as CardId);
      const machineLeaf = findLeaf(graph, "place", payload.placeId);
      if (place === undefined || machineLeaf === null)
        throw new Error(`the attested place ${payload.placeId} has no card or leaf`);
      const memberId = found ?? (crypto.randomUUID() as MemberId);
      let name = `${payload.plugin}:${payload.subject} on ${cardTitle(place)}`;
      if (found !== null) {
        // Only a newer title event can replace a title. Token lifetime is independent.
        const body = store.getMember(sql, found)?.body;
        if (
          typeof body !== "object" ||
          body === null ||
          !("parentPlaceId" in body) ||
          body.parentPlaceId !== payload.placeId ||
          !("name" in body) ||
          typeof body.name !== "string" ||
          ("titleAt" in body && typeof body.titleAt === "number" && body.titleAt >= titleAt)
        )
          return { memberId, changeId: null };
        name = body.name;
      }
      const writer = new Writer(sql);
      writer.member(memberId, {
        member: {
          id: memberId,
          kind: "leaf",
          verifier: "place",
          externalId,
          body: { name, parentPlaceId: payload.placeId, ...(title ? { title, titleAt } : {}) },
        },
        memberIds: [],
      });
      if (found === null && groupId !== null && group !== undefined && !isRemovedAgent(sql, externalId)) {
        const set = store.getMember(sql, groupId);
        if (set !== null && set.kind !== "set") throw new Error(`member ${groupId} of a group is no set`);
        writer.member(groupId, {
          member: {
            id: groupId,
            kind: "set",
            body: set?.body ?? { name: attestedGroupName(payload.placeId, payload.plugin, group) },
          },
          memberIds: [...store.membersOf(sql, groupId), memberId],
        });
      }
      const now = Date.now();
      const label = thread ? threadName(cardTitle(place), title) : name;
      return {
        memberId,
        changeId: commit(
          sql,
          writer,
          { memberId: machineLeaf, gives: "member.attest" },
          `member.attest ${label}`,
          now,
          null,
        ),
      };
    });
    if (created.changeId !== null)
      this.publish([{ event: { type: "graph.changed", changeId: created.changeId }, to: "all" }]);
    return created.memberId;
  }

  /**
   * Card metadata, favicon and custom icon. A card that the caller cannot see reads as missing. `refresh=1`
   * skips the cache, for a caller who holds `control` on the card.
   */
  private async site(
    request: Request,
    graph: Graph,
    caller: Caller,
    route: SiteRoute,
    now: number,
  ): Promise<Response> {
    const viewer = caller.memberId;
    if (request.method !== "GET") return error(405, "invalid", "Read site metadata with GET.");
    const card = graph.cards.get(route.cardId as CardId);
    const audience = card === undefined ? null : effectiveAudience(graph, cardTarget(card.id), now);
    const admin = holdsTopRoom(graph, viewer, READ_MAP, now);
    const mine = audience?.grants.filter((grant) => callerLeaves(graph, viewer).has(grant.leafId)) ?? [];
    if (card === undefined || audience === null || !(admin || everyoneViews(audience) || mine.length > 0))
      return error(404, "not-found", `No card ${route.cardId}.`);
    const unread = viewReadRefusal(graph, caller, card.id, now);
    if (unread) return error(403, unread.code, unread.message);
    if (route.what === "icon") {
      const version = new URL(request.url).searchParams.get("v");
      const image =
        card.icon?.startsWith("image:") && version === card.icon
          ? cardIcon(this.ctx.storage.sql, card.id, card.icon)
          : null;
      return image ? faviconResponse(image, "private, no-store") : error(404, "not-found", "No such icon.");
    }
    const address = cardAddress(card);
    if (typeof address === "string") return error(404, "not-found", address);
    const refresh = route.what === "meta" && new URL(request.url).searchParams.get("refresh") === "1";
    // Full control only: a `control` Wire narrowed by `ops` (such as `secrets.read.<KEY>`) refreshes nothing.
    const controls = admin || mine.some((grant) => hasFullControl(grant) && grant.asks === null);
    if (refresh && !controls)
      return error(403, "refused", "Only a member who controls the card refreshes its metadata.");
    const sql = this.ctx.storage.sql;
    // A single-file site serves one R2 object at every path of its address (`hostContent`).
    const fileName = siteFile(card) ?? undefined;
    const known = refresh ? null : cachedMeta(sql, card.id, address.url.href, now);
    const meta =
      known ??
      (await refreshMeta(
        {
          sql,
          fetcher: this.siteFetch(),
          icons: this.releaseBucket(),
          own: () => ownFiles(sql, card, address.url.pathname),
          adminHost: this.deployment()?.host ?? null,
          now,
          ...(fileName === undefined
            ? {}
            : { servedType: () => this.objectType(singleFileKey(sql, card.id, fileName)) }),
        },
        card.id,
        address,
      ));
    if (known === null && !meta.frameable)
      await this.noteEmptySite(card.id).catch((cause: unknown) =>
        console.error(`v3 look for a file of the Site ${card.id} failed`, cause),
      );
    if (route.what === "meta")
      return Response.json(meta, { headers: { "cache-control": "private, no-store" } });
    const blob = meta.faviconUrl === null ? null : store.getBlob(sql, faviconBlobId(card.id));
    return blob === null ? error(404, "not-found", `Card ${card.id} has no favicon.`) : faviconResponse(blob);
  }

  /**
   * A card from before kitshn kept this state: its address shows nothing, so R2 tells whether a file ever arrived. If
   * the card changed during that look, the next one decides.
   */
  private async noteEmptySite(cardId: CardId): Promise<void> {
    const sql = this.ctx.storage.sql;
    const bucket = this.releaseBucket();
    /** Where the files of the card would be, or null for a card that has another state or is no such Site. */
    const place = () => {
      const card = store.getCard(sql, cardId);
      const workload = card?.capabilities["workload"]?.config;
      if (
        card?.placeId !== PLACE_EDGE_ID ||
        workload?.["driver"] !== "site" ||
        activeSiteRevision(sql, cardId) !== null ||
        isLibraryCard(sql, cardId) ||
        // A release that waits for its files compares the head with the one it started from.
        sql.exec("SELECT 1 FROM site_releases WHERE card_id=? LIMIT 1", cardId).toArray().length
      )
        return null;
      // A verified first upload moves the file to a key of its own.
      const file = workload["file"];
      return typeof file === "string" ? singleFileKey(sql, cardId, file) : cardPrefix(cardId);
    };
    const prefix = place();
    if (bucket === null || prefix === null) return;
    const { objects } = await bucket.list({ prefix, limit: 1 });
    if (objects.length > 0 || place() !== prefix) return;
    reserveSite(sql, cardId);
    this.publish([{ event: { type: "graph.changed", changeId: null }, to: "all" }]);
  }

  /** The connections, by their time, whose machine had its session host. A new connection or plan looks again. */
  private readonly sessionReady = new Map<CardId, number>();
  /**
   * Whether the session host of a machine is still on its way to Cloudflare. kitshn writes its DNS record last, after the
   * Access application and the tunnel route, and only once the machine reported the host. A record that Cloudflare
   * refused is no such wait. A machine that has been connected for some minutes costs no row, also after this object
   * slept, and any other one costs none once its record was there.
   */
  private sessionOpening(placeId: CardId): boolean {
    const config = this.cloudflare();
    const bridge = this.bridge();
    const host = config?.zone ? sessionHostname(placeId, config.zone) : null;
    if (!config || !bridge || host === null) return false;
    const since = bridge.connectedSince(placeId);
    if (since === null || Date.now() - since > SESSION_OPENING_MS) return false;
    if (this.sessionReady.get(placeId) === since) return false;
    const row = store.getCfObject(this.ctx.storage.sql, "dns", host);
    if (row?.applied != null) this.sessionReady.set(placeId, since);
    if (row?.applied != null || row?.error != null) return false;
    return config.tunnelOf(placeId) !== null && bridge.takesSessions(placeId);
  }

  /** What a card says while its session host is on its way. */
  private sessionWaits(graph: Graph) {
    return [...graph.cards.values()]
      .filter((card) => isMachineCard(card) && this.sessionOpening(card.id))
      .map(({ id }): [string, AddressWait] => [id, SESSION_OPENING]);
  }

  /**
   * Adds the direct route to the answer of a call: where the machine is, beside a Pass for it, and in `state.read` only
   * whether there is one. Here at the very end, after receipts and History, so nothing ever stores a local address. Both
   * also say while the session host is on its way (`opening`).
   */
  private withRoutes(request: Request, name: string, outcome: OpOutcome): OpOutcome {
    const bridge = this.bridge();
    const { result } = outcome;
    if (bridge === null || !result.ok || !isRecord(result.data)) return outcome;
    const { data } = result;
    const place = (id: unknown) => loadGraph(this.ctx.storage.sql).cards.get(id as CardId);
    const opening = (id: unknown) => (this.sessionOpening(id as CardId) ? { opening: true } : {});
    if (data["kind"] === "session") {
      const card = request.headers.has(LOCAL_ROUTE_HEADER) ? place(data["placeId"]) : undefined;
      const local = card && bridge.invite(card);
      const more = { ...(local ? { local } : {}), ...opening(data["placeId"]) };
      return { ...outcome, result: { ok: true, data: { ...data, ...more } } };
    }
    if (name !== "state.read" || !Array.isArray(data["places"])) return outcome;
    const places = (data["places"] as (typeof MachineInfo.Type)[]).map((machine) => {
      const card = machine.checkAllowed ? place(machine.placeId) : null;
      return {
        ...machine,
        ...(card ? { localRoute: bridge.localRoute(card) } : {}),
        ...opening(machine.placeId),
      };
    });
    return { ...outcome, result: { ok: true, data: { ...data, places } } };
  }

  /** `ui_layout` only: it never changes access, so it makes no Cloudflare call and no History entry. */
  private async putLayout(request: Request, graph: Graph, caller: Caller, now: number): Promise<Response> {
    const { sql } = this.ctx.storage;
    const body = await readJson(request);
    const write = Option.flatMap(body, Schema.decodeUnknownOption(LayoutWrite));
    if (Option.isNone(write)) return error(400, "invalid", "Send { screen, tiles } as JSON.");
    const { memberId, view } = caller;
    const screen = write.value.screen as CardId;
    const tiles = write.value.tiles as ViewTilesPatch;
    const card = graph.cards.get(screen);
    const scope = card && screenTiles(card);
    // The same answer for a card that is no Screen, so it tells nobody what is there.
    if (!scope || !arranges(sql, memberId, screen, now))
      return error(
        403,
        "refused",
        "Only somebody with control of this Screen can place its tiles. Ask an owner for control of the Screen.",
      );
    const place = { ...cardTarget(screen), level: "control", op: ARRANGE } as const;
    const seenBy = (id: MemberId) => {
      const { rooms, cards } = seenTargets(sql, id, now);
      return new Set([...rooms.map((each) => `room:${each.id}`), ...cards.map((each) => `card:${each.id}`)]);
    };
    // Whoever sees a part of the map changes only the places of that part, and so does a view.
    const seen = [memberId, ...(view ? [view] : [])].map(seenBy);
    if (!patchSeen(tiles, (target) => seen.every((keys) => keys.has(targetKey(target)))))
      return error(403, "refused", "One of these is not here any more, so nothing moved. Try again.");
    try {
      const asks = checkView(graph, caller, { requirements: [place] }, now);
      // No request can ask somebody else for this.
      if (asks !== null && asks.pending.length > 0)
        throw refused({
          reason: "view-asks-on-page",
          view: viewName(graph, view!, memberId),
          for: "approval",
        });
      if (asks !== null) askAtPage(graph, caller, movesTiles(graph, card, tiles, place), now);
    } catch (cause) {
      if (!(cause instanceof OpFailure)) throw cause;
      return Response.json({ ok: false, error: toOpError(cause) }, { status: STATUS[cause.code] });
    }
    const before = store.getLayout(sql, scope);
    const layout = patchTiles(decodeTiles(before), tiles) as unknown as store.Json;
    const text = JSON.stringify(layout);
    if (text.length > LAYOUT_MAX_CHARS)
      return error(400, "invalid", `A layout holds at most ${LAYOUT_MAX_CHARS} characters.`);
    // The same places again, such as from a second window, write nothing and wake nobody.
    if (text === JSON.stringify(before)) return Response.json({ ok: true, data: { scope } });
    store.putLayout(sql, scope, layout);
    // Whoever does not see a Screen hears nothing of it, except of the one that everybody starts with.
    const to = startScreen(graph.cards.values())?.id === screen ? "all" : { card: screen };
    this.publish([{ event: { type: "layout.changed", scope }, to }]);
    return Response.json({ ok: true, data: { scope } });
  }

  private holdsLocalPort(input: unknown): boolean {
    const id = isRecord(input) ? input["cardId"] : undefined;
    const card = typeof id === "string" ? store.getCard(this.ctx.storage.sql, id) : null;
    return card !== null && workloadDriver(card) === "local-port";
  }
  /**
   * A daemon reported other tunnel exposures (connect.ts): daemons get their new `reach`, and the alarm runs the
   * reconciler, which then pushes the `access` of the new Access applications.
   */
  private async exposuresChanged(): Promise<void> {
    this.pushGrants();
    if (this.cloudflare() === null) return;
    this.reconcileAgain = true;
    await this.scheduleAlarm(Date.now());
  }

  private recordOperation(name: string, source: OperationSource) {
    // An Action name belongs to a card. Keep only its built-in operation.
    const op = name.startsWith("action.") && isExecOp(name) ? "action.run" : name;
    try {
      this.operationUsage.record(this.ctx.storage.sql, op, source, Date.now());
    } catch (error) {
      // At the daily write limit, reads still work. A count that cannot be saved never stops the call.
      console.error("v3 use of an operation not saved", error);
    }
  }

  /** A read of a subscriber that several people approved with the subscription. The caller of this checked that. */
  private async coveredOp(memberId: MemberId, name: SubscriberRead, input: unknown): Promise<OpOutcome> {
    try {
      const registry = this.registry();
      const call = registry.prepare(name, input);
      const repoId = ownRepoOf(this.ctx.storage.sql, memberId, call);
      const caller = {
        memberId,
        passkey: false,
        preview: false,
        ...(repoId === null ? {} : { ownRepoId: repoId }),
      };
      const data = await registry.run(call, { caller, now: Date.now(), body: null });
      return { result: { ok: true, data }, events: [] };
    } catch (error) {
      return { result: { ok: false, error: toOpError(error) }, events: [] };
    }
  }

  private internalOp(caller: Caller, name: string, input: unknown) {
    this.recordOperation(name, "kitshn");
    return this.op(caller, name, input);
  }

  /** Runs one op, pushes its events, and moves the alarm for a timed Wire or for the reconciler. */
  async op(
    caller: Caller,
    name: string,
    input: unknown,
    body: ReadableStream<Uint8Array> | null = null,
    requestId?: string,
  ): Promise<OpOutcome> {
    return this.runOperation(caller, name, input, body, requestId);
  }

  /**
   * The login of the browser that makes this call, from its cookie, so a change on the map can ask for an approval and a
   * passkey together. Where the passkey alone is missing, the page asks for it as ever (`OperationRequest.page`).
   */
  private async pageLogin(
    request: Request,
    caller: Caller,
    name: string,
    input: unknown,
  ): Promise<OperationRequest | undefined> {
    // It asks nobody, so it needs no login.
    if (requestsPassive(input, name)) return undefined;
    const { headers } = request;
    const machine = [ATTEST_HEADER, PLUGIN_HEADER, CARD_CALL_HEADER].some((h) => headers.has(h));
    if (machine || caller.plugin || caller.preview || !hasLoginCookie(headers)) return undefined;
    const runtime = this.identityRuntime();
    const policy = runtime?.bindings.runtime;
    if (!runtime || !policy?.enabled()) return undefined;
    const { sessions } = runtime;
    const session = pageSession(request, sessions, caller.memberId);
    if (session === null) return undefined;
    if (name !== "pause.set") await inTime(prepareCall(sessions, name));
    return { ...operationRequest(sessions, policy, session), page: true };
  }

  /** Every call that comes over HTTP without `Kitshn-Identity`, so also every change on the map (`pageLogin`). */
  private async personOp(
    request: Request,
    caller: Caller,
    name: string,
    input: unknown,
    body: ReadableStream<Uint8Array> | null = null,
    requestId?: string,
  ): Promise<OpOutcome> {
    const page = await this.pageLogin(request, caller, name, input);
    const outcome = await this.runOperation(caller, name, input, body, requestId, page);
    // Most changes on the map open no request and change none.
    if (page && this.changedRequests.size > 0) {
      this.announceRequests(this.identityRuntime()!);
      await this.scheduleAlarm(null);
    }
    return outcome;
  }

  private async refusal(...[caller, call, approved]: Parameters<IntrospectSource["refusal"]>) {
    const limits = await this.mapLimits(this.registry());
    return refusalOf(this.ctx.storage, caller, call, approved, Date.now(), limits);
  }

  /** For a change of the map, and for the look at what would refuse it (`refusalOf`). */
  private async mapLimits(registry: Registry): Promise<MapLimits> {
    return {
      askKey: await this.askKey(),
      registry,
      zones: this.effectiveZones(),
      validateCardHostname: (host, managed, retainedSite, edge) =>
        this.validateCardHostname(host, managed, retainedSite, edge),
      checkSiteFiles: this.checkSiteFiles,
      capabilityRules: capabilityRulesFrom(this.bridge()?.allReports() ?? []),
    };
  }

  private async runOperation(
    caller: Caller,
    name: string,
    input: unknown,
    body: ReadableStream<Uint8Array> | null,
    requestId?: string,
    identityRequest?: OperationRequest,
  ): Promise<OpOutcome> {
    if (this.returned !== null) {
      const refusal = this.named(caller.memberId)
        ? waitsForResume(name, input, {
            reads:
              (isOpName(name) && kernelOps[name].read !== undefined) ||
              isStatsOp(name) ||
              this.registry().ops.get(name)?.op.read !== undefined,
            passkey: caller.passkey,
          })
        : ({ code: "refused", message: CLOSED_MESSAGE } as const);
      if (refusal !== null) return { result: { ok: false, error: refusal }, events: [] };
    }
    if (!identityRequest && requestsPassive(input, name))
      return runOp(this.ctx.storage, caller, name, input, Date.now(), {
        passive: true,
        registry: this.registry(),
        body,
      });
    await this.lookUpNames(caller, name, input);
    const exec = this.execRuntime();
    const bridge = this.bridge();
    const registry = this.registryFor(name, input, caller);
    const limits = await this.mapLimits(registry);
    let recipeCapabilityDropped = false;
    const ran = await runOp(this.ctx.storage, caller, name, input, Date.now(), {
      ...limits,
      requestId,
      ...(identityRequest ? { identityRequest } : {}),
      requestStatus: async (viewer, id) => {
        const combined = this.combined();
        return combined && requestStatus(combined.hooks, viewer, id, this.deployment()?.host ?? null);
      },
      off: this.offOnce,
      turns: this.turns,
      combined: () => this.deployRequests(identityRequest?.login),
      body,
      publish: (events) => this.publish(events),
      machineStatus: (placeId) => this.machineStatus(placeId),
      restartsRun: ({ repoId, runId }) => this.workflowRun(repoId, runId) !== null,
      onRestart: () => {
        // Before anything waits, so an object that stops now still wakes for it.
        this.planInBackground(null);
        this.restartRuns();
      },
      restartPages: (id, authorize) => this.restartPages(id, authorize),
      onJobDone: (job) => this.jobDone(job),
      host: this.deployment()?.host ?? null,
      ...(exec === undefined ? {} : { exec }),
      httpActions: this.httpActionRuntime(),
      ...(bridge === null
        ? {}
        : { stats: { connected: (placeId) => bridge.connected(placeId), stats: bridge.stats } }),
      events: {
        engine: this.events(),
        isOnline: (placeId) => this.machineStatus(placeId).online,
        canRunRecipes: (placeId) =>
          this.machineStatus(placeId).online && !(bridge?.declinedRecipes(placeId) ?? false),
        takesRuns: (placeId) => bridge?.takesRuns(placeId) ?? true,
        updatesFirst: (placeId) => bridge?.updatesFirst(placeId) ?? false,
        // An end that comes twice finds its check told already, and nothing would take the log out of memory.
        onPrinted: (run, printed) => {
          if (printed === null) this.printed.delete(run);
          else if (this.checkDue() !== null) this.printed.set(run, printed);
        },
        onRecipeCapability: (placeId, pinnedRecipes) => {
          if (bridge?.setPinnedRecipes(placeId, pinnedRecipes)) recipeCapabilityDropped = true;
        },
        runAs: (memberId, op, opInput) => this.internalOp(subscriberCaller(memberId), op, opInput),
        runCovered: (memberId, op, opInput) => this.coveredOp(memberId, op, opInput),
      },
      joinsMachines: this.accountApi() !== null,
      unknownDomain: (host, mayAdd) => this.unknownDomain(host, mayAdd),
    });
    const outcome = this.saysWhyMissing(caller, name, input, ran);
    if (name === "machine.join" && outcome.result.ok) {
      const { placeId, cutOff } = input as OpInput<"machine.join">;
      if (placeId !== undefined && cutOff === true) {
        this.bridge()?.disconnect(placeId);
        // A lost computer must not wait for the alarm, which reconciles first. The alarm tries again what fails here.
        this.ctx.waitUntil(cleanJoins(this.ctx.storage.sql, this.accountApi(), Date.now()));
      }
    }
    // Subscriptions have audit records, not graph patches. Only their event projection changed.
    if (
      name.startsWith("subscriptions.") &&
      outcome.events.some(({ event }) => event.type === "graph.changed") &&
      bridge
    )
      this.ctx.waitUntil(bridge.pushSubscriptions(loadGraph(this.ctx.storage.sql), Date.now()));
    if (name === "pause.set") {
      this.returned = awaitsResume(this.ctx.storage.sql);
      // No copy left during the Pause.
      if (outcome.result.ok) this.copies.wakeMachine();
    }
    const impact = this.impactOf(outcome.events);
    this.publish(outcome.events, impact);
    if (name === "files.delete") this.startPages();
    for (const { event } of outcome.events)
      if (event.type === "ask.created") this.pushLater(`Ask ${event.askId}`, () => this.pushAsk(event.askId));
    this.notifyEnded();
    if (outcome.storedAskReference || (caller.siteAction && !outcome.result.ok))
      await this.scheduleAlarm(null);
    // A receipt for an unchanged graph operation is covered by the daily sweep.
    if (
      outcome.result.ok &&
      (outcome.events.some(({ event }) => event.type !== "ask.used") ||
        (tracks(name, { registry }) && !unchanged(outcome.result.data)) ||
        (name.startsWith("release.") && name !== "release.upload" && !registry.ops.get(name)?.op.read) ||
        recipeCapabilityDropped ||
        (isEventOpName(name) &&
          !eventOps[name].read &&
          outcome.due === undefined &&
          !keepsLease(name, input, outcome.result.data)))
    ) {
      if (startsDeliveries(name, outcome.result.data) || recipeCapabilityDropped) this.deliveriesDue();
      // End takes the address of a local port away as well.
      if (name === "card.look_end" && this.holdsLocalPort(input)) await this.exposuresChanged();
      // The app that a hook called lets it in no more.
      if (name === "card.look_end" && String((input as { action?: unknown }).action).startsWith(hookName("")))
        this.ctx.waitUntil(this.reconcileSoon());
      const reconcile = (impact === null || !!impact?.cloudflare) && this.cloudflare() !== null;
      if (reconcile) this.reconcileAgain = true;
      // The reconciler runs only in the alarm, so two runs never interleave their Cloudflare calls.
      await this.scheduleAlarm(reconcile ? Date.now() : null);
    } else await this.planBy(outcome.due ?? null);
    if (name === "machine.join" && outcome.result.ok) {
      // The Access service token propagates while the user copies and runs the join command. It comes last: nothing that
      // the change ends, such as a Session of a lost computer, waits for Cloudflare.
      const { token } = outcome.result.data as OpOutput<"machine.join">;
      if (token !== null) await prewarmJoin(this.ctx.storage, this.accountApi(), token, Date.now());
      // A code that ends unused leaves this token for the alarm.
      await this.scheduleAlarm(null);
    }
    if (outcome.result.ok && subscribesToGitHub(name, input)) {
      // After the commit. The alarm repeats what gets lost here.
      const data = outcome.result.data as { readonly changed?: number };
      const github = await this.githubHook.subscribed(caller.memberId, data.changed !== 0);
      if (github.length > 0) return { ...outcome, result: { ok: true, data: { ...data, github } } };
    }
    if (outcome.result.ok && name === "subscriptions.list") {
      const data = outcome.result.data as EventOpOutput<"subscriptions.list">;
      const ids = new Set(data.subscriptions.map(({ id }) => id));
      const github = await this.githubHook.listed(caller.memberId, ids);
      if (github.length > 0) return { ...outcome, result: { ok: true, data: { ...data, github } } };
    }
    return outcome;
  }

  /** Undefined means no graph event. Null means its scope is unknown. */
  private impactOf(broadcasts: readonly Broadcast[]) {
    const changes = broadcasts.flatMap(({ event }) =>
      event.type === "graph.changed" ? [event.changeId] : [],
    );
    if (!changes.length) return undefined;
    return changes.length === 1 ? projectionImpact(this.ctx.storage.sql, changes[0] ?? null) : null;
  }

  /**
   * Sends events to open tabs, and the new grant tables to daemons after a graph change. Public, so plugins (for
   * example `job.updated`) push through the same sockets. Every job state passes here, so a job that failed also
   * goes to the push devices of the people who see it.
   */
  publish(broadcasts: readonly Broadcast[], impact = this.impactOf(broadcasts)): void {
    if (impact !== undefined) {
      const looks = this.endLooks();
      if (looks) impact = null;
      this.startPages();
      const told = broadcasts.flatMap(({ event, to }) => (event.type === "graph.changed" ? [to] : []));
      // Some events are only for the people of one request.
      const members = told.flatMap((to) => (to !== "all" && isMembers(to) ? [to] : []));
      const map = looks || members.length < told.length;
      invalidate(this.ctx, this.identityRuntime(), map ? "map" : { requests: [], members: members.flat() });
      const sql = this.ctx.storage.sql;
      if (!impact) this.eventsOnce?.invalidate();
      if (!impact || impact.grants || impact.schedules) {
        const snapshot = unattendedGraph(sql);
        if (!impact || impact.grants) this.pushGrants(externalFacts(sql));
        if (!impact || impact.sites.size)
          this.disconnectActiveSites(snapshot, impact?.sites, impact?.previouslyLive);
        if (!impact || impact.schedules) this.syncActionSchedules(snapshot);
      }
    }
    for (const { event } of broadcasts) {
      if (event.type !== "job.updated") continue;
      const asked = event.kind === "exec.run" || event.kind === "action";
      const progress =
        asked && store.identityEnabled(this.ctx.storage.sql)
          ? store.getJob(this.ctx.storage.sql, event.jobId)?.progress
          : null;
      // The page of the request that started it says how it goes.
      if (isRecord(progress) && typeof progress["request"] === "string")
        invalidate(this.ctx, this.identityRuntime(), { requests: [progress["request"]], members: [] });
      if ((ACTIVE_JOB_STATES as readonly string[]).includes(event.state)) continue;
      // A run of an event pushes once, at the end of its delivery.
      const told = this.actionJobEnded(event.jobId);
      const quiet = told !== null || runOfJob(event.jobId) !== null;
      const lost = event.state === "lost" && (event.kind === "backup" || event.kind === "restore");
      if ((event.state === "failed" || lost) && !quiet)
        this.pushLater(`the failed job ${event.jobId}`, () => this.pushFailedJob(event.jobId));
      // An Action that runs by itself tells of a lost run as of any other failure.
      if (!(told === "by-itself" && event.state === "lost"))
        this.pushLater(`the end of job ${event.jobId}`, () => this.pushJobEnd(event.jobId));
      // The Job id is the event id, so a second broadcast of the same end reaches no subscriber twice.
      this.jobEnded(event.jobId);
    }
    this.broadcast(broadcasts);
  }
  private broadcast(broadcasts: readonly Broadcast[]) {
    const audience = liveAudience(this.ctx.storage.sql);
    const viewerOf = this.personOfTab;
    for (const { event, to } of broadcasts) {
      const now = Date.now();
      const sockets =
        to === "all"
          ? this.ctx.getWebSockets(TAB_TAG)
          : isMembers(to)
            ? [...new Set(to.flatMap((id) => this.ctx.getWebSockets(id)))]
            : this.ctx.getWebSockets(TAB_TAG).filter((socket) => {
                const viewer = viewerOf(socket);
                return viewer !== undefined && audience.has(to, viewer, now);
              });
      if (sockets.length === 0) continue;
      const connection =
        event.type === "place.connection"
          ? event.connection
          : event.type === "place.status"
            ? event.status?.connection
            : undefined;
      const message = JSON.stringify(event satisfies LiveEvent);
      let messageFor = (_viewer: MemberId | undefined) => message;
      if (connection !== undefined && "placeId" in event) {
        // Each viewer gets the part of it that they may know.
        const known = audience.mapped();
        const connectionFor = this.connectionsFor(event.placeId as CardId, connection, now);
        messageFor = (viewer) => {
          if (viewer === undefined) return message;
          const visible = connectionFor(known, viewer);
          return JSON.stringify(
            event.type === "place.status"
              ? { ...event, status: { ...event.status, connection: visible } }
              : { ...event, connection: visible },
          );
        };
      }
      if (event.type === "card.issue" && event.issues.some((issue) => issue.advice)) {
        const bare = JSON.stringify({
          ...event,
          issues: event.issues.map(withoutAdvice),
        } satisfies LiveEvent);
        messageFor = (viewer) =>
          viewer !== undefined && audience.controls(viewer, event.cardId as CardId, now) ? message : bare;
      }
      for (const socket of sockets) {
        try {
          socket.send(messageFor(viewerOf(socket)));
        } catch (sendError) {
          // A tab that closed meanwhile misses the event; it reads fresh state when it opens again.
          console.warn("v3 live event not sent", sendError);
        }
      }
    }
  }

  /**
   * K-706: a failed push is logged; the next graph change or reconnect sends the table again. `waitUntil` keeps the
   * object awake until the push ends, so a request that ends first never cuts it off.
   */
  private pushGrants(snapshot?: Graph, reconciled = false): void {
    const bridge = this.bridge();
    if (bridge === null) return;
    const sql = this.ctx.storage.sql;
    this.ctx.waitUntil(
      bridge
        .pushGrants(snapshot ?? externalFacts(sql), Date.now(), reconciled)
        .catch((pushError: unknown) => {
          console.error("v3 grant push failed", pushError);
        }),
    );
  }

  /**
   * Ends each look that no longer holds, for good: nobody who takes access away expects it back because somebody undoes
   * another change. Whether it ended one.
   */
  private endLooks(): boolean {
    const { sql } = this.ctx.storage;
    const now = Date.now();
    // With combined approvals off nothing holds.
    const on = this.deployRequests() !== null;
    const over = looksToEnd(sql, now).filter(({ id }) => !on || !this.sessionHolds(allOf(id), now));
    for (const { id } of over) lookEnds(sql, id, now);
    // A code that lost an approval never works again, also when somebody gives it back.
    for (const request of codeRequests(sql))
      if (!codeHolds(sql, request, now, (id) => on && this.sessionHolds(allOf(id), now)))
        endCode(sql, request, now);
    // Its address goes away with it.
    if (over.some(({ terminal }) => terminal === "localhost.share"))
      this.ctx.waitUntil(
        this.exposuresChanged().catch((scheduleError: unknown) => {
          console.error("v3 end of a local port not reconciled", scheduleError);
        }),
      );
    const stopped = endLostStanding(sql, now, {
      parts: (id) => {
        try {
          return this.deployRequests()?.parts(id, now) ?? null;
        } catch (error) {
          // An error is no answer, so it ends nothing. This prepares what is missing, and then looks again.
          this.sessionHolds(allOf(id), now);
          throw error;
        }
      },
      paused: pauseModeOf(sql) !== "off",
      named: () => {
        const named = Map.groupBy(
          [
            ...approvedActions(sql, loadGraph(sql), now),
            ...approvedPreviews(loadGraph(sql)),
            ...this.events().approved(() => unattendedGraph(sql), now),
            ...approvedEntries(sql, loadGraph(sql), () => unattendedGraph(sql), now),
          ],
          ({ request }) => request,
        );
        // What a deploy brings is not on the card yet.
        for (const id of [...startedOn(sql), ...releasesOn(sql)]) if (!named.has(id)) named.set(id, []);
        return named;
      },
    });
    const previews = endPreviews(sql);
    const rights = dropAppRights(sql, now);
    if (on) this.events().dropEnded(now);
    return over.length > 0 || stopped || previews || rights;
  }

  /** Subclasses with a `SITE_DO` binding override this to delete the `SiteDO` data and R2 uploads of a card. */
  protected purgeSite(_cardId: CardId, _moved = false): Promise<void> {
    return Promise.resolve();
  }

  /**
   * Purges the deleted site cards whose Undo window ended at `now`, and forgets the markers of cards that came back.
   * The alarm calls it; tests call it with a chosen time. A failed purge keeps its marker, so the alarm retries.
   */
  async purgeDeletedSites(now: number): Promise<string[]> {
    const sql = this.ctx.storage.sql;
    const purged: string[] = [];
    // The copy at Cloudflare of a Site that moved. One that stays by a failure is tried again.
    for (const cardId of dueMovedCopies(sql, now))
      await this.purgeSite(cardId, true).then(
        () => forgetMovedCopy(sql, cardId),
        (error: unknown) => console.error(`v3 old copy of ${cardId} not purged; it runs again`, error),
      );
    for (const { cardId } of sitesToPurge(sql, now)) {
      if (this.releaseBucket() && pagesPending(sql, cardId, now)) continue;
      if (!claimSitePurge(sql, cardId, now)) continue;
      try {
        await this.purgeSite(cardId as CardId);
      } catch (purgeError) {
        console.error(`v3 deleted site ${cardId} not purged; it runs again`, purgeError);
        continue;
      }
      forgetPurgedSite(sql, cardId);
      this.goBacks.forget(cardId);
      forgetBlocks(sql, cardId as CardId);
      sql.exec("DELETE FROM site_drops WHERE card_id=?", cardId);
      sql.exec("DELETE FROM site_heads WHERE card_id=?", cardId);
      forgetPublished(sql, cardId);
      purged.push(cardId);
    }
    return purged;
  }

  private readonly siteUploads = new Map<string, number>();
  private readonly turns = new Map<string, Promise<unknown>>();

  /** Removes the older versions of the Sites that are due at `now`. The alarm calls it; tests choose the time. */
  async pruneReleases(now: number, calls?: number): Promise<void> {
    const bucket = this.releaseBucket();
    if (bucket)
      await pruneSites(
        this.ctx.storage.sql,
        bucket,
        this.siteUploads,
        now,
        (card) => this.deleteEmptyPage(card),
        calls,
      );
  }

  /** In History as a change of the Member that asked for the page. */
  private deleteEmptyPage(card: store.Card): void {
    const sql = this.ctx.storage.sql;
    const { caller } = sql
      .exec<{ caller: MemberId }>("SELECT caller FROM site_drops WHERE card_id=? LIMIT 1", card.id)
      .one();
    const changeId = this.ctx.storage.transactionSync(() => {
      const writer = new Writer(sql);
      writer.card(card.id, null);
      // Without its request the Card is nobody's page. So it stays when Undo brings it back.
      sql.exec("DELETE FROM site_drops WHERE card_id=?", card.id);
      return commit(sql, writer, caller, `card.delete ${cardTitle(card)} ${card.id}`, Date.now(), null);
    });
    this.publish([{ event: { type: "graph.changed", changeId }, to: "all" }]);
  }

  /** Subclasses with a `SITE_DO` binding override this to close live sockets on Lockdown or grant changes. */
  protected closeSiteSockets(_cardId: CardId, _onlyAnonymous: boolean): Promise<void> {
    return Promise.resolve();
  }

  /**
   * Disconnects open `/_kitshn/live` sockets on active `site` cards after a graph or pause change so Lockdown and
   * Wire revocations take effect immediately. Only touches cards with socket features, keeping plain sites lazy.
   */
  private disconnectActiveSites(
    graph: Graph,
    affected?: ReadonlySet<CardId>,
    previouslyLive?: ReadonlySet<CardId>,
  ): void {
    const sql = this.ctx.storage.sql;
    const ids = new Set<CardId>(previouslyLive);
    for (const card of graph.cards.values())
      if (
        (!affected || affected.has(card.id)) &&
        workloadDriver(card) === "site" &&
        hasSiteSockets(activeConfigOf(card))
      )
        ids.add(card.id);
    if (!affected)
      for (const deleted of deletedSites(sql)) if (deleted.hadLive) ids.add(deleted.cardId as CardId);
    if (ids.size === 0) return;
    this.ctx.waitUntil(
      Promise.all(
        [...ids].map((cardId) =>
          this.closeSiteSockets(cardId, false).catch((error: unknown) => {
            console.error(`v3 site ${cardId} socket close failed`, error);
          }),
        ),
      ),
    );
  }

  private isDaemon(socket: WebSocket): boolean {
    return this.ctx.getTags(socket).includes(DAEMON_TAG);
  }

  private pageStop: { id: string; closesAt: number } | null = null;
  private async restartPages(id: string, authorize: () => void) {
    const bucket = this.releaseBucket();
    if (!bucket) throw new OpFailure("offline", "Site storage is unavailable.");
    const { sql } = this.ctx.storage;
    try {
      await this.syncPages();
      this.ctx.storage.transactionSync(() => {
        if (store.getMeta(sql, "page_rebuild") !== id) {
          sql.exec("UPDATE public_pages SET due=0 WHERE state='live'");
          store.putMeta(sql, "page_rebuild", id);
        }
        sql.exec("UPDATE public_pages SET due=0 WHERE state IN ('writing','closing')");
      });
      await this.syncPages();
      await this.scheduleAlarm(null);
      const prior = await control(bucket);
      if (!prior?.value.stopped || prior.value.id !== id)
        throw new OpFailure("refused", "The stop changed. Reload the map.");
      if (
        dirtyPages(sql) ||
        sql
          .exec(
            "SELECT 1 FROM public_pages WHERE state IN ('writing','closing') OR (state='live' AND until_ms<=?) LIMIT 1",
            Date.now(),
          )
          .toArray().length
      )
        throw new OpFailure("offline", "Some pages are still updating. Try again after they finish.");
      authorize();
      if (!(await replaceControl(bucket, prior, { ...prior.value, stopped: false })))
        throw new OpFailure("refused", "The stop changed. Reload the map.");
      this.pageStop = null;
    } catch (error) {
      if (error instanceof OpFailure || dailyLimit(error)) throw error;
      throw new OpFailure("offline", "Could not confirm the restart. Reload the map to check.");
    }
  }

  private readonly pages = new PageWriter();
  private async syncPages() {
    const bucket = this.releaseBucket();
    if (!bucket) return;
    await this.pages.sync(this.ctx.storage, bucket, () =>
      this.broadcast([{ event: { type: "graph.changed", changeId: null }, to: "all" }]),
    );
  }

  private startPages(starting = false) {
    if (!this.releaseBucket() || !dirtyPages(this.ctx.storage.sql)) return;
    const running = this.syncPages();
    if (!starting) this.planInBackground(null);
    this.ctx.waitUntil(
      running
        .catch((error) => console.error("Public pages will retry", error))
        .finally(() => {
          if (!starting || (nextPage(this.ctx.storage.sql) ?? Infinity) < this.alarmBy)
            this.planInBackground(null);
        }),
    );
  }

  private planInBackground(due: number | null) {
    this.ctx.waitUntil(
      this.scheduleAlarm(due).catch((error: unknown) => {
        console.error("v3 alarm not scheduled", error);
      }),
    );
  }

  private alarmSettings = "";
  private alarmBy = Infinity;

  // Keep the earliest promised time through a sweep, even when a concurrent request
  // arms a later alarm. Only the completed sweep can retire the old deadline.
  private promiseAlarm(by: number, completed = false) {
    if (completed || by < this.alarmBy) this.alarmBy = by;
    const { at, revision } = this.reconciled;
    const owed = this.serving || this.alarmOwed === "unknown" ? [] : [this.alarmOwed ?? "", at, revision];
    const promise = [this.alarmSettings, this.alarmBy, ...owed].join(":");
    if (promise === this.promised) return;
    store.putMeta(this.ctx.storage.sql, store.ALARM_SETTINGS_KEY, promise);
    this.promised = promise;
  }
  /** The row of the promised alarm, as this instance wrote or read it. */
  private promised = "";

  private async repairAlarm(before: number) {
    const { sql } = this.ctx.storage;
    const unchanged = before === store.totalChanges(sql);
    this.startPages(true);
    const config = this.createCloudflare();
    const account = this.accountApi() !== null;
    // Same-release configuration changes can enable work. Record capabilities, never credentials.
    this.alarmSettings = digest(
      JSON.stringify([
        this.deployment()?.version,
        // Another secret, such as the token for Cloudflare, makes another deployment of the same version.
        this.deployment()?.id,
        Object.keys(this.env ?? {}).sort(),
        this.backupKey() !== null,
        account,
        this.dropBucket() !== null,
        this.releaseBucket() !== null,
        this.usageAnalytics() !== null,
        this.identityBindings() !== null,
        config !== null,
        this.zones(),
      ]),
    );
    const promised = store.getMeta(sql, store.ALARM_SETTINGS_KEY) ?? "";
    const [settings, time, owed, at, revision] = promised.split(":");
    const by = Number(time);
    if (settings === this.alarmSettings && Number.isFinite(by)) {
      this.alarmBy = by;
      this.promised = promised;
      // A change of the map plans its run in the same step. If the object stopped between the two, the revision says so.
      if (revision !== undefined && revision === this.mapState()) {
        this.alarmOwed = owed === "" ? null : Number(owed);
        this.reconciled = { at: Number(at), revision };
      }
      const armed = await this.ctx.storage.getAlarm();
      if (armed !== null && unchanged && (!this.releaseBucket() || armed <= (nextPage(sql) ?? Infinity))) {
        const expiry = store.nextWireExpiry(sql);
        if (armed <= by && (expiry === null || expiry >= armed)) return;
        // Keep a short scheduled retry for an expired Wire, but never skip a future deadline.
        const now = Date.now();
        if (expiry !== null && expiry <= now && armed <= now + ALARM_RETRY_MS && (by <= now || by >= armed))
          return;
      }
    }
    // A new version of kitshn can finish what the one before left, so it looks at once.
    // So does one with another token for Cloudflare, which can end what Cloudflare refused.
    if (settings !== this.alarmSettings && (endCfWaits(sql, Date.now()) || unconfirmed(sql).length > 0))
      return this.scheduleAlarm(Date.now());
    // Only repair needs to rediscover provider waits. A full run supplies its
    // retries directly, and a normal wake already has their promised deadline.
    let repairBy = Number.isFinite(by) ? by : Infinity;
    if (config) {
      const retry = sql
        .exec<{ retry_at: number }>(
          `SELECT retry_at FROM cf_objects WHERE retry_at IS NOT NULL AND ${NOT_FOR_APPS} ORDER BY retry_at LIMIT 1`,
        )
        .toArray()[0];
      if (retry) repairBy = Math.min(repairBy, retry.retry_at);
      for (const wait of Object.values(cfWaits(sql))) repairBy = Math.min(repairBy, wait.retryAt);
      if (account && (config.zoneId || config.extraZones?.length || this.addedZones().length))
        for (const wait of Object.values(this.tokenWaits())) repairBy = Math.min(repairBy, wait.retryAt);
    }
    await this.scheduleAlarm(null, { repairBy });
  }

  /**
   * Sets the one alarm to the next due time: `due` (a retry or a reconciler run), now while a reconciler run is
   * owed (`reconcileAgain`), the next timed Wire, the next daily backup run, the next measure of the bucket, the next scheduled Action, the next due
   * delivery (`EventEngine.nextDue`), or the end of the grace time of an offline machine. It only ever moves the alarm earlier: a due alarm may already be dispatching to `alarm()`, and
   * moving it later cancels that dispatch. Inside `alarm()`, `getAlarm` reads null unless something set it during
   * the run, so the run still sets its next time. A Wire expiry that is already past waits for `due`, so an expiry
   * that keeps failing cannot spin the alarm. The daily run counts only with backups on and a card to back up, so
   * an object without backups never wakes for it.
   */
  private async scheduleAlarm(
    requested: number | null,
    { completed = false, repairBy = Infinity } = {},
  ): Promise<void> {
    const now = Date.now();
    const due = this.reconcileAgain ? Math.min(requested ?? now, now) : requested;
    if (due !== null && this.alarmOwed !== "unknown")
      this.alarmOwed = this.alarmOwed === null ? due : Math.min(this.alarmOwed, due);
    let planned;
    try {
      planned = sampleSql(this.ctx.storage.sql, "alarm.schedule", (sql) => this.nextAlarm(sql, now, due));
    } catch (error) {
      this.promiseAlarm(now);
      throw error;
    }
    // A stored deadline bounds the new plan without suppressing overdue Wire expiry like a retry.
    const next = Math.min(planned ?? Infinity, repairBy);
    if (!Number.isFinite(next)) return;
    // Save before yielding. If either storage call fails or the object stops,
    // the next wake can compare the actual alarm with the promised deadline.
    this.promiseAlarm(next, completed);
    const current = await this.ctx.storage.getAlarm();
    if (current === null || next < current) await this.ctx.storage.setAlarm(next);
  }

  /**
   * For work that made only one time due, or none (null). Each alarm plans everything again at its end, so one that comes
   * by then covers it, and nothing has to be read. A time that passed covers nothing: that alarm runs now, and can have
   * made its plan already. When it is not sure, it plans before it waits for anything, as `scheduleAlarm` does.
   */
  private async planBy(due: number | null): Promise<void> {
    if (due === null) return;
    if (this.alarmBy > Date.now() && this.alarmBy <= due) {
      const alarm = await this.ctx.storage.getAlarm();
      if (alarm !== null && alarm <= due) return;
    }
    await this.scheduleAlarm(null);
  }

  /**
   * `late` stands for a deadline that the last run already served in vain: it waits a retry time, so it cannot spin. One
   * that passed after that run began had no try yet, so the alarm comes now. After a restart nobody knows the last run,
   * and one alarm at once finds out.
   */
  private nextAlarm(
    sql: SqlStorage,
    now: number,
    due: number | null,
    usage = true,
    late = now + ALARM_RETRY_MS,
  ): number | null {
    const expiry = store.nextWireExpiry(sql);
    // An offline push that is past due runs with the alarm that is due now; a step that keeps failing waits a
    // retry time, so it cannot spin the alarm. A bad row must not fail unrelated scheduling.
    let offline: number | null = null;
    try {
      const times = [nextOfflineDue(sql), nextQuietEnd(sql)].filter((time) => time !== null);
      offline = times.length === 0 ? null : Math.min(...times);
    } catch (offlineError) {
      console.error("v3 offline episodes not read", offlineError);
    }
    // A5: an expired Pass that no daemon redeemed ends its Job, so the Job never stays queued.
    const pass = store.nextPassExpiry(sql);
    const passkeyCli = nextPasskeyCliExpiry(sql);
    // Skip join-orphan wakeups when no Cloudflare account API is configured, so missing credentials never spin alarms.
    const join = this.accountApi() !== null ? nextJoinDue(sql) : null;
    const purge = nextSitePurge(sql);
    const pages = this.releaseBucket() ? nextPage(sql) : null;
    const prune = this.releaseBucket() === null ? null : nextPrune(sql);
    const drop = this.dropBucket() === null ? null : nextDropDue(sql, now);
    const goBack = this.goBacks.nextDue();
    const restart = nextRestart(sql);
    const look = looksToEnd(sql, now).reduce((min, { until }) => Math.min(min, until), Infinity);
    // K-1817: the daily backup is a row of `action_schedules`, there only while backups are on with a card to back up.
    syncBackupSchedule(sql, this.backups() !== null && hasDailyBackupCards(sql), now);
    // A past-due run that the last step left (more than one batch) waits a retry time, so it cannot spin the alarm.
    const action = nextScheduleAt(sql);
    const measure = this.measureDue(sql);
    // The next key that crosses a stage of its expiry, or now for a row to bring up to date (expiry.ts).
    let keys: number | null = null;
    try {
      keys = nextExpiryDue(sql, now);
    } catch (expiryError) {
      console.error("v3 key expiry not read", expiryError);
    }
    // A lease that runs out, a retry, snooze or debounce that comes due, or a delivery past its startTimeout.
    const delivery = this.events().nextDue(now);
    // One that is new, or whose time passed in vain, waits a retry time. An op that brings one plans its own alarm.
    let settings: number | null = null;
    try {
      for (const { retryAt } of store.waitingSettings(sql))
        settings = Math.min(settings ?? Infinity, retryAt ?? 0);
    } catch (settingsError) {
      console.error("v3 settings of Sites not read", settingsError);
    }
    const switchDue = identitySwitchDue(sql);
    const identity = this.identityRuntime();
    const sessionDue = identity?.sessions.nextExpiry() ?? null;
    const syncPending = identity && store.getMeta(sql, SHARING_SYNC_KEY) !== null;
    const requestDue = identity?.requests?.nextDue() ?? null;
    const github = this.githubHook.nextDue();
    const check = this.checkDue();
    const promptDue =
      identity?.requests?.deliveries && identity.bindings.runtime?.enabled() ? nextPromptDue(sql) : null;
    const next = (time: number | null, served = this.alarmBegan) =>
      time === null || time > now ? time : time > served ? now : late;
    const times = [
      next(switchDue),
      syncPending ? (due ?? late) : null,
      next(promptDue),
      next(sessionDue),
      next(requestDue),
      nextReceiptSweep(sql, now),
      Math.max(late, store.nextRetention(sql, now)),
      next(delivery),
      next(action),
      // These two say `now` for work of an unknown age, so they always wait.
      next(keys, now),
      next(drop, now),
      next(measure),
      next(github),
      next(check),
      next(purge),
      next(this.handoverDue),
      next(settings),
      // Without the usage tick, the caller knows of a look only after a full run. The check of a new kitshn reads little.
      next(usage ? this.nextReleaseLook(sql) : (this.releaseLook ?? null)),
      next(goBack),
      next(restart),
      next(Number.isFinite(look) ? look : null),
      ...this.nextForApps(sql).map((time) => next(time)),
      next(pages),
      next(prune),
      due,
      // An owed run also ends an expired Wire. A wake that would do without that run must still see the Wire.
      expiry !== null && (due === null || expiry > now || late <= now) ? expiry : null,
      next(offline),
      next(pass),
      next(passkeyCli),
      join,
      usage ? this.usageDue(sql) : null,
    ].filter((time): time is number => time !== null);
    return times.length === 0 ? null : Math.min(...times);
  }

  /**
   * RPC of the Worker for `/deploy/check`: whether this version of the kernel does its work. A throw means that the
   * map does not load. It writes nothing.
   */
  updateCheck(...args: Parameters<KitshnV3["updateCheckServed"]>) {
    return this.usage.run("update.check", null, () => this.updateCheckServed(...args));
  }

  private async updateCheckServed() {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    const graph = loadGraph(sql);
    // The same answer that the map of an owner gets. A new kitshn has no owner before the first visit.
    const owner = [...graph.members.values()].find(
      ({ id, kind }) => kind === "leaf" && holdsTopRoom(graph, id, READ_MAP, now),
    );
    if (owner) await this.mapResponse(sql, graph, owner.id, now).body?.cancel();
    const machines = this.bridge()?.machines() ?? { connected: 0, reached: 0 };
    const pages = sql
      .exec<{ host: string }>(
        // A page that is written again still answers.
        "SELECT host FROM public_pages WHERE host!='' AND state IN ('live','writing') AND until_ms>? ORDER BY host",
        now,
      )
      .toArray()
      .map(({ host }) => host);
    const due = this.nextAlarm(sql, now, null, false);
    const alarm = due === null || this.alarmRuns || (await this.ctx.storage.getAlarm()) !== null;
    return { version: this.deployment()?.id ?? null, alarm, ...machines, pages };
  }

  /** One reconciler run; the expired Wires make it the K-409 run. Returns its next retry time. */
  private async reconcile(now: number, expired: readonly TimedWire[]): Promise<number | null> {
    const config = this.cloudflare();
    const sql = this.ctx.storage.sql;
    if (config === null) {
      if (expired.length && needsAccessRevocation(sql, expired))
        throw new Error("K-409: Cloudflare is unavailable for session revocation");
      return null;
    }
    if (this.retryWorkerRoutes.size > 0) {
      const pending = [...this.retryWorkerRoutes];
      this.unlessRefused("new try of a Worker route", () => {
        this.clearWorkerRouteBackoff(pending);
        this.retryWorkerRoutes.clear();
      });
    }
    if (holdsSignedInWire(loadGraph(sql), now)) await this.countSeatsNow(now, false);
    const relay = config.zoneId ? await this.ensureRelayToken() : null;
    const publishing = Boolean(config.zoneId || config.extraZones?.length);
    const dispatched = publishing ? captureCapabilitySync(sql, "cloudflare") : [];
    const projection = currentProjection(sql);
    const graph = projection?.facts ?? loadGraph(sql);
    const live = unconfirmed(sql);
    this.unconfirmedLive = live.length > 0;
    const pending = pendingSiteRoutes(sql, live);
    const hooks = (index: Graph) => this.ensureHookTokens(index, now);
    const hookTokenIds = publishing
      ? await (projection ? projection.compileOffline(hooks) : hooks(graph))
      : new Map<CardId, string>();
    const waits = () => {
      const { leftovers } = cfWaits(sql);
      return JSON.stringify([
        ...(addressWaits(sql, graph, config, now) ?? []),
        ...this.sessionWaits(graph),
        // It can hold any card then.
        leftovers && (leftovers.open ?? "any"),
      ]);
    };
    const waited = waits();
    let result: Awaited<ReturnType<typeof reconcileCloudflare>>;
    try {
      if (currentProjection(sql) !== projection) throw new Error("Projection changed during hook setup");
      result = await reconcileCloudflare({
        pending,
        onSiteConfirmed: () =>
          this.publish([{ event: { type: "graph.changed", changeId: null }, to: "all" }]),
        onTakeoverSettled: () =>
          this.publish([{ event: { type: "graph.changed", changeId: null }, to: "all" }]),
        sql,
        graph,
        registry: this.registry(),
        config,
        now,
        expired,
        relayTokenId: relay?.id ?? null,
        hookTokenIds,
      });
    } catch (reconcileError) {
      failCapabilitySync(sql, dispatched, "Cloudflare reconciliation failed.", now + 60_000);
      throw reconcileError;
    }
    // This plan may have taken a record away.
    this.sessionReady.clear();
    // A card says why its address does not open, so every open map hears of it.
    if (waits() !== waited) this.publish([{ event: { type: "graph.changed", changeId: null }, to: "all" }]);
    const ready = dispatched.filter((row) => {
      const held = result.heldCards.get(row.cardId as CardId);
      if (held === undefined) return true;
      failCapabilitySync(sql, [row], held, result.nextRetryAt);
      return false;
    });
    // One application that Cloudflare refuses keeps only its own card waiting.
    const { complete = [], waiting = [] } = Object.groupBy(ready, ({ cardId }) =>
      result.settled || result.unguarded?.every((key) => !key.startsWith(`${cardId}:`))
        ? "complete"
        : "waiting",
    );
    settleCapabilitySync(sql, complete);
    failCapabilitySync(sql, waiting, "Cloudflare objects wait for a retry.", result.nextRetryAt);
    // The reconciler may have made Access apps, so daemons get their new `access` push.
    this.pushGrants(undefined, true);
    return result.nextRetryAt;
  }

  /**
   * K-409: ends the Access sessions that expired Wires gave, through `revokeSessionsForExpiredWires`, before the
   * Wires go. A throw keeps the Wires, so the alarm retries.
   */
  private async revokeSessions(expired: readonly TimedWire[], now: number): Promise<number | null> {
    return this.reconcile(now, expired);
  }

  /** Revokes, then deletes the Wires that are still expired. Returns the next retry time of the reconciler. */
  private async expire(expired: readonly TimedWire[], now: number): Promise<number | null> {
    const sql = this.ctx.storage.sql;
    const revision = store.getMeta(sql, "graph_revision");
    const retryAt = await this.revokeSessions(expired, now);
    // Even a replacement with the same deadline needs its own revocation.
    // Only timed rows can retire here, so permanent K-105 paths stay intact.
    if (store.getMeta(sql, "graph_revision") !== revision) return now + ALARM_RETRY_MS;
    this.ctx.storage.transactionSync(() => {
      for (const wire of expired)
        sql.exec("DELETE FROM wires WHERE id=? AND ends_at=? AND ends_at<=?", wire.id, wire.endsAt, now);
      store.dropGuestsWithoutShare(
        sql,
        expired.map((wire) => wire.who),
      );
    });
    this.publish([{ event: { type: "graph.changed", changeId: null }, to: "all" }]);
    return retryAt;
  }

  /**
   * The single alarm: expires timed Wires, runs the reconciler, starts the daily backups when they are due, pushes
   * the machines that stayed offline, purges deleted sites past their Undo window, starts the due scheduled Actions,
   * announces the keys that crossed a stage of their expiry, ends the leases of deliveries that ran out, starts the deliveries that came due, and sets the next due time. It
   * never throws.
   */
  override async alarm(): Promise<void> {
    if (this.returns.shut) return;
    if (this.returnOpen) this.returns.goOn();
    const now = Date.now();
    let usageOnly = false;
    try {
      usageOnly = this.usageOnlyWake(now);
    } catch (wakeError) {
      console.error("v3 usage wake not checked", wakeError);
    }
    this.alarmRuns = true;
    try {
      if (usageOnly) await this.usage.run("alarm.usage", null, () => this.usageAlarm(now));
      else await this.usage.run("alarm", null, () => this.fullAlarm());
    } finally {
      this.alarmRuns = false;
    }
  }

  /** A wake only for the usage tick: no reconciler run, no sweep. It keeps every retry that the object owes. */
  private async usageAlarm(now: number): Promise<void> {
    try {
      await this.usageTickNow(now);
    } catch (tickError) {
      console.error("v3 usage tick failed", tickError);
    }
    try {
      await this.scheduleAlarm(this.alarmOwed === "unknown" ? null : this.alarmOwed, { completed: true });
    } catch (scheduleError) {
      console.error("v3 alarm after the usage tick not scheduled", scheduleError);
    }
  }

  private async fullAlarm(): Promise<void> {
    const owed = this.alarmOwed;
    this.serving = true;
    try {
      await this.serveAlarm(owed);
    } finally {
      this.serving = false;
    }
  }

  /**
   * Ends a wake that spent its calls on something else. The next one comes at once, and still owes the same. false: at
   * the daily limit nobody can plan it, so this wake goes on to the reconciler with the calls that are left.
   */
  private async wakeAgain(owed: number | null | "unknown", now: number): Promise<boolean> {
    this.alarmOwed = owed;
    this.serving = false;
    try {
      await this.scheduleAlarm(null, { repairBy: now });
      return true;
    } catch (wakeError) {
      console.error("v3 next wake not planned; this one goes on", wakeError);
      this.alarmOwed = null;
      this.serving = true;
      return false;
    }
  }

  /**
   * A write on the way from the start of an alarm to Cloudflare. At the daily limit it is refused, and a share that
   * ended still has to end there. Nothing on that way may write without this or a `try` of its own.
   */
  private unlessRefused(what: string, write: () => void): void {
    try {
      write();
    } catch (error) {
      console.error(`v3 ${what} not written`, error);
    }
  }

  /** Since when the addresses for apps wait for a wake without the reconciler. */
  private appsWaitSince: number | null = null;
  /**
   * Nobody waits for the addresses, and somebody can wait for a change of the reconciler, so that goes first. After a
   * minute of this they get a wake of their own, because both need most of the 50 calls of one. true: this is that wake.
   */
  private async syncApps(now: number, reconciles: boolean): Promise<boolean> {
    try {
      if ((this.appAddresses.due() ?? Infinity) > now) this.appsWaitSince = null;
      else if (reconciles && now - (this.appsWaitSince ??= now) < ALARM_RETRY_MS) return false;
      else {
        this.appsWaitSince = null;
        await this.appAddresses.sync(now);
        return reconciles;
      }
    } catch (error) {
      // At the daily limit, a share that ended still has to end in this wake.
      console.error("v3 addresses of connected apps will retry", error);
    }
    return false;
  }

  private async serveAlarm(owed: number | null | "unknown"): Promise<void> {
    // This run serves every retry that was owed; `scheduleAlarm` records the next ones.
    this.alarmOwed = null;
    try {
      const now = Date.now();
      this.alarmBegan = now;
      // When it is refused, the row keeps saying what was owed before this run.
      this.unlessRefused("start of the alarm", () => this.promiseAlarm(now));
      // A wake of its own, because the reconciler needs most of the 50 calls that the free plan allows for one.
      if ((this.githubHook.nextDue() ?? Infinity) <= now) {
        await this.githubHook.check();
        if (await this.wakeAgain(owed, now)) return;
      }
      if (
        (this.checkDue() ?? Infinity) <= now &&
        (await this.tellGitHub()).told &&
        (await this.wakeAgain(owed, now))
      )
        return;
      try {
        await this.syncPages();
      } catch (error) {
        console.error("Public pages will retry", error);
      }
      try {
        sampleSql(this.ctx.storage.sql, "alarm.expiry", (sql) => {
          sweepReceipts(sql, now);
          sweepPasskeyCli(sql, now);
        });
      } catch (sweepError) {
        console.error("v3 receipts or expired CLI passkey logins not swept", sweepError);
      }
      this.unlessRefused("end of a look inside", () => {
        if (this.endLooks()) this.publish([{ event: { type: "graph.changed", changeId: null }, to: "all" }]);
      });
      try {
        await completeIdentitySwitch(this.identitySwitch(), now);
      } catch (switchError) {
        console.error("v3 identity start not completed", switchError);
      }
      await this.moveStep(now);
      try {
        const identity = this.identityRuntime();
        if (identity) {
          identity.sessions.sweep();
          const due = identity.requests?.nextDue();
          if (due != null && due <= now) {
            await identity.requests?.prepare?.();
            identity.requests?.sweep();
          }
          this.tellWindows(identity);
          const storage = this.ctx.storage;
          const resume = "identity:resume-maintenance";
          const maintenance = await storage.get(resume);
          if (maintenance) await storage.delete(resume);
          // Spend a separate wake on overflow. Reserve the next wake for reconciliation
          // even if more prompts arrive while the push service is responding.
          if (
            !maintenance &&
            identity.requests?.deliveries &&
            identity.bindings.runtime?.enabled() &&
            (nextPromptDue(this.ctx.storage.sql) ?? Infinity) <= now
          ) {
            await storage.put(resume, true);
            const planned = await this.wakeAgain(owed, now);
            try {
              await this.pushRequests(identity);
            } catch {
              console.error("v3 identity prompts unavailable");
            }
            if (planned) return;
          }
        }
      } catch {
        console.error("v3 identity expiry unavailable");
      }
      try {
        const lost: string[] = [];
        this.ctx.storage.transactionSync(() => {
          endOldStarts(this.ctx.storage.sql, now);
          const also = () => {
            prunePresses(this.ctx.storage.sql, now);
            pruneForgotten(this.ctx.storage.sql, now);
            return pruneAsks(this.ctx.storage.sql, now);
          };
          store.pruneHistory(this.ctx.storage.sql, now, also, (id) => lost.push(id));
        });
        for (const id of lost) this.actionJobEnded(id, true);
      } catch (error) {
        console.error("v3 History retention failed", error);
        try {
          store.deferRetention(this.ctx.storage.sql, now);
        } catch (backoffError) {
          console.error("v3 History retention retry could not be scheduled", backoffError);
        }
      }
      try {
        const sql = this.ctx.storage.sql;
        const ended = this.ctx.storage.transactionSync(() => prunePasses(sql, now));
        if (ended.length > 0) this.publish(ended.map(jobEvent));
      } catch (passError) {
        console.error("v3 expired Passes not pruned", passError);
      }
      const expired = expiredForReconcile(this.ctx.storage.sql, now);
      const sharingSync = store.identityEnabled(this.ctx.storage.sql)
        ? store.getMeta(this.ctx.storage.sql, SHARING_SYNC_KEY)
        : null;
      const live = unconfirmed(this.ctx.storage.sql);
      // A run that comes only for a clean-up of its own, such as an old Pass, changes nothing at Cloudflare.
      const reconciles =
        expired.length > 0 ||
        sharingSync !== null ||
        live.some(({ itself }) => itself) ||
        this.reconcilerDue(now, owed);
      if (await this.syncApps(now, reconciles)) if (await this.wakeAgain(owed, now)) return;
      let due = typeof owed === "number" ? owed : null;
      const { revision } = this.reconciled;
      if (reconciles) {
        this.reconcileAgain = false;
        this.tokenRetryAt = null;
        this.reconciled.revision = this.mapState();
        try {
          // The K-409 run reconciles the whole map too, so one run serves both.
          due = expired.length > 0 ? await this.expire(expired, now) : await this.reconcile(now, []);
          this.reconciled.at = now;
          if (sharingSync !== null && due === null)
            this.ctx.storage.sql.exec(
              "DELETE FROM meta WHERE key=? AND value=?",
              SHARING_SYNC_KEY,
              sharingSync,
            );
        } catch (stepError) {
          console.error("v3 alarm step failed; it runs again", stepError);
          this.reconciled.revision = revision;
          due = now + ALARM_RETRY_MS;
        }
      } else this.unconfirmedLive = live.length > 0;
      try {
        await this.pushOfflineMachines(now);
        await this.remindOfPushes(now);
      } catch (offlineError) {
        console.error("v3 offline pushes failed", offlineError);
      }
      try {
        await cleanJoins(this.ctx.storage.sql, this.accountApi(), now);
      } catch (joinError) {
        console.error("v3 unused join codes not cleaned", joinError);
      }
      this.endHandovers(now);
      this.lookAtReleases(now);
      try {
        this.handOverSettings(now);
      } catch (settingsError) {
        console.error("v3 settings of Sites not handed over", settingsError);
      }
      try {
        // After the expired Wires went, so an app whose time is over leaves the map with them.
        const { storage } = this.ctx;
        if (storage.transactionSync(() => sweepConnections(storage.sql, now))) this.appsChanged(null);
      } catch (appError) {
        console.error("v3 connected apps not swept", appError);
      }
      try {
        // The copy does not know what somebody brought back after it, so nothing goes for good before Resume.
        if (this.returned === null) await this.purgeDeletedSites(now);
      } catch (purgeError) {
        console.error("v3 deleted sites not purged", purgeError);
      }
      // It never throws. A step that waits long goes on by itself, so the other work of the alarm does not wait for it.
      this.ctx.waitUntil(this.goBacks.tick());
      this.restartRuns();
      try {
        await this.sweepDrops(now);
      } catch (dropError) {
        console.error("v3 stale offline drops not deleted", dropError);
      }
      try {
        this.sweepStuckEdgeActionJobs(now);
      } catch (sweepError) {
        console.error("v3 stuck edge action Jobs not swept", sweepError);
      }
      try {
        // Before the backups: their guard reads this size.
        // The daily copy has no time of its own, so a quiet kitshn never wakes for it.
        if (await this.measureStorage(now)) await this.copies.daily(now);
      } catch (measureError) {
        console.error("v3 storage not measured", measureError);
      }
      try {
        await this.runActionSchedules(now);
      } catch (scheduleError) {
        console.error("v3 scheduled Actions not run", scheduleError);
      }
      try {
        this.sweepKeyExpiry(now);
      } catch (expiryError) {
        console.error("v3 key expiry not swept", expiryError);
      }
      try {
        this.events().tick(now, () => unattendedGraph(this.ctx.storage.sql));
      } catch (eventError) {
        console.error("v3 deliveries not swept", eventError);
      }
      try {
        await this.usageTickNow(Date.now());
      } catch (tickError) {
        console.error("v3 usage tick failed", tickError);
      }
      this.notifyEnded();
      // A lease that ran out went back to pending, or a retry, snooze or debounce came due: its runner claims it now.
      try {
        this.wakeDaemons(now);
        await this.drainOpDeliveries();
      } catch (drainError) {
        console.error("v3 due deliveries not started", drainError);
      }
      // Last: its calls of R2 hold up nothing that is due.
      try {
        if (this.returned === null) await this.pruneReleases(now);
      } catch (pruneError) {
        console.error("v3 older Site versions not removed", pruneError);
      }
      // A graph change during the run left `reconcileAgain` set, so scheduleAlarm makes the alarm due now.
      // A missing token is no part of `due`, which says whether Cloudflare holds the current access.
      this.serving = false;
      await this.scheduleAlarm(
        this.tokenRetryAt === null ? due : Math.min(due ?? this.tokenRetryAt, this.tokenRetryAt),
        // The first wake after the reconciler comes at once for the apps. Any other waits as usual, so it cannot spin.
        { completed: true, repairBy: this.appsWaitSince === now ? now : Infinity },
      );
    } catch (alarmError) {
      console.error("v3 alarm failed", alarmError);
      this.alarmOwed = "unknown";
    }
  }

  // Cloudflare bills 20 incoming WebSocket messages as one request.
  override webSocketMessage(socket: WebSocket, data: string | ArrayBuffer): Promise<void> {
    return this.usage.run("ws.message", null, () => this.socketMessage(socket, data), 1 / 20);
  }

  private async socketMessage(socket: WebSocket, data: string | ArrayBuffer): Promise<void> {
    // A tab only says what kitshn asked it for a call from outside; the auto response answers its pings.
    if (!this.isDaemon(socket)) return this.screenPages.heard(socket, data);
    try {
      const bridge = this.bridge();
      if (bridge === null) return socket.close(1011, "This kitshn takes no daemon connections.");
      await bridge.message(socket, data, () => unattendedGraph(this.ctx.storage.sql));
    } catch (error) {
      if (!dailyLimit(error)) throw error;
      socket.close(PLAN_LIMIT_CLOSE, nextReset(Date.now()).toISOString());
    }
  }

  override async webSocketClose(socket: WebSocket, code: number, reason: string): Promise<void> {
    // A socket that kitshn closed may have lost its tags before this callback. Only a machine has a place.
    const attachment: unknown = socket.deserializeAttachment();
    if (isRecord(attachment) && "placeId" in attachment) this.bridge()?.closed(socket);
    // 1005 and 1006 only report how a socket closed; they cannot be sent back.
    socket.close(code === 1005 || code === 1006 ? 1000 : code, reason);
  }

  override async webSocketError(socket: WebSocket): Promise<void> {
    if (this.isDaemon(socket)) this.bridge()?.closed(socket);
  }
}

/**
 * Why a signed card call (`CARD_CALL_HEADER`) may not spend the proxy `proxyCardId`, or null. The daemon of `placeId`
 * signs it for one of its Compose cards, and the card must call the proxy by delegation as the lease says
 * (`linkedProxyCalls` of connect.ts): its own `uses` link with a `grantedBy` who still calls the proxy and who
 * controls the machine, or a machine that calls the proxy itself. A preview card never calls one.
 */
function cardCallRefusal(
  graph: Graph,
  token: { readonly placeId: string; readonly cardId: string; readonly proxyId: string },
  placeId: CardId,
  placeLeaf: MemberId,
  proxyCardId: string,
  now: number,
): ProxyTarget | null {
  const refuse = (message: string): ProxyTarget => ({ ok: false, status: 403, code: "refused", message });
  if (token.placeId !== placeId) return refuse("The card call names another machine than its service token.");
  if (token.proxyId !== proxyCardId) return refuse("The card call names another proxy.");
  const card = graph.cards.get(token.cardId as CardId);
  if (card === undefined || !graph.cards.has(proxyCardId as CardId)) return notAllowed(proxyCardId);
  return linkedProxyCalls(graph, card, proxyCardId as CardId, placeId, placeLeaf, now)
    ? null
    : notAllowed(proxyCardId);
}

/**
 * The graph with one more `place` leaf in the Member set `groupId` and in every set that holds it, for the rule of a
 * read that makes no Member (an attested subject's first proxy call). null: no such set.
 */
export function withVirtualLeaf(
  graph: Graph,
  groupId: MemberId,
  externalId: string,
): { readonly graph: Graph; readonly memberId: MemberId } | null {
  if (graph.members.get(groupId)?.kind !== "set") return null;
  const memberId = `virtual:${externalId}` as MemberId;
  if (graph.members.has(memberId)) return null;
  const holders = new Set<MemberId>([groupId]);
  for (let grew = true; grew;) {
    grew = false;
    for (const member of graph.members.values())
      if (
        member.kind === "set" &&
        !holders.has(member.id) &&
        member.memberIds.some((id) => holders.has(id))
      ) {
        holders.add(member.id);
        grew = true;
      }
  }
  const members = new Map<MemberId, Member>(graph.members);
  members.set(memberId, { kind: "leaf", id: memberId, name: externalId, verifier: "place", externalId });
  const leavesOf = new Map(graph.leavesOf);
  leavesOf.set(memberId, new Set([memberId]));
  for (const id of holders) leavesOf.set(id, new Set([...(graph.leavesOf.get(id) ?? []), memberId]));
  return { graph: { ...graph, members, leavesOf }, memberId };
}

/** The tokens issued for one proxy card, as `proxy.list_tokens` shows them: never a nonce or a token. */
function proxyTokenViews(sql: SqlStorage, graph: Graph, cardId: CardId, now: number): ProxyTokenView[] {
  const views: ProxyTokenView[] = [];
  for (const member of graph.members.values()) {
    if (
      member.kind !== "leaf" ||
      member.verifier !== "proxy_token" ||
      !member.externalId.startsWith(`${cardId}:`)
    )
      continue;
    const body = Option.getOrNull(decodeProxyTokenBody(store.getMember(sql, member.id)?.body));
    const wires = [...graph.wires.values()].filter(
      (wire: Wire) => wire.who === member.id && wire.targetKind === "card" && wire.targetId === cardId,
    );
    const endsAt = wires.reduce<number | null>(
      (latest, wire) => (wire.endsAt === null ? latest : Math.max(latest ?? 0, wire.endsAt)),
      null,
    );
    views.push({
      memberId: member.id,
      name: body?.name ?? member.name,
      issuedBy: body?.issuedBy ?? "",
      endsAt,
      active: evaluateProxyTokenRule(graph, member.id, cardId, now),
      rules: body?.rules ?? null,
    });
  }
  return views.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}
