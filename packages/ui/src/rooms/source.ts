// Where the Rooms app reads the graph and sends ops. `httpRoomsSource` talks to the Worker; demo.ts fakes it.
import {
  probeRelay,
  SESSION_PATH,
  disconnected,
  type RouteScope,
  type RouteResult,
  localConnection,
  type MachineConnection,
  isRecord,
  VIEW_HEADER,
  SCREEN_PAGE_PARAM,
  isToScreen,
  PAGE_HEADER,
  REQUEST_HEADER,
  YES_HEADER,
  type OpError,
  type ViewTilesPatch,
} from "@kitshn/core/client";
import type {
  WireRequirement,
  BuiltinInput,
  BuiltinOutput,
  Wire,
  Card,
  CardAlerts,
  CardHealth,
  CardIssue,
  PlaceLive,
  CardId,
  GraphInput,
  MemberId,
  OpInput,
  OpName,
  OpResult,
  PauseMode,
} from "@kitshn/core/client";
import type { IdentityReview } from "../ask/identity-sharing.ts";
import type { AskView } from "../ask/model.ts";
import { httpSource, pendingAskViews, toAskView, type AskSource } from "../ask/source.ts";
import { decodeAsk, getJson } from "../lib/kernel.ts";
import { AccessAnswer } from "../ask/sharing-client.ts";
import { decodeState, graphOf, isCardIssueList, type KernelState, type ScreenInfo } from "../lib/state.ts";
import { PAGE_ID, untilYes } from "../lib/page-questions.ts";
import { pageViewer, viewerHeader } from "../lib/page-viewer.ts";
// oxlint-disable-next-line no-restricted-imports -- This is the way of the store, which asks for the passkey.
import { callOp, fetchWithAuthRedirect, opPath, type CallOpOptions } from "../lib/op.ts";
import { callPluginOp, pluginData } from "../lib/plugin-op.ts";
import { connectLive, liveUrl, type LiveStatus } from "../lib/ws.ts";
import { hearScreen } from "../lib/screen-calls.ts";
import { httpPanelsSource, type PanelsSource } from "../panels/source.ts";
import type { StreamSource } from "../lib/stream.ts";
import { httpRecipes, type RecipesSource } from "../viewers/recipes.ts";
import { httpSites, type SitesSource } from "../viewers/active-site.ts";
import { httpStores, type StoresSource } from "../viewers/stores.ts";
import { httpActionSchedules, httpRunAction, type ActionSchedulesSource, type RunAction } from "./actions.ts";
import { httpAppOps, type AppOpsSource } from "./app-ops.ts";
import { httpDevices, type DevicesSource } from "./devices.ts";
import type { SitePage } from "./drop/deploy.ts";
import type { DropOps, DropResult } from "./drop/types.ts";
import { cardFace } from "./face.ts";
import { decodeLayout, type Layout } from "./grid.ts";
import { NoAnswer } from "./layout.ts";
import { httpEvents, type EventsSource } from "./events.ts";
import { httpJobs, type JobsSource } from "./jobs.ts";
import { cardLogs } from "./logs.ts";
import {
  createSiteMetaStore,
  decodeSiteMeta,
  httpFetchMeta,
  type SiteMetaSeed,
  type SiteMetaStore,
} from "./site-meta.ts";

/** One op call. The union keeps `name` and `input` in step. */
export type Call = { readonly [K in OpName]: { readonly name: K; readonly input: OpInput<K> } }[OpName];

