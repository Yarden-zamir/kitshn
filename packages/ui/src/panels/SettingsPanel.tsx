// Settings: Web Push devices (K-1907), the notification feed with Mute and Snooze, and Sign out everywhere (K-110).
import { useState } from "react";
import { Button } from "../primitives/Button.tsx";
import { OverlayPanel } from "../primitives/OverlayPanel.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { Loaded, messageOf, useLoad, when } from "./load.tsx";
import {
  NOTIFICATION_KINDS,
  type MuteUntil,
  type NewPushDevice,
  type NotificationKind,
  type PanelsSource,
  type SignOutResult,
} from "./source.ts";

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
  // The same service worker as kitshn 2 (packages/edge/public/sw.js), which shows the pushes.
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
  readonly source: PanelsSource;
  /** Only an admin may sign everyone out. */
  readonly admin: boolean;
  readonly now: number;
  /** How this browser subscribes. Tests pass a fake. */
  readonly subscribeBrowser?: (vapidPublicKey: string) => Promise<NewPushDevice>;
  readonly onClose: () => void;
}

export function SettingsPanel({
  source,
  admin,
  now,
  subscribeBrowser = browserPushDevice,
  onClose,
}: SettingsPanelProps) {
  return (
    <OverlayPanel heading="Settings" onClose={onClose}>
      <div className="ops-panel">
        <PushSection source={source} subscribeBrowser={subscribeBrowser} />
        <NotificationSection source={source} now={now} />
        {admin && <SignOutSection source={source} />}
      </div>
    </OverlayPanel>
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

function SignOutSection({ source }: Pick<SettingsPanelProps, "source">) {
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
    <section className="ops-group" aria-label="Sign out everywhere">
      <h3>Sign out everywhere</h3>
      <p className="muted">Ends every login to every kitshn site, on every device, yours too.</p>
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
    </section>
  );
}
