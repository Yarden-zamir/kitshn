import { IdentitySettings } from "../rooms/IdentitySettings.tsx";
import { MapSharing, useSharingSurface } from "../rooms/MapSharing.tsx";
import { Infrastructure } from "./Infrastructure.tsx";
import { ConnectedApps } from "./ConnectedApps.tsx";
import { CopiesSection } from "./CopiesSection.tsx";
import { InstallationSection } from "./InstallationSection.tsx";
// Settings: the map and display preferences of this browser, the state of this installation (admin), Web Push devices
// (K-1907), the notification feed with Mute and Snooze, and Pause and Sign out everywhere (K-110).
import {
  QUIET_HOURS,
  type CardId,
  type MemberId,
  type PauseMode,
  type ViewEntry,
  unbase64url,
} from "@kitshn/core/client";
import { Activity, useContext, useState } from "react";
import type { Theme } from "../app/theme.ts";
import {
  DISPLAY_DEFAULTS,
  LIVE_PREVIEW_ZOOM_OPTIONS,
  OVERVIEW_ZOOM_OPTIONS,
  useUiPrefs,
  writeUiPrefs,
  type UiPrefs,
} from "../lib/prefs.ts";
import { Button } from "../primitives/Button.tsx";
import { OverlayPanel } from "../primitives/OverlayPanel.tsx";
import { Segmented } from "../primitives/Segmented.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { Switch } from "../primitives/Toggle.tsx";
import { forgetDrafts } from "../lib/drafts.ts";
import { needsHomeScreen, useInstall } from "../lib/install.ts";
import { Loaded, messageOf, useLoad, when } from "./load.tsx";
import {
  NOTIFICATION_KINDS,
  type MuteUntil,
  type NewPushDevice,
  type NotificationKind,
  type PanelsSource,
  type SignOutResult,
} from "./source.ts";

const THEME_OPTIONS = [
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
  { value: "system", label: "System" },
] as const satisfies readonly { value: Theme; label: string }[];

const HOUR = 60 * 60 * 1000;
const KIND_LABEL: Record<NotificationKind, string> = {
  ask: "Requests",
  job: "Failed jobs",
  machine: "Offline machines",
};

/** A name for the device list, such as `Android`; the user agent has no friendlier one. */
const deviceLabel = (agent: string) =>
  ["Android", "iPhone", "iPad", "Mac", "Windows", "Linux"].find((system) => agent.includes(system)) ??
  "Browser";

/** Subscribes this browser to Web Push with the Worker's VAPID key. Throws when the browser cannot or the user refuses. */
export async function browserPushDevice(vapidPublicKey: string): Promise<NewPushDevice> {
  if (!("serviceWorker" in navigator) || !("PushManager" in window))
    throw new Error("This browser has no Web Push.");
  if ((await Notification.requestPermission()) !== "granted")
    throw new Error("The browser blocks notifications for kitshn. Allow them in its site settings.");
  // `public/sw.js` shows the pushes and opens the `/ask/<askId>` of a new Ask on a tap.
  const registration = await navigator.serviceWorker.register("/sw.js", { scope: "/" });
  await navigator.serviceWorker.ready;
  const subscription = await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: unbase64url(vapidPublicKey),
  });
  const { endpoint, keys } = subscription.toJSON();
  if (endpoint === undefined || keys?.p256dh === undefined || keys.auth === undefined)
    throw new Error("The browser gave a push subscription with no keys.");
  return {
    endpoint,
    keys: { p256dh: keys.p256dh, auth: keys.auth },
    label: deviceLabel(navigator.userAgent),
  };
}

export interface RoomsAs {
  readonly views: readonly Pick<ViewEntry, "id" | "name">[];
  /** null: nobody chose one here, so `automatic` is open. */
  readonly chosen: string | null | undefined;
  readonly automatic: Pick<ViewEntry, "name">;
  readonly choose: (id: string | null) => void;
}