export interface RoomsSnapshot {
  readonly connections?: Readonly<Record<string, MachineConnection>>;
  readonly siteStorageBound?: boolean;
  readonly changedOver?: number;
  readonly graph: GraphInput;
  /** The Sites without a file. */
  readonly emptySites?: readonly string[];
  readonly placements?: KernelState["placements"];
  readonly siteReleases: KernelState["siteReleases"];
  /** `pause` stops changes and new Asks; `lockdown` also closes public cards behind Access (K-1504). */
  readonly pauseMode: PauseMode;
  readonly pageStop?: { readonly id: string; readonly closesAt: number; readonly canRestart: boolean };
  /** Everybody who approves a Wire that needs several. `Wire.asks` names only the first. */
  readonly approvers?: Readonly<Record<string, readonly MemberId[]>> | undefined;
  /** The open looks inside (`card.look`) that the viewer has, and those into the cards that they control. */
  readonly looks?: KernelState["looks"] | undefined;
  /** What owners said no to: Who shows it on the Member of the repository. */
  readonly noes?: KernelState["noes"] | undefined;
  readonly pageClosures?: readonly { host: string; closed: boolean }[];
  /** kitshn came back from a copy: it waits for the first Resume, or something is left to do after it. */
  readonly returned?: KernelState["returned"];
  /** The leaf Member of the viewer: the one rule runs for them before a call (impact.ts). */
  readonly viewer: MemberId;
  /** The viewer reads the whole map through the top Room: only then the map offers owner panels. */
  readonly admin: boolean;
  /** The Screens that this viewer can show, the one that a device starts with first (`lib/screens.ts`). */
  readonly screens?: readonly ScreenShown[];
  /** The Screen that this page shows. Missing: none is there, so nothing keeps the tiles. */
  readonly screen?: ScreenShown | undefined;
  /** What each view may do (`access/view`), by its Member. */
  readonly views?: KernelState["views"] | undefined;
  /** The tiles of the Screen. */
  readonly layout: Layout;
  /** Visible cards with a stored recipe that the viewer can check without an Ask or passkey, including previews. */
  readonly recipeCards?: readonly CardId[];
  /** Viewer-specific revision of stored envs, source grants and value edits. */
  readonly storesRevision?: string;
  /** The recipe `needs` between visible cards (app card → the cards that it needs), for the Links lens. */
  readonly recipeNeeds: Readonly<Record<string, readonly CardId[]>>;
  /** The Compose cards with a health problem, kept live by `card.health`. A missing card is healthy. */
  readonly cardHealth: Readonly<Record<string, CardHealth>>;
  /** The cards with expiring or expired keys or failing checks; `card.alerts` reloads them. A missing card has none. */
  readonly cardAlerts: Readonly<Record<string, CardAlerts>>;
  /**
   * The active issues that external plugins report (`<plugin>.<kind>`), kept live by
   * `card.issue`. A missing card has none. Optional: a Worker before protocol 4.6 sends none.
   */
  readonly cardIssues?: Readonly<Record<string, readonly CardIssue[]>>;
  /**
   * The connected machines that reported status (seeded from `/api/state` and kept live by `place.status`); an offline
   * machine leaves it. Optional: a Worker before protocol 4.6 omits it from `/api/state`.
   */
  readonly liveMachines?: Readonly<Record<string, PlaceLive>>;
  /** The runs that wait for a machine and the apps that are closed (waits.ts). An older Worker sends none. */
  readonly waits?: KernelState["waits"];
}

/** A Screen with its tiles. */
export interface ScreenShown extends ScreenInfo {
  readonly layout: Layout;
}

