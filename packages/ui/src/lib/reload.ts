// The one rule for "this tab has to reload": a newer UI is live, the login of the tab expired, or an owner turned
// combined approvals on or off.
//
// A tab reloads itself only when nobody would notice: it is hidden, nobody touched it for `IDLE_MS`, or it came into
// view a moment ago. Everybody else gets the button of `ReloadPrompt.tsx`. A workflow that would lose something holds
// the page (`useHold`, `holdPage`), and a held page never reloads itself. Each version gets one automatic reload in a
// tab, so a stale cache, or two versions that alternate during a deploy, end at the button and never in a loop.
//
// It is the same after combined approvals came on or went off, only sooner (`RULES_IDLE_MS`).
import { useEffect, useState } from "react";
import { leaveForSignIn, signInOver } from "./sign-in-over.ts";
import { onTabVisible, tabHidden } from "./visible.ts";

export type ReloadReason = "version" | "login" | "rules";

interface Need {
  readonly reason: ReloadReason;
  /** What one automatic reload is for: the entry scripts of a version, or the login. */
  readonly id: string;
  /** Nothing is on the screen yet, so there is nobody to interrupt. */
  readonly blank: boolean;
}

export interface ReloadView {
  /** null: the tab is current. */
  readonly reason: ReloadReason | null;
  /** A workflow would lose something. */
  readonly held: boolean;
  /** The person pressed the button while a workflow held the page: it reloads once the last one ends. */
  readonly asked: boolean;
}

/** A visible tab that nobody touched for this long may reload itself. */
export const IDLE_MS = 120_000;
/** The same once the rules changed: the Worker refuses each read of this page, so it only shows what was before. */
export const RULES_IDLE_MS = 3_000;
/** An answer this soon after the tab came into view reloads it before anybody reads it. */
export const RETURN_MS = 1_000;
/** The Worker announces a deploy before each location serves the new files, so the tab looks a little later. */
export const SETTLE_MS = 30_000;
/** A failed login must not loop, and a later expiry must reload again. */
export const LOGIN_COOLDOWN_MS = 60_000;

/** An Ask ends after a day (`ASK_TTL_MS` of the kernel), also when this tab missed its answer. */
export const ASK_HOLD_MS = 24 * 60 * 60_000;

const TRIED = "kitshn:reload:";
export const LOGIN_RELOAD_KEY = `${TRIED}login`;

const CURRENT: ReloadView = { reason: null, held: false, asked: false };
/** The work that a reload would lose. `true`: another view in this page would lose it too, such as a form. */
const holds = new Map<symbol, boolean>();
const listeners = new Set<() => void>();
let need: Need | null = null;
let asked = false;
let view = CURRENT;
let touchedAt = Date.now();
let shownAt = Date.now();
let idle: ReturnType<typeof setTimeout> | undefined;
let settle: ReturnType<typeof setTimeout> | undefined;
let checking: Promise<void> | null = null;
let load = () => window.location.reload();

