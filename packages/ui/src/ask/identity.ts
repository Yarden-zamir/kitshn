import { isRecord, refusalIn } from "@kitshn/core/client";
import type { RequestResponse, RequestView } from "@kitshn/core/client";
import { mapRequestsWait } from "../lib/map-requests.ts";
import { checkPlan, identityLogin, isRedirectResponse } from "../lib/op.ts";
import { joined } from "../lib/joined.ts";
import { connectLive, liveUrl } from "../lib/ws.ts";

import { identityEnabled, noteServerIdentity } from "../lib/identity-enabled.ts";
import { holdWhile } from "../lib/reload.ts";
import { noteSignIn } from "../lib/sign-in-over.ts";
import { whenVisible } from "../lib/visible.ts";
export { identityEnabled };

export function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Identity unavailable");
}

function string(value: unknown): value is string {
  return typeof value === "string" && !!value.trim();
}

function time(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function person(value: unknown) {
  check(
    isRecord(value) &&
      value.kind === "person" &&
      value.origin === location.origin &&
      string(value.installation) &&
      string(value.member) &&
      string(value.email),
  );
  return {
    origin: location.origin,
    installation: value.installation,
    member: value.member,
    email: value.email,
  };
}
type Person = ReturnType<typeof person>;

function unique(items: readonly { id: string }[]) {
  return new Set(items.map((item) => item.id)).size === items.length;
}

// Effect stays out of the standalone approval bundle. Validate the core request projection here.
function request(value: unknown, installation: string): value is RequestView {
  return (
    isRecord(value) &&
    string(value.id) &&
    value.installation === installation &&
    typeof value.caller === "string" &&
    (value.originDevice === null || typeof value.originDevice === "string") &&
    (value.login === undefined ||
      (isRecord(value.login) &&
        time(value.login.since) &&
        typeof value.login.current === "boolean" &&
        typeof value.login.shared === "boolean" &&
        (value.login.ended === undefined || value.login.ended === true) &&
        (value.login.sites === undefined || typeof value.login.sites === "boolean") &&
        (value.login.apps === undefined ||
          (Array.isArray(value.login.apps) && value.login.apps.every((name) => typeof name === "string"))) &&
        (value.login.ports === undefined ||
          (Array.isArray(value.login.ports) &&
            value.login.ports.every(
              (port) =>
                isRecord(port) &&
                string(port.name) &&
                string(port.card) &&
                (port.until === null ? port.ip === undefined : string(port.ip) && time(port.until)),
            ))))) &&
    (value.disowned === undefined || value.disowned === true) &&
    (value.endedByPause === undefined || value.endedByPause === true) &&
    string(value.op) &&
    typeof value.target === "string" &&
    (value.names === undefined ||
      (isRecord(value.names) &&
        typeof value.names.caller === "string" &&
        typeof value.names.target === "string")) &&
    (value.takenBackBy === undefined || typeof value.takenBackBy === "string") &&
    (value.code === undefined || (string(value.code) && ["open", "used", "ended"].includes(value.code))) &&
    typeof value.text === "string" &&
    Array.isArray(value.effects) &&
    value.effects.every((effect) => typeof effect === "string") &&
    time(value.expiresAt) &&
    string(value.state) &&
    ["pending", "ready", "denied", "cancelled", "stale", "expired", "consumed"].includes(value.state) &&
    (value.run === undefined ||
      (isRecord(value.run) &&
        ["starts", "started", "waits", "retries", "failed", "byHand"].includes(String(value.run.state)) &&
        (value.run.why === null || typeof value.run.why === "string") &&
        String(value.run.url).startsWith("https://github.com/"))) &&
    Array.isArray(value.rows) &&
    value.rows.every(
      (row: unknown) =>
        isRecord(row) &&
        string(row.id) &&
        string(row.kind) &&
        ["approval", "verification", "signed-check"].includes(row.kind) &&
        typeof row.label === "string" &&
        typeof row.answered === "boolean" &&
        (row.validUntil === null || time(row.validUntil)) &&
        (row.nonce === null || string(row.nonce)) &&
        (row.again === undefined || row.again === true) &&
        Array.isArray(row.actions) &&
        row.actions.every((action) => ["approve", "deny", "verify", "attest"].includes(action)),
    ) &&
    unique(value.rows)
  );
}

export interface Device {
  id: string;
  label: string;
  expiresAt: number | null;
}
function devices(value: unknown): value is Device[] {
  return (
    Array.isArray(value) &&
    value.every(
      (d: unknown) =>
        isRecord(d) && string(d.id) && string(d.label) && (d.expiresAt === null || time(d.expiresAt)),
    ) &&
    unique(value)
  );
}

const api = "/api/identity/";
const protectedApi = "/op/passkey/identity/";
/** kitshn said no and why, and changed nothing. Views show the message as it is. */
export class Refusal extends Error {
  /** The reason as a word of the contract, if kitshn gave one. */
  readonly reason: string | null;
  constructor(message: string, reason: string | null = null) {
    super(message);
    this.reason = reason;
  }
}
/** The refusal in an answer of kitshn, or null when it refused nothing. */
export function refusedIn(body: unknown) {
  const message = refusalIn(body);
  const error = isRecord(body) && isRecord(body["error"]) ? body["error"] : {};
  return message === null
    ? null
    : new Refusal(message, typeof error["reason"] === "string" ? error["reason"] : null);
}
/** The login itself no longer counts, so whether an earlier send arrived stays open. */
export class SignedOut extends Refusal {}
/** The answer never left this page, such as when somebody closes the window of the passkey. */
export class NotSent extends Error {
  constructor(cause?: unknown) {
    super("Nothing was sent. Press again to answer.", { cause });
  }
}
/** Cloudflare asks for a login before it lets the call through, so kitshn never got it. */
class LoginNeeded extends NotSent {}
/** Another account answered than the one that this page belongs to. */
class OtherAccount extends Error {}
/** Why this page has no login: it ended, this browser has another account now, or kitshn did not answer. */
export type NoLogin = "ended" | "other-account" | "offline";
export function noLogin(error: unknown): NoLogin {
  const reason = error instanceof SignedOut ? error.reason : null;
  if (error instanceof OtherAccount || reason === "another-account") return "other-account";
  return error instanceof LoginNeeded || reason === "signed-out" ? "ended" : "offline";
}
/** Whether Cloudflare has to ask first, in a window of its own. */
export const needsWindow = (error: unknown) => error instanceof LoginNeeded;
/** Whether only a new passkey login helps, and the call with the old one recorded nothing. */
export const needsPasskey = (error: unknown) =>
  error instanceof LoginNeeded ||
  (error instanceof Refusal &&
    (error.reason === "passkey-too-old" || error.reason === "passkey-from-before"));
/** What a view says about an error: the reason of kitshn, or its own text while the result is unknown. */
export function reasonFor(error: unknown, unknown: string) {
  // The native side of Kitshn Desktop throws its text for a person as it is.
  const text = error instanceof Refusal ? error.message : typeof error === "string" ? error : "";
  return text === "" ? unknown : text;
}

// Mutations never go through a redirect. A caller sends one again only after `needsPasskey`.
async function post(path: string, body: unknown, signal: AbortSignal) {
  signal.throwIfAborted();
  signal = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
  const result = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    mode: "same-origin",
    credentials: "same-origin",
    cache: "no-store",
    redirect: "manual",
    signal,
  });
  if (isRedirectResponse(result)) throw new LoginNeeded();
  checkPlan(result);
  // The passkey has a sign-in of its own, which says nothing about this one.
  if (!path.startsWith(protectedApi)) noteSignIn(result);
  noteServerIdentity(result.headers.get("Kitshn-Identity"), result.ok);
  if ([401, 403, 409].includes(result.status)) {
    const refused = refusedIn(await result.json().catch(() => null));
    if (result.status !== 409) throw new SignedOut(refused?.message ?? "", refused?.reason);
    if (refused) throw refused;
  }
  check(result.ok && !result.redirected);
  const data: unknown = await result.json();
  signal.throwIfAborted();
  check(isRecord(data));
  return data;
}