/** The live events of the Worker (packages/edge/src/v3/kernel/events.ts). They carry ids only. */
export type LiveEvent =
  | { readonly type: "place.connection"; readonly placeId: string; readonly connection: MachineConnection }
  | { readonly type: "graph.changed"; readonly changeId: string | null }
  | { readonly type: "layout.changed"; readonly scope: string }
  | { readonly type: "recipe.changed" }
  | { readonly type: "requests.changed" }
  | { readonly type: "ask.created"; readonly askId: string }
  | { readonly type: "ask.used"; readonly askId: string }
  | { readonly type: "ask.answered"; readonly askId: string; readonly state: "approved" | "denied" }
  | {
      readonly type: "job.updated";
      readonly jobId: string;
      readonly state: string;
      /** null: the job runs on no card. */
      readonly cardId: string | null;
      readonly kind: string;
      /** The progress line; null when the op reports none. */
      readonly progress: string | null;
    }
  /** The alerts of a card may have changed; the tab loads `/api/state` again, since they depend on the viewer. */
  | { readonly type: "card.alerts"; readonly cardId: string }
  /** Only to tabs whose viewer sees the card; null when it is healthy again. */
  | { readonly type: "card.health"; readonly cardId: string; readonly health: CardHealth | null }
  /** Only to tabs whose viewer sees the card; an empty list clears its issues (protocol 4.6). */
  | { readonly type: "card.issue"; readonly cardId: string; readonly issues: readonly CardIssue[] }
  /** Only to tabs whose viewer sees the place card; null when its machine went offline. */
  | { readonly type: "place.status"; readonly placeId: string; readonly status: PlaceLive | null };

export interface ReviewedWire {
  readonly viewerId: MemberId;
  /** The share as it was. Missing: `review` names it. */
  readonly expectedWire?: Wire | null | undefined;
  /** The conditions of that share, where `asks` and `needsPasskey` say only a part of them. */
  readonly expectedRequirements?: readonly WireRequirement[] | undefined;
  /** What the person read. The Worker refuses the call when it would say something else now. */
  readonly review?: Pick<IdentityReview, "proposal" | "reviewKey"> | undefined;
  /** Missing: the page read what the change does from the Worker's own review (`IdentityReview.tsx`). */
  readonly impactId?: string;
}

export interface RoomsSource {
  readonly access?: (input: BuiltinInput<"state.access">) => Promise<BuiltinOutput<"state.access">>;
  readonly checkRoute?: (scope: RouteScope) => Promise<RouteResult>;
  readonly release?: typeof callPluginOp;
  /** Any operation of kitshn, for a view (`call` of its contract). */
  readonly operate?: typeof callPluginOp;
  readonly load: () => Promise<RoomsSnapshot>;
  /** Changes places on a Screen, for everybody. It never changes access. `view`: through which view somebody does it. */
  readonly saveTiles: (tiles: ViewTilesPatch, screen: CardId, view?: MemberId) => Promise<void>;
  /** `passkey` routes the call through the passkey Access app (K-1723); `intent` is the Why of its Ask. */
  readonly call: <K extends OpName>(
    name: K,
    input: OpInput<K>,
    options?: Pick<CallOpOptions, "passkey" | "intent" | "interactive" | "requestId" | "view"> & {
      reviewedWire?: ReviewedWire;
    },
  ) => Promise<OpResult<K>>;
  /** Calls `onEvent` for each live event and `onStatus` when the socket opens or drops. Returns the unsubscribe. */
  readonly subscribe: (
    onEvent: (event: LiveEvent) => void,
    onStatus: (status: LiveStatus) => void,
  ) => () => void;
  readonly asks: AskSource;
  /** The reads and actions of the operational panels. */
  readonly panels: PanelsSource;
  /** The pending Asks that this viewer can answer. */
  readonly inbox: () => Promise<readonly AskView[]>;
  /** The pending Asks that this viewer made, such as a move that waits for an approval. */
  readonly mine: () => Promise<readonly AskView[]>;
  /**
   * The live log stream of a card, or null when its kind has no logs. Each call starts a new stream source.
   * `passkey` runs its ops through the passkey Access app (K-1723).
   */
  readonly logs: (card: Card, opts?: Pick<CallOpOptions, "passkey" | "intent">) => StreamSource | null;
  /** The Problems of a card, and the Remove and Tear down of app cards. */
  readonly apps: AppOpsSource;
  /** The Jobs of a card: their rows, their output, Attach and Stop. */
  readonly jobs: JobsSource;
  /** The subscriptions and deliveries of events (`subscriptions.*`, `deliveries.*`). */
  readonly events: EventsSource;
  /** Runs an Action of a card (`action.<name>`), detached. */
  readonly runAction: RunAction;
  /** `actions.schedules`: the next and last run of each scheduled Action of a card. */
  readonly actionSchedules: ActionSchedulesSource;
  /** The `stores` plugin ops of secret and value store cards, and the env ops of app cards. */
  readonly stores: StoresSource;
  /** The compiled recipes that production deploys stored. */
  readonly recipes: RecipesSource;
  /** A new version of a page over the version `live`: a release with exactly these files. */
  readonly upload: (cardId: CardId, live: string | null, pages: readonly SitePage[]) => Promise<DropResult>;
  /** The metadata of each card's web address, cached for the page. */
  readonly siteMeta: SiteMetaStore;
  /** Device invites and revokes (the `device` kernel plugin). */
  readonly devices: DevicesSource;
  /** The `site` plugin ops of `site` cards: the Active Site config, data and hook deliveries. */
  readonly sites: SitesSource;
  /** A setting that is left out stays as it is. A new link takes the default branch of the repository. */
  readonly linkRepo: (
    cardId: CardId,
    repo: string,
    settings?: RepoSettings,
    /** The number of the repository that the card has already, whatever its name is now. */
    expectedRepoId?: string,
  ) => Promise<void>;
}

