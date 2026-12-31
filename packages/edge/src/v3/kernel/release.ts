// A release records the approved intent before dispatch. The client resends the manifest at activation, so the command
// record holds digests and resource identities, and never hook inputs. The live release also keeps its files and how it
// answers (`Serves`), so the page of the next one says what changes.
import type { ChangeSummary } from "@kitshn/core/history";
import { approvedOnce, endOnce } from "./preview-access.ts";
import { publicName } from "./shown-members.ts";
import { openerOf } from "./openers.ts";
import { allOf } from "./passes.ts";
import { entriesPage, forPreview, leftOutText, olderConfigs, standingEntries } from "./site-standing.ts";
import { requestNeeds, standsAlso, standsFor } from "./standing.ts";
import { eachEnds, RUNS_STAY } from "./standing-page.ts";
import type { BroughtEvent } from "./brought-events.ts";
import { onApprovals } from "./things.ts";
import {
  fresh,
  askBinding,
  askText,
  dropManifest,
  SiteHostnameSchema,
  SiteDropSchema,
  SiteArtifactFileSchema,
  EVERYONE_MEMBER_ID,
  PLACE_EDGE_ID,
  RELEASE_TAG,
  RunOnTargetSchema,
  canonicalJson,
  capabilityConfig,
  cardHostnames,
  cardTarget,
  evaluateAnswer,
  externalCapability,
  jobSpecHash,
  machinePlace,
  ownWorkloadIngress,
  workloadIngress,
  previewLink,
  previewOf,
  type Refusal,
  refusalSentence,
  roomTarget,
  showValue,
  siteFile,
  workloadDriver,
  type AskId,
  type Card,
  type CardId,
  type Graph,
  type JsonObject,
  type MemberId,
  type Requirement,
  type SiteRelease,
  type SiteArtifactFile,
  BY_CALL,
  lost,
  said,
  withHostnames,
  type AskNames,
  signedInLevel,
  storageText,
  RecipeEventsSchema,
  type RecipeEvents,
} from "@kitshn/core";
import { evaluateRule } from "./acting.ts";
import {
  activeConfigOf,
  hasActiveFeatures,
  RECIPE_ACTIVE_FIELDS,
  SiteSpaSchema,
  machineDataProblem,
  MAX_EXPORT_BYTES,
  type ActiveConfig,
} from "@kitshn/core/active-site";
import { filesProblem, EDGE_SITE_RULES_MAX_BYTES, siteFallback, hasSiteRewrite } from "@kitshn/core/paths";
import { KITSHN2_PLUGIN } from "@kitshn/core/plugin-names";
import { Schema } from "effect";
import { inspectReleases } from "./release-inspect.ts";
import { releasePrincipal, dropMatches, findDrop, requestOfDrop, type Draft } from "./site-drop.ts";
import * as store from "../db/store.ts";
import { CardIdSchema, PluginError, callOp, type Plugin, type PluginCaller } from "../plugins/contract.ts";
import {
  defaultScriptName,
  validateWorkerScript,
  workerDeployment,
  retireApprovedWorker,
  type ReleaseAccount,
  type RetiredWorker,
} from "../plugins/cf-app.ts";
import { RELEASE_CHANGED, VERSION_REPLACED } from "@kitshn/core/publish";
import { configureNeeds, siteGrants } from "../plugins/site-config.ts";
import {
  SERVES_NOTHING,
  releaseLines,
  releaseTitle,
  servesAfter,
  type ReleaseView,
  type Serves,
} from "../plugins/release-shows.ts";
import { CHANGES_TIME } from "../plugins/site-time.ts";
import { sqlCards, sqlCfKv, sqlWorkerScriptOwners } from "../plugins/sql.ts";
import { moveLines, approvalEnds, askAudience, callerRepo, decodeSpec, markUsed, repoRunOf } from "./asks.ts";
import { setCapability } from "./capability-hooks.ts";
import { Writer } from "./changes.ts";
import type { DeployPluginConfig } from "./deploy.ts";
import type { SiteDO } from "../site/do.ts";
import { type DeployRequests, lender, lends } from "./operation-requests.ts";
import { askState, replacedBy } from "./ask-state.ts";
import { loadGraph, daemonCaller, withPlace } from "./graph.ts";
import { approversOfGifts, type Giver, moreThanHeld } from "./gives.ts";
import { operationReference } from "./operation-references.ts";
import { configHostnames, daemonTunnels } from "./hosts.ts";
import {
  audienceOf,
  loginOfMember,
  pageAddresses,
  pageAsk,
  pageFiles,
  pageConsent,
  pageText,
} from "./page.ts";
import { libraryAddress } from "./library.ts";
import { keepsItsAddress } from "./preview-address.ts";
import {
  askableVerdict,
  cardLabel,
  commit,
  askedBefore,
  behindCode,
  pickApprover,
  gateDeployEnsure,
  refusal,
  PAUSED_MESSAGE,
  pauseModeOf,
  approvalLapsed,
  AskPendingSignal,
  spendApproval,
} from "./op.ts";
import {
  DeployAppKey,
  deriveAppCardId,
  describePlace,
  matchingPlaces,
  resolveRunOn,
  siteProblem,
} from "./placement.ts";
import { isSubject, standingName, uploadHandlers } from "./pubsub.ts";
import { timeout } from "./site-go-back.ts";
import { keepMovedCopy, SITE_RETENTION_MS } from "./site-retention.ts";
import { moveProblem } from "./workload-placement.ts";
import {
  FIRST_LOOK_MS,
  PLAN_JSON,
  asDeployed,
  setUpFailed,
  storedPlan,
  siteIngress,
  startEnds,
  keepsRoute,
  routeEvidence,
  activeSiteRevision,
  openMoves,
  pruneAt,
  VIEW_MS,
  revisionPrefix,
  type ReleaseRow,
  type unconfirmed,
} from "./release-store.ts";

const File = SiteArtifactFileSchema;
const Manifest = Schema.Struct({
  key: DeployAppKey,
  move: Schema.Boolean,
  commit: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-f0-9]{7,40}$/))),
  files: Schema.Array(File).check(Schema.isMinLength(1)),
  hostnames: Schema.optionalKey(Schema.Array(SiteHostnameSchema).check(Schema.isMaxLength(5))),
  runsOn: Schema.optionalKey(RunOnTargetSchema),
  active: Schema.optionalKey(Schema.Struct(RECIPE_ACTIVE_FIELDS)),
  spa: Schema.optionalKey(SiteSpaSchema),
  autoindex: Schema.optionalKey(Schema.Boolean),
  headers: Schema.optionalKey(
    Schema.Record(
      Schema.String.check(Schema.isPattern(/^[A-Za-z0-9-]{1,64}$/)),
      Schema.String.check(Schema.isMaxLength(1024)),
    ),
  ),
});
type Manifest = typeof Manifest.Type;
export const releaseRevision = Schema.String.check(Schema.isPattern(RELEASE_TAG));
const ref = { cardId: CardIdSchema, revision: releaseRevision };
type Ref = typeof Ref.Type;
const Ref = Schema.Struct(ref);
type Retirement =
  | RetiredWorker
  | { kind: "compose"; placeId: CardId; project: string; release: string }
  /** The Site itself, whose data goes from Cloudflare to its machine. */
  | { kind: "site" };
export type MovingSite = Pick<SiteDO, "holdChanges" | "settleMove" | "dataSize" | "closeSockets">;
/** A Site that moves takes no change for so long at most. Then it goes on at Cloudflare, whatever happened. */
export const HANDOVER_MS = 60_000;
interface Plan {
  mapDrop?: boolean;
  /** A page (page.ts): `version` counts from its first activation, `only` is the one file of a page with one file. */
  page?: boolean;
  version?: number;
  only?: string;
  /** When it went live, and the version that was live before. */
  liveAt?: number;
  previous?: string | null;
  /** Set when it went live: the version before had the same address in the same place, and it was confirmed. */
  known?: boolean;
  /** Where the page answers, as its approval names it. */
  addresses?: string[];
  /** The Ask of the page that covers this release, so it makes no Ask of its own. */
  consentId?: AskId;
  /** The zone of a new address, which a caller may lack and still ask for. */
  askable?: Requirement[];
  principal?: string;
  cancelled?: boolean | number | "ended";
  fallback?: string;
  /** How a machine answers with this release. A setting that kitshn does not know is missing. */
  serves?: Partial<Serves>;
  routedService?: string | null;
  placeId: CardId;
  tunnelId: string | null;
  runsOn?: Manifest["runsOn"];
  hostnames: string[];
  roomId: string;
  artifactDigest: string;
  managesData: boolean;
  previousMachineSite: string | null;
  /** The Job of the Session that sends its bundle to the machine. */
  job?: string;
  before: string;
  retire: Retirement | null;
  /** The Site moves now and takes no change. Only a move that still has this time may switch the place. */
  until?: number;
  /** Set when it went live: it has an address to verify, and its caller may remove what an older move left. */
  finishes?: boolean;
  requirements: Requirement[];
  /** What of it the approver of a page lends: its new address. The first requirement is the page itself. */
  lent?: Requirement[];
  /** What it started on: an ordinary approval, or a request through combined approvals. The start used it up. */
  approvalId: AskId | null;
  combinedId?: string;
  /** The functions and commands that its people approved with it. kitshn stores them when it is live. */
  events?: readonly BroughtEvent[];
  preview: boolean;
  repoId: string | null;
  /** The hooks, webhooks and buttons that a preview has not. */
  leftOut?: readonly string[];
}
/** The zones that nobody but the approver of this page has to give. `[]`: somebody else decides about them. */
function lentBy(
  graph: Graph,
  caller: MemberId,
  several: DeployRequests,
  page: Requirement,
  zones: readonly Requirement[],
): Requirement[] {
  const readers = several.readers(caller, [page]) ?? [];
  if (new Set(readers).size !== 1) return [];
  const now = Date.now();
  const may = lender(graph, caller, readers);
  return zones.filter(
    (need) =>
      evaluateRule(graph, { caller, passkey: false, requirements: [need] }, now).verdict !== "run" &&
      lends(may, graph, need, now),
  );
}
interface ReleaseConfig extends DeployPluginConfig {
  readonly landEvents?: (
    cardId: CardId,
    caller: MemberId,
    request: string,
    events: readonly BroughtEvent[],
  ) => void;
  readonly tunnelOf: (placeId: CardId) => string | null;
  readonly account: () => ReleaseAccount | null;
  readonly bucket: Pick<R2Bucket, "put" | "list" | "get"> | null;
  /** How many files arrive now for each revision, so the clean-up leaves it alone. */
  readonly uploads: Map<string, number>;
  /** Hands the data settings of a Site to its storage, as the card has them at that moment. */
  readonly applyData: (id: CardId) => Promise<void>;
  /** Plans the alarm. */
  readonly wake: (at: number) => Promise<void>;
  /** The object of a Site at Cloudflare, or null without one. */
  readonly object: (id: CardId) => MovingSite | null;
  /** The app goes back to an earlier time now, with the settings that it has. */
  readonly changesTime: (id: CardId) => boolean;
  readonly checkShapes: (
    id: CardId,
    place: CardId,
    caller: MemberId,
    active: ActiveConfig,
  ) => Promise<number>;
}

const refusedFor = (why: Refusal) => new PluginError("refused", refusalSentence(why));
function changed(): never {
  throw new PluginError("refused", RELEASE_CHANGED);
}
/** The same words for a Card that this caller does not see. */
const noCard = (cardId: string) =>
  new PluginError(
    "refused",
    `There is no Card ${cardId} that you can deploy to. Name the ID of an existing Card, ask its owner to share it with you with control, or leave out card in the recipe to get a new one.`,
  );
const tooLarge = (cardId: string, bytes: number) =>
  `${cardId} cannot move, so nothing changed. Its rows and keys have ${storageText(bytes)}, and a move takes at most ${storageText(MAX_EXPORT_BYTES)}. Delete what it no longer needs and deploy again, or remove runsOn from its recipe.`;
/** The files can take as long as they need, and the last rows only until the Site takes changes again. */
const within = <T>(work: Promise<T>, until: number): Promise<T> =>
  until === Infinity
    ? work
    : timeout(
        work,
        until - Date.now(),
        new PluginError("offline", "The machine took too long, so the Site goes on at Cloudflare."),
      );
const hostlessStatic = (plan: Plan) =>
  plan.placeId === PLACE_EDGE_ID && !plan.hostnames.length && !plan.retire && !plan.managesData;
