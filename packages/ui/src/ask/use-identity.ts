import type { RequestView } from "@kitshn/core/client";
import { mapRequestsWait, watchMapRequests } from "../lib/map-requests.ts";
import { useState, useEffect, useRef } from "react";
import { identityLogin } from "../lib/op.ts";
import { Identity, identityEnabled, needsWindow, noLogin, type NoLogin } from "./identity.ts";
import { askSignIn } from "../lib/reload.ts";
import { signInOver } from "../lib/sign-in-over.ts";
import { TryAgain } from "../lib/try-again.ts";
import { whenVisible } from "../lib/visible.ts";
import { askedBy } from "./RequestPrompt.tsx";

type State = "loading" | "signed-out" | "unknown" | NoLogin | Identity;
/** The login of this page is over, so it knows nothing about requests. No new try helps. Its person has to sign in. */
export const loginOver = (state: State | undefined) => state === "ended" || state === "other-account";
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
  /** Somebody pressed the button, so the window of Cloudflare may open if it has to ask. */
  const pressed = useRef(false);
  /** Cloudflare has to ask first, or the browser let its window open only at once with the press. */
  const asksFirst = useRef(false);
  useEffect(() => {
    if (!active) return;
    const pending = new AbortController();
    let client: Identity | undefined;
    const lost = (why: NoLogin, window = false) => {
      asksFirst.current = window;
      setState(why);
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
        pressed.current = false;
        setTrying(false);
        result.start();
        setState(result);
      })
      .catch(async (error: unknown) => {
        if (pending.signal.aborted) return;
        const why = noLogin(error);
        const press = pressed.current;
        pressed.current = false;
        let blocked = false;
        if (press && why === "ended" && !signInOver())
          try {
            await identityLogin("session", pending.signal);
            return retry((value) => value + 1);
          } catch {
            blocked = true;
          }
        if (pending.signal.aborted) return;
        lost(why, blocked || needsWindow(error));
        // A no is an answer, and the same question again brings nothing else.
        if (why === "offline") setTrying(tries.failed(() => retry((value) => value + 1)));
      });
    return () => {
      pending.abort();
      tries.stop();
      client?.close();
    };
  }, [active, viewer, attempt]);

  const current =
    state instanceof Identity && (!active || (viewer && state.account.member !== viewer)) ? "loading" : state;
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
      async (id) => {
        const { requests } = await current.load(id);
        return requests.some(
          (item) => item.id === id && item.state === "ready" && item.expiresAt > Date.now(),
        );
      },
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
    /** Only from a press, because the end of a login is often what somebody wanted. */
    signIn: async () => {
      if (signInOver()) return askSignIn();
      setState("loading");
      try {
        if (state === "other-account") {
          await Identity.replace(new AbortController().signal);
          // The map still belongs to the account before.
          location.reload();
          return;
        }
        pressed.current = !asksFirst.current;
        if (asksFirst.current) await identityLogin("session");
        retry((value) => value + 1);
      } catch (error) {
        // Cloudflare has to ask first, also for another account. The next press opens its window at once.
        const asks = noLogin(error) === "ended";
        if (asks) asksFirst.current = true;
        setState(asks ? "ended" : state);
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