/** What `github.link_repo` can set for a repository. */
export type RepoSettings = Partial<
  Pick<BuiltinInput<"github.link_repo">, "trustedRefs" | "previewTrust" | "trustedActors" | "blockedActors">
>;

const EVENT_TYPES = [
  "graph.changed",
  "layout.changed",
  "recipe.changed",
  "requests.changed",
  "ask.created",
  "ask.used",
  "ask.answered",
  "job.updated",
  "card.health",
  "card.alerts",
  "card.issue",
  "place.status",
  "place.connection",
] as const;

export const isLiveEvent = (value: unknown): value is LiveEvent =>
  isRecord(value) &&
  EVENT_TYPES.some((type) => type === value.type) &&
  // The issues patch the snapshot with no reload, so a malformed list must never land in it.
  (value.type !== "card.issue" || (typeof value.cardId === "string" && isCardIssueList(value.issues)));

const snapshotOfState = (state: KernelState): RoomsSnapshot => {
  const screens = (state.screens ?? []).map((each) => ({
    ...each,
    layout: decodeLayout(state.uiLayout[each.tiles]),
  }));
  return withScreens(partsOf(state), screens);
};
/** Until somebody chooses another one, a device shows the first of these. */
export const withScreens = (
  parts: Omit<RoomsSnapshot, "screen" | "screens" | "layout">,
  screens: readonly ScreenShown[],
): RoomsSnapshot => ({
  ...parts,
  screens,
  ...(screens[0] ? { screen: screens[0] } : {}),
  layout: screens[0]?.layout ?? decodeLayout(undefined),
});

const partsOf = (state: KernelState): Omit<RoomsSnapshot, "screen" | "screens" | "layout"> => ({
  graph: graphOf(state),
  ...(state.views ? { views: state.views } : {}),
  ...(state.connections
    ? {
        connections: Object.fromEntries(
          Object.entries(state.connections).map(([id, info]) => [id, localConnection(info)]),
        ),
      }
    : {}),
  emptySites: state.emptySites ?? [],
  placements: state.placements,
  siteReleases: state.siteReleases,
  pauseMode: state.pauseMode,
  approvers: state.approvers,
  looks: state.looks,
  noes: state.noes,
  pageClosures: state.pageClosures ?? [],
  ...(state.pageStop ? { pageStop: state.pageStop } : {}),
  ...(state.returned ? { returned: state.returned } : {}),
  viewer: state.viewer,
  admin: state.admin,
  ...(state.changedOver === undefined ? {} : { changedOver: state.changedOver }),
  ...(typeof state.siteStorageBound === "boolean" ? { siteStorageBound: state.siteStorageBound } : {}),
  recipeNeeds: state.recipeNeeds,
  ...(state.recipeCards === undefined ? {} : { recipeCards: state.recipeCards }),
  ...(state.storesRevision === undefined ? {} : { storesRevision: state.storesRevision }),
  cardHealth: state.cardHealth,
  cardAlerts: state.cardAlerts,
  ...(state.cardIssues === undefined ? {} : { cardIssues: state.cardIssues }),
  ...(state.liveMachines === undefined ? {} : { liveMachines: state.liveMachines }),
  ...(state.waits === undefined ? {} : { waits: state.waits }),
});