const planOf = (row: Pick<ReleaseRow, "plan">) => storedPlan(row) as unknown as Plan;
/** The manifest as the card takes it. The digest of a release names the one that the client sends. */
const asTheCard = (graph: Graph, card: Card, manifest: Manifest): Manifest =>
  manifest.active && previewOf(card) !== null
    ? { ...manifest, active: forPreview(graph, card.id, manifest.active) }
    : manifest;
const identity = (row: ReleaseRow) => ({
  revision: row.revision,
  manifestDigest: row.manifest,
  artifactDigest: planOf(row).artifactDigest,
});
const outcome = (row: ReleaseRow): SiteRelease => {
  const { placeId, hostnames, leftOut } = planOf(row);
  return { ...identity(row), state: row.state, placeId, hostnames, ...(leftOut && { leftOut }) };
};
const gate = {
  level: "control" as const,
  gate: "handler" as const,
  ownScreen: "A release has a screen of its own.",
  requires: () => [],
};
const OP = "release.deploy";

/** The manifest of a page: only files, and its addresses or none to keep them. Anything else is a recipe. */
const isPage = (manifest: Manifest) =>
  canonicalJson({ ...manifest, files: [], hostnames: [] }) ===
  canonicalJson({ key: "site", move: false, files: [], hostnames: [] });

/** What the live release serves. A release from before kitshn kept its files has none here. */
function servedBy(live: ReleaseRow | undefined): NonNullable<ReleaseView["before"]> {
  if (live === undefined) return { files: null, serves: {} };
  const { placeId, only, fallback = null, serves = {} } = planOf(live);
  return {
    files: live.files === null ? null : (JSON.parse(live.files) as Manifest["files"]),
    // A page of one file shows it at each address.
    serves: placeId === PLACE_EDGE_ID ? { ...SERVES_NOTHING, spa: only ?? fallback } : serves,
  };
}
const KITSHN2 = externalCapability(KITSHN2_PLUGIN);

function validateFiles(files: Manifest["files"]) {
  const problem = filesProblem(files);
  if (problem) throw new PluginError("invalid", problem);
}

/**
 * Why `card` cannot take this Site release, with the next step that fits its driver. kitshn converts no card by
 * itself: a card with no workload, such as an imported one, stays as it is until someone with control changes it.
 */
function notReleasable(card: Card, from: ReturnType<typeof workloadDriver>, caller: PluginCaller) {
  const siteCard = "Set card in kitshn.recipe.ts to a Site card that you control.";
  if (from === null)
    return (
      `${card.id} has no Site workload, so it cannot take a Site release, and kitshn does not convert it. ` +
      `${siteCard} To keep this card and its address instead, first give it a Site workload with ` +
      `card.set_capability (capability workload, driver "site", hostname its address), then deploy again.`
    );
  if (from === "site") return `${card.id} serves one shared file, not a Site release. ${siteCard}`;
  if (from === "compose" || from === "cf-worker")
    return caller.preview
      ? `A pull request run never moves ${card.id} from ${from} to a Site. The merge run does.`
      : `${card.id} runs ${from}, and an app with card never moves. To move it to a Site, remove card from ` +
          `the app and deploy from a GitHub Actions run of the repo that deployed it. A local deploy cannot ` +
          `move it. To keep ${from}, deploy the app with its ${from === "compose" ? "compose()" : "cfApp()"} recipe.`;
  return `${card.id} runs ${from}, and kitshn moves only Compose and Worker apps to a Site. ${siteCard}`;
}

/**
 * The machine that takes a live Site from Cloudflare (#912). `chosen`: the one that its request named. A Site leaves no
 * machine yet.
 */
function newHome(
  config: ReleaseConfig,
  graph: Graph,
  card: Card,
  caller: PluginCaller,
  manifest: Manifest,
  chosen?: CardId,
): CardId {
  const refuse = (why: string): never => {
    throw new PluginError("invalid", `${card.id} cannot move, so nothing changed. ${why}`);
  };
  const stay = "Or remove runsOn from its recipe to release it where it is.";
  if (moveProblem(config.sql, card, "another machine") === null)
    refuse("Nothing is published there, so you can choose its machine on the map and deploy again.");
  if (card.placeId !== PLACE_EDGE_ID)
    refuse(`It runs on the machine ${card.placeId}, and only a Site at Cloudflare can move. ${stay}`);
  if (caller.preview) refuse("A pull request run never moves a Site. The merge run does.");
  const places = matchingPlaces(graph, manifest.runsOn, config.machineStatus);
  const connected = places.filter(({ id, online }) => (chosen ? id === chosen : online));
  // One that cannot take a Site only when there is no other, so that `target` says why.
  const home = (connected.find((place) => siteProblem(place) === null) ?? connected[0])?.id;
  if (!home) return refuse(`No machine of its runsOn is connected now. Start one and deploy again. ${stay}`);
  if ([...graph.cards.values()].some((each) => previewOf(each) === card.id))
    refuse(`It has open previews. Close them first.`);
  if (signedInLevel(graph, card.id, Date.now()) !== null)
    refuse(
      `Anyone who signs in can open it, and only Cloudflare can do that. Remove that share first. ${stay}`,
    );
  // Only its machine has the files. A handler of a whole Room can run on each machine that it names.
  const elsewhere = uploadHandlers(config.sql).some(({ spec }) => {
    const found = resolveRunOn(graph, spec.runOn, null, "without");
    const places = "places" in found ? found.places : [];
    // A handler of its Room gets no file of a Site on a machine (`missesFiles`).
    return isSubject(graph, spec, card.id) && !(spec.where.subject === card.id && places.includes(home));
  });
  if (elsewhere)
    refuse(
      `A handler of its new files can run on another machine than ${home}. Let it name ${card.id} and that machine.`,
    );
  return home;
}

/** Where the Site of a release goes. Refuses a machine that cannot run it, before anybody is asked or uploads a file. */
function target(...call: Parameters<typeof wantedPlace>): CardId {
  const placeId = wantedPlace(...call);
  const [config, graph] = call;
  const place = graph.cards.get(placeId);
  const problem = place && siteProblem(describePlace(graph, place, config.machineStatus(placeId)));
  if (problem) throw new PluginError("invalid", problem);
  return placeId;
}

function wantedPlace(
  config: ReleaseConfig,
  graph: Graph,
  card: Card,
  caller: PluginCaller,
  manifest: Manifest,
  chosen?: CardId,
): CardId {
  const from = workloadDriver(card);
  if (from === "site" && (!siteFile(card) || isPage(manifest))) {
    const placeId = card.placeId ?? PLACE_EDGE_ID;
    const named = manifest.runsOn && resolveRunOn(graph, manifest.runsOn, null, "without");
    return named && !("places" in named && named.places.includes(placeId))
      ? newHome(config, graph, card, caller, manifest, chosen)
      : placeId;
  }
  if (!manifest.move || (from !== "compose" && from !== "cf-worker") || caller.preview)
    throw new PluginError("invalid", notReleasable(card, from, caller));
  const repo = callerRepo(graph, caller.memberId);
  const repoId = capabilityConfig(card, "workload")?.["repoId"];
  if (
    repo &&
    (!caller.oidcRepoId ||
      (repoId !== caller.oidcRepoId &&
        !(repoId === undefined && deriveAppCardId(caller.oidcRepoId, repo, manifest.key) === card.id)))
  )
    throw new PluginError("refused", "This is not a card that this repo deployed.");
  if ([...graph.cards.values()].some((each) => previewOf(each) === card.id))
    throw new PluginError("invalid", `${card.id} has open previews. Close them before the move.`);
  if (manifest.runsOn === undefined) return PLACE_EDGE_ID;
  const machine = machinePlace(card);
  if (
    from !== "compose" ||
    !machine ||
    !matchingPlaces(graph, manifest.runsOn, config.machineStatus).some((place) => place.id === machine)
  )
    throw new PluginError("invalid", "Only the current Compose machine can host this Site.");
  return machine as CardId;
}

function workerNamespaces(sql: SqlStorage, id: CardId) {
  return sqlCfKv(sql)
    .list(id)
    .toSorted((a, b) => a.name.localeCompare(b.name));
}

/** What it takes to remove the app that a Site replaces, on the Card and in the Room where it is now. */
const removalNeeds = (card: Card, retire: Retirement, placeId: CardId): Requirement[] =>
  retire.kind === "site"
    ? [card.id, placeId].map((id) => ({ ...cardTarget(id), level: "control", op: "card.set_place" }))
    : [
        {
          ...cardTarget(card.id),
          level: "control",
          op: retire.kind === "compose" ? "compose.remove" : "cf-app.teardown",
        },
        { ...roomTarget(card.roomId), level: "control", op: OP },
      ];

/** Whether the people of the machine get more of the app than anybody behind the move holds. */
const givesMore = (graph: Graph, card: Card, placeId: CardId, givers: readonly Giver[]) =>
  moves(card, placeId) &&
  moreThanHeld(graph, withPlace(graph, card, placeId), givers, false, Date.now()).length > 0;
/** Whether the app goes to a machine where it is not yet. */
const moves = (card: Pick<Card, "placeId">, placeId: CardId) =>
  placeId !== PLACE_EDGE_ID && card.placeId !== placeId;

async function predecessor(
  config: ReleaseConfig,
  card: Card,
  caller: PluginCaller,
  placeId: CardId,
): Promise<Retirement | null> {
  const body = capabilityConfig(card, "workload") ?? {};
  if (workloadDriver(card) === "site")
    return placeId === (card.placeId ?? PLACE_EDGE_ID) ? null : { kind: "site" };
  if (workloadDriver(card) === "cf-worker") {
    const script = validateWorkerScript(
      card.id,
      body["script"] ?? defaultScriptName(card.id),
      sqlWorkerScriptOwners(config.sql),
    );
    const api = config.account();
    if (!api) throw new PluginError("offline", "Cloudflare cannot identify the previous Worker.");
    const deployment = await workerDeployment(api, script);
    if (!deployment) throw new PluginError("invalid", "The previous Worker has no deployment.");
    return {
      kind: "cf-worker",
      script,
      deployment,
      accountId: api.accountId,
      namespaces: workerNamespaces(config.sql, card.id),
    };
  }
  if (workloadDriver(card) === "compose") {
    const placeId = machinePlace(card);
    if (!placeId || (body["project"] !== undefined && body["project"] !== card.id)) changed();
    const deployed = body["deploy"] as JsonObject | undefined;
    const slot = deployed?.["slot"];
    const release = deployed?.["activeRelease"];
    let project = card.id + (slot === "b" || slot === "g" ? "-" + slot : "");
    let tag = typeof release === "string" ? release : null;
    if (config.machineStatus(placeId as CardId).online && config.bridge) {
      const identity = (await config.bridge.machineCall(
        placeId as CardId,
        card.id,
        "compose.release_identity",
        caller.memberId,
        {},
      )) as { project?: string; release?: string };
      if (
        !identity ||
        !identity.project ||
        ![card.id, card.id + "-b", card.id + "-g"].includes(identity.project) ||
        !identity.release ||
        !RELEASE_TAG.test(identity.release) ||
        (tag !== null && tag !== identity.release)
      )
        changed();
      project = identity.project;
      tag = identity.release;
    }
    if (!tag || !RELEASE_TAG.test(tag))
      throw new PluginError(
        "refused",
        "Connect the machine to identify the Compose release before the move.",
      );
    return { kind: "compose", placeId: placeId as CardId, project, release: tag };
  }
  return null;
}

export const freshReleaseRoute = (at: number | null, now: number) => at !== null && fresh(at, now);

export type InspectRelease = (
  caller: PluginCaller,
  input: Ref,
) => Promise<
  | { state: ReleaseRow["state"]; routedAt: number | null }
  | { state: "busy" | "unavailable" | "changed" | "caller-proof" | "storage" }
  | { state: "disconnected"; phase: ReleaseRow["state"]; routedAt: number | null }
>;

/** Whether the release whose bundle this Job sends still goes on (`RedeemDeps.goesOn`). */
type ReleaseGoesOn = (job: string, passkey: boolean) => boolean;
/** Whether the machine may read the data of a Site that moves there with this release. */
type ReleaseTakes = (
  placeId: CardId,
  input: { readonly cardId: string; readonly revision: string },
) => Promise<boolean>;

/** How long the alarm waits for the storage of one Site. */
const SET_UP_MS = 10_000;
/** How long a repeat of a call waits for the first one, which can still work on. */
const REPEAT_WAIT_MS = 20_000;

const STARTED = "site_releases INDEXED BY site_visible";
const UNTIL = `state IN ('staging','activating') AND current=0
  AND CASE WHEN json_valid(plan) THEN json_extract(plan,'$.until') END`;
