import { IdentitySettings } from "../rooms/IdentitySettings.tsx";
import { useSharingSurface } from "../rooms/MapSharing.tsx";
import { IdentitySwitch } from "./IdentitySwitch.tsx";
import { Infrastructure } from "./Infrastructure.tsx";
// Settings: the map and display preferences of this browser, the runtime status of the Worker (admin), Web Push devices
// (K-1907), the notification feed with Mute and Snooze, and Pause and Sign out everywhere (K-110).
import type { PauseMode } from "@kitshn/core/client";
import { useState } from "react";
import type { Theme } from "../app/theme.ts";
import {
  DEFAULT_UI_PREFS,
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
import { Loaded, messageOf, useLoad, when } from "./load.tsx";
import {
  NOTIFICATION_KINDS,
  type MuteUntil,
  type NewPushDevice,
  type NotificationKind,
  type PanelsSource,
  type RuntimeInfo,
  type SignOutResult,
} from "./source.ts";

const THEME_OPTIONS = [
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
  { value: "system", label: "System" },
] as const satisfies readonly { value: Theme; label: string }[];

/** The runtime flags of `plugins.list` that Settings shows, with the Worker variable that turns each one on. */
const RUNTIME_FLAGS = [
  { key: "reconcileEnabled", label: "Reconciler", variable: "KITSHN_V3_RECONCILE" },
  { key: "daemonUpgradeEnabled", label: "Daemon auto-upgrade", variable: "KITSHN_V3_DAEMON_UPGRADE" },
  { key: "storesConfigured", label: "Stores encryption", variable: "KITSHN_STORES_KEY" },
  { key: "backupConfigured", label: "Backups", variable: "KITSHN_V3_BACKUP + KITSHN_BACKUP_KEY" },
  { key: "githubAppConfigured", label: "GitHub App", variable: "GITHUB_APP_ID" },
  { key: "cloudflareApiConfigured", label: "Cloudflare API", variable: "CLOUDFLARE_API_TOKEN" },
] as const satisfies readonly { key: keyof RuntimeInfo; label: string; variable: string }[];

const HOUR = 60 * 60 * 1000;
const KIND_LABEL: Record<NotificationKind, string> = {
  ask: "Asks",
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
  const key = Uint8Array.from(atob(vapidPublicKey.replaceAll("-", "+").replaceAll("_", "/")), (c) =>
    c.charCodeAt(0),
  );
  const subscription = await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: key,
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

export interface SettingsPanelProps {
  readonly demo?: boolean;
  readonly source: PanelsSource;
  /** Only an admin may sign everyone out and read the runtime status. */
  readonly admin: boolean;
  /** The viewer may turn combined approvals on or off. An owner whose share needs a passkey is not an `admin` here. */
  readonly canSwitchIdentity: boolean;
  readonly now: number;
  /** The theme of the app; `⌘K` Toggle theme changes it too. */
  readonly theme: Theme;
  readonly onTheme: (theme: Theme) => void;
  readonly pauseMode: PauseMode;
  /** Opens the Pause dialog. */
  readonly onPause: () => void;
  readonly onInspectPlugins: () => void;
  /** How this browser subscribes. Tests pass a fake. */
  readonly subscribeBrowser?: (vapidPublicKey: string) => Promise<NewPushDevice>;
  readonly onClose: () => void;
}

function MapIdentitySettings() {
  const surface = useSharingSurface();
  if (!surface) return null;
  if (surface.message) return surface.message;
  if (surface.refreshing) return <p role="status">Checking settings…</p>;
  return <IdentitySettings key={surface.key} identity={surface.identity} />;
}

export function SettingsPanel(props: SettingsPanelProps) {
  const { source, admin, now, theme, onTheme, pauseMode, onPause, onInspectPlugins, onClose } = props;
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
        <DisplaySection theme={theme} onTheme={onTheme} />
        {admin && <RuntimeSection source={source} onInspectPlugins={onInspectPlugins} />}
        <PushSection source={source} subscribeBrowser={subscribeBrowser} />
        <NotificationSection source={source} now={now} />
        {props.canSwitchIdentity && <IdentitySwitch source={source} {...(props.demo && { marked: true })} />}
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
            <Button
              size="sm"
              variant={pauseMode === "off" ? "danger" : "primary"}
              aria-haspopup="dialog"
              onClick={onPause}
            >
              {pauseMode === "off" ? "Pause or lock down…" : "Resume…"}
            </Button>
          </div>
          {admin && <SignOut source={source} />}
        </section>
      </div>
    </OverlayPanel>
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

const PREF_KEYS = Object.keys(DEFAULT_UI_PREFS) as readonly (keyof UiPrefs)[];

function DisplaySection({ theme, onTheme }: Pick<SettingsPanelProps, "theme" | "onTheme">) {
  const prefs = useUiPrefs();
  const change = (patch: Partial<UiPrefs>) => writeUiPrefs(patch);
  const hasCustom = PREF_KEYS.some((key) => prefs[key] !== DEFAULT_UI_PREFS[key]);
  return (
    <section className="ops-group" aria-label="Map and display">
      <h3>Map & display</h3>
      <p className="muted">These stay in this browser only.</p>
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
        <Button size="sm" disabled={!hasCustom} onClick={() => writeUiPrefs(DEFAULT_UI_PREFS)}>
          Reset defaults
        </Button>
      </div>
    </section>
  );
}

function RuntimeSection({
  source,
  onInspectPlugins,
}: Pick<SettingsPanelProps, "source" | "onInspectPlugins">) {
  const { state, reload } = useLoad(source.plugins);
  return (
    <section className="ops-group" aria-label="Runtime and Worker">
      <h3>Runtime & Worker</h3>
      <Loaded state={state} what="the runtime status" onRetry={reload}>
        {({ runtime }) => (
          <>
            <dl className="runtime-facts">
              <dt>Version</dt>
              <dd className="mono">{runtime.version ?? "unknown"}</dd>
              <dt>Host</dt>
              <dd className="mono">{runtime.host ?? "unknown"}</dd>
              <dt>Zone</dt>
              <dd className="mono">
                {runtime.zone ?? (runtime.host?.endsWith(".workers.dev") ? "No custom domain" : "unknown")}
              </dd>
            </dl>
            <ul className="ops-list" aria-label="Runtime flags">
              {RUNTIME_FLAGS.map(({ key, label, variable }) => (
                <li key={key} className="ops-item" aria-label={label}>
                  <div className="ops-item-main">
                    <strong>{label}</strong>
                    <span className="muted mono ops-meta clip">{variable}</span>
                  </div>
                  <Tag tone={runtime[key] ? "green" : "stone"}>{runtime[key] ? "ON" : "OFF"}</Tag>
                </li>
              ))}
              <li className="ops-item" aria-label="Machines connected">
                <div className="ops-item-main">
                  <strong>Machines connected</strong>
                </div>
                <Tag tone={runtime.connectedMachines < runtime.totalMachines ? "warning" : "green"}>
                  {runtime.connectedMachines} / {runtime.totalMachines}
                </Tag>
              </li>
            </ul>
          </>
        )}
      </Loaded>
      <div className="ops-row">
        <Button size="sm" onClick={onInspectPlugins}>
          Inspect plugins →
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
  const attempt = async (run: () => Promise<void>, done: string) => {
    try {
      await run();
      setNotice(done);
      reload();
    } catch (error) {
      setNotice(messageOf(error));
    }
  };
  return (
    <section className="ops-group" aria-label="Push notifications">
      <h3>Push notifications</h3>
      <Loaded state={state} what="the push devices" onRetry={reload}>
        {({ vapidPublicKey, devices }) => (
          <>
            {vapidPublicKey === null ? (
              <p className="muted">This kitshn has no push key, so no browser can subscribe.</p>
            ) : (
              <div className="ops-row">
                <Button
                  size="sm"
                  variant="primary"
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

/** `Snoozed until 15:00`, `Muted` or `On`. */
const muteText = (until: MuteUntil | undefined) =>
  until === undefined ? "On" : until === "forever" ? "Muted" : `Snoozed until ${when(until)}`;

function NotificationSection({ source, now }: Pick<SettingsPanelProps, "source" | "now">) {
  const { state, reload } = useLoad(source.notifications);
  const [notice, setNotice] = useState<string | null>(null);
  const mute = async (kind: NotificationKind, until: MuteUntil | null) => {
    try {
      await source.mute(kind, until);
      setNotice(null);
      reload();
    } catch (error) {
      setNotice(messageOf(error));
    }
  };
  return (
    <section className="ops-group" aria-label="Notifications">
      <h3>Notifications</h3>
      <Loaded state={state} what="the notifications" onRetry={reload}>
        {({ events, mutes }) => (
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
                      <Button size="sm" onClick={() => void mute(kind, now + HOUR)}>
                        Snooze 1h
                      </Button>
                      <Button size="sm" onClick={() => void mute(kind, "forever")}>
                        Mute
                      </Button>
                    </>
                  ) : (
                    <Button size="sm" onClick={() => void mute(kind, null)}>
                      Unmute
                    </Button>
                  )}
                </li>
              ))}
            </ul>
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
      setState({ status: "done", result: await source.signOutAll() });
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