/** The snapshot with the new health of one card; a healthy card leaves the map. */
export function withCardHealth(
  snapshot: RoomsSnapshot,
  cardId: string,
  health: CardHealth | null,
): RoomsSnapshot {
  const { [cardId]: _old, ...rest } = snapshot.cardHealth;
  return { ...snapshot, cardHealth: health === null ? rest : { ...rest, [cardId]: health } };
}

/** The snapshot with the active issues of one card; an empty list clears the card. */
export function withCardIssues(
  snapshot: RoomsSnapshot,
  cardId: string,
  issues: readonly CardIssue[],
): RoomsSnapshot {
  const { [cardId]: _old, ...rest } = snapshot.cardIssues ?? {};
  return { ...snapshot, cardIssues: issues.length === 0 ? rest : { ...rest, [cardId]: issues } };
}

/** The snapshot with the live state of one machine; an offline machine leaves it. A reload keeps it (`snapshotOf`). */
export function withPlaceStatus(
  snapshot: RoomsSnapshot,
  placeId: string,
  status: PlaceLive | null,
): RoomsSnapshot {
  const { [placeId]: _old, ...rest } = snapshot.liveMachines ?? {};
  const info = status === null ? disconnected(snapshot.connections?.[placeId]?.lastSeen) : status.connection;
  return {
    ...snapshot,
    ...(info ? { connections: { ...snapshot.connections, [placeId]: localConnection(info) } } : {}),
    liveMachines: status === null ? rest : { ...rest, [placeId]: status },
  };
}

/** The Rooms snapshot of a `GET /api/state` body. */
export function snapshotOf(body: unknown): RoomsSnapshot {
  return snapshotOfState(decodeState(body));
}

function seedFromState(
  store: SiteMetaStore,
  cards: readonly Card[],
  raw: Readonly<Record<string, unknown>>,
): void {
  const entries: SiteMetaSeed[] = [];
  for (const card of cards) {
    if (!Object.hasOwn(raw, card.id)) continue;
    const address = cardFace(card).address;
    if (address === null) continue;
    try {
      entries.push({ cardId: card.id, address, meta: decodeSiteMeta(raw[card.id]) });
    } catch {
      // Ignore a malformed inline entry so the tile falls back to `/api/cards/<id>/meta`.
    }
  }
  if (entries.length > 0) store.seed(entries);
}

const httpSiteMeta = createSiteMetaStore(httpFetchMeta);

/** The pending Asks that this viewer made, as UI views. Here, not in ask/source.ts: only the map reads them. */
async function myAskViews(): Promise<readonly AskView[]> {
  const body = await getJson("/api/asks/mine");
  if (!isRecord(body) || !Array.isArray(body.asks)) throw new Error("/api/asks/mine: no asks list");
  return body.asks.map((ask) => toAskView(decodeAsk(ask)));
}