export interface SettingsPanelProps {
  /** The views of the Screen that this device shows, with the one that somebody chose for it. */
  readonly rooms?: RoomsAs;
  readonly demo?: boolean;
  readonly source: PanelsSource;
  /** Only an admin may sign everyone out and read the state of the installation. */
  readonly admin: boolean;
  /** The viewer owns kitshn in person and for good (`ownsKitshn`), so they may have its copies. */
  readonly owner: boolean;
  /** Health led to this section. */
  readonly section?: "copies" | null;
  readonly now: number;
  /** The theme of the app; `⌘K` Toggle theme changes it too. */
  readonly theme: Theme;
  readonly onTheme: (theme: Theme) => void;
  readonly pauseMode: PauseMode;
  /** Opens the Pause dialog. Missing: the viewer may not pause or resume. */
  readonly onPause?: (() => void) | undefined;
  /** The name of a card on the map. */
  readonly cardName: (cardId: CardId) => string;
  readonly onBackups: () => void;
  readonly onInspectPlugins: () => void;
  /** How this browser subscribes. Tests pass a fake. */
  readonly subscribeBrowser?: (vapidPublicKey: string) => Promise<NewPushDevice>;
  /** Opens a Member in Who; null when the viewer does not see it there. */
  readonly openMember?: ((memberId: MemberId) => (() => void) | null) | undefined;
  readonly onClose: () => void;
}

export function MapIdentitySettings() {
  const surface = useSharingSurface();
  const runtime = useContext(MapSharing);
  const [said, setSaid] = useState<string | null>(null);
  if (!surface) return null;
  if (!surface.identity) return surface.message;
  return (
    <>
      {said && <p role="status">{said}</p>}
      {surface.refreshing && (surface.message ?? <p role="status">Checking settings…</p>)}
      <Activity mode={surface.refreshing ? "hidden" : "visible"}>
        <IdentitySettings
          key={surface.key}
          identity={surface.identity}
          onCommitted={() => {
            setSaid("Settings saved. Everybody else signs in again.");
            runtime?.signInAgain();
          }}
          onUnconfirmed={() => {
            setSaid("kitshn did not answer. These are the settings that count now.");
            runtime?.signInAgain();
          }}
        />
      </Activity>
    </>
  );
}

export function SettingsPanel(props: SettingsPanelProps) {
  const { source, admin, now, theme, onTheme, pauseMode, onPause, onClose } = props;
  const [infra, setInfra] = useState(false);
  if (infra)
    return (
      <OverlayPanel heading="Infrastructure" onClose={onClose}>
        <div className="ops-panel">
          <Infrastructure onBack={() => setInfra(false)} />
        </div>
      </OverlayPanel>
    );
  const subscribeBrowser = props.subscribeBrowser ?? browserPushDevice;
  return (
    <OverlayPanel heading="Settings" onClose={onClose}>
      <div className="ops-panel">
        {!props.demo && (
          <div>
            <Button onClick={() => setInfra(true)}>Infrastructure</Button>
          </div>
        )}
        <MapIdentitySettings />
        <DisplaySection theme={theme} onTheme={onTheme} rooms={props.rooms} />
        {(admin || props.owner) && <Installation {...props} onInfrastructure={() => setInfra(true)} />}
        <InstallSection />
        <PushSection source={source} subscribeBrowser={subscribeBrowser} />
        <NotificationSection source={source} now={now} />
        <ConnectedApps source={source.apps} openMember={props.openMember} />
        <section className="ops-group" aria-label="Security and sessions">
          <h3>Security & sessions</h3>
          <div className="settings-row">
            <span>
              kitshn is{" "}
              <strong>
                {pauseMode === "off" ? "running" : pauseMode === "pause" ? "paused" : "locked down"}
              </strong>
              .
            </span>
            {onPause && (
              <Button
                size="sm"
                variant={pauseMode === "off" ? "danger" : "primary"}
                aria-haspopup="dialog"
                onClick={onPause}
              >
                {pauseMode === "off" ? "Pause or lock down…" : "Resume…"}
              </Button>
            )}
          </div>
          {admin && <SignOut source={source} />}
        </section>
      </div>
    </OverlayPanel>
  );
}

/** The two sections that read the state of the installation, from one read. */
function Installation(props: SettingsPanelProps & { readonly onInfrastructure: () => void }) {
  const { source, admin, owner, now, section, onInfrastructure } = props;
  const { state, reload } = useLoad(source.installation);
  return (
    <>
      {owner && (
        <CopiesSection
          source={source.copies}
          read={state}
          onReload={reload}
          now={now}
          focused={section === "copies"}
          onInfrastructure={onInfrastructure}
        />
      )}
      {admin && (
        <InstallationSection
          source={source}
          read={state}
          now={now}
          cardName={props.cardName}
          onBackups={props.onBackups}
          onInspectPlugins={props.onInspectPlugins}
          onReload={reload}
        />
      )}
    </>
  );
}

