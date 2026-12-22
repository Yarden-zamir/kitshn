// The live socket: one Hibernatable WebSocket per open tab (docs/v3/pillars.md section 1). It reconnects with
// backoff and hands each parsed message to the caller, who narrows it. A hidden tab stops trying once the backoff
// reaches its maximum, and connects again at once when it comes back into view.
import { isRecord } from "@kitshn/core/client";
import { checkPlan } from "./op.ts";
import { useEffect, useEffectEvent, useState } from "react";
import { checkVersionSoon } from "./reload.ts";
import { onTabVisible, tabHidden } from "./visible.ts";

export type LiveStatus = "connecting" | "open" | "closed";

export interface LiveOptions {
  readonly url: string;
  readonly onMessage: (message: unknown) => void;
  readonly onStatus?: (status: LiveStatus) => void;
  /** Tests pass a fake. */
  readonly socket?: (url: string) => WebSocket;
  readonly minDelayMs?: number;
  readonly maxDelayMs?: number;
}

export interface LiveConnection {
  readonly close: () => void;
}

export const liveUrl = (location: Pick<Location, "protocol" | "host">) =>
  `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`;

export const backoffMs = (attempt: number, minMs: number, maxMs: number) =>
  Math.min(maxMs, minMs * 2 ** attempt);

export function connectLive(options: LiveOptions): LiveConnection {
  const { url, onMessage, onStatus, minDelayMs = 500, maxDelayMs = 30_000 } = options;
  const open = options.socket ?? ((target: string) => new WebSocket(target));
  let attempt = 0;
  let stopped = false;
  let probed = false;
  let socket: WebSocket | null = null;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let dropped = false;

  const connect = () => {
    retry = null;
    onStatus?.("connecting");
    const current = open(url);
    socket = current;
    let opened = false;
    current.onopen = () => {
      opened = true;
      probed = false;
      attempt = 0;
      // A deploy that forces an update drops the socket, and a drop can also hide the notice below.
      if (dropped) checkVersionSoon();
      dropped = false;
      onStatus?.("open");
    };
    // A message that is not JSON is a server bug: JSON.parse throws and the error reaches the console.
    current.onmessage = (event: MessageEvent) => {
      const message: unknown = JSON.parse(String(event.data));
      // The usual sign of a deploy: the socket stays, and the Worker says once that another release runs.
      if (isRecord(message) && message.type === "release.changed") checkVersionSoon();
      else onMessage(message);
    };
    current.onclose = () => {
      if (socket !== current) return;
      socket = null;
      dropped = true;
      onStatus?.("closed");
      if (stopped) return;
      // Browsers hide the response to a refused upgrade. Probe once per outage, without credentials in the URL.
      if (!opened && !probed && url === liveUrl(window.location) && !tabHidden()) {
        probed = true;
        void fetch("/ws", { credentials: "same-origin", redirect: "manual", cache: "no-store" })
          .then((response) => {
            if (!stopped && probed) checkPlan(response);
          })
          .catch(() => {});
      }
      const delay = backoffMs(attempt, minDelayMs, maxDelayMs);
      if (delay < maxDelayMs || !tabHidden()) retry = setTimeout(connect, delay);
      attempt += 1;
    };
  };
  connect();
  const stopVisible = onTabVisible(() => {
    if (socket !== null) return;
    if (retry !== null) clearTimeout(retry);
    attempt = 0;
    connect();
  });

  return {
    close() {
      stopped = true;
      stopVisible();
      if (retry !== null) clearTimeout(retry);
      const current = socket;
      socket = null;
      current?.close();
      onStatus?.("closed");
    },
  };
}

/** Keeps a live socket open while the component is mounted and `enabled` is true. */
export function useLive(onMessage: (message: unknown) => void, enabled = true): LiveStatus {
  const [status, setStatus] = useState<LiveStatus>(enabled ? "connecting" : "closed");
  const handle = useEffectEvent(onMessage);
  useEffect(() => {
    if (!enabled) return;
    const connection = connectLive({ url: liveUrl(window.location), onMessage: handle, onStatus: setStatus });
    return connection.close;
  }, [enabled]);
  return status;
}