export const httpRoomsSource: RoomsSource = {
  // oxlint-disable-next-line no-restricted-globals -- It only looks whether the way to a machine is open.
  checkRoute: (scope) => probeRelay(fetch, new URL(SESSION_PATH, location.origin), {}, scope),
  release: callPluginOp,
  operate: callPluginOp,
  load: async () => {
    const state = decodeState(await getJson("/api/state"));
    const snapshot = snapshotOfState(state);
    pageViewer(snapshot.viewer);
    seedFromState(httpSiteMeta, snapshot.graph.cards, state.siteMeta);
    return snapshot;
  },
  async saveTiles(tiles, screen, view) {
    const request = crypto.randomUUID();
    let passkey = false;
    const send = async (yes?: string) => {
      const init = {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          [PAGE_HEADER]: PAGE_ID,
          ...viewerHeader(),
          [REQUEST_HEADER]: request,
          ...(view === undefined ? {} : { [VIEW_HEADER]: view }),
          ...(yes === undefined ? {} : { [YES_HEADER]: yes }),
        },
        body: JSON.stringify({ screen, tiles }),
      };
      // As an operation: where a share needs the passkey, the same write goes once more behind its login.
      const response = await (
        passkey
          ? fetchWithAuthRedirect(opPath("layout", true), init, true, true)
          : // oxlint-disable-next-line no-restricted-globals -- The map saves the places by itself, without a dialog.
            fetch("/api/layout", { ...init, credentials: "same-origin" })
      ).catch((error: unknown) => {
        // Only a request that broke off throws this one. A closed window of the passkey is an answer.
        throw error instanceof TypeError ? new NoAnswer(error.message) : error;
      });
      if (response.ok) return null;
      const answer: unknown = await response.json().catch(() => null);
      if (response.status >= 500 && !isRecord(answer)) throw new NoAnswer(`HTTP ${response.status}`);
      return {
        status: response.status,
        error: isRecord(answer) && isRecord(answer.error) ? (answer.error as Partial<OpError>) : null,
      };
    };
    const sendOnce = async (yes?: string) => {
      const refused = await send(yes);
      if (passkey || refused?.error?.code !== "passkey") return refused;
      passkey = true;
      return send(yes);
    };
    const refused = await untilYes(sendOnce, (answer) => answer?.error?.question);
    if (refused) throw new Error(refused.error?.message ?? `HTTP ${refused.status}`);
  },
  async access(input) {
    const result = await callPluginOp("state.access", input, null, { interactive: false });
    if (!result.ok) throw new AccessAnswer("Access unavailable.");
    return result.data as BuiltinOutput<"state.access">;
  },
  call: (name, input, options) => {
    const { reviewedWire, ...rest } = options ?? {};
    // Keep the local pending action typed as a normal Wire. Only the transport nests the guarded write.
    const body =
      reviewedWire && (name === "wire.set" || name === "wire.delete")
        ? ({ input, reviewedWire } as typeof input)
        : input;
    return callOp(name, body, { interactive: name !== "ask.read", ...rest });
  },
  subscribe(onEvent, onStatus) {
    const connection = connectLive({
      url: `${liveUrl(window.location)}?${SCREEN_PAGE_PARAM}`,
      onMessage(message, reply) {
        if (isLiveEvent(message)) onEvent(message);
        else if (isToScreen(message)) hearScreen(message, reply);
      },
      onStatus,
    });
    return connection.close;
  },
  asks: httpSource,
  panels: httpPanelsSource,
  inbox: pendingAskViews,
  mine: myAskViews,
  logs: (card, opts) => cardLogs(card, undefined, opts),
  apps: httpAppOps,
  jobs: httpJobs,
  events: httpEvents,
  runAction: httpRunAction,
  actionSchedules: httpActionSchedules,
  stores: httpStores,
  recipes: httpRecipes,
  siteMeta: httpSiteMeta,
  devices: httpDevices,
  sites: httpSites,
  async linkRepo(cardId, repo, settings, expectedRepoId) {
    pluginData(
      await callPluginOp("github.link_repo", {
        cardId,
        repo,
        ...settings,
        ...(expectedRepoId && { expectedRepoId }),
      }),
    );
  },
  async upload(cardId, live, pages) {
    const drop = await import("./drop/pipeline.ts");
    const kernel: DropOps["kernel"] = (name, input) => httpRoomsSource.call(name, input);
    return drop.deployVersion(cardId, live, pages, drop.httpDropOps(kernel));
  },
};