const OVERVIEW_OPTIONS = OVERVIEW_ZOOM_OPTIONS.map((zoom) => ({
  value: String(zoom),
  label: zoom === 0 ? "Off" : `${Math.round(zoom * 100)}%`,
}));

const LIVE_ZOOM_OPTIONS = LIVE_PREVIEW_ZOOM_OPTIONS.map((zoom) => ({
  value: String(zoom),
  label: zoom === 0 ? "Always" : `${Math.round(zoom * 100)}%`,
}));

const PREF_KEYS = Object.keys(DISPLAY_DEFAULTS) as readonly (keyof typeof DISPLAY_DEFAULTS)[];

function DisplaySection({
  theme,
  onTheme,
  rooms,
}: Pick<SettingsPanelProps, "theme" | "onTheme"> & {
  readonly rooms: RoomsAs | undefined;
}) {
  const prefs = useUiPrefs();
  const change = (patch: Partial<UiPrefs>) => writeUiPrefs(patch);
  const hasCustom = PREF_KEYS.some((key) => prefs[key] !== DISPLAY_DEFAULTS[key]);
  return (
    <section className="ops-group" aria-label="Map and display">
      <h3>Map & display</h3>
      <p className="muted">These stay in this browser only.</p>
      {rooms && (
        <>
          <div className="settings-row">
            <span>Show the Rooms as</span>
            <Segmented
              label="Show the Rooms as"
              options={[
                { value: "", label: "Automatic" },
                ...rooms.views.map((view) => ({ value: view.id, label: view.name })),
              ]}
              value={rooms.views.find(({ id }) => id === rooms.chosen)?.id ?? ""}
              onChange={(id) => rooms.choose(id === "" ? null : id)}
            />
          </div>
          <p className="muted">Automatic: the {rooms.automatic.name} on this device.</p>
        </>
      )}
      <Switch
        label="Show favicons for automatic icons"
        checked={prefs.favicons}
        onChange={(event) => change({ favicons: event.target.checked })}
      />
      <Switch
        label="Live site previews on large tiles"
        checked={prefs.livePreviews}
        onChange={(event) => change({ livePreviews: event.target.checked })}
      />
      <Switch
        label="Show card part tooltips"
        checked={prefs.tooltips}
        onChange={(event) => change({ tooltips: event.target.checked })}
      />
      <Switch
        label="Snap rooms to grid"
        checked={prefs.snapRoomsToGrid}
        onChange={(event) => change({ snapRoomsToGrid: event.target.checked })}
      />
      <div className="settings-row">
        <span>Overview mode below</span>
        <Segmented
          label="Overview mode below"
          options={OVERVIEW_OPTIONS}
          value={String(prefs.overviewBelow)}
          onChange={(raw) => {
            const match = OVERVIEW_ZOOM_OPTIONS.find((zoom) => String(zoom) === raw);
            if (match !== undefined) change({ overviewBelow: match });
          }}
        />
      </div>
      {prefs.livePreviews && (
        <div className="settings-row">
          <span>Live previews above</span>
          <Segmented
            label="Live previews above"
            options={LIVE_ZOOM_OPTIONS}
            value={String(prefs.livePreviewsAbove)}
            onChange={(raw) => {
              const match = LIVE_PREVIEW_ZOOM_OPTIONS.find((zoom) => String(zoom) === raw);
              if (match !== undefined) change({ livePreviewsAbove: match });
            }}
          />
        </div>
      )}
      <div className="settings-row">
        <span>Canvas drag on desktop</span>
        <Segmented
          label="Canvas drag on desktop"
          options={[
            { value: "select", label: "Select" },
            { value: "hand", label: "Hand" },
          ]}
          value={prefs.defaultPanMode}
          onChange={(defaultPanMode) => change({ defaultPanMode })}
        />
      </div>
      <div className="settings-row">
        <span>Theme</span>
        <Segmented label="Theme" options={THEME_OPTIONS} value={theme} onChange={onTheme} />
      </div>
      <div className="settings-row">
        <span className="muted">Restore browser display defaults</span>
        <Button size="sm" disabled={!hasCustom} onClick={() => writeUiPrefs(DISPLAY_DEFAULTS)}>
          Reset defaults
        </Button>
      </div>
    </section>
  );
}