/** The requests of the releases that are not live yet. What such a one brings stands in its plan and not on the card. */
export const releasesOn = (sql: SqlStorage): string[] =>
  sql
    .exec<{ id: string }>(
      `SELECT json_extract(plan,'$.combinedId') AS id FROM ${STARTED}
        WHERE state IN ('staging','activating')
          AND CASE WHEN json_valid(plan) THEN json_extract(plan,'$.combinedId') END IS NOT NULL`,
    )
    .toArray()
    .map(({ id }) => id);
/** When the next move runs out of time, or null while none switches. */
export const nextHandover = (sql: SqlStorage) =>
  sql
    .exec<{ due: number | null }>(
      `SELECT min(json_extract(plan,'$.until')) AS due FROM ${STARTED} WHERE ${UNTIL} IS NOT NULL`,
    )
    .one().due;
/**
 * Whether no move of this Site, or of any without `cardId`, can still switch its place. A move whose time is over `at`
 * ends here, and the switch needs that time.
 */
export function endHandover(sql: SqlStorage, cardId: string | null, at: number): boolean {
  const card = "(?1 IS NULL OR card_id=?1)";
  sql.exec(
    `UPDATE ${STARTED} SET plan=json_remove(plan,'$.until') WHERE ${card} AND ${UNTIL}<=?2`,
    cardId,
    at,
  );
  return (
    sql.exec(`SELECT 1 FROM ${STARTED} WHERE ${card} AND ${UNTIL} IS NOT NULL`, cardId).toArray().length === 0
  );
}

