import type { RequestView } from "@kitshn/core/client";
import { mapRequestsWait, watchMapRequests } from "../lib/map-requests.ts";
import { useState, useEffect, useRef } from "react";
import { identityLogin } from "../lib/op.ts";
import { Identity, identityEnabled } from "./identity.ts";
import { TryAgain } from "../lib/try-again.ts";
import { whenVisible } from "../lib/visible.ts";
import { askedBy } from "./RequestPrompt.tsx";

type State = "loading" | "offline" | "signed-out" | "unknown" | Identity;
// A push opens a route, never an action. Only dismiss Kitshn request notifications after an
// authenticated full inbox read. Other site and legacy Ask notifications belong to their owners.
async function dismissResolved(live: Set<string>) {
  const registration = await navigator.serviceWorker?.getRegistration();
  if (!registration?.getNotifications) return;
  for (const item of await registration.getNotifications()) {
    const path: unknown = item.data?.path;
    if (typeof path !== "string") continue;
    const id = /^\/ask\/([^/?]+)\?request=1$/.exec(path)?.[1];
    if (id && !live.has(decodeURIComponent(id))) item.close();
  }
}

/** `movesTo`: the Room that its card or Folder goes to. */
export type MovingRequest = RequestView & { readonly movesTo?: string };
const NONE: MovingRequest[] = [];

export function useIdentity(
  enabled: boolean,
  viewer?: string,
  visible = false,
  onResult?: (message: string) => void,
) {
  const done = useRef(onResult);
  done.current = onResult;
  const active = enabled && identityEnabled();
  const [state, setState] = useState<State>("loading");
  const pin = useRef<Identity["account"] | undefined>(undefined);
  const [attempt, retry] = useState(0);
  const [tries] = useState(() => new TryAgain());
  const [trying, setTrying] = useState(false);
  useEffect(() => {
    if (!active) return;
    const pending = new AbortController();
    let client: Identity | undefined;
    const lost = () => {
      setState("offline");
      setTrying(false);
    };
    // StrictMode can dispose the first mount before it needs a login.
    void Promise.resolve()
      .then(async () => {
        const result = await Identity.connect(pending.signal, lost, pin.current, viewer);
        if (pending.signal.aborted) return;
        pin.current = result.account;
        client = result;
        tries.worked();
        setTrying(false);
        result.start();
        setState(result);
      })
      .catch(() => {
        if (pending.signal.aborted) return;
        lost();
        setTrying(tries.failed(() => retry((value) => value + 1)));
      });
    return () => {
      pending.abort();
      tries.stop();
      client?.close();
    };
  }, [active, viewer, attempt]);

  const current =
    state instanceof Identity && (!active || (viewer && state.account.member !== viewer)) ? "offline" : state;
  const [badge, setBadge] = useState<{
    client: Identity;
    live: MovingRequest[];
    mine: MovingRequest[];
    asked: RequestView[];
  } | null>(null);
  const requests = badge?.client === current ? badge.live : NONE;
  const mine = badge?.client === current ? badge.mine : NONE;
  const asked = badge?.client === current ? badge.asked : NONE;
  const pending = requests.map((item) => item.id);
  const [dismissed, dismiss] = useState<string[]>([]);
  useEffect(() => {
    if (!(current instanceof Identity) || !viewer) return;
    let version = 0;
    const tries = new TryAgain();
    let timer: ReturnType<typeof setTimeout>;
    const clear = () => {
      version++;
      clearTimeout(timer);
      tries.stop();
      setBadge(null);
    };
    const update = async () => {
      const token = ++version;
      try {
        const { requests: all, moves } = await current.load(...operations.waits());
        if (token !== version) return;
        tries.worked();
        operations.update(all);
        const requests = all.map((item): MovingRequest => {
          const movesTo = moves[item.id];
          return typeof movesTo === "string" ? { ...item, movesTo } : item;
        });
        const now = Date.now();
        const open = requests.filter((item) => item.state === "pending" && item.expiresAt > now);
        const live = open.filter((item) => item.rows.some((row) => row.actions.length && !row.answered));
        const ids = live.map((item) => item.id);
        const mine = open.filter((item) => item.caller === viewer);
        setBadge({ client: current, live, mine, asked: askedBy(viewer, all, now) });
        void dismissResolved(new Set(ids)).catch(() => {});
        dismiss((ids) => ids.filter((id) => live.some((item) => item.id === id)));
        clearTimeout(timer);
        const ends = [...live, ...mine].map((item) => item.expiresAt - now);
        if (ends.length) timer = setTimeout(unseen.run, Math.min(...ends));
      } catch {
        if (token !== version) return;
        clear();
        // The event that asked for this read never comes again, and it can be the last answer that a change waits for.
        tries.failed(() => void update(), mapRequestsWait);
      }
    };
    const unseen = whenVisible(() => void update(), mapRequestsWait);
    const operations = watchMapRequests(
      viewer,
      () => void update(),
      (message) => done.current?.(message),
    );
    const stop = current.subscribe(update);
    window.addEventListener("focus", update);
    window.addEventListener("pageshow", update);
    window.addEventListener("online", unseen.run);
    window.addEventListener("offline", clear);
    void update();
    return () => {
      version++;
      clearTimeout(timer);
      tries.stop();
      unseen.cancel();
      operations.close();
      stop();
      window.removeEventListener("focus", update);
      window.removeEventListener("pageshow", update);
      window.removeEventListener("online", unseen.run);
      window.removeEventListener("offline", clear);
    };
  }, [current, viewer]);
  useEffect(() => {
    if (visible && badge) dismiss(badge.live.map((item) => item.id));
  }, [visible, badge]);
  /** Those that this person did not see yet. */
  const fresh = requests.filter(({ id }) => !dismissed.includes(id));
  if (!active) return null;
  return {
    state: current,
    /** There is no login yet, and the page tries again by itself. */
    trying,
    /** Those that this person can answer now. */
    requests,
    /** Those that this person made. */
    mine,
    /** Those of this person that wait for others, or for this person to send them again. */
    asked,
    pending,
    count: current instanceof Identity ? pending.length : 0,
    fresh: current instanceof Identity ? fresh : NONE,
    /** Whether `requests` is the last answer of kitshn. A read that failed says nothing about them. */
    known: badge?.client === current,
    dismiss: () => dismiss(pending),
    /** After a change of this person here that ends every login: this page begins a new one, and no other does. */
    signInAgain: () => {
      setState("loading");
      retry((value) => value + 1);
    },
    reconnect: async () => {
      setState("loading");
      try {
        await identityLogin("session");
        retry((value) => value + 1);
      } catch {
        setState("offline");
      }
    },
    signOut: async () => {
      if (!(current instanceof Identity)) return;
      setState("loading");
      setBadge(null);
      try {
        await current.logout(new AbortController().signal);
        setState("signed-out");
      } catch {
        setState("unknown");
      }
    },
  };
}
export type IdentityState = NonNullable<ReturnType<typeof useIdentity>>;