function InstallSection() {
  const install = useInstall();
  if (!install) return null;
  return (
    <section className="ops-group" aria-label="App">
      <h3>App</h3>
      <div className="settings-row">
        <span>Open kitshn in its own window.</span>
        <Button size="sm" variant="primary" onClick={install}>
          Install app
        </Button>
      </div>
    </section>
  );
}

function PushSection({
  source,
  subscribeBrowser,
}: Pick<SettingsPanelProps, "source"> & {
  readonly subscribeBrowser: (key: string) => Promise<NewPushDevice>;
}) {
  const { state, reload } = useLoad(source.push);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const attempt = async (run: () => Promise<void>, done: string) => {
    setBusy(true);
    try {
      await run();
      setNotice(done);
      reload();
    } catch (error) {
      setNotice(messageOf(error));
    }
    setBusy(false);
  };
  return (
    <section className="ops-group" aria-label="Push notifications">
      <h3>Push notifications</h3>
      <Loaded state={state} what="the push devices" onRetry={reload}>
        {({ vapidPublicKey, devices }) => (
          <>
            {vapidPublicKey === null ? (
              <p className="muted">This kitshn has no push key, so no browser can subscribe.</p>
            ) : needsHomeScreen() ? (
              <p>
                Notifications work here once kitshn is on your Home Screen. Tap <strong>Share</strong>, then{" "}
                <strong>Add to Home Screen</strong>. Open kitshn from there and come back to this page.
              </p>
            ) : (
              <div className="ops-row">
                <Button
                  size="sm"
                  variant="primary"
                  disabled={busy}
                  onClick={() =>
                    void attempt(
                      async () => source.subscribePush(await subscribeBrowser(vapidPublicKey)),
                      "This browser gets pushes now.",
                    )
                  }
                >
                  Subscribe this browser
                </Button>
              </div>
            )}
            {devices.length === 0 ? (
              <p className="muted">No device gets pushes.</p>
            ) : (
              <ul className="ops-list" aria-label="Push devices">
                {devices.map((device) => (
                  <li key={device.id} className="ops-item" aria-label={device.label ?? device.id}>
                    <div className="ops-item-main">
                      <strong className="clip">{device.label ?? "Unnamed device"}</strong>
                      <span className="muted mono ops-meta clip">
                        since {when(device.createdAt)} · {new URL(device.endpoint).host}
                      </span>
                    </div>
                    <Button
                      size="sm"
                      disabled={busy}
                      onClick={() => void attempt(() => source.removePush(device.id), "Removed the device.")}
                    >
                      Remove
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </Loaded>
      {notice !== null && (
        <p className="panel-note" role="status">
          {notice}
        </p>
      )}
    </section>
  );
}

const QUIET_OPTIONS = QUIET_HOURS.map((hours) => ({
  value: String(hours),
  label: hours === 0 ? "Each time" : `${hours} h`,
  ariaLabel: hours === 0 ? "Each time" : `After ${hours} ${hours === 1 ? "hour" : "hours"}`,
}));

/** `Snoozed until 15:00`, `Muted` or `On`. */
const muteText = (until: MuteUntil | undefined) =>
  until === undefined ? "On" : until === "forever" ? "Muted" : `Snoozed until ${when(until)}`;

function NotificationSection({ source, now }: Pick<SettingsPanelProps, "source" | "now">) {
  const { state, reload } = useLoad(source.notifications);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const change = async (run: () => Promise<void>) => {
    setBusy(true);
    try {
      await run();
      setNotice(null);
      reload();
    } catch (error) {
      setNotice(messageOf(error));
    }
    setBusy(false);
  };
  const mute = (kind: NotificationKind, until: MuteUntil | null) => change(() => source.mute(kind, until));
  return (
    <section className="ops-group" aria-label="Notifications">
      <h3>Notifications</h3>
      <Loaded state={state} what="the notifications" onRetry={reload}>
        {({ events, mutes, quietHours }) => (
          <>
            <ul className="ops-list" aria-label="Notification kinds">
              {NOTIFICATION_KINDS.map((kind) => (
                <li key={kind} className="ops-item" aria-label={KIND_LABEL[kind]}>
                  <div className="ops-item-main">
                    <strong>{KIND_LABEL[kind]}</strong>
                    <span className="muted ops-meta">{muteText(mutes[kind])}</span>
                  </div>
                  {mutes[kind] === undefined ? (
                    <>
                      <Button size="sm" disabled={busy} onClick={() => void mute(kind, now + HOUR)}>
                        Snooze 1h
                      </Button>
                      <Button size="sm" disabled={busy} onClick={() => void mute(kind, "forever")}>
                        Mute
                      </Button>
                    </>
                  ) : (
                    <Button size="sm" disabled={busy} onClick={() => void mute(kind, null)}>
                      Unmute
                    </Button>
                  )}
                </li>
              ))}
            </ul>
            <div className="label">Ring again about the same thing</div>
            <Segmented
              label="Ring again about the same thing"
              options={QUIET_OPTIONS}
              value={String(quietHours)}
              disabled={busy}
              onChange={(value) => {
                const hours = QUIET_HOURS.find((each) => String(each) === value);
                if (hours !== undefined) void change(() => source.quiet(hours));
              }}
            />
            <p className="muted">
              {quietHours === 0
                ? "Your phone rings each time, also when the same machine comes and goes all day."
                : `A machine that comes and goes, or a job that keeps failing, rings your phone once in ${quietHours} ${quietHours === 1 ? "hour" : "hours"}. The next push says how often it happened. If it is still bad then, you get one reminder.`}{" "}
              Requests that wait for you ring at once. Health and the card always show the state at once.
            </p>
            {events.length === 0 ? (
              <p className="muted">Nothing needs you.</p>
            ) : (
              <>
                <div className="label">Feed</div>
                <ul className="ops-list" aria-label="Feed">
                  {events.map((event) => (
                    <li key={event.id} className="ops-item">
                      <div className="ops-item-main">
                        <span className="clip">{event.title}</span>
                        <span className="muted ops-meta">{event.at === null ? "now" : when(event.at)}</span>
                      </div>
                      {event.muted && <Tag tone="stone">MUTED</Tag>}
                    </li>
                  ))}
                </ul>
              </>
            )}
          </>
        )}
      </Loaded>
      {notice !== null && (
        <p className="panel-note" role="alert">
          {notice}
        </p>
      )}
    </section>
  );
}

type SignOut =
  | { readonly status: "idle" | "confirm" | "sending" }
  | { readonly status: "done"; readonly result: SignOutResult }
  | { readonly status: "failed"; readonly message: string };

function SignOut({ source }: Pick<SettingsPanelProps, "source">) {
  const [state, setState] = useState<SignOut>({ status: "idle" });
  const signOut = async () => {
    setState({ status: "sending" });
    try {
      const result = await source.signOutAll();
      forgetDrafts();
      setState({ status: "done", result });
    } catch (error) {
      setState({ status: "failed", message: messageOf(error) });
    }
  };
  return (
    <div className="ops-group" role="group" aria-label="Sign out everywhere">
      <p className="muted">
        Sign out everywhere ends every login to every kitshn site, on every device, yours too.
      </p>
      {state.status === "confirm" ? (
        <div className="ops-row">
          <span>Sign everyone out now?</span>
          <Button size="sm" variant="danger" onClick={() => void signOut()}>
            Yes, sign out everywhere
          </Button>
          <Button size="sm" onClick={() => setState({ status: "idle" })}>
            Cancel
          </Button>
        </div>
      ) : (
        <div className="ops-row">
          <Button
            size="sm"
            variant="danger"
            disabled={state.status === "sending"}
            onClick={() => setState({ status: "confirm" })}
          >
            Sign out everywhere…
          </Button>
        </div>
      )}
      {state.status === "done" && (
        <p className="panel-note" role="status">
          Signed out of {state.result.revoked.length} sites.
          {state.result.left.length > 0 &&
            ` ${state.result.left.length} are left (${state.result.left.join(", ")}): press again to retry them.`}
        </p>
      )}
      {state.status === "failed" && (
        <p className="panel-note" role="alert">
          Could not sign out everywhere: {state.message}
        </p>
      )}
    </div>
  );
}