export function releasePlugin(config: ReleaseConfig): Plugin & {
  inspect: InspectRelease;
  goesOn: ReleaseGoesOn;
  takes: ReleaseTakes;
  /** Sets up the data of the live versions whose client stopped before that, and calls `ended` after each. */
  setUpData: (
    rows: ReturnType<typeof unconfirmed>,
    ended: (ready: boolean) => Promise<void>,
  ) => Promise<void>;
} {
  const { sql, storage, bridge, bucket } = config;
  const notify = () => config.publish([{ event: { type: "graph.changed", changeId: null }, to: "all" }]);
  /** The tunnel that serves the card on `placeId`; null on the edge and for a `lan` card (`workloadIngress`). */
  function tunnelOf(graph: Graph, placeId: CardId, card: Card) {
    if (placeId === PLACE_EDGE_ID) return null;
    const place = graph.cards.get(placeId);
    if (!place?.capabilities.place) changed();
    return workloadIngress(graph, { ...card, placeId }) === "lan" ? null : config.tunnelOf(placeId);
  }
  // A driver move can change both the place and the rules for external DNS.
  function validateDestination(
    graph: Graph,
    card: Card,
    placeId: CardId,
    hostnames: readonly string[],
    viewer: MemberId,
  ) {
    const lan = placeId !== PLACE_EDGE_ID && workloadIngress(graph, { ...card, placeId }) === "lan";
    config.validateHostnames?.(card.id, hostnames, undefined, lan, viewer, placeId === PLACE_EDGE_ID);
  }
  /**
   * Whether only several people can give this caller what a hook, webhook or button needs. Somebody whose share asks one
   * person, or needs a passkey, asks nobody for it: `site.configure` would not ask for them either.
   */
  const onlySeveral = (memberId: MemberId, lacks: readonly Requirement[]) =>
    lacks.some(
      (need) =>
        evaluateRule(loadGraph(sql), { caller: memberId, passkey: true, requirements: [need] }, Date.now())
          .verdict === "refuse",
    ) && !!config.combined?.()?.readers(memberId, lacks);
  /** Where this deploy did not ask them, such as one that an event started, or whoever set it up lost a share since. */
  const hooksFirst = (memberId: MemberId) => (lacks: Requirement) =>
    onlySeveral(memberId, [lacks])
      ? " This deploy asked nobody for it. Run site.configure with it first, which asks the people who can approve it. Then deploy again."
      : "";
  /** Its features as this caller sets them up, with what the people of its request approved. */
  const granted = (
    memberId: MemberId,
    cardId: CardId,
    active: ActiveConfig,
    graph: Graph,
    request?: string,
  ) =>
    grants(cardId, active, memberId, graph, {
      instead: hooksFirst(memberId),
      ...(request ? { request, approved: requestNeeds(sql, request) } : {}),
    });
  const grants = siteGrants({
    cards: sqlCards(sql),
    graph: () => loadGraph(sql),
  });
  async function machineSite(placeId: CardId, cardId: CardId, caller: PluginCaller) {
    const site = (await bridge?.machineCall(placeId, cardId, "site.releases", caller.memberId, {})) as
      { staging?: boolean; current?: string | null; configDigest?: string } | undefined;
    // An older daemon would publish immediately on receipt of a site.deploy_bundle Session.
    if (
      !site?.staging ||
      (site.current !== null && (typeof site.current !== "string" || !RELEASE_TAG.test(site.current)))
    )
      throw new PluginError("offline", "Update the daemon to stage Site releases before activation.");
    return site;
  }
  const findRow = (cardId: CardId, revision: string) =>
    sql
      .exec<ReleaseRow>("SELECT * FROM site_releases WHERE revision=? AND card_id=?", revision, cardId)
      .toArray()[0];
  const rowOf = ({ revision, cardId }: Ref) => {
    const row = findRow(cardId, revision);
    if (!row) throw new PluginError("not-found", "Unknown Site release.");
    return row;
  };
  function getCard(caller: PluginCaller, id: CardId, missing: () => never = changed) {
    if (pauseModeOf(sql) !== "off") throw new PluginError("paused", PAUSED_MESSAGE);
    const graph = loadGraph(sql);
    const card = graph.cards.get(id);
    if (!card) return missing();
    if (caller.wrongRef !== undefined) throw new PluginError("refused", caller.wrongRef);
    if (
      caller.memberId === EVERYONE_MEMBER_ID ||
      (caller.preview && (!caller.oidcPr || previewLink(card)?.config["pr"] !== caller.oidcPr))
    )
      changed();
    return { graph, card };
  }
  function snapshot(graph: Graph, card: Card) {
    const machine = machinePlace(card);
    return canonicalJson({
      place: card.placeId,
      ingress: machine ? workloadIngress(graph, card) : null,
      room: card.roomId,
      workload: card.capabilities.workload,
      data: card.capabilities.data,
      prior: activeSiteRevision(sql, card.id),
      namespaces: workloadDriver(card) === "cf-worker" ? workerNamespaces(sql, card.id) : [],
      previews:
        workloadDriver(card) === "site"
          ? []
          : [...graph.cards.values()].filter((each) => previewOf(each) === card.id).map((each) => each.id),
    });
  }
  const started = (caller: PluginCaller, row: ReleaseRow, plan: Plan, graph: Graph) =>
    row.caller === caller.memberId &&
    (plan.principal === undefined ||
      plan.principal === releasePrincipal(graph, caller.memberId, row.manifest)) &&
    caller.preview === plan.preview &&
    (caller.oidcRepoId ?? null) === plan.repoId;
  /**
   * Who may remove the app that a move left: who started the move, while its approval stands, and a person or an agent
   * who may do all of it alone.
   */
  function mayRemove(caller: PluginCaller, move: ReleaseRow) {
    const { graph, card } = getCard(caller, move.card_id);
    const now = Date.now();
    const old = planOf(move);
    const plan = { ...old, requirements: removalNeeds(card, old.retire!, old.placeId) };
    const own = started(caller, move, plan, graph);
    const { combinedId } = old;
    const stands = () => !combinedId || config.combined?.()?.approversStay(combinedId, now) === true;
    if (own && passes(() => approved(caller, { ...move, current: 1 }, plan, graph, now)) && stands())
      return true;
    const { memberId, passkey = false } = caller;
    const rule = evaluateRule(graph, { caller: memberId, passkey, requirements: plan.requirements }, now);
    return (own || callerRepo(graph, memberId) === null) && rule.verdict === "run";
  }
  /** The moves that this caller may finish, oldest first. */
  const movesOf = (caller: PluginCaller, cardId: CardId) =>
    openMoves(sql, cardId).filter((move) => mayRemove(caller, move));
  function verify(caller: PluginCaller, row: ReleaseRow, inspectOnly = false) {
    const { graph, card } = getCard(caller, row.card_id);
    const plan = planOf(row);
    if (
      plan.cancelled ||
      !started(caller, row, plan, graph) ||
      tunnelOf(graph, plan.placeId, card) !== plan.tunnelId ||
      (plan.runsOn !== undefined &&
        !matchingPlaces(graph, plan.runsOn, config.machineStatus).some(
          (place) => place.id === plan.placeId,
        )) ||
      card.roomId !== plan.roomId
    )
      changed();
    const now = Date.now();
    // The machine keeps what a move left for a day too.
    const ends = plan.approvalId || plan.combinedId || plan.retire?.kind === "site";
    if (!row.current && ends && startEnds(row.revision) <= now) changed();
    const needsProof = approved(caller, row, plan, graph, now, inspectOnly);
    if (row.current) {
      if (
        card.placeId !== plan.placeId ||
        workloadDriver(card) !== "site" ||
        activeSiteRevision(sql, card.id) !== row.revision ||
        !keepsRoute(sql, graph, row, now)
      )
        changed();
    }
    return { graph, card, plan, needsProof };
  }
  const approved = (
    caller: PluginCaller,
    row: ReleaseRow,
    plan: Plan,
    graph: Graph,
    now: number,
    inspectOnly = false,
  ) =>
    plan.combinedId
      ? combinedStands(caller, row, plan, graph, now)
      : ordinaryStands(caller, row, plan, graph, now, inspectOnly);
  /** The last request that held: until the database changes or a share ends, so many files read the shares once. */
  let held: { readonly id: string; readonly changes: number; readonly until: number } | null = null;
  function holds(id: string) {
    const [changes, now] = [store.totalChanges(sql), Date.now()];
    if (held?.id === id && held.changes === changes && now < held.until) return true;
    if (config.combined?.()?.holds(allOf(id)) !== true) return false;
    const { until } = sql
      .exec<{ until: number | null }>("SELECT min(ends_at) AS until FROM wires WHERE ends_at>?", now)
      .one();
    held = { id, changes, until: until ?? Infinity };
    return true;
  }
  /** Until it goes live, both approvals must hold. After that, the caller still needs any share that covers a deploy. */
  function combinedStands(caller: PluginCaller, row: ReleaseRow, plan: Plan, graph: Graph, now: number) {
    const asker = { caller: caller.memberId, passkey: caller.passkey ?? false };
    const covered = () =>
      askableVerdict(graph, asker, plan.requirements, plan.askable ?? [], now).verdict !== "refuse" ||
      // An approver lent the address of a new page. It is there now, and nobody has to lend it again.
      !!config
        .combined?.()
        ?.readers(
          caller.memberId,
          plan.mapDrop
            ? plan.requirements.filter(({ targetId }) => targetId === row.card_id)
            : plan.lent
              ? plan.requirements.slice(0, 1)
              : plan.requirements,
        );
    const id = plan.combinedId!;
    // Where the caller verified, only that login sends the files and makes them live.
    if (!(row.current ? covered() : holds(id) && config.combined?.()?.goesOn(caller, id))) changed();
    return false;
  }
  /** The ordinary rule. true: only an inspection may go on, because the caller has to confirm with a passkey. */
  function ordinaryStands(
    caller: PluginCaller,
    row: ReleaseRow,
    plan: Plan,
    graph: Graph,
    now: number,
    inspectOnly: boolean,
  ) {
    const policy = (passkey: boolean) =>
      askableVerdict(graph, { caller: caller.memberId, passkey }, plan.requirements, plan.askable ?? [], now);
    const actual = policy(caller.passkey ?? false);
    const needsProof = actual.verdict === "refuse" && actual.reason === "missing" && actual.passkeyHelps;
    if (needsProof && !inspectOnly)
      throw new PluginError("passkey", "Confirm with your passkey.", plan.requirements);
    // Going live used up the "once" of this app. The same call still reads how that went, and finishes it.
    if (row.current && !plan.approvalId && approvedOnce(graph, caller.memberId, row.card_id as CardId, now))
      return false;
    // Proof can still leave a required Ask. Only inspection may check that hypothetical policy.
    const verdict = needsProof ? policy(true) : actual;
    if (
      verdict.verdict === "refuse" ||
      (verdict.verdict === "ask" && ((!plan.approvalId && !plan.consentId) || (caller.noAsk && !inspectOnly)))
    )
      changed();
    // A draft ends with the approval that it started from, also for a caller who needs none any more: the clean-up may
    // have its files by then. The caller stages again.
    const ask = approvalOf(plan);
    if (!row.current && plan.consentId && approvalEnds(ask ?? null, row.request_id) <= now) changed();
    // A live version needs no consent any more. Until then each step checks who can open the page now.
    const live = plan.page && row.current;
    if (
      plan.consentId &&
      !live &&
      verdict.verdict === "ask" &&
      !consentOf(graph, { ...caller, ...(needsProof ? { passkey: true } : {}) }, row, plan, now, ask)
    )
      changed();
    // A move also needs its approval until the workload from before is gone.
    if (plan.approvalId && (!row.current || plan.retire)) {
      if (ask?.state !== "approved") changed();
      const spec = decodeSpec(ask.spec);
      if (
        !spec.answer ||
        // Who approved it, or their group, is gone.
        ![spec.answer.by, ask.approver].every((id) => graph.members.has(id as MemberId)) ||
        (spec.publish && spec.answer.login !== loginOfMember(graph, spec.answer.by as MemberId)) ||
        spec.revoked ||
        spec.superseded ||
        // What the approval says about the app, such as who can open it, is no part of `before`.
        (!row.current && approvalLapsed(graph, ask, spec, now, true)) ||
        (verdict.verdict === "ask" &&
          verdict.pending.some((p) => !p.approvers.includes(ask.approver as MemberId))) ||
        evaluateAnswer(
          graph,
          {
            approver: spec.answer.by as MemberId,
            passkey: spec.answer.passkey === true,
            ask: {
              caller: caller.memberId,
              passkey: spec.callerPasskey ?? false,
              approverId: ask.approver as MemberId,
              requirements: plan.requirements,
            },
            grant: null,
          },
          now,
        ).verdict !== "run"
      )
        changed();
    }
    return needsProof;
  }
  /** Whoever sent the release, and whoever approved it. */
  const behindIt = ({ memberId, passkey = false }: PluginCaller, { approvalId, combinedId }: Plan) =>
    behindCode(sql, { memberId, passkey }, combinedId ?? approvalId ?? undefined);
  /** The approval that a release started from. undefined: it needed none. */
  const approvalOf = ({ approvalId, consentId }: Plan) => {
    const id = approvalId ?? consentId;
    return id ? store.getAsk(sql, id) : undefined;
  };
  const consentOf = (
    graph: Graph,
    caller: PluginCaller,
    { card_id: cardId, request_id: requestId }: Pick<ReleaseRow, "card_id" | "request_id">,
    plan: Plan,
    now = Date.now(),
    consent?: store.Ask | null,
  ) =>
    pageConsent(
      sql,
      graph,
      { memberId: caller.memberId, passkey: caller.passkey ?? false },
      { ...plan, cardId, requestId, ...(consent === undefined ? {} : { consent }) },
      now,
    );
  const liveRow = (cardId: CardId) => {
    const revision = activeSiteRevision(sql, cardId);
    return revision ? findRow(cardId, revision) : undefined;
  };
  /** The approval of the version that is live now, whoever published it. */
  const liveApproval = (cardId: CardId) => {
    const live = liveRow(cardId);
    const plan = live && planOf(live);
    if (plan?.combinedId) return operationReference(sql, plan.combinedId)?.review.spec;
    const ask = plan && approvalOf(plan);
    return ask ? decodeSpec(ask.spec) : undefined;
  };
  /** What the publisher reads of a live page. */
  function report(caller: PluginCaller, row: ReleaseRow): SiteRelease {
    const plan = planOf(row);
    const graph = loadGraph(sql);
    const card = graph.cards.get(row.card_id);
    if (!plan.page || !plan.version || !card) return outcome(row);
    const [host] = plan.hostnames;
    return {
      ...outcome(row),
      page: {
        name: card.name,
        room: graph.rooms.get(card.roomId)?.name ?? card.roomId,
        address: host ? `https://${host}` : (plan.addresses?.[0] ?? null),
        version: plan.version,
        viewers: audienceOf(graph, cardTarget(card.id), Date.now()),
      },
    };
  }
  /**
   * Nothing changed since this caller started the release, so the same deploy again finishes it, or finds it live. After
   * a change of the card, its access or its machine the same files are a new release, with its own approval.
   */
  async function unchanged(caller: PluginCaller, row: ReleaseRow) {
    if (!stands(caller, row)) return false;
    const { placeId } = planOf(row);
    // `site.rollback` switches the files on the machine and tells the graph nothing.
    return (
      row.state !== "confirmed" ||
      placeId === PLACE_EDGE_ID ||
      (await machineSite(placeId, row.card_id, caller)).current === row.revision
    );
  }
  function stands(caller: PluginCaller, row: ReleaseRow) {
    try {
      verify(caller, row);
      return true;
    } catch (error) {
      if (error instanceof PluginError && error.message === RELEASE_CHANGED) return false;
      throw error;
    }
  }
  function passes(check: () => unknown) {
    try {
      check();
      return true;
    } catch (error) {
      if (error instanceof PluginError) return false;
      throw error;
    }
  }
  const owned = (caller: PluginCaller, input: Ref) => {
    const row = rowOf(input);
    verify(caller, row);
    return row;
  };
  function stage(caller: PluginCaller, input: Ref) {
    const row = owned(caller, input);
    if (row.state !== "staging") changed();
    if (planOf(row).mapDrop && activeSiteRevision(sql, row.card_id) !== "") changed();
    return row;
  }
  async function deploy(
    caller: PluginCaller,
    cardId: CardId,
    id: string | undefined,
    manifest: Manifest,
    /** The version that the caller means to replace, or null for none. */
    seen?: string | null,
    subscriptions?: RecipeEvents,
  ) {
    validateFiles(manifest.files);
    const fallback = siteFallback(manifest.spa);
    if (fallback && !manifest.files.some((file) => file.path === fallback))
      throw new PluginError("invalid", "The Site bundle lacks the navigation fallback " + fallback + ".");
    const digest = await jobSpecHash(manifest);
    const head = activeSiteRevision(sql, cardId);
    if (!id && head) {
      const active = findRow(cardId, head);
      if (
        active &&
        active.caller === caller.memberId &&
        active.request_id.startsWith("local-") &&
        active.manifest === digest &&
        // It went live without finishing a move, and this caller may do that now.
        !(active.state === "confirmed" && movesOf(caller, cardId).length > 0) &&
        (await unchanged(caller, active))
      )
        return outcome(active);
    }
    const prior =
      id &&
      sql
        .exec<ReleaseRow>(
          "SELECT * FROM site_releases WHERE caller=? AND card_id=? AND request_id=?",
          caller.memberId,
          cardId,
          id,
        )
        .toArray()[0];
    if (prior) {
      if (prior.manifest !== digest)
        throw new PluginError(
          "invalid",
          "This request ID already names a release with a different manifest. To resume it, use the original build and settings. For changed files or settings, start a new workflow run or use a new request ID. A GitHub rerun reuses the run ID.",
        );
      const open = prior.current || prior.state === "staging" || prior.state === "activating";
      if (!open || !(await unchanged(caller, prior))) {
        if (!id.startsWith("github-")) changed();
        throw new PluginError(
          "refused",
          "The card or its live version changed after this workflow run. Start a new workflow run to deploy again.",
        );
      }
      return report(caller, prior);
    }
    const { graph, card } = getCard(caller, cardId, () => {
      throw noCard(cardId);
    });
    manifest = asTheCard(graph, card, manifest);
    const need: Requirement = { ...cardTarget(cardId), level: "control", op: OP };
    const controls = (passkey: boolean) =>
      evaluateRule(graph, { caller: caller.memberId, passkey, requirements: [need] }, Date.now());
    const control = controls(caller.passkey ?? false);
    // Where somebody else has to approve too, a login verifies in the request.
    const alone = !caller.session || controls(true).verdict !== "ask";
    if (control.verdict === "refuse" && control.reason === "missing" && control.passkeyHelps && alone)
      throw new PluginError("passkey", "Confirm with your passkey.", [need]);
    const drop = id ? findDrop(sql, caller.memberId, id) : undefined;
    // The ordinary rule leaves out a share that needs several approvals.
    const several = (!caller.cause && !caller.preview && config.combined?.()) || null;
    /** The request that made this page. Its approvals cover these first files too. */
    const pageRequest = drop && several ? requestOfDrop(sql, drop) : null;
    await several?.prepare();
    // A Card that no share of the caller covers reads like one that does not exist.
    if (control.verdict === "refuse" && !several?.readers(caller.memberId, [need])) throw noCard(cardId);
    if (drop) {
      if (
        card.placeId !== PLACE_EDGE_ID ||
        !drop.draft ||
        drop.card_id !== cardId ||
        card.roomId !== drop.room ||
        head !== "" ||
        caller.preview ||
        caller.oidcRepoId ||
        caller.cause
      )
        changed();
      const draft = JSON.parse(drop.draft) as Draft;
      if (
        canonicalJson(dropManifest(draft.siteDrop)) !== canonicalJson(manifest) ||
        !dropMatches(graph, drop, draft, await config.askKey(), card)
      )
        changed();
    }
    const placeId = target(config, graph, card, caller, manifest);
    if (placeId === PLACE_EDGE_ID && ownWorkloadIngress(card) === "lan")
      throw new PluginError("refused", "A LAN workload runs only on a machine. Add runsOn to its recipe.");
    const body = capabilityConfig(card, "workload");
    const present = configHostnames(
      Array.isArray(body?.["hostnames"]) ? { hostnames: body["hostnames"] } : body,
    );
    const hostnames = [...new Set(manifest.hostnames ?? present)];
    const moving = workloadDriver(card) !== "site";
    if ((moving || placeId !== PLACE_EDGE_ID) && !hostnames.length)
      throw new PluginError("invalid", "Give the replacement Site a hostname.");
    validateDestination(graph, card, placeId, hostnames, caller.memberId);
    if (caller.preview) keepsItsAddress(card, hostnames);
    const askable = config.zoneRequirements?.({ cardId, hostnames }, OP) ?? [];
    const requirements: Requirement[] = [need, ...askable];
    /** The hooks, webhooks and buttons that rest on the approvals of this deploy, with what they need. */
    const rests = new Map<string, readonly Requirement[]>();
    /** The caller verifies in this request anyway, so it can also ask for what else needs that. */
    const proves = () => !!caller.session && several?.verifies(caller.memberId, [need, ...askable]) === true;
    if (manifest.active) {
      const problem = placeId === PLACE_EDGE_ID ? null : machineDataProblem(manifest.active);
      if (problem) throw new PluginError("invalid", problem);
      if (placeId !== PLACE_EDGE_ID) bridge?.requireSiteCalls(placeId, manifest.active);
      requirements.push(
        ...configureNeeds({ cardId, active: manifest.active }).map((n) => ({
          ...n,
          op: n.op ?? "site.configure",
        })),
      );
      grants(cardId, manifest.active, caller.memberId, graph, {
        instead: hooksFirst(caller.memberId),
        ...(several
          ? {
              rests,
              gives: (lacks) =>
                onlySeveral(caller.memberId, lacks) &&
                (proves() || !several.verifies(caller.memberId, lacks)) &&
                several.readers(caller.memberId, [...requirements, ...lacks]) !== null,
            }
          : {}),
      });
    }
    if (caller.preview && requirements.some((n) => n.level === "control" && n.targetId !== cardId)) changed();
    const before = snapshot(graph, card);
    const current = activeSiteRevision(sql, cardId);
    // The map knows no version for a head without its row, which Undo of an older kitshn left.
    const known = seen === null && !!current && !findRow(cardId, current) ? null : current || null;
    if (seen !== undefined && seen !== known) throw new PluginError("refused", VERSION_REPLACED);
    const beforeDigest = await jobSpecHash(before);
    /**
     * The release that this deploy started already, also from another client. Its start used the approval up, so it must
     * not ask again. One that can never go live makes room for the next. `found`: the predecessor as it is now, which
     * can change outside of the graph.
     */
    const startedRow = (found?: Pick<Plan, "retire" | "previousMachineSite">) => {
      const row = sql
        .exec<ReleaseRow>(
          `SELECT * FROM site_releases WHERE caller=? AND card_id=? AND manifest=? AND state IN ('staging','activating')
             AND ${id ? "request_id=?" : "request_id LIKE 'local-%' AND json_extract(plan, '$.before')=?"}
           ORDER BY revision DESC LIMIT 1`,
          caller.memberId,
          cardId,
          digest,
          id ?? beforeDigest,
        )
        .toArray()[0];
      // A lost machine reply can leave the daemon ahead of the graph. Resume the dispatched
      // revision before asking the daemon for a new predecessor.
      if (!row) return null;
      const { retire, previousMachineSite } = planOf(row);
      if (row.state === "activating") {
        // The approval of a move can end after a try that failed. The next call asks again.
        if (retire?.kind === "site" && !stands(caller, row)) return null;
        verify(caller, row);
        return outcome(row);
      }
      const same = found && canonicalJson({ retire, previousMachineSite }) === canonicalJson(found);
      return same && stands(caller, row) ? outcome(row) : null;
    };
    const begun = startedRow();
    if (begun) return begun;
    const retire = await predecessor(config, card, caller, placeId);
    if (retire) requirements.push(...removalNeeds(card, retire, placeId));
    // A recipe without features keeps those of the map.
    const leaves = retire?.kind === "site" && (manifest.active ?? activeConfigOf(card) ?? {});
    if (leaves) {
      const problem = machineDataProblem(leaves);
      if (problem) throw new PluginError("invalid", problem);
      bridge?.requireSiteCalls(placeId, {}, true);
      if (tunnelOf(graph, placeId, card) === null)
        throw new PluginError(
          "refused",
          `The machine ${placeId} has no tunnel yet, so the address cannot go there.`,
        );
      const bytes = (await config.object(cardId)?.dataSize()) ?? 0;
      if (bytes > MAX_EXPORT_BYTES) throw new PluginError("invalid", tooLarge(cardId, bytes));
    }
    const artifactDigest = await jobSpecHash(
      manifest.files.map(({ path, sha256 }): SiteArtifactFile => ({ path, sha256 })),
    );
    const page = placeId === PLACE_EDGE_ID && !retire && isPage(manifest);
    const ruleWith = (passkey: boolean) =>
      askableVerdict(
        graph,
        { caller: caller.memberId, passkey },
        requirements,
        page ? askable : [],
        Date.now(),
      );
    const rule = ruleWith(caller.passkey ?? false);
    // The share of the Card alone does not decide: a move or a new address needs more, which another share may cover.
    const missing = rule.verdict === "refuse" && rule.reason === "missing" && !rule.passkeyHelps;
    const library = page ? libraryAddress(sql, cardId, config.context?.().zone ?? null) : null;
    // The approval of a new page also covers its first files, and one for a day its next versions.
    const covers = () =>
      page &&
      id !== undefined &&
      pageConsent(
        sql,
        graph,
        { memberId: caller.memberId, passkey: caller.passkey ?? false },
        { cardId, requestId: id, addresses: pageAddresses(hostnames, library), requirements, askable },
        Date.now(),
      ) !== null;
    // Only a login can verify in a request, for a share that also needs a passkey.
    const asks =
      rule.verdict !== "run" &&
      (ruleWith(false).verdict === "ask" || (!!caller.session && ruleWith(true).verdict === "ask")) &&
      !askedBefore(sql, caller.memberId, OP, cardId) &&
      !covers();
    const combined = !pageRequest && (rests.size > 0 || missing || asks) ? several : null;
    // Whoever controls the machine reaches the app there. So somebody has to hold that, before any file goes out.
    const gives = (giver: Giver) =>
      moves(card, placeId)
        ? approversOfGifts(graph, withPlace(graph, card, placeId), giver, false, Date.now())
        : null;
    const approvers = gives({ memberId: caller.memberId, passkey: caller.passkey ?? false });
    if (approvers && !combined) {
      const one = rule.verdict === "ask" ? pickApprover(rule.pending) : null;
      if (one === null && !gives({ memberId: caller.memberId, passkey: true }))
        throw new PluginError("passkey", "Confirm with your passkey.", requirements);
      if (one === null || !approvers.enough([one], requirements))
        throw refusedFor({ reason: one === null ? "gives-more-than-held" : "approvers-hold-less" });
    }
    // One approver of a page who can give its new address too is enough, so nobody of another share is asked.
    const lent = page && asks && combined ? lentBy(graph, caller.memberId, combined, need, askable) : [];
    /** Its functions and commands. Whoever deploys alone gets asked for them by `subscriptions.replace`, as before. */
    const brought =
      (combined &&
        subscriptions &&
        config.brought?.(caller.memberId, subscriptions, proves() ? undefined : false)) ||
      null;
    const listed = new Set(requirements.map((each) => canonicalJson(each)));
    for (const each of [...[...rests.values()].flat(), ...(brought?.needs ?? [])])
      if (!listed.has(canonicalJson(each))) {
        listed.add(canonicalJson(each));
        requirements.push(each);
      }
    brought?.check();
    const asked = requirements.filter((each) => !lent.includes(each));
    if (combined && !combined.readers(caller.memberId, asked)) {
      const missing = asked
        .filter((each) => !combined.readers(caller.memberId, [each]))
        .map((requirement) => ({ requirement, conferredBy: [] }));
      if (missing.length === 0) changed();
      const refused = { verdict: "refuse", reason: "missing", missing, passkeyHelps: false } as const;
      throw refusal(sql, graph, caller.memberId, refused, OP, Date.now(), undefined, [cardId, manifest]);
    }
    if (library && manifest.files.length > 1)
      throw new PluginError(
        "invalid",
        `${cardId} is one imported file. Publish one file to it, or a new page.`,
      );
    // The approval of a page covers its files. The addresses that somebody gave it stay as they are.
    if (
      page &&
      !drop &&
      present.length &&
      canonicalJson(hostnames.toSorted()) !== canonicalJson([...new Set(present)].sort()) &&
      (combined || rule.verdict === "ask")
    )
      throw new PluginError(
        "refused",
        "New files keep the addresses that the page has now. Leave hostnames out, and change the address with: kitshn address <page> <hostname>",
      );
    const addresses = pageAddresses(hostnames, library);
    const previousMachineSite =
      placeId === PLACE_EDGE_ID ? null : ((await machineSite(placeId, cardId, caller)).current ?? null);
    // A rollback on the machine changes no row here.
    const started = startedRow({ retire, previousMachineSite });
    if (started) return started;
    const liveRelease = leaves ? head : (previousMachineSite ?? head);
    const live = liveRelease ? findRow(cardId, liveRelease) : undefined;
    const now = !moving && (head !== "" || previousMachineSite !== null) ? servedBy(live) : null;
    const serves = servesAfter(manifest, placeId === PLACE_EDGE_ID ? null : (now?.serves ?? SERVES_NOTHING));
    const { leftOut }: ActiveConfig = manifest.active ?? {};
    const plan: Plan = {
      ...(page
        ? {
            page,
            askable,
            addresses,
            ...(manifest.files.length === 1 ? { only: manifest.files[0]!.path } : {}),
          }
        : {}),
      principal: releasePrincipal(graph, caller.memberId, digest),
      ...(fallback ? { fallback } : {}),
      managesData: manifest.active !== undefined,
      ...(placeId === PLACE_EDGE_ID ? {} : { serves }),
      previousMachineSite,
      before: beforeDigest,
      tunnelId: tunnelOf(graph, placeId, card),
      ...(retire && manifest.runsOn !== undefined ? { runsOn: manifest.runsOn } : {}),
      hostnames,
      placeId,
      retire,
      artifactDigest,
      roomId: card.roomId,
      requirements,
      ...(lent.length > 0 ? { lent } : {}),
      approvalId: null,
      repoId: caller.oidcRepoId ?? null,
      preview: caller.preview,
      ...(leftOut ? { leftOut: leftOutText(leftOut, (id) => said`${id}`).map(({ text }) => text) } : {}),
    };
    const transition = retire &&
      retire.kind !== "site" && {
        from: retire.kind,
        fromPlaceId: card.placeId,
        toPlaceId: placeId,
        hostnames,
        retire:
          retire.kind === "compose"
            ? `Compose project ${showValue(retire.project)} (${retire.release})`
            : `Worker script ${showValue(retire.script)} (${retire.deployment})`,
        deletes:
          retire.kind === "compose"
            ? []
            : [
                ...retire.namespaces.map((ns) => `KV namespace ${showValue(ns.name)} (${ns.namespaceId})`),
                "any Durable Object data of the Worker",
              ],
      };
    const repoRun = repoRunOf(graph, caller);
    const key = await config.askKey();
    const reference = id
      ? await askBinding(key, "release.request", {
          cardId,
          id,
          repo: plan.repoId,
          preview: plan.preview,
          principal: releasePrincipal(graph, caller.memberId, id),
        })
      : null;
    const approvedBefore = liveApproval(cardId);
    /** What its request says, for one person and for several. */
    const pageSays = page && {
      askable,
      page: (full: Graph, shown: Graph) => {
        const { name } = full.cards.get(cardId)!;
        const asked = {
          name,
          cardId,
          requestId: id ?? digest,
          roomId: card.roomId,
          addresses,
          files: manifest.files,
          live: approvedBefore,
        };
        return {
          ...pageAsk(full, shown, caller.memberId, asked, Date.now()),
          text: pageText(name, addresses, !!head),
        };
      },
      inputs: () => pageFiles(manifest.files),
    };
    const view: ReleaseView = {
      cardId,
      machine: placeId === PLACE_EDGE_ID ? null : placeId,
      moves: moving,
      leaves,
      before: now,
      hostnamesBefore: now === null && !moving ? [] : present,
      hostnames,
      serves,
      manifest,
      artifactDigest,
    };
    const shown = cardLabel(graph, cardId);
    const render = (name: string) => releaseTitle(view, name);
    const { text, spots } = askText(render(shown), [{ id: cardId, shown, is: "card", render }]);
    const consentId =
      page && id && !caller.noAsk && !combined
        ? consentOf(graph, caller, { card_id: cardId, request_id: id }, plan)
        : null;
    if (consentId) plan.consentId = consentId;
    const bind = { plan, digest, requestId: id ?? null, ...(brought?.count ? { subscriptions } : {}) };
    const who = publicName(graph, caller.memberId);
    const after =
      retire && lost(leaves ? "kitshn cannot move the app back." : "Undo cannot restore a retired workload.");
    const gateResult: { approvalId?: AskId } =
      consentId || combined || pageRequest
        ? {}
        : await gateDeployEnsure(
            storage,
            {
              memberId: caller.memberId,
              passkey: caller.passkey ?? false,
              ...(caller.passkeyAt === undefined ? {} : { passkeyAt: caller.passkeyAt }),
              ...(caller.from ? { from: caller.from } : {}),
            },
            {
              op: OP,
              askKey: key,
              requirements,
              after: after ?? BY_CALL,
              now: Date.now(),
              deferUse: true,
              onAsk: (ask: string) => {
                const data = startedRow({ retire, previousMachineSite });
                if (data) throw new AskPendingSignal({ result: { ok: true, data }, events: [] });
                if (!reference) return;
                sql.exec(
                  "UPDATE asks SET spec=json_set(spec,'$.releaseRequest',?) WHERE id=? AND json_extract(spec,'$.releaseRequest') IS NULL",
                  reference,
                  ask,
                );
                if (!drop) return;
                const now = findDrop(sql, caller.memberId, drop.request_id);
                if (!now?.draft || (now.ask_id && now.ask_id !== ask && !replacedBy(sql, now.ask_id, ask)))
                  changed();
                sql.exec(
                  "UPDATE site_drops SET ask_id=? WHERE caller=? AND request_id=?",
                  ask,
                  caller.memberId,
                  drop.request_id,
                );
              },
              text: pageSays ? pageText(card.name, addresses, !!head) : text,
              bind,
              release: { cardId, live: head },
              // `plan` holds the state before the release, so the same call later has another binding.
              sameCall: await askBinding(key, "release.same", { cardId, digest, repo: plan.repoId }),
              ...(pageSays
                ? pageSays
                : {
                    spots,
                    inputs: (names: AskNames) => releaseLines(view, names),
                  }),
              ...(repoRun ? { repoRun } : {}),
              ...(caller.noAsk ? { noAsk: true } : {}),
              ...(transition
                ? {
                    deploy: { roomId: card.roomId, missingRoom: null, wires: [], envSummary: [], transition },
                  }
                : {}),
            },
          );
    // A new approval after expiry must not resume the old approval's staging row.
    plan.approvalId = gateResult.approvalId ?? null;
    if (drop) {
      const current = findDrop(sql, caller.memberId, drop.request_id);
      if (!current?.draft || (current.ask_id && current.ask_id !== (pageRequest ?? plan.approvalId)))
        changed();
    }
    const revision =
      new Date().toISOString().replaceAll(/[^0-9]/g, "") +
      "-" +
      crypto.randomUUID().replaceAll("-", "").slice(0, 22);
    // The same move can start again after a day. `startedRow` finds one that still goes on.
    const localId = id ?? "local-" + (await jobSpecHash({ digest, plan, ...(leaves ? { revision } : {}) }));
    if (drop) plan.mapDrop = true;
    /** Writes the start of the release, and uses its approval up in the same transaction. */
    const begin = (combinedId: string | null = null) => {
      const fresh = getCard(caller, cardId);
      const active =
        manifest.active &&
        granted(caller.memberId, cardId, manifest.active, fresh.graph, combinedId ?? undefined);
      if (snapshot(fresh.graph, fresh.card) !== before) changed();
      const at = Date.now();
      if (combinedId) plan.combinedId = combinedId;
      const events = (combinedId && brought?.on(combinedId)) || [];
      if (events.length > 0) plan.events = events;
      const requestId = id ?? (combinedId ? "local-" + combinedId : localId);
      sql.exec(
        "INSERT INTO site_releases(revision,card_id,caller,request_id,manifest,state,plan,files) VALUES (?,?,?,?,?,'staging',?,?) ON CONFLICT(caller,card_id,request_id) DO NOTHING",
        revision,
        cardId,
        caller.memberId,
        requestId,
        digest,
        JSON.stringify(plan),
        JSON.stringify(manifest.files),
      );
      const row = sql
        .exec<ReleaseRow>(
          "SELECT * FROM site_releases WHERE caller=? AND card_id=? AND request_id=?",
          caller.memberId,
          cardId,
          requestId,
        )
        .one();
      if (row.manifest !== digest) changed();
      if (row.revision === revision && plan.approvalId) spendApproval(sql, plan.approvalId, at);
      // Combined approvals checked everything in this transaction.
      if (!combinedId) verify(caller, row);
      // From here on a Pause or a lost share ends what it brings, also before it is live.
      else if (row.revision === revision) {
        const stands = [
          ...(active ? standingEntries(fresh.graph, active, combinedId) : []),
          ...events.map(({ id: event, needs }) => ({ name: standingName(event), needs })),
        ];
        if (stands.length > 0) standsFor(sql, combinedId, stands);
      }
      return row;
    };
    let staged: ReleaseRow;
    if (combined) {
      const hash = await askBinding(key, OP, bind);
      const other = startedRow({ retire, previousMachineSite });
      if (other) return other;
      const gated = combined.gate(caller, {
        op: OP,
        hash,
        requirements: asked,
        deploys: { cardId, lent },
        ...(approvers ? { approvers } : {}),
        after: after ?? BY_CALL,
        text: (names) => render(said`${names.card(cardId)}`.text),
        ...(brought?.count ? { found: RUNS_STAY } : {}),
        // Going live changes the app, and may not end what it brought. Until then `before` compares the app.
        ...(rests.size > 0 || brought?.count ? { fields: [] } : {}),
        inputs: (names, titled, sees) => [
          ...(transition
            ? moveLines(
                transition,
                placeId === PLACE_EDGE_ID ? "kitshn itself" : said`${names.card(placeId)}`.text,
              )
            : []),
          ...releaseLines(
            view,
            names,
            rests.size === 0
              ? undefined
              : (settings, also) =>
                  entriesPage(sql, graph, card, manifest.active ?? {}, rests, who, names, settings, also),
          ),
          ...(brought?.adds(names, titled, sees) ?? []),
          ...(brought?.count ? [onApprovals(who)] : []),
          ...eachEnds(rests.size + (brought?.count ?? 0)),
        ],
        ...pageSays,
      });
      if (!gated) changed();
      if (gated.kind === "ask") throw new AskPendingSignal(gated.outcome);
      staged = storage.transactionSync(() => {
        gated.use(Date.now());
        return begin(gated.id);
      });
    } else
      staged = storage.transactionSync(() => {
        if (pageRequest && !holds(pageRequest)) changed();
        return begin(pageRequest);
      });
    if (staged.revision === revision) {
      const ends =
        plan.approvalId || plan.combinedId || leaves
          ? startEnds(revision)
          : plan.consentId
            ? approvalEnds(approvalOf(plan) ?? null, staged.request_id)
            : null;
      if (ends !== null) pruneAt(sql, cardId, ends);
      notify();
    }
    return outcome(staged);
  }

  async function outstanding(row: ReleaseRow, files: Manifest["files"]) {
    if (!bucket) throw new PluginError("offline", "No release bucket.");
    const prefix = revisionPrefix(row.card_id, row.revision);
    const missing = new Set(files.map((file) => prefix + file.path));
    let cursor: string | undefined;
    do {
      const page = await bucket.list({ prefix, ...(cursor ? { cursor } : {}) });
      for (const object of page.objects) if (!missing.delete(object.key)) changed();
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    return files.filter((file) => missing.has(prefix + file.path));
  }
  async function ready(row: ReleaseRow, manifest: Manifest) {
    const missing = await outstanding(row, manifest.files);
    if (missing.length) throw new PluginError("invalid", `The release still needs ${missing.length} files.`);
    if (!bucket) throw new PluginError("offline", "No release bucket.");
    const prefix = revisionPrefix(row.card_id, row.revision);
    // Read the verified config objects once, before switching the pointer. Never fetch them on a page view.
    const rules: Record<string, string> = {};
    for (const name of ["_headers", "_redirects"]) {
      if (!manifest.files.some((file) => file.path === name)) continue;
      const file = await bucket.get(prefix + name, { range: { length: EDGE_SITE_RULES_MAX_BYTES + 1 } });
      if (!file || file.size > EDGE_SITE_RULES_MAX_BYTES)
        throw new PluginError("invalid", name + " must be at most 16 KB.");
      rules[name] = await file.text();
      if (name === "_redirects" && hasSiteRewrite(rules[name]))
        throw new PluginError(
          "invalid",
          "Site redirects do not support 200 rewrites. Use spa for document navigation.",
        );
    }
    return rules;
  }
  async function activate(caller: PluginCaller, input: Ref, manifest: Manifest) {
    const row = rowOf(input);
    const { graph, card, plan } = verify(caller, row);
    if ((await jobSpecHash(manifest)) !== row.manifest) changed();
    manifest = asTheCard(graph, card, manifest);
    const before = snapshot(graph, card);
    if ((await jobSpecHash(before)) !== plan.before) changed();
    const { placeId, hostnames } = plan;
    const leaves = plan.retire?.kind === "site";
    const check = () => {
      const current = rowOf(input);
      if (current.state !== "staging" && current.state !== "activating") changed();
      const fresh = verify(caller, current);
      if (
        snapshot(fresh.graph, fresh.card) !== before ||
        target(config, fresh.graph, fresh.card, caller, manifest, placeId) !== placeId
      )
        changed();
      validateDestination(fresh.graph, fresh.card, placeId, hostnames, caller.memberId);
      const givers = behindIt(caller, plan);
      if (givesMore(fresh.graph, fresh.card, placeId, givers))
        throw givesMore(
          fresh.graph,
          fresh.card,
          placeId,
          givers.map((giver) => ({ ...giver, passkey: true })),
        )
          ? refusedFor({ reason: "gives-more-than-held" })
          : new PluginError("passkey", "Confirm with your passkey.", plan.requirements);
      if ((manifest.active || leaves) && config.changesTime(card.id))
        throw new PluginError("offline", CHANGES_TIME);
      return {
        card: fresh.card,
        active:
          manifest.active && granted(caller.memberId, card.id, manifest.active, fresh.graph, plan.combinedId),
      };
    };
    let socket: string | null = null;
    const rules = placeId === PLACE_EDGE_ID ? await ready(row, manifest) : {};
    let deadline = Infinity;
    /** What the machine must hold when the place switches, and what it holds. */
    let digest: string | null = null;
    let taken: string | null | undefined = null;
    const prepareShapes = async () => {
      if (!manifest.active) return;
      check();
      const place = leaves ? PLACE_EDGE_ID : placeId;
      const until = await config.checkShapes(card.id, place, caller.memberId, manifest.active);
      // The rows of a Site that moves cannot change after this check.
      if (!leaves) deadline = until;
    };
    /** Without `digest` the machine takes the files that it lacks, in the background, and says how many are left. */
    const take = async (digest?: string) =>
      (await within(
        bridge!.machineCall(placeId, card.id, "site.take", caller.memberId, {
          revision: row.revision,
          ...(digest === undefined ? {} : { digest }),
        }),
        deadline,
      )) as { left?: number; digest?: string } | null;
    if (plan.retire?.kind === "cf-worker") {
      const api = config.account();
      if (
        !api ||
        api.accountId !== plan.retire.accountId ||
        (await workerDeployment(api, plan.retire.script)) !== plan.retire.deployment
      )
        changed();
    }
    if (placeId !== PLACE_EDGE_ID) {
      if (!bridge) throw new PluginError("offline", "The machine cannot activate this release.");
      if (plan.retire && !plan.tunnelId)
        throw new PluginError("refused", "A move to a machine Site needs a tunnel to verify its route.");
      check();
      if (leaves) {
        const left = (await take())?.left;
        // The files go first, while the Site works as before.
        if (typeof left !== "number" || left > 0) return left ?? changed();
      }
      if (row.state === "staging") {
        const ready = (await bridge.machineCall(
          placeId,
          card.id,
          "site.release_ready",
          caller.memberId,
          identity(row),
        )) as { ready?: string };
        if (ready?.ready !== row.revision) throw new PluginError("invalid", "The Site bundle is not ready.");
      }
      if (!leaves) await prepareShapes();
      check();
      if (Date.now() >= deadline) changed();
      if (
        sql.exec(
          "UPDATE site_releases SET state='activating' WHERE revision=? AND state='staging'",
          row.revision,
        ).rowsWritten
      )
        notify();
      if (leaves) {
        const object = config.object(card.id);
        if (!object) throw new PluginError("offline", "Site storage is unavailable.");
        deadline = Date.now() + HANDOVER_MS;
        // Stored before the changes stop, so `siteOwner` finds it.
        sql.exec(
          "UPDATE site_releases SET plan=json_set(plan,'$.until',?) WHERE revision=? AND current=0",
          deadline,
          row.revision,
        );
        // This object can stop before the app hears of it.
        await config.wake(deadline);
        digest = await object.holdChanges(card.id, deadline);
        if (digest === null) throw new PluginError("invalid", tooLarge(card.id, await object.dataSize()));
        await prepareShapes();
        taken = (await take(digest))?.digest;
      }
      const reply = (await within(
        bridge.machineCall(placeId, card.id, "site.activate_release", caller.memberId, identity(row)),
        deadline,
      )) as Record<string, unknown>;
      if (
        !reply ||
        reply["revision"] !== row.revision ||
        reply["artifactDigest"] !== plan.artifactDigest ||
        reply["manifestDigest"] !== row.manifest ||
        typeof reply["socket"] !== "string"
      )
        changed();
      socket = reply["socket"];
    } else await prepareShapes();
    if (plan.combinedId) await config.combined?.()?.prepare();
    // This object can stop right after the switch, before anything else plans the alarm that goes on with it.
    if (!hostlessStatic(plan)) await config.wake(Date.now() + FIRST_LOOK_MS);
    storage.transactionSync(() => {
      if (Date.now() >= deadline) changed();
      if (leaves && (planOf(rowOf(input)).until !== deadline || digest === null || taken !== digest))
        changed();
      // The passkey settings of the account are no change of the database.
      held = null;
      const { card: fresh, active } = check();
      const old = capabilityConfig(fresh, "workload") ?? {};
      const kept = plan.retire ? {} : old;
      const next: Record<string, JsonObject[string]> = {
        ...(manifest.hostnames === undefined ? kept : withHostnames(kept, hostnames)),
        // A move keeps the LAN ingress of the card: it never opens the Site through Cloudflare.
        ...(old["ingress"] === "lan" ? { ingress: "lan" } : {}),
        driver: "site",
        status: "online",
        appKey: old["appKey"] ?? manifest.key,
        ...(old["repoId"] || caller.oidcRepoId ? { repoId: old["repoId"] ?? caller.oidcRepoId! } : {}),
        hostnames,
        ...(hostnames[0] ? { address: hostnames[0] } : {}),
      };
      // A page of one file becomes a release. Its old address still answers with the new file.
      delete next["file"];
      const now = Date.now();
      // A release from before kitshn used its approval up at the start. `check` verified it.
      if (plan.approvalId && decodeSpec(store.getAsk(sql, plan.approvalId)!.spec).usedAt === null)
        markUsed(sql, plan.approvalId, now);
      const writer = new Writer(sql);
      if (placeId !== fresh.placeId) writer.cardRow(card.id, { ...fresh, placeId });
      writer.capability(card.id, "workload", {
        config: next,
        grantedBy: fresh.capabilities.workload?.grantedBy ?? null,
      });
      // A page of kitshn 2 that got a Site workload still names its address in the capability of its import.
      const imported = fresh.capabilities[KITSHN2];
      if (manifest.hostnames !== undefined && imported)
        writer.capability(card.id, KITSHN2, {
          config: withHostnames(imported.config, []),
          grantedBy: imported.grantedBy,
        });
      if (active)
        setCapability(sql, writer, card.id, "data", { config: active as JsonObject, grantedBy: null });
      const summary: ChangeSummary = plan.retire
        ? `${OP} ${card.id}: moved from ${plan.retire.kind} to site`
        : `${OP} ${card.id} ${row.revision}`;
      commit(
        sql,
        writer,
        { memberId: caller.memberId, gives: behindIt(caller, plan) },
        summary,
        now,
        null,
        leaves
          ? "kitshn cannot move the app back. Cloudflare keeps its data from before for 7 days (site.export)."
          : "Deploy the previous files as a new release. Undo cannot restore a retired workload.",
      );
      const after = loadGraph(sql);
      const activated = routeEvidence(after, card.id, now);
      sql.exec(
        "UPDATE site_drops SET draft=NULL WHERE caller=? AND request_id=? AND card_id=?",
        row.caller,
        row.request_id,
        row.card_id,
      );
      // Undo of an older kitshn left a Card without its releases, so the head can name a version that has no row.
      const head = activeSiteRevision(sql, card.id);
      const previous = head && head !== "detached" ? head : null;
      if (leaves) keepMovedCopy(sql, card.id, { until: now + SITE_RETENTION_MS, shows: previous });
      const live = liveRow(card.id);
      const finishes =
        hostnames.length > 0 &&
        (placeId === PLACE_EDGE_ID || plan.tunnelId !== null) &&
        movesOf(caller, card.id).length > 0;
      // A deploy changes nobody's access. So an address that worked goes on for the same people.
      const known =
        live !== undefined &&
        (live.state === "confirmed" || planOf(live).known === true) &&
        planOf(live).placeId === placeId &&
        canonicalJson([planOf(live).hostnames, cardHostnames(fresh)]) ===
          canonicalJson([hostnames, hostnames]);
      // A version from before pages had numbers counts as the first.
      const version = plan.page ? (live ? (planOf(live).version ?? 1) + 1 : 1) : undefined;
      sql.exec("INSERT OR REPLACE INTO site_heads(card_id,revision) VALUES (?,?)", card.id, row.revision);
      // Only the live release keeps its files, for the page of the next one.
      sql.exec("UPDATE site_releases SET current=0,files=NULL WHERE card_id=? AND current=1", card.id);
      sql.exec(
        "UPDATE site_releases SET current=1,state=?,data_ready=?,plan=?,activated=?,socket=? WHERE revision=?",
        hostlessStatic(plan) ? "confirmed" : "routing",
        plan.managesData ? 0 : 1,
        JSON.stringify({
          ...plan,
          ...rules,
          liveAt: now,
          previous,
          ...(version ? { version } : {}),
          ...(finishes ? { finishes } : {}),
          ...(known ? { known } : {}),
        }),
        activated,
        socket,
        row.revision,
      );
      if (hostlessStatic(plan)) pruneAt(sql, card.id, now + VIEW_MS);
      endOnce(sql, card.id as CardId, now);
      if (plan.combinedId) {
        // A release that an older kitshn started noted none.
        if (active) standsAlso(sql, plan.combinedId, standingEntries(after, active, plan.combinedId));
        config.combined?.()?.confirm(plan.combinedId);
      }
    });
    if (plan.combinedId && plan.events)
      config.landEvents?.(card.id, caller.memberId, plan.combinedId, plan.events);
    notify();
    return 0;
  }

  /** Removes exactly the app that the approval of this move names. What somebody deployed again since then stays. */
  async function removeApp(caller: PluginCaller, move: ReleaseRow, check: () => void) {
    const old = planOf(move).retire!;
    const still = () => {
      check();
      if (!mayRemove(caller, move)) changed();
    };
    if (old.kind === "cf-worker") {
      const api = config.account();
      if (!api) return changed();
      const live = await workerDeployment(api, old.script);
      if (live === null || live === old.deployment)
        await retireApprovedWorker(api, sqlCfKv(sql), move.card_id, old, () => {
          still();
          validateWorkerScript(move.card_id, old.script, sqlWorkerScriptOwners(sql));
        });
    } else if (old.kind === "site")
      // An open page still listens at Cloudflare. It connects again, now to the machine.
      await config.object(move.card_id)?.closeSockets();
    else {
      still();
      const result = (await bridge?.machineCall(
        old.placeId,
        move.card_id,
        "compose.retire_release",
        caller.memberId,
        { project: old.project, release: old.release },
      )) as { retired?: unknown } | undefined;
      if (result?.retired !== old.release) changed();
    }
  }

  async function resume(caller: PluginCaller, input: Ref, manifest?: Manifest) {
    let row = owned(caller, input);
    if (row.state === "confirmed") {
      if (!row.current) changed();
      return outcome(row);
    }
    if (row.state === "staging" || row.state === "activating") {
      if (!manifest) throw new PluginError("invalid", "Resend the approved release manifest to activate.");
      const moves = planOf(row).retire?.kind === "site";
      const left = await activate(caller, input, manifest).catch(async (error: unknown) => {
        if (moves) {
          // Nothing switched, or `siteOwner` says that it did. An app that does not hear this asks at its end time.
          endHandover(sql, input.cardId, Infinity);
          await config
            .object(input.cardId)
            ?.settleMove()
            .catch(() => {});
        }
        throw error;
      });
      row = owned(caller, input);
      if (left > 0) return { ...outcome(row), copying: left };
    }
    const { plan, card } = verify(caller, row);
    if (!row.current) changed();
    // A static edge Site saved without a link has no provider route to observe.
    if (hostlessStatic(plan)) {
      if (row.state === "confirmed") {
        // A previous release may have owned an address that now needs removal.
        if (!plan.mapDrop) await config.scheduleReconcile();
        return outcome(row);
      }
      sql.exec(
        "UPDATE site_releases SET state='confirmed',data_ready=1 WHERE revision=? AND current=1 AND state='routing'",
        row.revision,
      );
      pruneAt(sql, card.id, Date.now() + VIEW_MS);
      notify();
      return outcome(rowOf(input));
    }
    const routed = (state: ReleaseRow) => freshReleaseRoute(state.routed_at, Date.now());
    if (!routed(row)) {
      if (!row.data_ready) {
        if (plan.managesData) await config.applyData(card.id);
        if (!owned(caller, input).current) changed();
        sql.exec("UPDATE site_releases SET data_ready=1 WHERE revision=?", row.revision);
      }
      await config.scheduleReconcile();
      return outcome(owned(caller, input));
    }
    const check = () => {
      const live = rowOf(input);
      const { graph } = verify(caller, live);
      if (!live.current || !routed(live) || live.state === "confirmed") changed();
      validateDestination(graph, card, plan.placeId, plan.hostnames, caller.memberId);
      if (live.socket && plan.tunnelId) {
        const endpoint = siteIngress(daemonTunnels(sql, graph), card.id, live.socket, plan.hostnames);
        if (!endpoint || endpoint !== planOf(live).routedService) changed();
      }
    };
    if (row.socket !== null) {
      const status = await machineSite(plan.placeId, card.id, caller);
      if (status.current !== row.revision) changed();
      const active = activeConfigOf(card);
      const digest = (config: ActiveConfig | null) => jobSpecHash(hasActiveFeatures(config) ? config : null);
      const digests = await Promise.all([active, ...(active ? olderConfigs(active) : [])].map(digest));
      if (status.configDigest === undefined || !digests.includes(status.configDigest))
        return { ...outcome(row), state: "routing" };
    }
    check();
    const moves = plan.retire || plan.finishes ? movesOf(caller, card.id) : [];
    /** Its address answers from here on, so the files of older versions can go. */
    const reach = (state: "cleanup" | "confirmed", { revision }: ReleaseRow) => {
      const { rowsWritten } = sql.exec(
        "UPDATE site_releases SET state=?1 WHERE revision=?2 AND state IN ('routing','cleanup') AND state!=?1",
        state,
        revision,
      );
      if (rowsWritten === 0) return;
      pruneAt(sql, card.id, Date.now() + VIEW_MS);
      notify();
    };
    if (moves.length > 0) reach("cleanup", row);
    for (const move of moves) {
      try {
        await removeApp(caller, move, check);
        // That app is gone, whatever changed meanwhile.
        reach("confirmed", move);
        if (move.revision !== row.revision) check();
      } catch {
        // The same deploy, or the next one, tries it again.
        return outcome(rowOf(input));
      }
    }
    // Its own move is not finished while the app from before is there, whoever may remove it.
    const left =
      plan.retire !== null && openMoves(sql, card.id).some(({ revision }) => revision === row.revision);
    reach(left ? "cleanup" : "confirmed", row);
    return outcome(rowOf(input));
  }

  // Cancellation and replacement fence activation, including an activation already awaiting R2.
  async function stopDrop(caller: PluginCaller, requestId: string, replacement?: typeof SiteDropSchema.Type) {
    const key = replacement ? await config.askKey() : null;
    const graph = loadGraph(sql);
    const drop = findDrop(sql, caller.memberId, requestId);
    if (!drop?.draft || caller.preview || caller.oidcRepoId || caller.cause) changed();
    if (drop.principal !== releasePrincipal(graph, caller.memberId, drop.binding)) changed();
    const draft = JSON.parse(drop.draft) as Draft;
    if (replacement) {
      if (
        !drop.card_id ||
        activeSiteRevision(sql, drop.card_id) !== "" ||
        draft.siteDrop.hostname !== replacement.hostname ||
        draft.siteDrop.source !== replacement.source ||
        findDrop(sql, caller.memberId, replacement.requestId)
      )
        changed();
      const { card } = getCard(caller, drop.card_id);
      const hostnames = replacement.hostname ? [replacement.hostname] : [];
      const verdict = evaluateRule(
        graph,
        {
          caller: caller.memberId,
          passkey: caller.passkey ?? false,
          requirements: [
            { ...cardTarget(card.id), level: "control", op: OP },
            ...(config.zoneRequirements?.({ cardId: card.id, hostnames }, OP) ?? []),
          ],
        },
        Date.now(),
      );
      if (verdict.verdict === "refuse" && verdict.reason === "missing" && verdict.passkeyHelps)
        throw new PluginError(
          "passkey",
          "Confirm with your passkey.",
          verdict.missing.map(({ requirement }) => requirement),
        );
      const covered =
        verdict.verdict !== "refuse" ||
        !!config
          .combined?.()
          ?.readers(caller.memberId, [{ ...cardTarget(card.id), level: "control", op: OP }]);
      if (!covered || !dropMatches(graph, drop, draft, key!, card)) changed();
      config.validateHostnames?.(card.id, hostnames, undefined, undefined, caller.memberId);
      validateFiles(replacement.files);
    }
    const ask = drop.ask_id ? store.getAsk(sql, drop.ask_id) : null;
    // The page of a request that ended leads to the next one, so it is not answered here.
    const pending =
      ask !== null && ask.state === "pending" && askState(sql, graph, ask, Date.now()) === "pending";
    storage.transactionSync(() => {
      if (pending) store.decideAsk(sql, ask.id, "denied");
      else if (ask?.state === "approved" && decodeSpec(ask.spec).usedAt === null)
        sql.exec("UPDATE asks SET spec=json_set(spec,'$.revoked',json('true')) WHERE id=?", ask.id);
      const request = requestOfDrop(sql, drop);
      // Nothing happens if it is closed already.
      if (request)
        config.combined?.()?.takeBack(
          {
            memberId: caller.memberId,
            passkey: caller.passkey ?? false,
            plugin: null,
            preview: caller.preview,
          },
          request,
        );
      sql.exec(
        "UPDATE site_drops SET draft=NULL WHERE caller=? AND request_id=?",
        caller.memberId,
        requestId,
      );
      sql.exec(
        "UPDATE site_releases SET plan=json_set(plan,'$.cancelled',1), files=NULL WHERE caller=? AND request_id=? AND card_id=? AND state='staging'",
        caller.memberId,
        requestId,
        drop.card_id,
      );
      if (drop.card_id) pruneAt(sql, drop.card_id, Date.now());
      if (replacement)
        sql.exec(
          "INSERT INTO site_drops(caller,request_id,room,audience,binding,draft,created,card_id,principal) VALUES(?,?,?,?,?,?,?,?,?)",
          caller.memberId,
          replacement.requestId,
          drop.room,
          drop.audience,
          drop.binding,
          JSON.stringify({ ...draft, siteDrop: replacement }),
          Date.now(),
          drop.card_id,
          drop.principal,
        );
    });
    if (pending)
      config.publish([
        {
          event: { type: "ask.answered", askId: ask.id as AskId, state: "denied" },
          to: askAudience(graph, ask, Date.now()),
        },
      ]);
    notify();
    return { cardId: drop.card_id };
  }

  /** Whether the release still holds for who started it, when a machine asks. */
  function holdsFor(row: ReleaseRow, passkey: boolean, inspectOnly = false) {
    held = null;
    const { preview, repoId } = planOf(row);
    const card = store.getCard(sql, row.card_id);
    const pr = preview && card ? previewLink(card)?.config["pr"] : undefined;
    const caller = {
      memberId: row.caller as MemberId,
      preview,
      passkey,
      ...(repoId ? { oidcRepoId: repoId } : {}),
      ...(typeof pr === "number" ? { oidcPr: pr } : {}),
    };
    return passes(() => verify(caller, row, inspectOnly));
  }

  /** Who activates which release of a Card now, and the end of that. */
  const inFlight = new Map<CardId, { readonly call: string; readonly end: Promise<unknown> }>();
  /** The data that the alarm sets up now. A deploy of the same app waits for it, so the older one never comes last. */
  const settingUp = new Map<CardId, Promise<unknown>>();
  return {
    kind: "release",
    async setUpData(rows, ended) {
      if (pauseModeOf(sql) !== "off") return;
      await Promise.all(
        rows.map(async (row) => {
          const id = row.card_id;
          if (row.data_ready || row.state !== "routing" || inFlight.has(id) || settingUp.has(id)) return;
          if (planOf(row).placeId !== PLACE_EDGE_ID || !asDeployed(sql, row, Date.now())) return;
          // An app that gives no answer holds up no other one, and no deploy of its own.
          const work = timeout(config.applyData(id), SET_UP_MS)
            .then(() => {
              sql.exec("UPDATE site_releases SET data_ready=1 WHERE revision=? AND current=1", row.revision);
              return true;
            })
            .catch((error: unknown) => {
              console.error(`v3 data of ${id} not set up; the alarm tries again`, error);
              try {
                setUpFailed(sql, row.revision, Date.now());
              } catch (writeError) {
                console.error(`v3 failure of ${id} not noted`, writeError);
              }
              return false;
            })
            // Also after a write that failed, or every later deploy of this Site would get that old error.
            .finally(() => settingUp.delete(id));
          settingUp.set(id, work);
          await ended(await work);
        }),
      );
    },
    goesOn(job, passkey) {
      const row = sql
        .exec<ReleaseRow>(
          `SELECT * FROM site_releases WHERE state='staging' AND json_extract(${PLAN_JSON},'$.job')=?`,
          job,
        )
        .toArray()[0];
      return row !== undefined && holdsFor(row, passkey);
    },
    async takes(placeId, { cardId, revision }) {
      const graph = loadGraph(sql);
      const card = graph.cards.get(cardId as CardId);
      // As at the switch: after any other release of the Site this one can never go live.
      const now = card && (await jobSpecHash(snapshot(graph, card)));
      const row = findRow(cardId as CardId, revision);
      if (!row || row.current) return false;
      const { retire, placeId: to, before } = planOf(row);
      if (retire?.kind !== "site" || to !== placeId || before !== now) return false;
      // Somebody can have got control of the machine since the copy began. It would stay there for a day.
      const caller = { memberId: row.caller as MemberId, passkey: true } as PluginCaller;
      return !givesMore(graph, card!, placeId, behindIt(caller, planOf(row))) && holdsFor(row, false, true);
    },
    async inspect(caller, input) {
      const row = findRow(input.cardId, input.revision);
      if (!row || row.caller !== caller.memberId) return { state: "unavailable" };
      try {
        // Reading the bound approval through the same verifier as resume never spends it.
        const { graph, card, plan, needsProof } = verify(caller, row, true);
        if (row.state === "staging" || row.state === "activating") {
          if ((await jobSpecHash(snapshot(graph, card))) !== plan.before) return { state: "changed" };
        } else if (!row.current) return { state: "changed" };
        if (inFlight.has(input.cardId)) return { state: "busy" };
        if (row.state !== "confirmed") {
          validateDestination(graph, card, plan.placeId, plan.hostnames, caller.memberId);
          if (plan.placeId !== PLACE_EDGE_ID && (!bridge || !config.machineStatus(plan.placeId).online))
            return { state: "disconnected", phase: row.state, routedAt: row.routed_at };
          const waits = (move: ReleaseRow) => {
            const { retire } = planOf(move);
            return (
              retire?.kind === "compose" &&
              mayRemove(caller, move) &&
              (!bridge || !config.machineStatus(retire.placeId).online)
            );
          };
          if (row.current && (plan.retire || plan.finishes) && openMoves(sql, card.id).some(waits))
            return { state: "disconnected", phase: row.state, routedAt: row.routed_at };
          if (row.state === "staging" || row.state === "activating") {
            if (plan.placeId === PLACE_EDGE_ID && !bucket) return { state: "storage" };

            if (plan.placeId !== PLACE_EDGE_ID && plan.retire && !plan.tunnelId) return { state: "changed" };
          }
        }
        if (needsProof && row.state !== "confirmed") return { state: "caller-proof" };
        return { state: row.state, routedAt: row.routed_at };
      } catch (error) {
        if (error instanceof PluginError) return { state: "changed" };
        throw error;
      }
    },
    ops: {
      inspect: callOp({
        description:
          "Inspect your Site drops, approvals and releases. Supply a request ID for the original static recipe.",
        level: "control",
        read: "caller",
        requires: () => [],
        input: Schema.Struct({
          cardId: Schema.optionalKey(CardIdSchema),
          requestId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128))),
        }),
        output: Schema.Unknown,
        async run({ caller }, input) {
          const { cardId, requestId: id } = input;
          const key = await config.askKey();
          const reference =
            cardId && id
              ? await askBinding(key, "release.request", {
                  principal: releasePrincipal(loadGraph(sql), caller.memberId, id),
                  cardId,
                  id,
                  repo: caller.oidcRepoId ?? null,
                  preview: caller.preview,
                })
              : null;
          return inspectReleases(sql, caller, input, reference, key, config);
        },
      }),
      missing: callOp({
        description:
          "Check a staged edge release and list up to 100 missing paths and expected digests. Activate only after the count reaches zero.",
        level: "control",
        read: "caller",
        requires: () => [],
        input: Ref,
        output: Schema.Unknown,
        async run({ caller }, input) {
          const row = stage(caller, input);
          if (planOf(row).placeId !== PLACE_EDGE_ID)
            throw new PluginError("invalid", "Check the full bundle in the original machine Session.");
          const files = await outstanding(row, JSON.parse(row.files!));
          stage(caller, input);
          return { count: files.length, files: files.slice(0, 100) };
        },
      }),
      cancel: callOp({
        description:
          "Stop a map drop before activation. The Card stays. The staged files go with the next clean-up.",
        ...gate,
        input: Schema.Struct({ requestId: Schema.String }),
        output: Schema.Unknown,
        async run({ caller }, { requestId }) {
          return stopDrop(caller, requestId);
        },
      }),
      revise: callOp({
        description:
          "Replace a pending map draft on the same Card. A new release requires fresh authorization.",
        ...gate,
        input: Schema.Struct({ requestId: Schema.String, siteDrop: SiteDropSchema }),
        output: Schema.Unknown,
        async run({ caller }, { requestId, siteDrop }) {
          return stopDrop(caller, requestId, siteDrop);
        },
      }),
      deploy: callOp({
        description: "Authorize an immutable Site release. Reuse the request id to recover its state.",
        ...gate,
        input: Schema.Struct({
          cardId: CardIdSchema,
          requestId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128))),
          manifest: Manifest,
          live: Schema.optionalKey(Schema.NullOr(releaseRevision)).annotate({
            description:
              "The version that this one replaces, or null for none. kitshn refuses when another one is live.",
          }),
          subscriptions: Schema.optionalKey(RecipeEventsSchema).annotate({
            description:
              "The functions and commands of the recipe for this app. If several people approve the release, they approve these with it. Else subscriptions.replace asks for them.",
          }),
        }),
        output: Schema.Unknown,
        run: ({ caller }, input) =>
          deploy(caller, input.cardId, input.requestId, input.manifest, input.live, input.subscriptions),
      }),
      upload: callOp({
        description: "Upload one approved file into an unpublished edge revision.",
        ...gate,
        input: Schema.Struct({ ...ref, path: File.fields.path }),
        output: Schema.Unknown,
        body: "bytes",
        async run({ caller, body }, input) {
          const row = stage(caller, input);
          if (!bucket || planOf(row).placeId !== PLACE_EDGE_ID)
            throw new PluginError("invalid", "This release needs a machine Session.");
          const file = (JSON.parse(row.files!) as Manifest["files"]).find((file) => file.path === input.path);
          if (!file) throw new PluginError("invalid", "Send one declared file with its body.");
          const { uploads } = config;
          uploads.set(row.revision, (uploads.get(row.revision) ?? 0) + 1);
          try {
            await bucket.put(
              revisionPrefix(row.card_id, row.revision) + file.path,
              body ?? new Uint8Array(0),
              {
                sha256: file.sha256,
                onlyIf: { etagDoesNotMatch: "*" },
                httpMetadata: { contentType: file.contentType },
              },
            );
          } finally {
            const left = uploads.get(row.revision)! - 1;
            if (left) uploads.set(row.revision, left);
            else uploads.delete(row.revision);
          }
          return { path: file.path };
        },
      }),
      bundle: callOp({
        opens: true,
        description: "Open a direct Session to stage the approved Site on its machine.",
        ...gate,
        input: Schema.Struct({ ...ref, key: Schema.String, manifest: Manifest }),
        output: Schema.Unknown,
        async run({ caller }, input) {
          const digest = await jobSpecHash(input.manifest);
          const row = stage(caller, input);
          const plan = planOf(row);
          const { placeId, hostnames, requirements, previousMachineSite, before } = plan;
          if (!bridge || placeId === PLACE_EDGE_ID || digest !== row.manifest) changed();
          if ((await machineSite(placeId, input.cardId, caller)).current !== previousMachineSite) changed();
          const { graph, card } = getCard(caller, input.cardId);
          const snapshotBefore = snapshot(graph, card);
          if ((await jobSpecHash(snapshotBefore)) !== before) changed();
          const current = rowOf(input);
          if (current.state !== "staging") changed();
          const fresh = verify(caller, current);
          if (snapshot(fresh.graph, fresh.card) !== snapshotBefore) changed();
          validateDestination(fresh.graph, fresh.card, placeId, hostnames, caller.memberId);
          const { spa, autoindex, headers, commit } = input.manifest;
          const op = "site.deploy_bundle";
          const grant = await bridge.sessionOp(
            placeId,
            input.cardId,
            op,
            { key: input.key },
            {
              memberId: caller.memberId,
              machineClient: caller.machineClient,
              opener: openerOf(caller),
              passkey: caller.passkey ?? false,
              preview: caller.preview,
              jobKind: "deploy",
              approved: !!(plan.approvalId ?? plan.combinedId),
              withPass: (job) =>
                void sql.exec(
                  "UPDATE site_releases SET plan=json_set(plan,'$.job',?) WHERE revision=?",
                  job,
                  row.revision,
                ),
              requirements,
              spec: {
                kind: "op",
                op,
                cardId: input.cardId,
                caller: daemonCaller(fresh.graph, caller.memberId),
                input: {
                  release: identity(row),
                  previous: previousMachineSite,
                  hostnames,
                  spa,
                  autoindex,
                  headers,
                  commit,
                },
              },
            },
          );
          return { ...(grant as Record<string, unknown>), machine: placeId };
        },
      }),
      activate: callOp({
        description:
          "Verify the complete artifact, activate, and resume route verification or predecessor cleanup.",
        ...gate,
        input: Schema.Struct({ ...ref, manifest: Schema.optionalKey(Manifest) }),
        output: Schema.Unknown,
        async run({ caller }, input) {
          await settingUp.get(input.cardId);
          const { memberId, machineClient, signIn, login, passkey, preview, oidcRunId, oidcRunAttempt } =
            caller;
          const call = canonicalJson([
            input,
            { memberId, machineClient, signIn, login, passkey, preview, oidcRunId, oidcRunAttempt },
          ]);
          const first = inFlight.get(input.cardId);
          // The same call by the same login, after its answer got lost. It then goes through every check of its own.
          if (first?.call === call) await timeout(first.end, REPEAT_WAIT_MS).catch(() => {});
          if (inFlight.has(input.cardId))
            throw new PluginError("invalid", "A release is in progress. Retry the same revision.");
          const task = resume(caller, input, input.manifest);
          inFlight.set(input.cardId, { call, end: task });
          try {
            const { copying } = await task;
            return { ...report(caller, rowOf(input)), ...(copying ? { copying } : {}) };
          } finally {
            inFlight.delete(input.cardId);
          }
        },
      }),
    },
  };
}