export async function passkeyLogin(signal: AbortSignal) {
  await identityLogin("passkey", signal);
  const ready = await fetch(protectedApi + "ready", {
    mode: "same-origin",
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
    signal,
  });
  checkPlan(ready);
  check(ready.ok && !ready.redirected);
}

/** A passkey login of Cloudflare counts for ten minutes, and the call needs a moment to get there. */
export const COUNTS_MS = 9 * 60_000;

type Queue = Awaited<ReturnType<Identity["inbox"]>>;
/** The next read waits this long for the one before it. A phone that wakes up can hold a read that never ends. */
const READ_WAIT_MS = 3_000;
/** More reads than a person and their requests can cause. From then on each one waits, and those that come meanwhile share it. */
export const MANY_READS = { within: 10_000, most: 12, gap: 2_000 };
/** Changes of the map that come closer together than this share one look. */
export const JOIN_MS = 2_000;
/** kitshn takes no more of them in one read. */
const OPENED_MAX = 50;
/** What the answer of this person to a request has to prove first. */
interface Need {
  readonly requestId: string;
  readonly rowId: string;
  readonly action: string;
  readonly requirements: readonly unknown[];
}
const needs = (value: unknown): readonly Need[] =>
  Array.isArray(value)
    ? value.filter(
        (need: unknown): need is Need =>
          isRecord(need) &&
          string(need.requestId) &&
          string(need.rowId) &&
          string(need.action) &&
          Array.isArray(need.requirements),
      )
    : [];