export const reloadView = () => view;
export const holdCount = () => holds.size;
/** How long ago somebody used this page. */
export const idleMs = () => Date.now() - touchedAt;
/** Whether another view in this page would lose something. */
export const viewHeld = () => [...holds.values()].includes(true);
export function watchReload(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function emit() {
  // A blank page has its own screen.
  const next = { reason: need?.blank === false ? need.reason : null, held: holds.size > 0, asked };
  if (next.reason !== view.reason || next.held !== view.held || next.asked !== view.asked) view = next;
  listeners.forEach((listener) => listener());
}

function tried({ reason, id }: Need): boolean {
  try {
    const at = sessionStorage.getItem(TRIED + id);
    return at !== null && (reason === "version" || Date.now() - Number(at) < LOGIN_COOLDOWN_MS);
  } catch {
    return true;
  }
}

/** False when the storage keeps nothing: a reload that leaves no mark could loop. */
function markTried({ id }: Need): boolean {
  try {
    sessionStorage.setItem(TRIED + id, String(Date.now()));
    return sessionStorage.getItem(TRIED + id) !== null;
  } catch {
    return false;
  }
}

/** How long the tab must stay untouched before a reload interrupts nobody. */
function quietFor({ blank, reason }: Need): number {
  const now = Date.now();
  if (blank || (touchedAt < shownAt && now - shownAt < RETURN_MS)) return 0;
  return Math.max(0, Math.max(touchedAt, shownAt) + (reason === "rules" ? RULES_IDLE_MS : IDLE_MS) - now);
}

/** `fresh`: `/ui.json` named another version just now, so the server is there and the login works. */
function decide(fresh = false) {
  clearTimeout(idle);
  if (need === null || holds.size > 0) return;
  if (asked) return reloadAnyway();
  // A reload would bring the same sign-in, and only a press may sign somebody out at Cloudflare.
  if (need.reason === "login" && signInOver()) return;
  if (tried(need)) return;
  // The login page needs a person.
  if (tabHidden() && need.reason === "login") return;
  const wait = tabHidden() ? 0 : quietFor(need);
  if (wait > 0) {
    idle = setTimeout(decide, wait);
    return;
  }
  if (need.reason === "version" && !fresh) return void checkVersion();
  if (markTried(need)) load();
}

function setNeed(next: Need | null, fresh = false) {
  // Only a new page follows the new rules. A newer version or an expired login must not reload this one by itself.
  if (need?.reason === "rules") return;
  need = next;
  if (next === null) asked = false;
  decide(fresh);
  emit();
}

/** The entry script of this page as the build named it; null in development, which has no build. */
const ownEntry = () =>
  document.querySelector('script[type="module"][src^="/assets/"]')?.getAttribute("src") ?? null;

/** The entry scripts of the live build, or null for any other answer: a login page, an error, no network. */
async function liveEntries(): Promise<readonly string[] | null> {
  try {
    const response = await fetch("/ui.json", {
      cache: "no-store",
      credentials: "same-origin",
      redirect: "manual",
    });
    if (!response.ok) return null;
    const body: unknown = await response.json();
    const entries = typeof body === "object" && body !== null && "entries" in body ? body.entries : null;
    return Array.isArray(entries) && entries.length > 0 && entries.every((each) => typeof each === "string")
      ? entries
      : null;
  } catch {
    return null;
  }
}

/** Compares this tab with the live build. */
export function checkVersion(): Promise<void> {
  checking ??= (async () => {
    const own = ownEntry();
    const entries = own === null ? null : await liveEntries();
    checking = null;
    if (own === null || entries === null || need?.reason === "login") return;
    if (entries.includes(own)) setNeed(null);
    else setNeed({ reason: "version", id: entries.join(" "), blank: false }, true);
  })();
  return checking;
}

/** The Worker said that another release runs, or the live socket came back after a drop (ws.ts). */
export function checkVersionSoon() {
  clearTimeout(settle);
  settle = setTimeout(() => void checkVersion(), SETTLE_MS);
}

/** The login expired: only a page load can bring the person to the login page. */
export const loginExpired = (blank: boolean) => setNeed({ reason: "login", id: "login", blank });

/** Whether the server ever answered this page by its own rules. Until then nothing is on the screen. */
let fits = false;
export const rulesFit = () => void (fits = true);
/**
 * Combined approvals came on or went off after this page loaded, so the Worker refuses its reads. The first page of a
 * new kitshn can be older than their start: it reloads at once, one time.
 */
export const rulesChanged = () => {
  const next = { reason: "rules", id: "rules", blank: !fits } as const;
  setNeed(next.blank && tried(next) ? { ...next, blank: false } : next);
};

/** The Worker answered with the login of this tab, so a later expiry may reload again. */
export function loginWorks() {
  try {
    sessionStorage.removeItem(LOGIN_RELOAD_KEY);
  } catch {
    // Restricted storage never held a mark.
  }
  if (need?.reason === "login") setNeed(null);
}

/** The button: reloads now, or once the last workflow lets the page go. */
export function askReload() {
  asked = true;
  decide();
  emit();
}

export function cancelReload() {
  asked = false;
  emit();
}

/**
 * Reloads although a workflow loses something. Only a press of the person may call it. The press uses up the automatic
 * reload, so a stale cache cannot load the page twice.
 */
export function reloadAnyway() {
  if (need) markTried(need);
  if (need?.reason === "login" && signInOver() === "leave") leaveForSignIn();
  else load();
}

/** From a press: a new sign-in, once nothing here would get lost (`signInOver`). */
export function askSignIn() {
  loginExpired(false);
  askReload();
}

/**
 * Keeps the page from reloading itself until the returned function runs, or for at most `forMs`. `inView`: the work is
 * in what the page shows, so another view would lose it too.
 */
export function holdPage(forMs?: number, inView = false): () => void {
  const hold = Symbol();
  holds.set(hold, inView);
  emit();
  const release = () => {
    clearTimeout(end);
    if (!holds.delete(hold)) return;
    decide();
    emit();
  };
  const end = forMs === undefined ? undefined : setTimeout(release, forMs);
  return release;
}

/** `holdPage` around a promise, such as an upload. */
export async function holdWhile<T>(work: Promise<T>): Promise<T> {
  const release = holdPage();
  try {
    return await work;
  } finally {
    release();
  }
}

/**
 * A workflow says that a reload would lose something now: a draft, a file, an answer that waits. With `forMs` it waits
 * for an answer, and the app keeps it whatever view is open.
 */
export function useHold(active: boolean, forMs?: number) {
  useEffect(() => (active ? holdPage(forMs, forMs === undefined) : undefined), [active, forMs]);
}

/** Holds the page while `draft` differs from `saved`, or from what the form started with. */
export function useDraftHold(draft: unknown, saved?: unknown) {
  const now = JSON.stringify(draft);
  const [first] = useState(now);
  useHold(now !== (saved === undefined ? first : JSON.stringify(saved)));
}

const TOUCHES = ["pointerdown", "pointermove", "keydown", "wheel", "touchmove"] as const;

/** Watches the person and the visibility of the tab, for as long as the page shows `ReloadPrompt`. */
export function watchPage(reload?: () => void): () => void {
  if (reload) load = reload;
  const touch = () => {
    touchedAt = Date.now();
  };
  const onHidden = () => {
    if (tabHidden()) decide();
  };
  const stopVisible = onTabVisible(() => {
    shownAt = Date.now();
    if (need?.reason === "login") decide();
    else void checkVersion();
  });
  for (const type of TOUCHES) window.addEventListener(type, touch, { capture: true, passive: true });
  document.addEventListener("visibilitychange", onHidden);
  return () => {
    stopVisible();
    for (const type of TOUCHES) window.removeEventListener(type, touch, { capture: true });
    document.removeEventListener("visibilitychange", onHidden);
  };
}

/** Back to the state of a fresh page (tests). */
export function resetReload() {
  clearTimeout(idle);
  clearTimeout(settle);
  holds.clear();
  need = null;
  asked = false;
  checking = null;
  fits = false;
  touchedAt = shownAt = Date.now();
  load = () => window.location.reload();
  emit();
}
