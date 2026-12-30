import { EmptySites, SiteReleases, checksAddress } from "../rooms/site-face.ts";
import { NO_FILE, howToPublish } from "@kitshn/core/publish";
// The main Rooms app: the topbar, the Rooms map, the Inbox, the card panel (or the Group Detail panel of a selection),
// the dialogs, the `⌘K` palette and the toasts. main.tsx gives it the built-in demo source for `?demo=1`, or the Worker source (`callOp` and `/ws`).
import {
  KITSHN_ROOM_ID,
  CARD_ICON_TYPES,
  GraphError,
  base64,
  buildGraph,
  cardTarget,
  childrenOf,
  type Card,
  type AskId,
  type CardId,
  type JobId,
  type ChangeId,
  type Graph,
  type GraphInput,
  type KernelCall,
  type MemberId,
  type RoomId,
  type ViewTilesPatch,
  patchOf,
  targetKey,
  hostsOf,
  importDoDraft,
  PLACE_EDGE_ID,
  unseenPlace,
  daemonGrants,
  hasCapability,
  isMachineCard,
  siteFile,
  workloadDriver,
  resourceLogs,
  isOwner,
} from "@kitshn/core/client";
import {
  Suspense,
  lazy,
  useCallback,
  useDeferredValue,
  useEffect,
  useId,
  useInsertionEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { Connections } from "../panels/Connection.tsx";
import { useIdentity } from "../ask/use-identity.ts";
import { messageOf } from "../panels/load.tsx";
import { useNow } from "../ask/AskApp.tsx";
import type { AskNav } from "../ask/AskParts.tsx";
import type { AskView } from "../ask/model.ts";
import { loginPromptAction, loginPromptText, useLoginPrompt } from "../lib/login-prompt.tsx";
import {
  AUTH_CHANNEL,
  PASSKEY_CHANNEL,
  PASSKEY_START_PATH,
  SESSION_EXPIRED,
  promptPasskeyLogin,
  type PendingLogin,
} from "../lib/op.ts";
import { useBackCloses } from "../lib/back.ts";
import { useLater } from "../lib/hooks.ts";
import { statsRead } from "../lib/passive.ts";
import type { LiveStatus } from "../lib/ws.ts";
import { Button } from "../primitives/Button.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import { DOT_TEXT, Dot, type DotState } from "../primitives/Dot.tsx";
import { Icon, Logo, type IconName } from "../primitives/Icons.tsx";
import { OverlayPanel } from "../primitives/OverlayPanel.tsx";
import { MenuPopover, type MenuAnchor, type MenuItem } from "../primitives/Menu.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { uploadNotice } from "../lib/plugin-op.ts";
import { NextStepNote } from "../panels/NextStep.tsx";
import { UploadMessage } from "../rooms/UploadMessage.tsx";
import { Toast, ToastRegion } from "../primitives/Toast.tsx";
import { Tooltip } from "../primitives/Tooltip.tsx";
import {
  activityLabel,
  activityOf,
  activityTone,
  byCard,
  DONE_SHOWN_MS,
  isRunning,
  type Activity,
} from "../rooms/activity.ts";
import { MapSharing, useMapSharing } from "../rooms/MapSharing.tsx";
import { Handlers } from "../rooms/UploadStarts.tsx";
import { AccessMatrix } from "../rooms/AccessMatrix.tsx";
import { CardAbout } from "../rooms/CardAbout.tsx";
import { CardCapabilities } from "../rooms/CardCapabilities.tsx";
import { actionsOf, manualActions } from "../rooms/actions.ts";
import { PaletteAction, selectAction, type ActionSelection } from "../rooms/CardJobs.tsx";
import { CardOps } from "../rooms/AppOps.tsx";
import { CardEvents } from "../rooms/CardEvents.tsx";
import { CardDisplaySettings, CardSitePreview } from "../rooms/CardSite.tsx";
import { displayOf } from "../rooms/display.ts";
import { forgetDrafts } from "../lib/drafts.ts";
import { KernelReadError } from "../lib/kernel.ts";
import { onLateAnswer } from "../lib/map-requests.ts";
import { readPlace, writePlace } from "../lib/place.ts";
import type { Layout } from "../rooms/grid.ts";
import { useSyncedLayout } from "../rooms/layout.ts";
import { CardChip, EntityText, RoomColors, RoomSwatch, type EntityNav } from "../rooms/EntityText.tsx";
import { cardTitle as cardTitleOf, cardFace, lookName, lookOf, placeLabel } from "../rooms/face.ts";
import { HIDDEN_PLACE, NOT_HERE, Placements, howToReturn, placementWarning } from "../rooms/placement.ts";
import { effectiveStatus, healthOf } from "../rooms/health.ts";
import { logOps, logsGate } from "../rooms/logs.ts";
import { LookInside, insideOf } from "../rooms/LookInside.tsx";
import { GroupPanel } from "../rooms/GroupPanel.tsx";
import { MemberEditor } from "../rooms/MemberEditor.tsx";
import { NewMemberWizard, type NewMemberLaunch } from "../rooms/NewMemberWizard.tsx";
import type { NewShare } from "../rooms/WireEditor.tsx";
import { PRIVATE_ROOM_ID, mapRooms, publicRoomIds, roomColors } from "../rooms/model.ts";
import { roomLabel } from "../rooms/MoveTo.tsx";
import { isPhoneDevice, isTouchDevice, type Arranged, type DragMember } from "../map-views/frame.tsx";
import { useViewPage } from "../map-views/page.ts";
import { CardViewSection } from "../map-views/CardViewSection.tsx";
import { RoomsView } from "../map-views/RoomsView.tsx";
import { cardRoomViews, LIST_VIEW, MAP_VIEW, useRoomViews, type RoomView } from "../map-views/views.ts";
import { showCardView, useUiPrefs, writeUiPrefs } from "../lib/prefs.ts";
import {
  chooseScreen,
  chooseView as chooseViewOf,
  chosenScreen,
  onScreen,
  screenName,
  setScreenAddress,
  useScreenAddress,
  viewsOf,
} from "../lib/screens.ts";
import { NewCardDialog } from "../rooms/NewCardDialog.tsx";
import { StartDialog, startHeading, type Start } from "../rooms/StartDialog.tsx";
import { NewRoomDialog } from "../rooms/NewRoomDialog.tsx";
import { cx } from "../primitives/cx.ts";
import { NewScreenDialog } from "../rooms/NewScreenDialog.tsx";
import { ScreenSettings } from "../rooms/ScreenSettings.tsx";
import { hostScreen } from "../lib/screen-calls.ts";
import { ScreenCalls } from "./ScreenCalls.tsx";
import { screenHost } from "./screen-host.ts";
import { memberIcon } from "../rooms/MatrixDiff.tsx";
import { SiteCardMark, CardMark } from "../rooms/CardMark.tsx";
import { CardIconPicker } from "../rooms/CardIconPicker.tsx";
import { pauseModeOf, publicCalls } from "../rooms/apply.ts";
import { accessPending, topbarPending } from "../rooms/pending-actions.ts";
import { gateOptionsOf, asksToPublish, cardOpGate, publicGate, kernelGate } from "../rooms/impact.ts";
import type { TakenDrop } from "../rooms/drop/take.ts";
import type { DropPaused } from "../rooms/drop/deploy.ts";
import type { DropCandidate, DropFormat, DropOps, DropResult } from "../rooms/drop/types.ts";
import type { LiveEvent, RoomsSnapshot, RoomsSource } from "../rooms/source.ts";
import { isSessionExpired, moveCards, RELOAD_FAILED, useRooms } from "../rooms/store.ts";
import { Portrait } from "../primitives/Portrait.tsx";
import { AddressPill } from "../viewers/AddressPill.tsx";
import { FileViewer } from "../viewers/FileViewer.tsx";
import { keptAsRequest } from "../ask/source.ts";
import { AskToast, InboxPanel, RequestArrived, type OpenedAsk } from "../viewers/Inbox.tsx";
import type { InPlace } from "../lib/open.ts";
import { SessionViewer } from "../viewers/SessionViewer.tsx";
import { StoreEditor, type AddRequest } from "../viewers/StoreEditor.tsx";
import { EndpointEditor } from "../viewers/EndpointEditor.tsx";
import { ActiveSitePanel } from "../viewers/ActiveSitePanel.tsx";
import { AppTabs, CardTabBar, type AppTab } from "../viewers/AppTabs.tsx";
import { CardStats } from "../viewers/CardStats.tsx";
import { appKindOf } from "../rooms/app-ops.ts";
import { BackupsPanel } from "../panels/BackupsPanel.tsx";
import { HistoryPanel, type HistoryFilterInit } from "../panels/HistoryPanel.tsx";
import { LibraryPanel } from "../panels/LibraryPanel.tsx";
import { PlaceDetail } from "../panels/MachineDetail.tsx";
import { JoinDialog, mayConnectAgain } from "../panels/JoinDialog.tsx";
import { MachinesPanel } from "../panels/MachinesPanel.tsx";
import { PluginsPanel } from "../panels/PluginsPanel.tsx";
import {
  PageClosures,
  PageStop,
  PauseBanner,
  PauseDialog,
  PAUSE_PROGRESS,
  type SetPause,
} from "../panels/PauseDialog.tsx";
import { PortsReposPanel } from "../panels/PortsReposPanel.tsx";
import { ownsKitshn } from "../panels/copies.ts";
import { ReturnDialog } from "../panels/ReturnDialog.tsx";
import { sendTakeOut, takeOut, type TakeOutCall } from "../panels/returned.ts";
import { SettingsPanel } from "../panels/SettingsPanel.tsx";
import { WhoPanel } from "../panels/WhoPanel.tsx";
import { BASE_LENS_IDS, LENS_LABEL, baseLens } from "../rooms/lenses.ts";
import { SiteRecovery } from "../rooms/SiteRecovery.tsx";
import { SiteTime } from "../rooms/SiteTime.tsx";
import { activeOf, isActive } from "../viewers/active-site.ts";
import { ActivityView } from "../views/ActivityView.tsx";
import { issueMutesFor } from "../views/health.ts";
import { NOT_ALL_SHOWN } from "../views/advice.ts";
import { HealthView } from "../views/HealthView.tsx";
import { useEnvChecks } from "../rooms/use-env-checks.ts";
import type { IssuePage } from "../views/IssueAction.tsx";
import { ProblemMark, Problems } from "../views/Problems.tsx";
import { useHealth } from "../views/useHealth.ts";
import { CardUsage } from "../rooms/CardUsage.tsx";
import { CardWaits } from "../rooms/CardWaits.tsx";
import { Palette, type PaletteEntry } from "./Palette.tsx";
import { EntryMark, ViewHint, ViewNav } from "./ViewNav.tsx";
import {
  MAP_ROUTE,
  VIEWS,
  VIEW_IDS,
  hashOfRoute,
  routeOfPath,
  routeOfHash,
  type ViewId,
  type ViewRoute,
} from "./views.ts";
import { applyTheme, readTheme, type Theme } from "./theme.ts";
import { ASK_HOLD_MS, holdWhile, useHold } from "../lib/reload.ts";
import { PageQuestions } from "../ask/PageQuestions.tsx";
import { OpenPrompt } from "../primitives/OpenPrompt.tsx";
import { ChangedOver } from "./ChangedOver.tsx";
import { ReloadPrompt } from "../primitives/ReloadPrompt.tsx";
import { whenVisible, type VisibleWork, onComeBack } from "../lib/visible.ts";

/** The drop dialog loads with the rest of the drop code, on the first drop that needs a choice. */
const DropDialog = lazy(() =>
  import("../rooms/drop/DropDialog.tsx").then((module) => ({ default: module.DropDialog })),
);

type SiteTab = "overview" | "active";
const SITE_TABS: readonly { readonly id: SiteTab; readonly label: string }[] = [
  { id: "overview", label: "Overview" },
  { id: "active", label: "Active Site" },
];

/** The rest of the drop code, loaded on the first drop on the map. */
const loadDrop = () => import("../rooms/drop/pipeline.ts");

/** The dialog of `+` that waits for a file. Its errors stay there until the file has a matching choice. */
interface FilePick {
  readonly heading: string;
  readonly title?: string;
  readonly onError: (message: string) => void;
}

/** A drop on the map that waits for the person to pick or settle its choice in the drop dialog. */
interface DropChoice {
  readonly formats: readonly DropFormat[];
  readonly candidates: readonly DropCandidate[];
  readonly candidatesIn?: (roomId: RoomId) => Promise<readonly DropCandidate[]>;
  readonly roomId: RoomId;
  readonly ops: DropOps;
  /** The one choice ran at once and stopped on the way; the dialog goes on with it. */
  readonly paused?: DropPaused;
  /** Missing: a drop on the map. */
  readonly heading?: string;
}

const cardsText = (count: number) => (count === 1 ? "1 card" : `${count} cards`);

const LIVE: Record<LiveStatus, { readonly dot: DotState; readonly text: string }> = {
  connecting: { dot: "unknown", text: "Connecting…" },
  open: { dot: "online", text: "Live" },
  closed: { dot: "offline", text: "Offline" },
};

/** The icon of each theme, for the `Toggle theme` entry of the palette. Settings holds the theme control. */
const THEME_ICON: Record<Theme, IconName> = { system: "auto", light: "sun", dark: "moon" };

const CLOCK_MS = 30_000;
const NO_COLORS: ReadonlyMap<RoomId, string> = new Map();
const NO_CARDS: ReadonlySet<CardId> = new Set();

/** The operational panels, in menu order. `owner`: only for an owner of kitshn. */
const PANELS = {
  who: {
    section: "Workspace",
    label: "Who",
    icon: "people",
    owner: false,
    keywords: "members people groups sets devices tokens repos machines everyone access",
  },
  history: {
    section: "Workspace",
    label: "History",
    icon: "clock",
    owner: false,
    keywords: "changes undo jobs runs asks approvals audit",
  },
  library: { section: "Workspace", label: "Library", icon: "file", owner: false, keywords: "files sites" },
  backups: {
    section: "Workspace",
    label: "Backups",
    icon: "database",
    owner: false,
    keywords: "restore snapshot jobs",
  },
  machines: {
    section: "System",
    label: "Machines",
    icon: "machine",
    owner: true,
    keywords: "join add machine daemon connect again new computer lost stolen",
  },
  plugins: {
    section: "System",
    label: "Plugins",
    icon: "box",
    owner: true,
    keywords: "plugins ops runtime daemon external edge",
  },
  ports: {
    section: "System",
    label: "Ports & repos",
    icon: "plug",
    owner: false,
    keywords: "door port repo preview runs allow",
  },
  settings: {
    section: "System",
    label: "Settings",
    icon: "sliders",
    owner: false,
    keywords:
      "push notifications mute snooze sign out everywhere preferences theme favicons snap grid runtime",
  },
} as const satisfies Record<
  string,
  {
    readonly section: string;
    readonly label: string;
    readonly icon: IconName;
    readonly owner: boolean;
    readonly keywords: string;
  }
>;
type PanelName = keyof typeof PANELS;
const PANEL_NAMES = Object.keys(PANELS) as PanelName[];

/** The theme that `Toggle theme` turns to: the opposite of what shows now. */
function otherTheme(theme: Theme): Theme {
  const dark =
    theme === "system" ? window.matchMedia("(prefers-color-scheme: dark)").matches : theme === "dark";
  return dark ? "light" : "dark";
}

function graphOf(input: Parameters<typeof buildGraph>[0]): Graph | GraphError {
  try {
    return buildGraph(input);
  } catch (error) {
    if (error instanceof GraphError) return error;
    throw error;
  }
}

function actionEntries(
  graph: Graph,
  snapshot: RoomsSnapshot,
  now: number,
  onSelect: (selection: ActionSelection) => void,
): PaletteEntry[] {
  const entries: PaletteEntry[] = [];
  const options = gateOptionsOf(snapshot);
  for (const card of graph.cards.values()) {
    const actions = manualActions(actionsOf(card), graph, snapshot.viewer, card, now, options);
    if (!actions.length) continue;
    const detail = [card.name || card.id, graph.rooms.get(card.roomId)?.name, placeLabel(graph, card.placeId)]
      .filter(Boolean)
      .join(" · ");
    for (const { action } of actions)
      entries.push({
        id: `action:${card.id}:${action.name}`,
        group: "Use",
        label: action.title,
        icon: <Icon name="bolt" />,
        detail,
        hint: `${card.id} · ${action.name}`,
        run: () => onSelect(selectAction(card, snapshot.viewer, action.name)),
      });
  }
  return entries;
}

const reloadWindow = () => window.location.reload();

/** What was open over the map when the viewer left (lib/place.ts). */
interface PanelPlace {
  readonly panel: PanelName | null;
  readonly history: HistoryFilterInit | null;
  readonly card: CardId | null;
  readonly cards: readonly CardId[];
}
const PANEL_PLACE = "panel";

/** The panel to open again. A link in the address wins: it opens with nothing else over the map. */
function readPanelPlace(): PanelPlace {
  const { view, cardId } = routeOfHash(window.location.hash);
  const place = (view === "map" && cardId === null ? readPlace(PANEL_PLACE) : {}) as Partial<PanelPlace>;
  return {
    panel: PANEL_NAMES.find((name) => name === place.panel) ?? null,
    history: place.history ?? null,
    card: place.card ?? null,
    cards: Array.isArray(place.cards) ? place.cards : [],
  };
}

/** Whether every Room still stands where Arrange put it. */
const standsAt = (layout: Layout, rooms: Layout["rooms"]) =>
  Object.entries(rooms).every(
    ([id, place]) => layout.rooms[id]?.x === place.x && layout.rooms[id].y === place.y,
  );

/** What the live events asked this tab to read since its last read. */
interface DueReads {
  readonly inbox: boolean;
  /** The new Ask that the toast names. */
  readonly announce: string | null;
  readonly live: boolean;
  readonly system: boolean;
}
const NO_SCREENS: NonNullable<RoomsSnapshot["screens"]> = [];
const NOTHING_DUE: DueReads = { inbox: false, announce: null, live: false, system: false };

export function App({
  demo,
  source,
  reloadPage: reloadOverride,
}: {
  readonly demo: boolean;
  readonly source: RoomsSource;
  /** A full page load, so Cloudflare Access can sign the viewer in again. */
  readonly reloadPage?: () => void;
}) {
  const reloadPage = reloadOverride ?? reloadWindow;
  const [theme, setTheme] = useState<Theme>(readTheme);
  const [search, setSearch] = useState("");
  const deferredSearch = useDeferredValue(search);
  const [inboxAsks, setAsks] = useState<readonly AskView[]>([]);
  const [myAsks, setMyAsks] = useState<readonly AskView[]>([]);
  const [toastId, setToastId] = useState<string | null>(null);
  // One selection can need separate approvals to stage and apply. Retry the exact image reference.
  const stagedIcons = useRef(new Map<string, string>());
  const [stagedCount, setStagedCount] = useState(0);
  useHold(stagedCount > 0, ASK_HOLD_MS);
  const [iconTarget, setIconTarget] = useState<CardId | null>(null);
  const [left] = useState(readPanelPlace);
  const [openCard, setOpenCard] = useState<CardId | null>(left.card);
  /** The selected cards on the map. 2 or more open the Group Detail panel in the slot of the card panel. */
  const [picked, setSelection] = useState<ReadonlySet<CardId>>(() => new Set(left.cards));
  const [newRoom, setNewRoom] = useState(false);
  const [newScreen, setNewScreen] = useState(false);
  /** The open dialog of `+` that makes a card: from a page, from an app, or from a preset. */
  const [starting, setStarting] = useState<Start | "card" | null>(null);
  /** The Room whose menu asked for a new card. null: the dialog proposes one. */
  const [newCardIn, setNewCardIn] = useState<RoomId | null>(null);
  const startCard = (roomId: RoomId | null) => {
    setNewCardIn(roomId);
    setStarting("card");
  };
  /** The join dialog of a new machine, from `+`, the palette or the Machines panel. */
  /** `new`, or the machine that connects again. */
  const [joining, setJoining] = useState<"new" | CardId | null>(null);
  /** The `+` menu of the topbar: creation and publishing actions. */
  const [createMenu, setCreateMenu] = useState<MenuAnchor | null>(null);
  const createButton = useRef<HTMLButtonElement>(null);
  /** The Member editor of an existing Member. */
  const [memberEdit, setMemberEdit] = useState<MemberId | null>(null);
  /** The New Member wizard and how it opened. */
  const [wizard, setWizard] = useState<NewMemberLaunch | null>(null);
  /** The Member that the Who panel shows: each request has a new `nonce`, so an open panel follows it too. */
  const [whoInit, setWhoInit] = useState<{ readonly memberId: MemberId | null; readonly nonce: number }>({
    memberId: null,
    nonce: 0,
  });
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [actionSelection, setActionSelection] = useState<ActionSelection | null>(null);
  const [panel, setPanel] = useState<PanelName | null>(left.panel);
  /** The section of Settings that a button led to. */
  const [settingsAt, setSettingsAt] = useState<"copies" | null>(null);
  /** Where a deep link opened the History (a card, Room or Member); null from the Panels menu. */
  const [historyInit, setHistoryInit] = useState<HistoryFilterInit | null>(left.history);
  /** Counts the live events that may add History entries, so an open History can refresh. */
  const [liveTick, setLiveTick] = useState(0);
  const [systemTick, setSystemTick] = useState(0);
  const [panelMenu, setPanelMenu] = useState<MenuAnchor | null>(null);
  const [pauseOpen, setPauseOpen] = useState(false);
  /** What an owner sees after kitshn came back from a copy. null: nobody opened or closed it yet. */
  const [returnOpen, setReturnOpen] = useState<boolean | null>(null);
  const [dropChoice, setDropChoice] = useState<DropChoice | null>(null);
  /** The card that a panel points at on the map. */
  const [spotlight, setSpotlight] = useState<CardId | null>(null);
  /** The app cards whose app this tab removed or tore down, so their delete needs no warning. */
  const [removedApps, setRemovedApps] = useState<ReadonlySet<CardId>>(NO_CARDS);
  const appRemoved = (cardId: CardId) => setRemovedApps((before) => new Set(before).add(cardId));
  const panelButton = useRef<HTMLButtonElement>(null);
  /** The topbar slot where the map renders its lens menu. */
  const [lensHost, setLensHost] = useState<HTMLSpanElement | null>(null);
  /** Jobs and uploads by id, the last changed last. */
  const [activities, setActivities] = useState<ReadonlyMap<string, Activity>>(new Map());
  /** The Room that the page wants in view. */
  const [shownRoom, setShownRoom] = useState<{ readonly roomId: RoomId | null; readonly turn: number }>({
    roomId: null,
    turn: 0,
  });
  const focusRoom = useCallback(
    (roomId: RoomId) => setShownRoom(({ turn }) => ({ roomId, turn: turn + 1 })),
    [],
  );
  const dragMember = useRef<DragMember>(null);
  const now = useNow(CLOCK_MS);
  /** The view that covers the map, from the address hash (`#activity/riffle`), so a link or a reload lands on it. */
  const [route, setRoute] = useState<ViewRoute>(() => routeOfHash(window.location.hash));
  const inboxOpen = route.view === "inbox";
  /** The request that a tapped notification opened in the Inbox. */
  const [opened, setOpened] = useState<(OpenedAsk & { readonly nonce: number }) | null>(null);
  useEffect(() => {
    if (!inboxOpen) setOpened(null);
  }, [inboxOpen]);
  useEffect(
    () => writePlace(PANEL_PLACE, { panel, history: historyInit, card: openCard, cards: [...picked] }),
    [panel, historyInit, openCard, picked],
  );
  /** Closes what lies over the map before a view or a linked card opens. */
  const clearFor = useCallback((next: ViewRoute) => {
    if (next.view === "map" && next.cardId === null) return;
    setPaletteOpen(false);
    setPanel(null);
    // The form of an open card can hold a draft.
    setOpenCard((open) => (next.add && open === next.cardId ? open : null));
    setSelection(NO_CARDS);
    setSpotlight(null);
  }, []);
  useEffect(() => {
    const onHash = () => {
      const next = routeOfHash(window.location.hash);
      setRoute(next);
      clearFor(next);
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, [clearFor]);
  /** Shows a view and records it in the address; Back returns to the view before. */
  const go = useCallback((next: ViewRoute) => {
    setRoute(next);
    const hash = hashOfRoute(next);
    if (hash === window.location.hash) return;
    const { pathname, search } = window.location;
    window.history.pushState(null, "", `${pathname}${search}${hash}`);
  }, []);
  /** Back to the map, for a panel or a card that opens over it. */
  const toMap = useCallback(() => {
    if (window.location.hash !== "") go(MAP_ROUTE);
    else setRoute(MAP_ROUTE);
  }, [go]);

  const later = useLater();
  const putActivity = (activity: Activity) => {
    setActivities((current) => {
      const next = new Map(current);
      next.delete(activity.id);
      return next.set(activity.id, activity);
    });
    // A success shows for a moment; a failure stays until the next job of the card replaces it.
    if (activity.state === "succeeded")
      later(
        () =>
          setActivities((current) => {
            if (current.get(activity.id) !== activity) return current;
            const next = new Map(current);
            next.delete(activity.id);
            return next;
          }),
        DONE_SHOWN_MS,
      );
  };

  const onEventRef = useRef<(event: LiveEvent) => void>(() => {});
  const due = useRef<DueReads>(NOTHING_DUE);
  const dispatchEvent = useCallback((event: LiveEvent) => onEventRef.current(event), []);
  const everyScreen = useRooms(source, dispatchEvent);
  const prefs = useUiPrefs();
  const screenAddress = useScreenAddress();
  const screens = everyScreen.snapshot?.screens ?? NO_SCREENS;
  const shownScreen = chosenScreen(screens, screenAddress, prefs);
  const store = {
    ...everyScreen,
    snapshot: everyScreen.snapshot && onScreen(everyScreen.snapshot, shownScreen.screen),
  };
  // The one that somebody chose here went, so this page forgets it, and says which one it shows now.
  const { gone: goneFrom, screen: goneTo } = shownScreen;
  useEffect(() => {
    if (goneFrom === null || goneTo === null) return;
    if (goneFrom === "device") writeUiPrefs({ screen: null });
    else setScreenAddress({ screen: null });
    everyScreen.setNotice(
      `The Screen of this device is not here any more. It shows “${screenName(goneTo)}” now.`,
    );
  }, [goneFrom, goneTo, everyScreen.setNotice]);
  const loginPrompt = useLoginPrompt();
  // A silent cookie check lets the next gated action open Access on the original gesture.
  useEffect(() => {
    const probe = source.asks.probePasskey;
    if (!probe) return;
    probe();
    window.addEventListener("focus", probe);
    return () => window.removeEventListener("focus", probe);
  }, [source]);
  const loadStatusRef = useRef(store.load.status);
  useLayoutEffect(() => {
    loadStatusRef.current = store.load.status;
  }, [store.load.status]);
  const loadInbox = async (announce: string | null) => {
    // The viewer's own Asks only draw pending moves on the map, so a failed read keeps the last list quietly.
    source.mine().then(setMyAsks, (error: unknown) => console.warn("Could not load your Asks", error));
    let list: readonly AskView[];
    try {
      list = await source.inbox();
    } catch (error) {
      // Until the map loads, its own screen explains an expired session, so the Inbox stays quiet.
      if (isSessionExpired(error)) {
        if (loadStatusRef.current === "ready") store.setNotice(SESSION_EXPIRED);
        // Whoever kitshn does not know has no Inbox, and the map says so.
      } else if (!(error instanceof KernelReadError && error.noMember))
        store.setNotice(`Could not load the Inbox: ${messageOf(error)}`);
      return;
    }
    setAsks(list);
    if (announce !== null) setToastId(announce);
  };
  const readDue = useRef(() => {});
  // A read of a website that failed goes again once somebody is back, or the live connection is.
  const { live } = store;
  useEffect(() => {
    const again = () => source.siteMeta.retry?.();
    if (live === "open") again();
    return onComeBack(again);
  }, [source, live]);
  // The reads that live events ask for: a hidden tab collects them and reads once when it is visible.
  const reads = useRef<VisibleWork | null>(null);
  useEffect(() => {
    const work = whenVisible(() => readDue.current());
    reads.current = work;
    return work.cancel;
  }, []);
  useLayoutEffect(() => {
    readDue.current = () => {
      const { inbox, announce, live, system } = due.current;
      due.current = NOTHING_DUE;
      if (inbox) void loadInbox(announce);
      if (live) setLiveTick((tick) => tick + 1);
      if (system) setSystemTick((tick) => tick + 1);
    };
    onEventRef.current = (event: LiveEvent) => {
      // A job that starts or changes state is a new History entry or a new tag; a progress line is neither.
      const jobMoved = event.type === "job.updated" && activities.get(event.jobId)?.state !== event.state;
      const graphChanged = event.type === "graph.changed";
      const askChanged =
        event.type === "ask.created" || event.type === "ask.answered" || event.type === "ask.used";
      const before = due.current;
      due.current = {
        inbox: before.inbox || graphChanged || askChanged,
        announce: event.type === "ask.created" ? event.askId : before.announce,
        live: before.live || graphChanged || askChanged || jobMoved || event.type === "requests.changed",
        system: before.system || graphChanged || askChanged || event.type === "place.status",
      };
      if (Object.values(due.current).some(Boolean)) reads.current?.run();
      if (event.type === "job.updated") putActivity(activityOf(event));
    };
  });
  // Somebody without `screen.arrange` places the tiles in this tab only.
  const { screen } = store.snapshot ?? {};
  const saveTo = screen?.arranges === true ? screen.id : null;
  /** The map of the last render: a place of what is gone since stays here, because kitshn takes no change of it. */
  const seenNow = useRef<GraphInput | null>(null);
  useInsertionEffect(() => {
    seenNow.current = store.snapshot?.graph ?? null;
  });
  const saveTiles =
    saveTo === null
      ? null
      : async (tiles: ViewTilesPatch, view: MemberId | undefined) => {
          const seen = seenNow.current;
          const here = new Set<string>([
            ...(seen?.rooms ?? []).map(({ id }) => `room:${id}`),
            ...(seen?.cards ?? []).map(({ id }) => `card:${id}`),
          ]);
          const known = patchOf(tiles, (target) => here.has(targetKey(target)));
          if (known !== null) await source.saveTiles(known, saveTo, view);
        };
  const [layout, setLayout] = useSyncedLayout(
    store.snapshot?.layout ?? null,
    saveTiles,
    store.setNotice,
    screen?.id ?? null,
  );

  /** The last Arrange, while its Undo is still possible: until somebody moves a Room. */
  const [lastArrange, setLastArrange] = useState<Arranged | null>(null);
  const arranged = lastArrange !== null && standsAt(layout, lastArrange.rooms) ? lastArrange : null;
  const undoArrange = ({ before: { rooms, windows } }: Arranged) => {
    setLayout((current) => ({ ...current, rooms, windows }));
    setLastArrange(null);
  };

  useEffect(() => {
    void loadInbox(null);
    // Loads once per source; later changes arrive as live events.
  }, [source]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        if (actionSelection) return;
        // The palette remembers the focused element. A menu item disappears as the dialog opens.
        if (panelMenu) panelButton.current?.focus();
        else if (createMenu) createButton.current?.focus();
        setPanelMenu(null);
        setCreateMenu(null);
        setPaletteOpen((open) => !open);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [actionSelection, panelMenu, createMenu]);

  const changeTheme = (next: Theme) => {
    applyTheme(next);
    setTheme(next);
  };
  /**
   * `pause.set` outside the store's batches: its answer may ask for the passkey route, which the dialog retries once. The
   * topbar shows it as pending until the reload after it lands.
   */
  const setPause: SetPause = (input, passkey) =>
    store.trackAction(
      [{ kind: "pause", mode: pauseModeOf(input) }],
      async () => {
        const result = await source.call("pause.set", input, { passkey });
        if (result.ok) await store.reload();
        return result;
      },
      { passkey },
    );
  /** Takes a Member out while kitshn is still closed after a return. The store cannot: it offers an Undo, which waits too. */
  const takeOutNow = (calls: readonly TakeOutCall[]) =>
    sendTakeOut(
      (call, passkey) => {
        // One branch for each name, so that the name and its input stay in step.
        if (call.name === "member.delete") return source.call(call.name, call.input, { passkey });
        return source.call(call.name, call.input, { passkey });
      },
      source.devices.revoke,
      calls,
    ).finally(store.reload);
  /** One overlay at a time on the right: a panel, the Inbox, a card or a selection. */
  const openPanel = (name: PanelName) => {
    toMap();
    setOpenCard(null);
    setSelection(NO_CARDS);
    setHistoryInit(null);
    setSettingsAt(null);
    if (name === "who") setWhoInit((before) => ({ memberId: page.who, nonce: before.nonce + 1 }));
    setPanel(name);
  };
  /** Opens the History on one card, Room or Member. */
  const openHistory = useCallback(
    (init: HistoryFilterInit) => {
      toMap();
      setOpenCard(null);
      setSelection(NO_CARDS);
      setSpotlight(null);
      setHistoryInit(init);
      setPanel("history");
    },
    [toMap],
  );
  const openCopies = () => {
    openPanel("settings");
    setSettingsAt("copies");
  };
  const closePanel = useCallback(() => {
    setPanel(null);
    setSpotlight(null);
  }, []);
  /** Selects one card and opens its panel. */
  const openCardPanel = useCallback(
    (cardId: CardId) => {
      toMap();
      setPanel(null);
      setSpotlight(null);
      setSelection(new Set([cardId]));
      setOpenCard(cardId);
    },
    [toMap],
  );
  const closeCardPanel = useCallback(() => {
    setOpenCard(null);
    setSelection(NO_CARDS);
  }, []);
  /** A selection from the map. One card shows its ring only; 2 or more open the Group Detail panel. */
  const selectCards = useCallback(
    (next: ReadonlySet<CardId>) => {
      setSelection(next);
      setOpenCard(null);
      if (next.size >= 2 || (route.view === "map" && route.cardId !== null)) toMap();
      if (next.size < 2) return;
      setPanel(null);
      setSpotlight(null);
    },
    [toMap, route],
  );
  /** Opens the Who panel on a Member, or on the first one. */
  const inspectMember = useCallback(
    (memberId: MemberId | null) => {
      toMap();
      setOpenCard(null);
      setSelection(NO_CARDS);
      setSpotlight(null);
      setWhoInit((before) => ({ memberId, nonce: before.nonce + 1 }));
      setPanel("who");
    },
    [toMap],
  );
  /** `+ Someone new…` of a Wire editor: the wizard takes over what somebody chose there. */
  const newMemberFor = useCallback((initialShare: NewShare) => setWizard({ initialShare }), []);
  const identity = useIdentity(!demo && !!store.snapshot, store.snapshot?.viewer, inboxOpen, (message) => {
    store.setNotice(message);
    void store.refresh();
  });
  const openInbox = () => {
    setOpened(null);
    go({ view: "inbox", cardId: null });
    closePanel();
    setOpenCard(null);
    setSelection(NO_CARDS);
    setToastId(null);
  };
  /** Opens the Inbox on one request. The queue of a tab that was hidden can be old, so this reads it again. */
  const openAsk = (id: AskId, account: boolean) => {
    const next = { id, account, read: false, nonce: Date.now() };
    openInbox();
    setOpened(next);
    // The address does not say which way a request asks.
    const kept = account || !identity ? account : keptAsRequest(id);
    void Promise.all([kept, loadInbox(null)]).then(([account]) =>
      setOpened((now) => (now?.nonce === next.nonce ? { ...now, account, read: true } : now)),
    );
  };
  /** The map's side of a tapped notification (lib/open.ts). null: only a load shows this address. */
  const showInPlace = (url: URL): InPlace | null => {
    if (store.load.status !== "ready") return null;
    const target = routeOfPath(url);
    if (target === null || ("askId" in target && target.account && !identity)) return null;
    if ("askId" in target) return { leaves: true, show: () => openAsk(target.askId, target.account) };
    return {
      leaves: hashOfRoute(target) !== hashOfRoute(route),
      show: () => {
        if (!target.add && hashOfRoute(target) === hashOfRoute(route)) return;
        clearFor(target);
        go(target);
      },
    };
  };

  const snapshot = store.snapshot;
  const sharing = useMapSharing(identity, snapshot, store.refresh, openInbox);
  // History, diagnostics and Job logs have independent grants. Changing a Wire or membership
  // can remove one without changing map access. Discard both cached and pending reads immediately.
  const viewKey = useMemo(() => {
    if (!snapshot) return "";
    const { cards, rooms, members, wires } = snapshot.graph;
    return JSON.stringify([
      snapshot.viewer,
      snapshot.admin,
      wires.filter((wire) => wire.endsAt === null || wire.endsAt > now),
      members.map((member) => [member.id, childrenOf(member)]),
      rooms.map((room) => [room.id, room.parentRoomId]),
      cards.map((card) => [card.id, card.roomId, card.placeId]),
    ]);
  }, [snapshot, now]);
  const inputGraph = snapshot?.graph;
  const graph = useMemo(() => (inputGraph ? graphOf(inputGraph) : null), [inputGraph]);
  const homeTab = useRef<HTMLButtonElement>(null);
  const { knowsViews } = prefs;
  const chooseView = (id: string | null) => {
    toMap();
    chooseViewOf(prefs, screen?.id, id);
  };
  const roomViews = useRoomViews(graph instanceof GraphError ? null : graph, snapshot, screen ?? null);
  const {
    views: screenViews,
    open: roomsView,
    automatic,
  } = viewsOf(screen ?? null, roomViews, prefs, isPhoneDevice());
  const moreViews = useMemo(
    () =>
      graph === null || graph instanceof GraphError || snapshot === null
        ? []
        : cardRoomViews(graph, snapshot).filter(({ id }) => !screenViews.some((each) => each.id === id)),
    [graph, snapshot, screenViews],
  );
  const usualView = isPhoneDevice() ? LIST_VIEW.id : MAP_VIEW.id;
  const showScreen = (id: CardId) => {
    toMap();
    chooseScreen(id);
  };
  const page = useViewPage(roomsView, graph instanceof GraphError ? null : graph, store.setNotice);
  // Whoever looks at a view that goes away reads why, because the Map or the List takes its place.
  const showing = { id: roomsView.id, name: roomsView.name, on: screen?.id };
  const [lastView, setLastView] = useState(showing);
  if (lastView.id !== showing.id || lastView.name !== showing.name || lastView.on !== showing.on) {
    setLastView(showing);
    const chosen = prefs.roomsViews[screen?.id ?? ""];
    const goneNotice = (name: string) =>
      `The view ${name} is gone. Its card is not there any more, or nobody shares it with you.`;
    if (lastView.on === showing.on && chosen === lastView.id && showing.id !== lastView.id)
      store.setNotice(goneNotice(lastView.name));
    // An Undo brought it back.
    else if (store.notice === goneNotice(showing.name)) store.setNotice(null);
  }
  /** Where a Member reaches: as the lens of the open view, or in the Who panel when the view knows no lens. */
  const showMember = page.knows("lens") ? page.highlight : inspectMember;
  /** Opens a view from the nav or the palette. A view covers the map, so the panels over the map close. */
  const selectView = (view: ViewId) => {
    if (view === "inbox") {
      if (inboxOpen) toMap();
      else openInbox();
      return;
    }
    if (view === "map") {
      toMap();
      return;
    }
    closePanel();
    setOpenCard(null);
    setSelection(NO_CARDS);
    go({ view, cardId: null });
  };
  const status = demo
    ? { dot: "unknown" as const, text: "Demo" }
    : store.live === "connecting" && snapshot
      ? { dot: LIVE.connecting.dot, text: "Reconnecting…" }
      : LIVE[store.live];
  const pauseMode = snapshot?.pauseMode ?? "off";
  /** An Undo or a pause change under way: keep progress visible even after closing the menu. */
  const topPending = topbarPending(store.actions);
  /** How a change ended whose dialog somebody left. It says more than the notice of the change itself, not than others. */
  const [lateNotice, setLateNotice] = useState<string | null>(null);
  const saysAll = typeof store.notice === "string" && lateNotice?.includes(store.notice);
  const notice = saysAll ? lateNotice : (store.notice ?? lateNotice);
  const { setNotice } = store;
  useEffect(
    () =>
      onLateAnswer((text) => {
        setNotice(null);
        setLateNotice(text);
      }),
    [setNotice],
  );
  const closeNotice = () => {
    setNotice(null);
    setLateNotice(null);
  };
  /** The Arrange toast shows: the Undo of the topbar takes that back first. */
  const undoesArrange = arranged !== null && notice === null && topPending.undo === null;
  const undoLast = () => (undoesArrange ? undoArrange(arranged) : store.undo());
  const showUndo = undoesArrange || store.canUndo || topPending.undo !== null;
  const undoLabel = topPending.undo ? "Undoing…" : "Undo";
  const undoIcon = topPending.undo ? (topPending.undo.passkey ? "key" : "clock") : "undo";
  const ready = graph === null || graph instanceof GraphError ? null : graph;
  const returned = snapshot?.returned;
  // It opens by itself, and stays open over Resume, so the owner sees what is left.
  // `copies.returned` answers only an owner, so anybody else keeps the ordinary Pause.
  const owns = ready !== null && snapshot !== null && ownsKitshn(ready, snapshot.viewer, now);
  const ownerHere = ready !== null && snapshot !== null && isOwner(ready, snapshot.viewer, now);
  const shownPanels = PANEL_NAMES.filter(
    (name) => !PANELS[name].owner || snapshot?.admin === true || ownerHere,
  );
  const cameBack = owns && returned === "waits";
  if (cameBack && returnOpen === null) setReturnOpen(true);
  /** Pause, Lockdown and Resume need control of the top Room, and nobody can ask to resume. */
  const pauseGate =
    ready !== null &&
    snapshot !== null &&
    kernelGate(
      ready,
      snapshot.viewer,
      { op: "pause.set", input: { paused: false } },
      now,
      gateOptionsOf(snapshot),
    ).kind;
  const mayPause =
    pauseGate === "allow" || pauseGate === "passkey" || (pauseGate === "ask" && pauseMode === "off");
  const openResume = () => (cameBack ? setReturnOpen(true) : setPauseOpen(true));
  // Use the viewer's current projection. Opening the inspector would also fetch Jobs and diagnostics.
  const linkedId = route.view === "map" ? route.cardId : null;
  const linked = linkedId && store.load.status !== "loading" ? ready?.cards.get(linkedId) : undefined;
  const selection = useMemo(() => (linked ? new Set([linked.id]) : picked), [linked, picked]);
  const linkedRoom = linked?.roomId;
  useEffect(() => {
    if (linkedRoom) focusRoom(linkedRoom);
  }, [linkedId, linkedRoom]);
  /** The keys that the link of a deploy asks for, while the panel of their card is open. */
  const [toAdd, setToAdd] = useState<{
    readonly cardId: CardId;
    readonly keys: NonNullable<ViewRoute["add"]>;
  } | null>(null);
  useEffect(() => {
    if (!linked || !route.add || !ready || !snapshot) return;
    const options = { complete: snapshot.admin, requireVisibleWire: true, pauseMode };
    if (cardOpGate(ready, snapshot.viewer, linked, "control", "secrets.set", now, options).kind !== "deny") {
      setOpenCard(linked.id);
      setToAdd({ cardId: linked.id, keys: route.add });
    }
    // The address names the card alone from here, so a reload or Back does not ask again.
    const plain = { view: route.view, cardId: route.cardId };
    setRoute(plain);
    const { pathname, search } = window.location;
    window.history.replaceState(null, "", `${pathname}${search}${hashOfRoute(plain)}`);
  }, [linked, route]);
  useEffect(() => {
    if (toAdd && toAdd.cardId !== openCard) setToAdd(null);
  }, [toAdd, openCard]);
  /** The Job of the run that the check of a commit links to. */
  const [linkedJob, setLinkedJob] = useState<{ readonly cardId: CardId; readonly jobId: JobId } | null>(null);
  const loaded = ready !== null;
  useEffect(() => {
    if (route.run === undefined || !loaded) return;
    let gone = false;
    source.jobs.ofRun(route.run).then(
      ({ cardId, jobId }) => {
        if (gone) return;
        setPanel(null);
        setSelection(new Set([cardId]));
        setLinkedJob(jobId === null ? null : { cardId, jobId });
        setOpenCard(cardId);
        if (jobId === null)
          store.setNotice("This run has no log yet. The Events of its card show how it goes.");
      },
      (error: unknown) => {
        if (!gone) store.setNotice(messageOf(error));
      },
    );
    return () => {
      gone = true;
    };
  }, [route.run, loaded, source]);
  const iconCard = iconTarget === null ? undefined : ready?.cards.get(iconTarget);
  function iconGates(cardId: CardId) {
    if (!ready || !snapshot) return null;
    const gate = (call: KernelCall) =>
      kernelGate(ready, snapshot.viewer, call, now, { complete: snapshot.admin, pauseMode });
    return {
      gate: gate({ op: "card.set_data", input: { cardId } }),
      stageGate: gate({
        op: "card.stage_icon",
        input: { cardId, contentType: CARD_ICON_TYPES[0], base64: "" },
      }),
    };
  }
  const gates = iconCard && iconGates(iconCard.id);

  async function saveIcon(cardId: CardId, viewer: MemberId, choice: string | null | File) {
    function approvalRequested(message: string): never {
      store.setNotice(message);
      throw new Error(message);
    }
    let icon: string | null;
    let retryKey: string | undefined;
    if (choice instanceof File) {
      const contentType = CARD_ICON_TYPES.find((type) => type === choice.type);
      if (!contentType) throw new Error("Choose a PNG, JPEG or WebP.");
      const bytes = new Uint8Array(await choice.arrayBuffer());
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
      retryKey = JSON.stringify([viewer, cardId, contentType, base64(digest)]);
      const staged = stagedIcons.current.get(retryKey);
      if (staged) icon = staged;
      else {
        const upload = await store.run("card.stage_icon", {
          cardId,
          contentType,
          base64: base64(bytes),
        });
        if (!upload.ok) {
          if ("askId" in upload)
            approvalRequested("Upload requested. After approval, save this image again.");
          throw new Error(upload.error.message);
        }
        icon = upload.data?.icon;
        if (typeof icon !== "string" || !icon.startsWith("image:"))
          throw new Error("Kitshn did not return an image.");
        stagedIcons.current.set(retryKey, icon);
        setStagedCount(stagedIcons.current.size);
      }
    } else icon = choice;
    const result = await store.run("card.set_data", { cardId, icon });
    if (!result.ok && "askId" in result)
      approvalRequested(
        retryKey
          ? "Approval requested. After approval, save the same file again in this tab."
          : "Approval requested. After approval, save this choice again.",
      );
    if (retryKey && (result.ok || result.error.code === "invalid")) {
      stagedIcons.current.delete(retryKey);
      setStagedCount(stagedIcons.current.size);
    }
    if (!result.ok) throw new Error(result.error.message);
    store.setNotice("Card icon updated.");
  }

  const viewer = snapshot?.viewer;
  useEffect(() => {
    if (viewer !== undefined) forgetDrafts(viewer);
  }, [viewer]);

  const card = openCard === null ? undefined : ready?.cards.get(openCard);
  /** The open card, while it is there. */
  const seenCard = useRef<Card>(undefined);
  useEffect(() => {
    if (ready === null) return;
    const gone = seenCard.current;
    seenCard.current = card;
    // Who deletes it here reads after this that an Undo brings it back.
    if (card === undefined && gone?.id === openCard)
      store.setNotice(`${cardFace(gone).title} is gone. Somebody deleted it, or you cannot see it any more.`);
  }, [ready, card, openCard]);
  const env = useEnvChecks(ready, snapshot, now, source.stores.checkMany);
  /** The Health list: its "Fix now" part is the number on the tab. */
  const health = useHealth({
    panels: source.panels,
    graph: ready,
    snapshot,
    now,
    open: route.view === "health",
    liveTick,
    systemTick,
    env,
  });
  /** The selected cards that still exist: a delete or an Undo can take one away. */
  const selected = ready === null ? [] : [...selection].flatMap((id) => ready.cards.get(id) ?? []);

  /** A drop made its cards: select them and say so. The kernel calls already refreshed the map. */
  const dropDone = (result: DropResult, choice: DropCandidate) => {
    if (result.cardIds.length > 0) selectCards(new Set(result.cardIds));
    store.setNotice(result.notice ?? `Made ${choice.label}: ${cardsText(result.cardIds.length)} on the map.`);
  };

  /**
   * A drop from outside the page on a Room. The drop code loads now, not with the map. One choice with nothing to
   * settle runs at once; any other drop opens the drop dialog. The demo map always opens the dialog, and its Deploy says
   * that the demo deploys nothing.
   */
  /** Prevents a second drop from overwriting the first while it is still reading or running at once. */
  const dropBusy = useRef(false);

  const runDrop = async (roomId: RoomId, taken: TakenDrop, picker?: FilePick) => {
    if (ready === null) return;
    const graphNow = ready;
    const report = picker?.onError ?? store.setNotice;
    if (!picker) store.setNotice("Reading the drop…");
    // `plugins.list` answers owners only; anyone else matches against the machine cards (dropMachinesOf).
    const plugins =
      snapshot?.admin === true ? source.panels.plugins().catch(() => null) : Promise.resolve(null);
    const failed =
      (what: string, leftCards: (error: unknown) => readonly CardId[] = () => []) =>
      (error: unknown): null => {
        // The cards that a failed drop could not take back (its message names them): selected, so they are easy to delete.
        const left = leftCards(error);
        if (left.length > 0) selectCards(new Set(left));
        const notice = uploadNotice(error);
        if (notice) store.setNotice({ ...notice, message: `${what}: ${notice.message}` });
        else report(`${what}: ${error instanceof Error ? error.message : String(error)}`);
        return null;
      };
    const drop = await loadDrop().catch(failed("Could not load the drop code"));
    if (drop === null) return;
    const listed = await plugins;
    const context = {
      ...drop.matchContextOf(graphNow, roomId, listed, window.location.hostname),
      storageMissing: listed === null && snapshot?.siteStorageBound === false,
      asks: (room: RoomId) =>
        snapshot !== null &&
        asksToPublish(graphNow, snapshot.viewer, room, now, { complete: snapshot.admin, pauseMode }),
    };
    const plan = await drop
      .planDrop(taken, context, !demo && !picker, picker?.title)
      .catch(failed("Could not read the drop"));
    if (plan === null) return;
    if (plan.kind === "none") {
      report(
        picker
          ? "No plugin on this map can use that file. Choose another file."
          : "Nothing on this map takes that drop. Drop files, a folder, a GitHub or localhost link, or an .env snippet.",
      );
      return;
    }
    if (plan.kind === "choose") {
      store.setNotice(null);
      const ops = demo ? drop.demoDropOps : drop.httpDropOps(store.run, undefined, snapshot?.viewer);
      if (picker) setStarting(null);
      setDropChoice({
        candidates: plan.candidates,
        formats: plan.formats,
        candidatesIn: plan.candidatesIn,
        roomId,
        ops,
        ...(picker && { heading: picker.heading }),
      });
      return;
    }
    const { choice } = plan;
    store.setNotice(`Making ${choice.label}…`);
    const ops = drop.httpDropOps(
      store.run,
      (text) => store.setNotice(`${choice.label}: ${text}`),
      snapshot?.viewer,
    );
    const stopped = failed(`Could not make ${choice.label}`, drop.leftCardsOf);
    const result = await choice.run(drop.defaultInput(choice, roomId), ops).catch((error: unknown) => {
      const paused = drop.pausedOf(error);
      if (!paused) return stopped(error);
      store.setNotice(null);
      setDropChoice({ candidates: [choice], formats: [], roomId, ops, paused });
      return null;
    });
    if (result !== null) dropDone(result, choice);
  };

  const dropOn = async (roomId: RoomId, taken: TakenDrop, picker?: FilePick) => {
    if (dropBusy.current) {
      (picker?.onError ?? store.setNotice)("Wait for the current drop to finish.");
      return;
    }
    dropBusy.current = true;
    await holdWhile(runDrop(roomId, taken, picker)).finally(() => {
      dropBusy.current = false;
    });
  };
  const cardActivity = useMemo(() => byCard(activities.values()), [activities]);
  const looseJobs = useMemo(
    () => [...activities.values()].filter((each) => each.cardId === null && isRunning(each)).length,
    [activities],
  );

  const editedMember = memberEdit === null ? undefined : ready?.members.get(memberEdit);
  // A queued Ask can predate the map's display name. Keep the Worker's review and command intact.
  const asks = useMemo(
    () =>
      inboxAsks.map((ask) => {
        const member = ready?.members.get(ask.caller.id);
        if (!member || ask.caller.name === member.name) return ask;
        if (
          ask.caller.name !== member.id &&
          (member.kind !== "leaf" || ask.caller.name !== member.externalId)
        )
          return ask;
        return { ...ask, caller: { ...ask.caller, name: member.name } };
      }),
    [inboxAsks, ready],
  );
  const askToast = asks.find((ask) => ask.id === toastId);
  const whoAsks = useMemo(() => [...asks, ...myAsks], [asks, myAsks]);

  useBackCloses(openCard !== null || panel !== null || selected.length >= 2, () => {
    closePanel();
    closeCardPanel();
  });

  /** What `+` of the topbar and the palette create. */
  const creates = [
    {
      id: "new-page",
      label: startHeading("page"),
      icon: "globe",
      keywords: "new add site file folder upload publish html",
      run: () => setStarting("page"),
    },
    {
      id: "new-app",
      label: startHeading("app"),
      icon: "box",
      keywords: "new add deploy compose docker",
      run: () => setStarting("app"),
    },
    {
      id: "add-machine",
      label: "Add a machine",
      icon: "machine",
      keywords: "new machine join server computer",
      run: () => setJoining("new"),
    },
    {
      id: "new-member",
      label: "Invite someone",
      icon: "person",
      keywords: "new add member person",
      run: () => setWizard({}),
    },
    { id: "new-room", label: "New Room", icon: "folder", keywords: "add room", run: () => setNewRoom(true) },
    {
      id: "new-screen",
      label: "New Screen",
      icon: "fit",
      keywords: "add screen display kitchen wall tiles views",
      run: () => setNewScreen(true),
    },
    {
      id: "new-card",
      label: "Something else",
      icon: "plus",
      keywords: "new add card secret value vault store proxy file",
      run: () => startCard(null),
    },
  ] as const satisfies readonly {
    id: string;
    label: string;
    icon: IconName;
    keywords: string;
    run: () => void;
  }[];
  const createItems: MenuItem[] = creates.map(({ id, label, icon, run }) => ({
    id,
    label: (
      <span className="create-item">
        <Icon name={icon} />
        {label}
      </span>
    ),
    onSelect: run,
  }));

  const paletteEntries = (graph: Graph, snapshot: RoomsSnapshot): PaletteEntry[] => [
    ...creates.map(({ id, label, icon, keywords, run }): PaletteEntry => ({
      id,
      group: "Action",
      label,
      icon: <Icon name={icon} />,
      keywords,
      run,
    })),
    {
      id: "invite-device",
      group: "Action",
      label: "Invite device",
      icon: <Icon name="phone" />,
      keywords: "pair phone app",
      run: () => setWizard({ initialKind: "device" }),
    },
    ...(undoesArrange || (store.canUndo && !topPending.undo)
      ? [
          {
            id: "undo",
            group: "Action",
            label: "Undo",
            icon: <Icon name="undo" />,
            keywords: "revert last change",
            run: undoLast,
          } satisfies PaletteEntry,
        ]
      : []),
    ...(mayPause
      ? [
          {
            id: "pause",
            group: "Action",
            label: pauseMode === "off" ? "Pause or lock down" : "Resume",
            icon: <Icon name="pause" />,
            keywords: "pause lockdown resume big red button",
            run: openResume,
          } satisfies PaletteEntry,
        ]
      : []),
    {
      id: "fit",
      group: "Action",
      label: "Fit map",
      icon: <Icon name="fit" />,
      run: () => page.run("fit"),
    },
    {
      id: "arrange",
      group: "Action",
      label: "Arrange Rooms",
      icon: <Icon name="fit" />,
      keywords: "tidy layout order columns",
      run: () => page.run("arrange"),
    },
    ...BASE_LENS_IDS.map((id, index): PaletteEntry => ({
      id: `lens:${id}`,
      group: "Action",
      label: `Lens: ${LENS_LABEL[id]}`,
      icon: <Icon name="eye" />,
      hint: String(index + 1),
      keywords: "lens view overlay links access placement",
      run: () => {
        if (page.can("lens")) page.setLens(baseLens(id));
      },
    })),
    {
      id: "theme",
      group: "Action",
      label: "Toggle theme",
      icon: <Icon name={THEME_ICON[otherTheme(theme)]} />,
      keywords: "dark light",
      run: () => changeTheme(otherTheme(theme)),
    },
    ...VIEW_IDS.map((view): PaletteEntry => ({
      id: `view:${view}`,
      group: "View",
      label: `Go to ${VIEWS[view].label}`,
      icon: <Icon name={VIEWS[view].icon} />,
      keywords: VIEWS[view].question,
      run: () => selectView(view),
    })),
    ...screens
      .filter(({ id }) => id !== screen?.id)
      .map((each): PaletteEntry => ({
        id: `screen:${each.id}`,
        group: "View",
        label: `Show the Screen ${screenName(each)}`,
        icon: <Icon name="fit" />,
        keywords: "switch screen display device",
        run: () => showScreen(each.id),
      })),
    ...screenViews.map((view): PaletteEntry => ({
      id: `rooms:${view.id}`,
      group: "View",
      label: `Show the Rooms as ${view.name}`,
      icon: <EntryMark icon={view.icon} />,
      keywords: "switch view map list columns board",
      run: () => chooseView(view.id),
    })),
    ...shownPanels.map((name): PaletteEntry => ({
      id: `panel:${name}`,
      group: "Panel",
      label: `Open ${PANELS[name].label}`,
      icon: <Icon name={PANELS[name].icon} />,
      keywords: PANELS[name].keywords,
      run: () => openPanel(name),
    })),
    ...mapRooms(graph).map((room): PaletteEntry => ({
      id: `room:${room.id}`,
      group: "Room",
      label: roomLabel(graph, room),
      hint: room.id,
      icon: <RoomSwatch room={room} />,
      run: () => focusRoom(room.id),
    })),
    ...[...graph.cards.values()].map((each): PaletteEntry => {
      const face = cardFace(each);
      return {
        id: `card:${each.id}`,
        group: "Card",
        label: face.title,
        icon: <CardMark card={each} fallback={face.icon} localOnly />,
        hint: lookName(lookOf(each)),
        detail: [each.id, graph.rooms.get(each.roomId)?.name, placeLabel(graph, each.placeId)]
          .filter(Boolean)
          .join(" · "),
        keywords: [lookOf(each), ...hostsOf(each)].join(" "),
        run: () => {
          focusRoom(each.roomId);
          openCardPanel(each.id);
        },
      };
    }),
    ...actionEntries(graph, snapshot, now, setActionSelection),
    ...[...graph.members.values()].map((member): PaletteEntry => ({
      id: `member:${member.id}`,
      group: "Member",
      label: member.name,
      icon: <Icon name={memberIcon(member)} />,
      ...(member.name === member.id ? {} : { detail: member.id }),
      hint: member.kind === "leaf" ? member.verifier : member.kind === "identity" ? "account" : "set",
      run: () => showMember(member.id),
    })),
  ];

  const connectAgain = (placeId: CardId) =>
    ready !== null && snapshot !== null && mayConnectAgain(ready, snapshot, placeId, now)
      ? () => setJoining(placeId)
      : undefined;
  /** Closes the list of the return before it leads somewhere. Health and the banner open it again. */
  const leaving = (go: () => void) => () => {
    setReturnOpen(false);
    go();
  };
  const entityNav: EntityNav = {
    onOpenCard(cardId) {
      const target = ready?.cards.get(cardId);
      if (target) focusRoom(target.roomId);
      openCardPanel(cardId);
    },
    onFocusRoom(roomId) {
      focusRoom(roomId);
    },
    onHighlightMember(memberId) {
      showMember(memberId);
    },
    onInspectMember: inspectMember,
  };
  /** The caller and target of an Ask in the Inbox. Each one leaves the Inbox for the map. */
  const askNav: AskNav = {
    onOpenMember: inspectMember,
    onOpenCard: (cardId) => entityNav.onOpenCard?.(cardId),
    onOpenRoom(roomId) {
      toMap();
      focusRoom(roomId);
    },
  };

  // What somebody opens here from outside, such as an agent. The page of a request to an account is in the Inbox too.
  const findRequest = (id: AskId) => {
    const account =
      identity !== undefined &&
      identity !== null &&
      [...identity.requests, ...identity.mine].some((each) => each.id === id);
    return account || asks.some((each) => each.id === id) || myAsks.some((each) => each.id === id)
      ? () => openAsk(id, account)
      : null;
  };
  /** The search that a call put there. Another call may take its place, but never what somebody typed. */
  const [calledSearch, setCalledSearch] = useState("");
  const hostNow =
    ready === null || screen === undefined
      ? null
      : screenHost(
          ready,
          {
            screen: screen.id,
            device: screenAddress.display
              ? "display"
              : isPhoneDevice()
                ? "phone"
                : isTouchDevice()
                  ? "tablet"
                  : "computer",
            search: search === calledSearch ? "" : search,
          },
          {
            openCard: openCardPanel,
            openMember: inspectMember,
            openRequest: findRequest,
            openHistory: (init) => openHistory(init ?? {}),
            select: (ids) => {
              toMap();
              selectCards(ids);
            },
            search: (text) => {
              setCalledSearch(text);
              toMap();
              setSearch(text);
            },
            here: () => {
              if (route.view !== "map")
                return {
                  name: VIEWS[route.view].label,
                  show: () => {
                    closePanel();
                    closeCardPanel();
                    go(route);
                  },
                };
              if (openCard !== null)
                return {
                  name: cardTitleOf(ready, openCard),
                  card: openCard,
                  show: () => openCardPanel(openCard),
                };
              return panel === null ? null : { name: PANELS[panel].label, show: () => openPanel(panel) };
            },
          },
        );
  useEffect(() => (hostNow === null ? undefined : hostScreen(hostNow)));

  const issues = useMemo(() => [...health.now, ...health.later], [health.now, health.later]);
  /** What a problem needs to be repaired, for Health and for the note behind "!". */
  const pageOf = (graph: Graph, snapshot: RoomsSnapshot): IssuePage => ({
    health,
    panels: source.panels,
    source,
    graph,
    snapshot,
    now,
    gateOptions: gateOptionsOf(snapshot),
    onOpenActivity: (cardId) => go({ view: "activity", cardId }),
    onOpenSettings: () => openPanel("settings"),
    onOpenCopies: openCopies,
    onOpenReturn: () => setReturnOpen(true),
    onResume: openResume,
    onOpenRoom: (roomId) => {
      toMap();
      focusRoom(roomId);
    },
    nav: entityNav,
  });
  const shell = (
    <RoomColors value={ready === null ? NO_COLORS : roomColors(ready)}>
      <div className={cx("shell", !screenAddress.bars && "no-bars")}>
        <header className="topbar">
          <Tooltip content={`Kitshn map · ${status.text}`}>
            <button
              type="button"
              className="brand"
              aria-label="Kitshn map"
              onClick={() => {
                closePanel();
                setOpenCard(null);
                setSelection(NO_CARDS);
                toMap();
              }}
            >
              <Logo />
              <Dot state={status.dot} label={status.text} />
            </button>
          </Tooltip>
          <ViewNav
            rooms={{
              views: screenViews,
              screens,
              screen,
              onScreen: showScreen,
              onNewScreen: () => setNewScreen(true),
              current: roomsView,
              choose: chooseView,
              onAbout: ready?.members.has(roomsView.member) ? () => inspectMember(roomsView.member) : null,
              more: moreViews,
              onAdd: (id) => {
                showCardView(id as CardId, true);
                chooseView(id);
              },
              onOffered: () => {
                if (!knowsViews) writeUiPrefs({ knowsViews: true });
              },
            }}
            home={homeTab}
            current={route.view}
            onSelect={selectView}
            inbox={asks.length + (identity?.count ?? 0) + (sharing?.count ?? 0)}
            health={health.now.length}
            disabled={ready === null}
          />
          <span className="grow" />
          <TopSearch value={search} onChange={setSearch} onFind={() => setPaletteOpen(true)} onOpen={toMap} />
          <Button
            ref={createButton}
            className="top-new"
            size="sm"
            variant="primary"
            aria-label="New"
            aria-haspopup="menu"
            aria-expanded={createMenu !== null}
            disabled={ready === null}
            onClick={() => {
              const rect = createButton.current?.getBoundingClientRect();
              setCreateMenu(createMenu || !rect ? null : { x: rect.left, y: rect.bottom + 4 });
            }}
          >
            <Icon name="plus" /> <span className="top-label">New</span>
          </Button>
          <span className="lens-slot" ref={setLensHost} />
          <Tooltip content="View members and their access.">
            <Button
              size="sm"
              aria-label="Who"
              pressed={panel === "who"}
              disabled={ready === null}
              onClick={() => (panel === "who" ? closePanel() : inspectMember(page.who))}
            >
              <Icon name="people" /> <span className="top-label">Who</span>
            </Button>
          </Tooltip>
          {showUndo && (
            <Tooltip
              content={
                topPending.undo === null
                  ? "Undo your last change on the map."
                  : topPending.undo.passkey
                    ? "Confirm with your passkey to finish the Undo."
                    : "Undoing your last change."
              }
            >
              <Button
                size="sm"
                icon
                className="top-undo"
                aria-label={undoLabel}
                disabled={!undoesArrange && (!store.canUndo || topPending.undo !== null)}
                aria-busy={topPending.undo !== null}
                onClick={(event) => {
                  // Keyboard activation disables this button and can remove it entirely.
                  if (event.detail === 0) panelButton.current?.focus();
                  undoLast();
                }}
              >
                <Icon name={undoIcon} />
              </Button>
            </Tooltip>
          )}
          <Tooltip content="Panels, settings and pause controls">
            <Button
              ref={panelButton}
              size="sm"
              className="top-menu"
              aria-label="Menu"
              aria-haspopup="menu"
              aria-expanded={panelMenu !== null}
              onClick={() => {
                const rect = panelButton.current?.getBoundingClientRect();
                setPanelMenu(panelMenu || !rect ? null : { x: rect.right, y: rect.bottom + 4 });
              }}
            >
              {snapshot && (
                <>
                  <Portrait id={snapshot.viewer} size={24} />
                  <span className="top-name">
                    {ready?.members.get(snapshot.viewer as MemberId)?.name ?? snapshot.viewer}
                  </span>
                </>
              )}
              <Icon name="menu" />
            </Button>
          </Tooltip>
        </header>
        {isPhoneDevice() && !knowsViews && ready !== null && route.view === "map" && (
          <ViewHint
            views={screenViews}
            current={roomsView}
            onOpen={() => homeTab.current?.click()}
            onClose={() => writeUiPrefs({ knowsViews: true })}
          />
        )}
        <ReloadPrompt reload={reloadPage} />
        <OpenPrompt show={showInPlace} />
        <PageQuestions />
        <ScreenCalls />
        {screenAddress.display && (
          <Button
            size="sm"
            className="bars-back"
            onClick={() => setScreenAddress({ bars: screenAddress.bars ? "hide" : "show" })}
          >
            {screenAddress.bars ? "Hide the bars" : "Show the bars"}
          </Button>
        )}
        {snapshot?.pageStop && (
          <PageStop
            key={snapshot.pageStop.id}
            stop={snapshot.pageStop}
            setPause={setPause}
            paused={pauseMode !== "off"}
          />
        )}
        <PageClosures pages={snapshot?.pageClosures ?? []} />
        {snapshot?.changedOver !== undefined && <ChangedOver at={snapshot.changedOver} />}
        {pauseMode !== "off" && (
          <PauseBanner mode={pauseMode} returned={cameBack} mayResume={mayPause} onOpen={openResume} />
        )}

        {store.load.status === "nothing" ? (
          <main className="map dots map-message">
            <div className="map-empty" role="status">
              <strong>Nothing is shared with you now.</strong>
              <span>
                Ask the person who invited you. When they share something again, it shows here at once.
              </span>
            </div>
          </main>
        ) : store.load.status === "failed" && snapshot === null ? (
          <main className="map dots map-message">
            {store.load.auth ? (
              <>
                <p>{store.load.message}</p>
                <div className="map-actions">
                  <Button variant="primary" onClick={reloadPage}>
                    Sign in again
                  </Button>
                </div>
              </>
            ) : (
              <>
                <p>Could not load the map: {store.load.message}</p>
                <div className="map-actions">
                  <Button onClick={() => void store.reload()}>Retry</Button>
                </div>
              </>
            )}
          </main>
        ) : graph instanceof GraphError ? (
          <main className="map dots map-message">
            <p>The map data is broken: {graph.message}</p>
          </main>
        ) : snapshot === null || ready === null ? (
          <main className="map dots map-message">
            <p className="label">Loading the map…</p>
          </main>
        ) : (
          <main className="stage">
            <div className="top-progress" role="status" aria-label="Background activity">
              {looseJobs > 0 && (
                <Tag tone="info">{looseJobs === 1 ? "1 job running" : `${looseJobs} jobs running`}</Tag>
              )}
              {topPending.undo && (
                <Tag tone="info">
                  {topPending.undo.passkey ? "Confirm Undo with your passkey" : undoLabel}
                </Tag>
              )}
              {topPending.pause && (
                <Tag tone="warning">
                  {topPending.pause.passkey
                    ? "Confirm with your passkey"
                    : PAUSE_PROGRESS[topPending.pause.mode]}
                </Tag>
              )}
            </div>
            {/* A view covers the map but keeps it mounted, so its place and zoom survive; inert takes it out of focus. */}
            <div className="map-host" inert={route.view !== "map" && !inboxOpen}>
              {!snapshot.admin &&
                snapshot.graph.cards.length === 0 &&
                snapshot.graph.rooms.every(({ id }) => id === PRIVATE_ROOM_ID || id === KITSHN_ROOM_ID) && (
                  <div className="map-empty" role="status">
                    <strong>Nothing is shared with you yet.</strong>
                    <span>
                      Ask the person who invited you to share a Room or a Card. It shows here at once.
                    </span>
                  </div>
                )}
              <RoomsView
                // Nothing that somebody has open on one Screen shows over another one.
                key={screen?.id}
                view={roomsView}
                onOpen={chooseView}
                onLeave={() => chooseView(automatic.id === roomsView.id ? usualView : null)}
                linkedId={linkedId}
                shown={shownRoom}
                onFocusRoom={focusRoom}
                layout={layout}
                onLayout={setLayout}
                onArranged={setLastArrange}
                page={page}
                lensHost={lensHost}
                dragMember={dragMember}
                graph={ready}
                snapshot={snapshot}
                search={deferredSearch}
                spotlight={spotlight}
                now={now}
                store={store}
                actions={store.actions}
                activity={cardActivity}
                selection={selection}
                onSelect={selectCards}
                openCard={openCard}
                onOpenCard={openCardPanel}
                onChangeIcon={setIconTarget}
                onRunAction={(card, action, view) =>
                  setActionSelection(selectAction(card, snapshot.viewer as MemberId, action, undefined, view))
                }
                removedApps={removedApps}
                onAppRemoved={appRemoved}
                apps={source.apps}
                onDrop={(roomId, taken) => void dropOn(roomId, taken)}
                asksToAnswer={asks}
                myAsks={myAsks}
                requested={
                  identity
                    ? { mine: identity.mine, toAnswer: identity.requests, open: (id) => openAsk(id, true) }
                    : undefined
                }
                askSource={source.asks}
                onAsksChanged={() => void loadInbox(null)}
                onNewRoom={() => setNewRoom(true)}
                checks={env.checks}
                issues={issues}
                onNewCard={startCard}
                onSearch={setSearch}
                onOpenHistory={openHistory}
                onInspectMember={inspectMember}
                onNewMember={newMemberFor}
              />
            </div>
            {route.view === "activity" && (
              <ActivityView
                recovery={
                  source.release ? (
                    <SiteRecovery
                      key={snapshot.viewer}
                      kernel={store.run}
                      plugin={source.release}
                      viewer={snapshot.viewer}
                      cardId={route.cardId}
                      liveTick={liveTick}
                      named
                    />
                  ) : null
                }
                key={viewKey}
                source={source.panels}
                jobs={source.jobs}
                graph={ready}
                viewer={snapshot.viewer}
                now={now}
                admin={snapshot.admin}
                gateOptions={gateOptionsOf(snapshot)}
                cardId={route.cardId}
                onCard={(cardId) => go({ view: "activity", cardId })}
                liveTick={liveTick}
                undo={(changeId) => store.run("change.undo", { changeId: changeId as ChangeId })}
                cardHealth={snapshot.cardHealth}
                siteReleases={snapshot.siteReleases}
                nav={entityNav}
              />
            )}
            {route.view === "health" && (
              <HealthView key={viewKey} {...pageOf(ready, snapshot)} onConnectAgain={connectAgain} />
            )}
            {panel === "who" && (
              <WhoPanel
                graph={ready}
                snapshot={snapshot}
                now={now}
                store={store}
                actions={store.actions}
                devices={source.devices}
                asks={whoAsks}
                initialMemberId={whoInit.memberId}
                initialNonce={whoInit.nonce}
                focused={page.who}
                onFocusMember={(memberId) => {
                  if (page.can("lens")) page.highlight(memberId);
                }}
                onDragMember={(memberId, event) => dragMember.current?.(memberId, event)}
                onOpenNewMember={setWizard}
                onEditMember={setMemberEdit}
                onOpenInbox={openInbox}
                onJumpRoom={(roomId) => focusRoom(roomId)}
                nav={entityNav}
                onClose={closePanel}
              />
            )}
            {panel === "history" && (
              <HistoryPanel
                // A new deep link starts the panel fresh with its filter.
                key={viewKey + JSON.stringify(historyInit)}
                source={source.panels}
                jobs={source.jobs}
                graph={ready}
                viewer={snapshot.viewer}
                now={now}
                gateOptions={gateOptionsOf(snapshot)}
                liveTick={liveTick}
                activities={activities}
                initialFilter={historyInit ?? undefined}
                admin={snapshot.admin}
                onOpenCard={(cardId) => entityNav.onOpenCard?.(cardId)}
                undo={(changeId) => store.run("change.undo", { changeId: changeId as ChangeId })}
                onShowCard={(cardId) => {
                  const target = ready.cards.get(cardId);
                  if (target) focusRoom(target.roomId);
                  setSpotlight(cardId);
                }}
                nav={entityNav}
                onClose={closePanel}
              />
            )}
            {panel === "backups" && (
              <BackupsPanel source={source.panels} graph={ready} nav={entityNav} onClose={closePanel} />
            )}
            {panel !== null && PANELS[panel].owner && !snapshot.admin && (
              <OverlayPanel heading={PANELS[panel].label} onClose={closePanel}>
                <p className="muted">{NOT_ALL_SHOWN}</p>
              </OverlayPanel>
            )}
            {panel === "machines" && snapshot.admin && (
              <MachinesPanel
                source={source.panels}
                onAdd={() => setJoining("new")}
                onConnectAgain={connectAgain}
                graph={ready}
                nav={entityNav}
                onRemove={(cardId) => store.run("card.delete", { cardId })}
                statsRead={(placeId) => statsRead(ready, snapshot.viewer, placeId, "place.stats", now)}
                onClose={closePanel}
              />
            )}
            {panel === "library" && (
              <LibraryPanel
                source={source.panels}
                graph={ready}
                nav={entityNav}
                onOpenCard={openCardPanel}
                deleteCard={(cardId) => store.run("card.delete", { cardId })}
                onClose={closePanel}
              />
            )}
            {panel === "ports" && (
              <PortsReposPanel
                source={source.panels}
                graph={ready}
                nav={entityNav}
                setPublic={async (card, open) => {
                  if (accessPending(store.actions, cardTarget(card.id)) !== null) return null;
                  return (
                    (await store.runBatch(publicCalls(ready, cardTarget(card.id), open))).find(
                      (result) => !result.ok,
                    ) ?? null
                  );
                }}
                gateOf={(card, open) =>
                  publicGate(ready, snapshot.viewer, [card], open, now, {
                    complete: snapshot.admin,
                    pauseMode: snapshot.pauseMode,
                  })
                }
                onClose={closePanel}
              />
            )}
            {panel === "plugins" && snapshot.admin && (
              <PluginsPanel source={source.panels} onClose={closePanel} />
            )}
            {panel === "settings" && (
              <SettingsPanel
                rooms={{
                  views: screenViews,
                  chosen: screen && prefs.roomsViews[screen.id],
                  automatic,
                  choose: chooseView,
                }}
                key={snapshot.viewer}
                demo={demo}
                source={source.panels}
                admin={snapshot.admin}
                owner={ownsKitshn(ready, snapshot.viewer, now)}
                section={settingsAt}
                canSwitchIdentity={snapshot.canSwitchIdentity === true}
                now={now}
                theme={theme}
                onTheme={changeTheme}
                pauseMode={pauseMode}
                onPause={mayPause ? openResume : undefined}
                cardName={(cardId) => {
                  const named = ready.cards.get(cardId);
                  return named === undefined ? "A deleted app" : cardFace(named).title;
                }}
                onBackups={() => openPanel("backups")}
                onInspectPlugins={() => openPanel("plugins")}
                openMember={(memberId) =>
                  ready.members.has(memberId) ? () => inspectMember(memberId) : null
                }
                onClose={closePanel}
              />
            )}
            {inboxOpen && (
              <InboxPanel
                key={opened?.nonce}
                opened={opened}
                identity={identity}
                asks={asks}
                source={source.asks}
                graph={ready}
                complete={snapshot.admin}
                graphInput={snapshot.graph}
                onClose={toMap}
                nav={askNav}
              />
            )}
            {iconCard && gates && (
              <CardIconPicker
                key={`icon:${iconCard.id}`}
                card={iconCard}
                {...gates}
                siteMeta={source.siteMeta}
                onClose={() => setIconTarget(null)}
                onSave={(choice) => saveIcon(iconCard.id, snapshot.viewer, choice)}
              />
            )}
            {card && (
              <CardPanel
                roomViews={[MAP_VIEW, LIST_VIEW, ...cardRoomViews(ready, snapshot)]}
                onOpenView={chooseView}
                liveTick={liveTick}
                onChangeIcon={() => setIconTarget(card.id)}
                // One panel per card: its matrix, editors and log stream start fresh for another card.
                key={card.id}
                card={card}
                graph={ready}
                snapshot={snapshot}
                now={now}
                store={store}
                source={source}
                activity={cardActivity.get(card.id)}
                toAdd={toAdd?.cardId === card.id ? toAdd : null}
                linkedJob={linkedJob?.cardId === card.id ? linkedJob.jobId : null}
                layout={layout}
                onLayout={setLayout}
                nav={entityNav}
                onHistory={() => openHistory({ cardId: card.id })}
                onAppRemoved={appRemoved}
                onConnectAgain={isMachineCard(card) ? connectAgain(card.id) : undefined}
                onNewMember={newMemberFor}
                onIntegrate={(target) => {
                  closeCardPanel();
                  if (target === "plugins" || target === "machines") openPanel(target);
                  else setJoining("new");
                }}
                onClose={closeCardPanel}
              />
            )}
            {selected.length >= 2 && (
              <GroupPanel
                siteMeta={source.siteMeta}
                graph={ready}
                snapshot={snapshot}
                now={now}
                store={store}
                cards={selected}
                onDeselect={(cardId) =>
                  selectCards(new Set(selected.map((each) => each.id).filter((id) => id !== cardId)))
                }
                onClose={() => selectCards(NO_CARDS)}
              />
            )}
          </main>
        )}

        {ready && snapshot && newRoom && <NewRoomDialog store={store} onClose={() => setNewRoom(false)} />}
        {ready && snapshot && newScreen && (
          <NewScreenDialog
            store={store}
            source={source}
            graph={ready}
            snapshot={snapshot}
            layout={layout}
            onShow={showScreen}
            onSettings={openCardPanel}
            onClose={() => setNewScreen(false)}
          />
        )}
        {ready && dropChoice && (
          <Suspense fallback={null}>
            <DropDialog
              demo={demo}
              graph={ready}
              storageBound={snapshot?.siteStorageBound === true}
              candidates={dropChoice.candidates}
              formats={dropChoice.formats}
              {...(dropChoice.candidatesIn && { candidatesIn: dropChoice.candidatesIn })}
              {...(dropChoice.heading && { heading: dropChoice.heading })}
              {...(dropChoice.paused && { paused: dropChoice.paused })}
              roomId={dropChoice.roomId}
              rooms={mapRooms(ready)}
              publicRooms={publicRoomIds(ready, now)}
              audienceComplete={snapshot?.admin === true}
              ops={dropChoice.ops}
              onDone={dropDone}
              onClose={() => setDropChoice(null)}
            />
          </Suspense>
        )}
        {ready && snapshot && starting !== null && starting !== "card" && (
          <StartDialog
            start={starting}
            graph={ready}
            snapshot={snapshot}
            now={now}
            onPick={(files, roomId, onError) =>
              dropOn(
                roomId,
                { looseFiles: files, entries: [], plain: "", uriList: "" },
                { heading: startHeading(starting), onError },
              )
            }
            onClose={() => setStarting(null)}
          />
        )}
        {ready && snapshot && starting === "card" && (
          <NewCardDialog
            inRoom={newCardIn}
            graph={ready}
            snapshot={snapshot}
            now={now}
            run={store.run}
            onCreated={(cardId, roomId) => {
              focusRoom(roomId);
              openCardPanel(cardId);
            }}
            onPick={(file, roomId, title, onError) =>
              dropOn(
                roomId,
                { looseFiles: [file], entries: [], plain: "", uriList: "" },
                { heading: "New Card", title, onError },
              )
            }
            onClose={() => setStarting(null)}
          />
        )}
        {ready && snapshot && joining && (
          <JoinDialog
            again={joining === "new" ? undefined : ready.cards.get(joining)}
            graph={ready}
            snapshot={snapshot}
            now={now}
            run={store.run}
            origin={window.location.origin}
            onOpenMachine={(placeId) => {
              setJoining(null);
              const room = ready.cards.get(placeId)?.roomId;
              if (room !== undefined) focusRoom(room);
              openCardPanel(placeId);
            }}
            onClose={() => setJoining(null)}
          />
        )}
        {ready && snapshot && editedMember && (
          <MemberEditor
            key={editedMember.id}
            graph={ready}
            snapshot={snapshot}
            member={editedMember}
            runCall={store.runCall}
            devices={source.devices}
            onNotice={store.setNotice}
            onClose={() => setMemberEdit(null)}
          />
        )}
        {ready && snapshot && wizard && (
          <NewMemberWizard
            graph={ready}
            snapshot={snapshot}
            now={now}
            store={store}
            devices={source.devices}
            initialKind={wizard.initialKind}
            initialShare={wizard.initialShare}
            initialMemberIds={wizard.initialMemberIds}
            addToSetId={wizard.addToSetId}
            onOpenMachines={
              snapshot.admin
                ? () => {
                    setWizard(null);
                    openPanel("machines");
                  }
                : undefined
            }
            onCreated={wizard.onCreated}
            onClose={() => setWizard(null)}
          />
        )}
        {ready && snapshot && owns && returnOpen === true && (
          <ReturnDialog
            source={source.panels.returned}
            returned={returned}
            viewer={snapshot.viewer}
            now={now}
            tick={systemTick}
            setPause={setPause}
            takeOut={(member, whole) => takeOut(ready, snapshot, member, now, whole)}
            onTakeOut={takeOutNow}
            liveOf={(cardId) => snapshot.liveMachines?.[cardId]}
            onConnectAgain={(cardId) => {
              const again = connectAgain(cardId);
              return again && leaving(again);
            }}
            onOpenCard={(cardId) => leaving(() => entityNav.onOpenCard?.(cardId))()}
            onOpenSettings={leaving(() => openPanel("settings"))}
            onOpenCopies={leaving(openCopies)}
            onClose={() => setReturnOpen(false)}
          />
        )}
        {snapshot && pauseOpen && (
          <PauseDialog mode={pauseMode} setPause={setPause} onClose={() => setPauseOpen(false)} />
        )}
        {createMenu && (
          <MenuPopover
            label="New"
            className="create-menu"
            anchor={createMenu}
            opener={createButton}
            onClose={(refocus) => {
              setCreateMenu(null);
              if (refocus) createButton.current?.focus();
            }}
            items={createItems}
          />
        )}
        {panelMenu && (
          <MenuPopover
            label="Panels"
            align="end"
            anchor={panelMenu}
            opener={panelButton}
            onClose={(refocus) => {
              setPanelMenu(null);
              if (refocus) panelButton.current?.focus();
            }}
            className="app-menu"
            header={
              <div className="menu-status">
                <strong>kitshn</strong>
                {pauseMode !== "off" && (
                  <Tag tone={pauseMode === "lockdown" ? "coral" : "warning"}>
                    {pauseMode === "lockdown" ? "Lockdown" : "Paused"}
                  </Tag>
                )}
                <span>
                  <Dot state={status.dot} aria-hidden="true" />
                  {status.text}
                </span>
              </div>
            }
            items={[
              {
                id: "palette",
                label: (
                  <>
                    <Icon name="command" />
                    Command palette<kbd aria-hidden="true">⌘K</kbd>
                  </>
                ),
                onSelect: () => setPaletteOpen(true),
              },
              ...screenViews
                .filter(({ id }) => id !== roomsView.id)
                .map((view) => ({
                  id: `rooms-${view.id}`,
                  label: (
                    <>
                      <EntryMark icon={view.icon} />
                      Show as {view.name}
                    </>
                  ),
                  onSelect: () => chooseView(view.id),
                })),
              ...(showUndo
                ? [
                    {
                      id: "undo",
                      label: (
                        <>
                          <Icon name={undoIcon} />
                          {undoLabel}
                        </>
                      ),
                      disabled: topPending.undo !== null,
                      onSelect: store.undo,
                    },
                  ]
                : []),
            ]}
            groups={Array.from(
              Map.groupBy(shownPanels, (name) => PANELS[name].section),
              ([label, names]) => ({
                label,
                items: names.map((name) => ({
                  id: name,
                  label: (
                    <>
                      <Icon name={PANELS[name].icon} />
                      {PANELS[name].label}
                    </>
                  ),
                  disabled: ready === null,
                  onSelect: () => openPanel(name),
                })),
              }),
            )}
            {...(mayPause && {
              footer: {
                id: "pause",
                danger: pauseMode === "off",
                disabled: snapshot === null || topPending.pause !== null,
                label: (
                  <>
                    <Icon name={pauseMode === "off" ? "pause" : "play"} />
                    {topPending.pause
                      ? PAUSE_PROGRESS[topPending.pause.mode]
                      : pauseMode === "off"
                        ? "Pause or lock down…"
                        : "Resume…"}
                  </>
                ),
                onSelect: openResume,
              },
            })}
          />
        )}
        {paletteOpen && (
          <Palette
            entries={
              ready && snapshot && store.load.status === "ready" ? paletteEntries(ready, snapshot) : null
            }
            onImport={(text) => {
              if (!ready || !snapshot || store.load.status !== "ready") return "Map data is unavailable.";
              const result = importDoDraft(text, window.location.origin, snapshot.graph);
              if (!result.ok) return result.error;
              const { draft } = result;
              const card = ready.cards.get(draft.cardId as CardId);
              if (!card) return "This Action is unavailable.";
              setActionSelection(selectAction(card, snapshot.viewer, draft.action, draft));
              return null;
            }}
            onClose={() => setPaletteOpen(false)}
          />
        )}
        {actionSelection && (
          <PaletteAction
            key={JSON.stringify([
              actionSelection.viewer,
              actionSelection.cardId,
              actionSelection.name,
              actionSelection.version,
            ])}
            selection={actionSelection}
            graph={store.load.status === "ready" ? ready : null}
            viewer={snapshot?.viewer}
            now={now}
            gateOptions={{ complete: snapshot?.admin === true, pauseMode }}
            run={(cardId, action, params, opts) =>
              source.runAction(cardId, action, params, { ...opts, view: actionSelection.view })
            }
            onClose={() => setActionSelection(null)}
            onActivity={() => {
              setActionSelection(null);
              closePanel();
              closeCardPanel();
              go({ view: "activity", cardId: actionSelection.cardId });
            }}
          />
        )}

        {identity && !inboxOpen && <RequestArrived identity={identity} />}
        {/* The other one can be in the middle of a passkey, so this one waits. */}
        {askToast && !inboxOpen && !identity?.fresh.length && (
          <AskToast
            ask={askToast}
            onOpen={() => openAsk(askToast.id, false)}
            onDismiss={() => setToastId(null)}
          />
        )}
        {loginPrompt && <LoginDialog prompt={loginPrompt} />}
        {linkedId && !linked && ready && store.load.status === "ready" && (
          <ToastRegion>
            <Toast onDismiss={toMap}>This card is unavailable.</Toast>
          </ToastRegion>
        )}
        {undoesArrange && (
          <ToastRegion>
            <Toast
              action={{ label: "Undo", onClick: () => undoArrange(arranged) }}
              onDismiss={() => setLastArrange(null)}
            >
              Arranged {Object.keys(arranged.rooms).length} Rooms.
            </Toast>
          </ToastRegion>
        )}
        {notice !== null && (
          <ToastRegion>
            <Toast
              action={
                typeof notice === "string" && notice.includes(PASSKEY_START_PATH)
                  ? {
                      label: "Confirm passkey",
                      onClick: () => {
                        void promptPasskeyLogin().then(
                          () => store.setNotice("Passkey confirmed — retry your change."),
                          (error: unknown) =>
                            store.setNotice(error instanceof Error ? error.message : String(error)),
                        );
                      },
                    }
                  : typeof notice === "string" && notice.startsWith(RELOAD_FAILED)
                    ? {
                        label: "Retry",
                        onClick: () => {
                          store.setNotice(null);
                          void store.reload();
                        },
                      }
                    : typeof notice !== "string" && "view" in notice
                      ? {
                          label: notice.change,
                          onClick: () => {
                            store.setNotice(null);
                            inspectMember(notice.view);
                          },
                        }
                      : typeof notice !== "string" && "undo" in notice && notice.undo.length > 0
                        ? { label: "Undo", onClick: () => void store.undoChanges(notice.undo) }
                        : undefined
              }
              key={typeof notice !== "string" && "undo" in notice ? notice.message : "notice"}
              onDismiss={closeNotice}
              // What is done goes by itself. A problem or a refusal stays until somebody closes it.
              fades={typeof notice !== "string" && "undo" in notice}
              held={loginPrompt !== null || topPending.undo !== null}
            >
              {typeof notice !== "string" && "needs" in notice ? (
                <NextStepNote key={JSON.stringify(notice.needs)} needs={notice.needs} />
              ) : typeof notice === "string" || "undo" in notice || "view" in notice ? (
                <EntityText
                  text={typeof notice === "string" ? notice : notice.message}
                  graph={ready}
                  nav={entityNav}
                />
              ) : (
                <UploadMessage notice={notice} />
              )}
            </Toast>
          </ToastRegion>
        )}
      </div>
    </RoomColors>
  );
  return (
    <Connections
      snapshot={snapshot}
      source={source}
      refresh={store.refresh}
      live={demo || store.live === "open"}
    >
      <Placements value={snapshot?.placements}>
        <SiteReleases value={snapshot?.siteReleases ?? {}}>
          <EmptySites value={snapshot?.emptySites}>
            <MapSharing value={sharing}>
              <Handlers value={source.events}>
                <Problems
                  issues={issues}
                  page={ready && snapshot ? pageOf(ready, snapshot) : null}
                  onOpenHealth={() => go({ view: "health", cardId: null })}
                >
                  {shell}
                </Problems>
              </Handlers>
            </MapSharing>
          </EmptySites>
        </SiteReleases>
      </Placements>
    </Connections>
  );
}

/**
 * The card filter of the topbar: a search icon that opens a field, which stays open for as long as it holds text. The
 * icon stays in place while the field is open, so no control moves under the pointer, and pressing it again closes
 * the field. Escape or `×` clears and closes it too, and leaving it empty folds it back.
 */
function TopSearch({
  value,
  onChange,
  onFind,
  onOpen,
}: {
  readonly onFind: () => void;
  readonly onOpen: () => void;
  readonly value: string;
  readonly onChange: (value: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const fieldId = useId();
  const toggle = useRef<HTMLButtonElement>(null);
  const refocus = useRef(false);
  const shown = open || value !== "";
  useEffect(() => {
    if (shown || !refocus.current) return;
    refocus.current = false;
    toggle.current?.focus();
  }, [shown]);
  const close = () => {
    refocus.current = true;
    onChange("");
    setOpen(false);
  };
  // A press keeps the focus where it is (Safari would drop it to `body`), so an empty field does not fold before the
  // click lands.
  const keepFocus = (event: ReactMouseEvent) => event.preventDefault();
  return (
    <span
      className="top-search-group"
      onBlur={(event) => {
        if (value === "" && !event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
    >
      <Tooltip content={shown ? "Clear the search and close it." : "Find a card or a Room."}>
        <Button
          ref={toggle}
          size="sm"
          className="top-search-trigger"
          aria-label="Search cards"
          aria-expanded={shown}
          aria-controls={shown ? fieldId : undefined}
          pressed={shown}
          onMouseDown={keepFocus}
          onClick={() => {
            if (shown) close();
            else {
              onOpen();
              setOpen(true);
            }
          }}
        >
          <Icon name="search" /> <span className="top-label">Search cards</span>
        </Button>
      </Tooltip>
      {shown && (
        <span className="top-search-box">
          <input
            id={fieldId}
            className="field top-search"
            type="search"
            aria-label="Search cards"
            placeholder="Filter cards…"
            // Opened by its button, so the focus follows the press.
            autoFocus
            value={value}
            onChange={(event) => onChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Escape") return;
              event.preventDefault();
              event.stopPropagation();
              close();
            }}
          />
          <Button
            size="sm"
            aria-keyshortcuts="Meta+K Control+K"
            aria-haspopup="dialog"
            onMouseDown={keepFocus}
            onClick={() => {
              // An empty filter folds when the dialog takes focus. Return to the persistent opener.
              if (value === "") toggle.current?.focus();
              onFind();
            }}
          >
            <Icon name="command" /> Commands
          </Button>
          <Tooltip content="Clear the search and close it.">
            <Button size="sm" icon aria-label="Close search" onMouseDown={keepFocus} onClick={close}>
              <Icon name="x" />
            </Button>
          </Tooltip>
        </span>
      )}
    </span>
  );
}

/** Stack a login prompt above any open modal so the passkey or expired-session redirect remains usable. */
function LoginDialog({ prompt }: { readonly prompt: PendingLogin }) {
  const confirm = useRef<HTMLButtonElement>(null);
  // After the Dialog's own effect, whose `showModal` focuses its first button (Cancel).
  useEffect(() => confirm.current?.focus(), [prompt.kind]);
  const isPasskey = prompt.kind === "passkey";
  return (
    <Dialog
      open
      onClose={prompt.cancel}
      heading={isPasskey ? "Confirm your passkey" : "Sign in again"}
      footer={
        <>
          <Button onClick={prompt.cancel}>Cancel</Button>
          {prompt.status === "ready" ? (
            <Button ref={confirm} variant="primary" onClick={prompt.open}>
              {loginPromptAction(prompt)}
            </Button>
          ) : (
            <a
              className="btn"
              href={`${prompt.startPath}?popup=1`}
              target={isPasskey ? PASSKEY_CHANNEL : AUTH_CHANNEL}
              rel="noopener noreferrer"
            >
              {isPasskey ? "Open passkey page" : "Open sign-in page"}
            </a>
          )}
        </>
      }
    >
      <p>{loginPromptText(prompt)}</p>
    </Dialog>
  );
}

function selectName(input: HTMLInputElement | null) {
  input?.focus();
  input?.select();
}

interface CardPanelProps {
  /** Every view of the Rooms, for the settings of a Screen. */
  readonly roomViews: readonly RoomView[];
  /** Shows this view on the Screen of the page. */
  readonly onOpenView: (id: string) => void;
  readonly liveTick: number;
  readonly onChangeIcon: () => void;
  readonly onIntegrate: (target: "plugins" | "machine" | "machines") => void;
  readonly card: Card;
  readonly graph: Graph;
  readonly snapshot: RoomsSnapshot;
  readonly now: number;
  readonly store: ReturnType<typeof useRooms>;
  readonly source: RoomsSource;
  readonly activity: Activity | undefined;
  /** The keys that a link asks for: Secrets & values opens with their form. */
  readonly toAdd: AddRequest | null;
  readonly linkedJob: JobId | null;
  /** The map layout, for the card's Display settings and tile size. */
  readonly layout: Layout;
  readonly onLayout: (update: (current: Layout) => Layout) => void;
  readonly nav?: EntityNav;
  /** Opens the History on this card. */
  readonly onHistory: () => void;
  readonly onAppRemoved: (cardId: CardId) => void;
  readonly onConnectAgain: (() => void) | undefined;
  /** Opens the New Member wizard from the Wire editor of the card's Access Matrix. */
  readonly onNewMember: (share: NewShare) => void;
  readonly onClose: () => void;
}

/**
 * One card: its address and site preview, its job, its capabilities, its Room line and Access Matrix, its Display
 * settings, its Problems and jobs, the Remove of its app, its secrets and values, its live logs and, by capability, the
 * machine, proxy and upload sections.
 */
function CardPanel({
  roomViews,
  onOpenView,
  liveTick,
  onChangeIcon,
  card,
  graph,
  snapshot,
  now,
  store,
  source,
  activity,
  toAdd,
  linkedJob,
  layout,
  onLayout,
  nav,
  onHistory,
  onAppRemoved,
  onConnectAgain,
  onIntegrate,
  onNewMember,
  onClose,
}: CardPanelProps) {
  const face = cardFace(card);
  const health = healthOf(snapshot.cardHealth, card.id);
  const mismatch = placementWarning(card, snapshot.placements);
  const status = mismatch ? "unknown" : effectiveStatus(face.status, health);
  // One stream per card: a new source restarts the viewer. The panel has a `key` per card.
  const logsOf = () => ({
    source,
    id: card.id,
    driver: workloadDriver(card),
    stream: source.logs(card),
    passkeyStream: source.logs(card, { passkey: true }),
  });
  const [logsEntry, setLogsEntry] = useState(logsOf);
  if (logsEntry.source !== source || logsEntry.id !== card.id || logsEntry.driver !== workloadDriver(card)) {
    setLogsEntry(logsOf());
  }
  const logs = logsEntry.stream;
  const gateOpts = gateOptionsOf(snapshot);
  const logsGated = logs === null ? null : logsGate(graph, snapshot.viewer, card, now, gateOpts);
  const look = insideOf(graph, snapshot.viewer, card, now, gateOpts);
  const shut: ReadonlySet<string> = new Set(look?.ops);
  const host = card.placeId === null ? undefined : graph.cards.get(card.placeId);
  const unseen = host === undefined ? unseenPlace(card.placeId) : null;
  const [tab, setTab] = useState<AppTab>("overview");
  const app = appKindOf(card) !== null;
  const machine = isMachineCard(card);
  const driver = workloadDriver(card);
  // A site of many files has the Active Site tab; an older card of one file has none until its next version.
  const site = driver === "site" && siteFile(card) === null;
  const mayPublish =
    driver === "site" &&
    card.placeId === PLACE_EDGE_ID &&
    snapshot.pauseMode === "off" &&
    cardOpGate(graph, snapshot.viewer, card, "control", "release.deploy", now, {
      ...gateOpts,
      requireVisibleWire: true,
    }).kind !== "deny";
  const empty = snapshot.emptySites?.includes(card.id) === true;
  const release = snapshot.siteReleases[card.id];
  const recipeSite = release
    ? !release.page
    : empty && Object.hasOwn(card.capabilities.workload?.config ?? {}, "appKey");
  const routing = site && checksAddress(release);
  const endpoint = hasCapability(card, "proxy");
  const vault = hasCapability(card, "values_meta");
  const lanPort = daemonGrants(graph, card.id, now, snapshot.pauseMode).lanPort;
  const [siteTab, setSiteTab] = useState<SiteTab>("overview");
  const siteTabs = useId();
  const [section, setSection] = useState<"data" | "automation" | undefined>();
  const [addRequest, setAddRequest] = useState<AddRequest | null>(null);
  useEffect(() => {
    if (toAdd) setAddRequest(toAdd);
  }, [toAdd]);
  const [proxyRequest, setProxyRequest] = useState(0);

  const [editingName, editName] = useState(false);
  useHold(editingName);
  const canRename =
    kernelGate(graph, snapshot.viewer, { op: "card.set_data", input: { cardId: card.id } }, now, gateOpts)
      .kind !== "deny";
  return (
    <OverlayPanel
      // The map can have drawn its tiles anew, so the opener itself may be gone.
      returnTo={() => document.querySelector<HTMLElement>(`.map-host [data-card="${CSS.escape(card.id)}"]`)}
      headingIcon={
        canRename ? (
          <Tooltip content="Change icon">
            <button
              type="button"
              className="card-heading-icon"
              aria-label="Change icon"
              onClick={onChangeIcon}
            >
              <SiteCardMark card={card} siteMeta={source.siteMeta} />
            </button>
          </Tooltip>
        ) : (
          <span className="card-heading-icon" aria-hidden="true">
            <SiteCardMark card={card} siteMeta={source.siteMeta} />
          </span>
        )
      }
      heading={
        !canRename ? (
          face.title
        ) : editingName ? (
          <input
            className="field panel-title-edit"
            aria-label="Rename card"
            maxLength={120}
            defaultValue={card.name}
            ref={selectName}
            onBlur={() => editName(false)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                editName(false);
              }
              if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                event.preventDefault();
                const name = event.currentTarget.value.trim();
                if (!name) return;
                editName(false);
                if (name !== card.name) void store.run("card.set_data", { cardId: card.id, name });
              }
            }}
          />
        ) : (
          <Tooltip content="Double-click to rename">
            <span className="clip" onDoubleClick={() => editName(true)}>
              {face.title}
            </span>
          </Tooltip>
        )
      }
      onClose={onClose}
      wide={app || vault || endpoint || (site && siteTab === "active")}
    >
      {site && <CardTabBar id={siteTabs} tabs={SITE_TABS} tab={siteTab} onTab={setSiteTab} />}
      {site && siteTab === "active" && (
        <div id={`${siteTabs}-panel`} role="tabpanel" aria-labelledby={`${siteTabs}-active`}>
          <ActiveSitePanel
            initialSection={section}
            card={card}
            graph={graph}
            viewer={snapshot.viewer}
            now={now}
            sites={source.sites}
            gateOptions={gateOpts}
            nav={nav}
            onNotice={store.setNotice}
          />
        </div>
      )}
      {app && (
        <AppTabs
          card={card}
          graph={graph}
          viewer={snapshot.viewer}
          now={now}
          stores={source.stores}
          recipes={source.recipes}
          nav={nav}
          tab={tab}
          onTab={setTab}
          apps={source.apps}
          gateOptions={gateOpts}
        />
      )}
      <div className="card-panel" hidden={(app && tab !== "overview") || (site && siteTab !== "overview")}>
        <div className="card-panel-row">
          <Tag>{lookName(lookOf(card))}</Tag>
          {/* A machine shows its live connection in its details below. */}
          {routing && <Tag tone="warning">Checking route</Tag>}
          {mismatch && mismatch !== HIDDEN_PLACE && !(app && mismatch === NOT_HERE) && (
            <Tag tone="warning">{mismatch}</Tag>
          )}
          {/* Nothing runs on a Screen or a note, so there is no status to know. */}
          {!machine && !routing && mismatch !== HIDDEN_PLACE && (app || site || status !== "unknown") && (
            <>
              <Dot state={status} />
              <span className="muted">{DOT_TEXT[status]}</span>
            </>
          )}
          <ProblemMark cardId={card.id} />
          {card.roomId === PRIVATE_ROOM_ID && <Tag tone="stone">PRIVATE</Tag>}
          {lanPort !== undefined && <Tag tone="green">{`LAN · Everyone :${lanPort}`}</Tag>}
          {(host || unseen) && (
            <>
              <span className="muted">Configured place</span>
              {host ? (
                <CardChip card={host} nav={nav} />
              ) : (
                <span className="entity-chip">
                  <span className="entity-chip-icon" aria-hidden="true">
                    <Icon name={card.placeId === PLACE_EDGE_ID ? "cloud" : "machine"} />
                  </span>
                  {unseen}
                </span>
              )}
            </>
          )}
          <span className="grow" />
          <Button size="sm" onClick={onHistory}>
            History
          </Button>
        </div>
        <ScreenSettings
          card={card}
          graph={graph}
          snapshot={snapshot}
          now={now}
          views={roomViews}
          store={store}
        />
        <CardWaits
          card={card}
          graph={graph}
          snapshot={snapshot}
          now={now}
          source={source}
          gateOptions={gateOpts}
          nav={nav}
        />
        {mismatch === NOT_HERE && !app && <p className="muted">{howToReturn(card)}</p>}
        {empty && (
          <p className="muted">
            {NO_FILE}
            {mayPublish && ` ${howToPublish(face.address ?? card.id, card.capabilities.workload?.config)}`}
          </p>
        )}
        {site && source.release && (
          <SiteRecovery
            key={`recovery ${snapshot.viewer}`}
            kernel={store.run}
            plugin={source.release}
            viewer={snapshot.viewer}
            cardId={card.id}
            liveTick={liveTick}
          />
        )}
        {site &&
          card.placeId === PLACE_EDGE_ID &&
          isActive(activeOf(card)) &&
          // With a passkey Wire the section shows its locked view.
          ["allow", "passkey"].includes(
            cardOpGate(graph, snapshot.viewer, card, "control", "site.go_back", now, gateOpts).kind,
          ) && (
            <SiteTime
              cardId={card.id}
              sites={source.sites}
              viewer={snapshot.viewer}
              liveTick={liveTick}
              now={now}
            />
          )}
        {machine && (
          <PlaceDetail
            source={source.panels}
            place={card}
            graph={graph}
            nav={nav}
            admin={snapshot.admin}
            statsRead={statsRead(graph, snapshot.viewer, card.id, "place.stats", now)}
            onConnectAgain={onConnectAgain}
            onRemove={async (cardId) => {
              const result = await store.run("card.delete", { cardId });
              if (result.ok) onClose();
              return result;
            }}
          />
        )}
        {!routing && face.address !== null && <AddressPill address={face.address} status={status} />}
        {!routing && !empty && face.address !== null && (
          <CardSitePreview
            card={card}
            address={face.address}
            siteMeta={source.siteMeta}
            display={displayOf(layout, card)}
            onNotice={store.setNotice}
          />
        )}
        <CardViewSection
          card={card}
          graph={graph}
          snapshot={snapshot}
          now={now}
          store={store}
          onMember={(memberId) => nav?.onInspectMember?.(memberId)}
          onOpen={() => {
            onOpenView(card.id);
            onClose();
          }}
        />
        {activity && (
          <p className="card-panel-row" role="status">
            <Tag tone={activityTone(activity)}>{activityLabel(activity)}</Tag>
            {activity.text !== null && <span className="mono">{activity.text}</span>}
          </p>
        )}
        {look && <LookInside key={`look ${snapshot.viewer}`} card={card} look={look} />}
        {driver === "compose" && card.placeId !== null && !shut.has("compose.stats") && (
          <CardStats
            cardId={card.id}
            title={face.title}
            stats={source.panels.stats}
            health={health ?? null}
            read={statsRead(graph, snapshot.viewer, card.id, "compose.stats", now)}
          />
        )}
        <CardUsage cardId={card.id} admin={snapshot.admin} read={source.panels.usage} />
        <CardAbout
          card={card}
          graph={graph}
          viewer={snapshot.viewer}
          now={now}
          gateOptions={gateOpts}
          store={store}
        />
        <CardCapabilities
          card={card}
          graph={graph}
          viewer={snapshot.viewer}
          now={now}
          store={store}
          setup={{
            source,
            owner: isOwner(graph, snapshot.viewer, now),
            reload: store.reload,
            open(target) {
              switch (target) {
                case "data":
                case "automation":
                  setSection(target);
                  setSiteTab("active");
                  break;
                case "secret":
                case "value":
                  setAddRequest({ secret: target === "secret" });
                  break;
                case "proxy":
                  setProxyRequest((n) => n + 1);
                  break;
                default:
                  onIntegrate(target);
              }
            },
          }}
        />
        <AccessMatrix
          graph={graph}
          snapshot={snapshot}
          target={cardTarget(card.id)}
          now={now}
          runCall={store.runCall}
          runBatch={store.runBatch}
          store={store}
          onMove={(toRoomId, intent) => void moveCards(store, graph, [card], toRoomId, { intent })}
          onNewMember={onNewMember}
          pending={accessPending(store.actions, cardTarget(card.id))}
          dropTier={null}
          highlight={null}
          nav={nav}
        />
        <CardDisplaySettings
          graph={graph}
          card={card}
          layout={layout}
          onLayout={onLayout}
          saves={snapshot.screen?.arranges === true}
        />
        <CardOps
          key={linkedJob ?? ""}
          linked={linkedJob}
          card={card}
          source={source.apps}
          shut={shut}
          jobs={source.jobs}
          runAction={source.runAction}
          actionSchedules={source.actionSchedules}
          mutes={issueMutesFor(source.panels)}
          graph={graph}
          viewer={snapshot.viewer}
          now={now}
          gateOptions={gateOpts}
          refreshKey={activity === undefined ? "" : `${activity.id} ${activity.state}`}
          onRemoved={onAppRemoved}
        />
        <CardEvents
          card={card}
          graph={graph}
          viewer={snapshot.viewer}
          now={now}
          source={source.events}
          refreshKey={activity === undefined ? "" : `${activity.id} ${activity.state}`}
          looks={gateOpts.looks?.some(
            ({ caller, cardId, ops, until }) =>
              caller === snapshot.viewer &&
              cardId === card.id &&
              until > now &&
              ops.includes("subscriptions.list"),
          )}
        />
        <CardValues key={`values ${card.id}`} card={card} open={vault || !!addRequest}>
          <StoreEditor
            addRequest={addRequest}
            card={card}
            stores={source.stores}
            run={store.run}
            graph={graph}
            nav={nav}
            schedules={source.actionSchedules}
            runAction={source.runAction}
          />
        </CardValues>
        {(endpoint || proxyRequest > 0) && (
          <EndpointEditor
            focusRequest={proxyRequest}
            card={card}
            graph={graph}
            viewer={snapshot.viewer}
            now={now}
            endpoints={source.endpoints}
            gateOptions={gateOpts}
          />
        )}
        {logs && !logOps(card).some((op) => shut.has(op)) && (
          <SessionViewer
            source={logs}
            passkeySource={logsEntry.passkeyStream}
            askSource={(intent) => source.logs(card, { intent }) ?? logs}
            gate={logsGated ?? undefined}
            label={`Logs of ${face.title}`}
            startLabel={resourceLogs(card)?.transport === "snapshot" ? "Read recent logs" : "Open live logs"}
          />
        )}
        {mayPublish &&
          (recipeSite ? (
            !empty && <p className="muted">A recipe deploys this site. Change its files in its project.</p>
          ) : (
            <FileViewer
              key={`files ${card.id}`}
              title={face.title}
              live={release?.active ?? null}
              onUpload={(pages, live) => source.upload(card.id, live, pages)}
            />
          ))}
      </div>
    </OverlayPanel>
  );
}

/**
 * The secrets and values of a card: every card holds its own (section 2.4). A vault (`values_meta`) shows them at once;
 * any other card keeps the section closed until it is opened, so a plain card stays short and opening its panel never
 * lists keys (a `secrets.list` that may ask for a passkey).
 */
function CardValues({
  card,
  open,
  children,
}: {
  readonly card: Card;
  readonly open: boolean;
  readonly children: ReactNode;
}) {
  const [shown, setShown] = useState(open);
  if (open || shown) return <div className="card-values">{children}</div>;
  return (
    <section className="card-values" aria-label={`Secrets & values of ${card.name}`}>
      <div className="card-panel-row">
        <Button size="sm" aria-expanded={false} onClick={() => setShown(true)}>
          Secrets & values
        </Button>
        <span className="muted capability-sum">The keys this card holds, sealed or plain.</span>
      </div>
    </section>
  );
}