export class Identity {
  readonly account: Person;
  /** When this page last saw a passkey login of Cloudflare, which counts for ten minutes. */
  passkeyAt = 0;
  private expires: number;
  private readonly lifetime = new AbortController();
  private listeners = new Set<() => void>();
  private readonly lost: (why: NoLogin, asksFirst?: boolean) => void;
  private timer?: ReturnType<typeof setTimeout>;
  private socket?: ReturnType<typeof connectLive>;

  constructor(account: Person, expires: number, lost: Identity["lost"]) {
    this.account = account;
    this.expires = expires;
    this.lost = lost;
  }

  static async connect(signal: AbortSignal, lost: Identity["lost"], expected?: Person, viewer?: string) {
    check(identityEnabled());
    let login;
    try {
      login = await post(api + "refresh", {}, signal);
    } catch (error) {
      if (!(error instanceof SignedOut)) throw error;
      login = await post(api + "capabilities", { version: 1 }, signal).catch((refused: unknown) => {
        if (noLogin(refused) !== "other-account") throw refused;
        // Another tab signed this browser in meanwhile. If it was the same person, that login is theirs.
        return post(api + "refresh", {}, signal);
      });
    }
    const account = person(login.person);
    if (
      (viewer && viewer !== account.member) ||
      (expected && JSON.stringify(expected) !== JSON.stringify(account))
    )
      throw new OtherAccount();
    check(time(login.expiresAt) && login.expiresAt > Date.now());
    return new Identity(account, login.expiresAt, lost);
  }

  /** Ends the login that another account left in this browser, and begins one for the account of now. */
  static async replace(signal: AbortSignal) {
    person((await post(api + "capabilities", { version: 1, replace: true }, signal)).person);
  }

  start() {
    const unseen = whenVisible(() => {
      if (!this.lifetime.signal.aborted) this.invalidate();
    }, mapRequestsWait);
    const looks = joined(unseen.run, JOIN_MS);
    this.lifetime.signal.addEventListener("abort", () => {
      looks.cancel();
      unseen.cancel();
    });
    this.socket = connectLive({
      url: liveUrl(location, api + "events"),
      // A change of the map can end any request here. What is about a request itself never waits.
      onMessage: (message) => (isRecord(message) && message.map === true ? looks.run() : looks.now()),
      onStatus: (status) => {
        if (status !== "connecting") looks.now();
      },
    });
    this.schedule();
    window.addEventListener("focus", this.renew);
  }
  private renew = () => {
    // Access may rotate on another tab. Never create a login during renewal.
    void this.refresh(this.lifetime.signal).catch(() => this.invalidate());
  };
  private schedule() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.expire("ended"), Math.max(0, this.expires - Date.now()));
  }
  close() {
    window.removeEventListener("focus", this.renew);
    this.lifetime.abort();
    clearTimeout(this.timer);
    this.socket?.close();
    this.listeners.clear();
  }
  private expire(why: NoLogin, asksFirst = false) {
    if (this.lifetime.signal.aborted) return;
    this.close();
    this.lost(why, asksFirst);
  }
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };
  invalidate = () => this.listeners.forEach((fn) => fn());

  private assertAccount(data: Record<string, unknown>) {
    try {
      if (JSON.stringify(person(data.person)) !== JSON.stringify(this.account)) throw new OtherAccount();
    } catch (error) {
      this.expire(noLogin(error));
      throw error;
    }
  }
  async send(route: string, body: unknown, signal: AbortSignal, protectedRoute = false) {
    if (this.expires <= Date.now()) this.expire("ended");
    const active = AbortSignal.any([this.lifetime.signal, signal]);
    try {
      return await holdWhile(post((protectedRoute ? protectedApi : api) + route, body, active));
    } catch (error) {
      const asksFirst = needsWindow(error);
      const reads = route === "refresh" || route === "inbox" || route.startsWith("sharing/");
      if (reads && !protectedRoute && (error instanceof SignedOut || asksFirst))
        this.expire(noLogin(error) === "other-account" ? "other-account" : "ended", asksFirst);
      throw error;
    }
  }
  async refresh(signal: AbortSignal) {
    this.signedIn(await this.send("refresh", {}, signal));
  }
  /** Every answer that names its person says so again, and a page never goes on with that of somebody else. */
  signedIn(login: Record<string, unknown>) {
    this.lifetime.signal.throwIfAborted();
    // An older kitshn names nobody here, for a moment during an update. That says nothing about the login.
    check(isRecord(login.person));
    this.assertAccount(login);
    check(time(login.expiresAt) && login.expiresAt > Date.now());
    this.expires = login.expiresAt;
    this.schedule();
  }
  /** When the last reads began. */
  private began: number[] = [];
  /** No fault of the page may read without end: each read costs the plan of whoever owns this kitshn. */
  private calm(): Promise<void> | undefined {
    this.began = this.began.filter((at) => at > Date.now() - MANY_READS.within);
    const wait = this.began.length < MANY_READS.most ? 0 : this.began.at(-1)! + MANY_READS.gap - Date.now();
    this.began.push(Date.now() + Math.max(0, wait));
    return wait > 0 ? new Promise((done) => setTimeout(done, wait)) : undefined;
  }
  private reading: Promise<unknown> = Promise.resolve();
  private next: { readonly opened: Set<string>; readonly result: Promise<Queue> } | undefined;
  /**
   * The queue, from a read that starts after this call. The page never sends two of these at the same moment: whoever
   * asks during a read shares the one after it. `opened`: those that have to be in the answer, also when they are over.
   */
  load = (...opened: readonly (string | undefined)[]): Promise<Queue> => {
    if (!this.next) {
      const wanted = new Set<string>();
      const result = this.reading.then(async () => {
        const wait = this.calm();
        if (wait) await wait;
        this.next = undefined;
        return this.inbox([...wanted]);
      });
      // Whoever asks drops the answer of an older read that comes after a newer one.
      this.reading = this.reading.then(() =>
        Promise.race([result.catch(() => {}), new Promise((done) => setTimeout(done, READ_WAIT_MS))]),
      );
      this.next = { opened: wanted, result };
    }
    for (const id of opened) if (id) this.next.opened.add(id);
    return this.next.result;
  };
  private async inbox(opened: readonly string[]) {
    const body = opened.length > 0 ? { opened: opened.slice(-OPENED_MAX) } : {};
    const data = await this.send("inbox", body, this.lifetime.signal);
    this.assertAccount(data);
    const { origin, installation, member } = this.account;
    check(data.origin === origin && data.installation === installation && data.member === member);
    const { requests, devices: list, moves } = data;
    check(
      Array.isArray(requests) &&
        requests.every((item): item is RequestView => request(item, installation)) &&
        unique(requests) &&
        devices(list),
    );
    return {
      origin,
      installation,
      member,
      requests,
      devices: list,
      /** Where the card or Folder of a request goes, by the request. An older kitshn sends none. */
      moves: isRecord(moves) ? moves : {},
      needs: needs(data.needs),
    };
  }
  async challenge(purpose: string, response: RequestResponse | null, extra: object, signal: AbortSignal) {
    const data = await this.send("challenge", { purpose, response, ...extra }, signal);
    check(
      data.purpose === purpose &&
        string(data.nonce) &&
        /^[\w-]{43}$/.test(data.nonce) &&
        time(data.expires) &&
        data.expires > Date.now(),
    );
    return { nonce: data.nonce, expires: data.expires };
  }
  /** Sends `body` with a passkey login. Call it from a press, so that the browser lets its window open. */
  async proves(route: string, body: unknown, signal: AbortSignal) {
    const earlier = Date.now() - this.passkeyAt < COUNTS_MS;
    if (!earlier) await passkeyLogin(signal);
    try {
      await this.send(route, body, signal, true);
    } catch (error) {
      this.passkeyAt = 0;
      if (!earlier || !needsPasskey(error)) throw error;
      // Nothing was recorded, so it goes out once more, after the window.
      await passkeyLogin(signal);
      await this.send(route, body, signal, true);
    }
    this.passkeyAt = Date.now();
  }
  async logout(signal: AbortSignal) {
    try {
      await this.refresh(signal);
      // Without a passkey login Cloudflare answers with its login page, and then there is nothing to sign out.
      const passkey = await this.send("logout", {}, signal, true).catch((error: unknown) =>
        needsWindow(error) ? { accepted: true } : null,
      );
      const result = await this.send("logout", {}, signal);
      check(result.accepted === true && passkey?.accepted === true);
    } finally {
      this.close();
    }
  }
}
