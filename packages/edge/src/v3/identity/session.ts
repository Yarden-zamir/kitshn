import { createHash, randomBytes } from "node:crypto";
import { isPrivateOrigin, type OpError, type Refusal } from "@kitshn/core";
import type { SignedOut } from "../kernel/openers.ts";
import type { StartedBy } from "../requests/authority.ts";
import { base64url, jwtVerify, type JWTVerifyGetKey } from "jose";
import { isTokenError } from "../access-token.ts";

export const randomId = () => randomBytes(32).toString("base64url");
export const digest = (text: string) => createHash("sha256").update(text).digest("base64url");
/** The only way to refuse: with a reason of `refusal.ts` in core. */
export class Refused extends Error {
  constructor(readonly refusal: Refusal) {
    super(refusal.reason);
  }
}
/** What the call itself says, where a review of it asked. */
export class CallRefused extends Error {
  constructor(readonly error: OpError) {
    super(error.message);
  }
}
/** Goes on only if `condition` holds. Otherwise the person reads `refusal`. */
export function allow(condition: unknown, refusal: Refusal): asserts condition {
  if (!condition) throw new Refused(refusal);
}
/** For a message that no current client of kitshn sends. */
export function wellFormed(condition: unknown): asserts condition {
  allow(condition, { reason: "malformed" });
}
/** Runs a decoder of a body. Whatever it throws means a malformed body, and nothing else does. */
export function decoded<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof Refused) throw error;
    throw new Refused({ reason: "malformed" });
  }
}
/** For what cannot fail unless something changed between two steps of kitshn itself. */
export function steady(condition: unknown): asserts condition {
  allow(condition, { reason: "interrupted" });
}
export const accessWindow = 600_000;

export interface Authority {
  readonly installation: string;
  readonly origin: string;
  readonly issuer: string;
  readonly adminAudience: string;
  readonly passkeyAudience: string;
  readonly keys: JWTVerifyGetKey;
  // Read the current person leaf and membership generation. Apply cutoff in milliseconds.
  person(email: string, issued: number): { member: string; generation: string } | null;
  // Version must change on trust revocation or replacement, including restoration after drift.
  trustVersion(): string;
  preparePolicy?(): Promise<void>;
  // Planning may keep an existing route pending during a provider outage.
  // Only passkeyPolicyConfirmed can authorize proof or an enrollment.
  passkeyPolicyPossible?(): boolean;
  passkeyPolicyConfirmed(): boolean;
  // A passkey login from before this time (ms) proves nothing (`passkey-trust.ts`). Missing: each one counts.
  passkeyTrustedFrom?(): number;
}
export type IdentityStore = Pick<DurableObjectStorage, "sql" | "transactionSync">;
type Login = {
  id: string;
  handle_hash: string;
  digest: string;
  member: string;
  email: string;
  authority: string;
  issued: number;
  expires: number;
  device: string | null;
  active: number;
  /** What the login calls itself, such as "Chrome on a Mac". A hint, never a proof. */
  name: string;
};
export type Session = Pick<Login, "id" | "member" | "expires" | "device">;
const publicSession = ({ id, member, expires, device }: Login): Session => ({ id, member, expires, device });

/** Every login that ends, and every sign-in at Cloudflare that ends with them. */
export interface Ending extends SignedOut {
  readonly signIns: readonly Login[];
}
/** What `auth_signouts` holds for the passkey sign-ins of a person: when it says that they ran out, all of them did. */
const passkeysOf = (member: string) => digest("passkeys:" + member);
/**
 * Whether a passkey sign-in is from before this person last signed a login out. It names no login, so nobody can say
 * whose it is. One that comes with a login that goes on still counts: Cloudflare gives that browser no newer one before
 * the old one runs out, ten minutes after it began.
 */
export function passkeyEnded(
  sql: SqlStorage,
  { member, issued, handle }: { member: string; issued: number; handle: string | undefined },
  now: number,
): boolean {
  const [ended] = sql
    .exec<{ expires: number }>(
      "SELECT expires FROM auth_signouts WHERE digest=? AND expires>?",
      passkeysOf(member),
      now,
    )
    .toArray();
  // Cloudflare says it in whole seconds, by a clock that can be a second ahead.
  if (ended === undefined || issued > ended.expires - accessWindow) return false;
  return (
    handle === undefined ||
    sql
      .exec(
        `SELECT 1 FROM auth_sessions WHERE handle_hash=? AND active=1 AND member=?
          AND digest NOT IN (SELECT digest FROM auth_signouts)`,
        digest(handle),
        member,
      )
      .toArray().length === 0
  );
}

export class Sessions {
  constructor(
    readonly store: IdentityStore,
    readonly auth: Authority,
    readonly now: () => number = Date.now,
  ) {
    const url = new URL(auth.origin);
    allow(
      isPrivateOrigin(url) &&
        url.origin === auth.origin &&
        auth.installation &&
        auth.adminAudience &&
        auth.adminAudience !== auth.passkeyAudience,
      { reason: "setup" },
    );
  }
  get sql() {
    return this.store.sql;
  }
  private subject(email: string, issued: number) {
    const a = this.auth;
    const person = a.person(email, issued);
    allow(person?.member && person.generation && a.trustVersion(), { reason: "signed-out" });
    return {
      member: person.member,
      authority: digest(
        JSON.stringify([
          a.installation,
          a.origin,
          a.issuer,
          a.adminAudience,
          a.passkeyAudience,
          email,
          person.generation,
          a.trustVersion(),
        ]),
      ),
    };
  }
  /**
   * Who has this Member now. It changes when somebody else gets it, also with the same ID and address, and stays when the
   * person signs in again. null: nobody signs in as it.
   */
  holder(member: string): string | null {
    const [row] = this.sql
      .exec<{ email: string }>(
        "SELECT external_id AS email FROM members WHERE id=? AND verifier='person'",
        member,
      )
      .toArray();
    const person = row && this.auth.person(row.email, this.now());
    return person?.member === member ? digest(person.generation).slice(0, 16) : null;
  }
  /** Resolve enrollment eligibility for a different person without authenticating as them. */
  keyAuthority(member: string): string | null {
    const row = this.sql
      .exec<{ external_id: string }>(
        "SELECT external_id FROM members WHERE id=? AND verifier='person'",
        member,
      )
      .toArray()[0];
    if (!row) return null;
    try {
      const subject = this.subject(row.external_id, this.now());
      return subject.member === member ? subject.authority : null;
    } catch (error) {
      if (error instanceof Refused) return null;
      throw error;
    }
  }
  /** Whether what this person did then still counts: nobody signed everything out since, and it is the same person. */
  standsSince(member: string, at: number): boolean {
    const [row] = this.sql
      .exec<{ email: string }>(
        "SELECT external_id AS email FROM members WHERE id=? AND verifier='person'",
        member,
      )
      .toArray();
    try {
      return !!row && this.subject(row.email, at).member === member;
    } catch (error) {
      if (error instanceof Refused) return false;
      throw error;
    }
  }
  signedOut(hash: string) {
    return this.sql.exec("SELECT 1 FROM auth_signouts WHERE digest=?", hash).toArray().length !== 0;
  }
  private async verify(token: string, passkey: boolean) {
    const a = this.auth;
    const audience = passkey ? a.passkeyAudience : a.adminAudience;
    allow(audience, { reason: "setup" });
    const ended = { reason: passkey ? "passkey-too-old" : "signed-out" } as const;
    const { payload } = await jwtVerify(token, a.keys, {
      issuer: a.issuer,
      audience,
      algorithms: ["RS256"],
      currentDate: new Date(this.now()),
      requiredClaims: ["iat", "exp", "email"],
    }).catch((error: unknown) => {
      if (isTokenError(error)) throw new Refused(ended);
      throw error;
    });
    const signature = token.split(".")[2];
    allow(signature && base64url.encode(base64url.decode(signature)) === signature, ended);
    const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    const issued = Number(payload.iat) * 1000,
      expires = Number(payload.exp) * 1000;
    allow(
      aud.length === 1 &&
        typeof payload.email === "string" &&
        payload.email.trim() &&
        Number.isSafeInteger(issued) &&
        Number.isSafeInteger(expires) &&
        issued > 0 &&
        issued <= this.now() &&
        expires > this.now() &&
        (!passkey || expires - issued <= accessWindow),
      ended,
    );
    const email = payload.email.toLowerCase();
    return { email, issued, expires, digest: digest(token), ...this.subject(email, issued) };
  }
  async preparePlanning() {
    try {
      await this.auth.preparePolicy?.();
    } catch (error) {
      if (!(error instanceof Refused) || !this.auth.passkeyPolicyPossible) throw error;
    }
  }
  /**
   * Starts the look at the passkey login of Cloudflare, and nobody waits for it. A proof counts only with a look of the
   * last minute, so whoever needs one waits for `preparePlanning`.
   */
  lookAhead() {
    void this.preparePlanning().catch((error: unknown) =>
      console.error("v3 no look at the passkey login", error),
    );
  }
  canPlanPasskey() {
    return this.auth.passkeyPolicyPossible?.() ?? this.auth.passkeyPolicyConfirmed();
  }
  async passkey(token: string, session: string) {
    const evidence = await this.verify(token, true);
    await this.auth.preparePolicy?.();
    this.checkPasskey(evidence, session);
    return evidence;
  }
  checkPasskey(evidence: Awaited<ReturnType<Sessions["passkey"]>>, session: string) {
    const login = this.live(session);
    allow(evidence.member === login.member, { reason: "passkey-of-another" });
    allow(evidence.authority === login.authority, { reason: "another-account" });
    allow(this.auth.passkeyPolicyConfirmed(), { reason: "passkey-unconfirmed" });
    allow(evidence.issued >= (this.auth.passkeyTrustedFrom?.() ?? 0), { reason: "passkey-from-before" });
    allow(
      evidence.expires > this.now() &&
        !this.signedOut(evidence.digest) &&
        this.subject(evidence.email, evidence.issued).authority === login.authority,
      { reason: "passkey-too-old" },
    );
  }
  current(id: string): Session {
    return publicSession(this.live(id));
  }
  // Private authority state for challenge and proof validation. Never serialize this row.
  live(id: string): Login {
    const row = this.sql.exec<Login>("SELECT * FROM auth_sessions WHERE id=? AND active=1", id).toArray()[0];
    allow(row && row.issued <= this.now() && row.expires > this.now() && !this.signedOut(row.digest), {
      reason: "signed-out",
    });
    const current = this.subject(row.email, row.issued);
    allow(row.member === current.member && row.authority === current.authority, { reason: "signed-out" });
    if (row.device) this.key(row, row.device);
    return row;
  }
  key(login: Login, id: string) {
    const key = this.sql
      .exec<{ method: string; material: string; counter: number }>(
        "SELECT method,material,counter FROM verification_keys WHERE id=? AND member=? AND authority=? AND revoked=0",
        id,
        login.member,
        login.authority,
      )
      .toArray()[0];
    allow(key, { reason: "device-removed" });
    return key;
  }
  // Call lazily with the verified transport's Access assertion. Only a new login returns a handle.
  // A supplied handle must already exist. Never adopt a client-chosen value.
  async authenticate(
    token: string,
    handle?: string,
    onRenew?: (session: Session) => undefined,
    name = "Unknown device",
  ) {
    const verified = await this.verify(token, false);
    const secret = handle ?? randomId();
    const hash = digest(secret);
    return this.store.transactionSync(() => {
      allow(!this.signedOut(verified.digest) && verified.expires > this.now(), { reason: "signed-out" });
      const old = this.sql
        .exec<Login>("SELECT * FROM auth_sessions WHERE handle_hash=? AND active=1", hash)
        .toArray()[0];
      if (handle !== undefined) {
        // The login is good, and this browser is signed in as somebody else now.
        allow(!old || this.signedOut(old.digest) || old.member === verified.member, {
          reason: "another-account",
        });
        allow(
          old &&
            !this.signedOut(old.digest) &&
            old.member === verified.member &&
            old.authority === verified.authority,
          { reason: "signed-out" },
        );
        if (old.digest === verified.digest)
          return { session: publicSession(this.live(old.id)), handle: null };
        allow(
          verified.issued >= old.issued &&
            !this.sql
              .exec("SELECT 1 FROM auth_sessions WHERE handle_hash=? AND digest=?", hash, verified.digest)
              .toArray().length,
          { reason: "signed-out" },
        );
        if (old.device) this.key(old, old.device);
        // Cloudflare renewed the sign-in. The login stays the same one, with what it verified and answered. Only the
        // row that remembers the retired assertion gets another id.
        this.sql.exec("UPDATE auth_sessions SET active=0,id=? WHERE id=?", randomId(), old.id);
      } else steady(!old);
      const id = old?.id ?? randomId();
      this.sql.exec(
        `INSERT INTO auth_sessions(id,handle_hash,digest,member,email,authority,issued,expires,device,active,name)
        VALUES(?,?,?,?,?,?,?,?,?,1,?)`,
        id,
        hash,
        verified.digest,
        verified.member,
        verified.email,
        verified.authority,
        verified.issued,
        verified.expires,
        old?.device ?? null,
        old?.name ?? name,
      );
      const session = publicSession(this.live(id));
      if (old) steady(onRenew?.(session) === undefined);
      return { session, handle: handle === undefined ? secret : null };
    });
  }
  // Invoke with the authenticated assertion, even when this client never needed a protected session.
  async signOut(token: string, audience: "admin" | "passkey" = "admin", handle?: string) {
    const login = await this.verify(token, audience === "passkey");
    this.store.transactionSync(() => {
      this.sql.exec(
        "INSERT INTO auth_signouts VALUES(?,?) ON CONFLICT DO NOTHING",
        login.digest,
        login.expires,
      );
      if (handle && audience === "admin")
        this.sql.exec(
          "UPDATE auth_sessions SET active=0 WHERE handle_hash=? AND active=1 AND member=? AND authority=?",
          digest(handle),
          login.member,
          login.authority,
        );
    });
  }
  /** Ends the login of this browser, and no other one of its person. */
  leave(handle: string) {
    this.sql.exec("UPDATE auth_sessions SET active=0 WHERE handle_hash=? AND active=1", digest(handle));
  }
  /** The login behind `id`, for a request that keeps it. A renewed assertion stays the same login. */
  starter(id: string) {
    const { handle_hash, name, issued } = this.live(id);
    return { login: handle_hash, name, since: issued };
  }
  /** The live session of a login that `starter` named, or null when it ended. */
  liveLogin(login: string) {
    const row = this.sql
      .exec<Login>("SELECT * FROM auth_sessions WHERE handle_hash=? AND active=1", login)
      .toArray()[0];
    return row && row.expires > this.now() && !this.signedOut(row.digest) ? row : null;
  }
  /** Whose login a browser or program has now, or null when it has none that counts. */
  memberOf(handle: string): string | null {
    const login = this.liveLogin(digest(handle));
    try {
      return login && this.live(login.id).member;
    } catch (error) {
      if (error instanceof Refused) return null;
      throw error;
    }
  }
  /** Whether this device still proves the person of this login. */
  keeps(login: string, device: string): boolean {
    const live = this.liveLogin(login);
    try {
      return live !== null && !!this.key(live, device);
    } catch {
      return false;
    }
  }
  /**
   * The login that a call comes from, for a call that does not count on one: the one that it names, or else the only one
   * on its sign-in. One whose sign-in ran out still counts, because it renews.
   */
  sender(member: string, handle: string | undefined, signIn: string): StartedBy | undefined {
    const by = (column: "digest" | "handle_hash", value: string) =>
      this.sql
        .exec<Login>(`SELECT * FROM auth_sessions WHERE ${column}=? AND active=1`, value)
        .toArray()
        .filter((row) => row.member === member && !this.signedOut(row.digest));
    const named = handle === undefined ? [] : by("handle_hash", digest(handle));
    // A handle that kitshn does not know says nothing. No index for the sign-in: it would write one more row each time
    // that a login renews, and a call without a handle is rare.
    const [row, another] = named.length > 0 ? named : by("digest", signIn);
    return row && !another ? { login: row.handle_hash, name: row.name, since: row.issued } : undefined;
  }
  /** Whether this person signed in with a client that has logins, also one that ended lately. */
  hasLogins(member: string): boolean {
    return this.sql.exec("SELECT 1 FROM auth_sessions WHERE member=? LIMIT 1", member).toArray().length > 0;
  }
  /** Every sign-in at Cloudflare that a login used and that still works. A renewed one leaves the older one valid. */
  signIns(login: string): readonly Login[] {
    return this.sql
      .exec<Login>("SELECT * FROM auth_sessions WHERE handle_hash=? AND expires>?", login, this.now())
      .toArray()
      .filter((row) => !this.signedOut(row.digest));
  }
  /** Whether this login goes on, or can: one whose last sign-in ran out renews with the next one. */
  lives(login: string): boolean {
    return (
      this.signIns(login).length > 0 ||
      this.sql
        .exec(
          `SELECT 1 FROM auth_sessions WHERE handle_hash=? AND active=1
            AND digest NOT IN (SELECT digest FROM auth_signouts)`,
          login,
        )
        .toArray().length > 0
    );
  }
  /** Whether the login of this session goes on one of these sign-ins, so that it ends with them. */
  shares(id: string, signIns: readonly Login[]) {
    const { digest } = this.live(id);
    return signIns.some((each) => each.digest === digest);
  }
  /** This login, and the others that are on one of its sign-ins now, so that they end with it. */
  endsWith(login: string): readonly string[] {
    const others = this.sql
      .exec<{ login: string }>(
        `SELECT DISTINCT handle_hash AS login FROM auth_sessions WHERE active=1 AND handle_hash<>?
          AND digest IN (SELECT value FROM json_each(?))`,
        login,
        JSON.stringify(this.signIns(login).map(({ digest }) => digest)),
      )
      .toArray();
    return [login, ...others.map((each) => each.login)];
  }
  /**
   * What ends when somebody signs these logins out. `own`: the login that says it. It is among them only when its own
   * device goes, and then its sign-in stays. With another one that shares its sign-in it ends as well (`shares`).
   */
  ending(signedOut: readonly string[], member: string, own: string): Ending {
    const out = signedOut.filter((login) => login !== own);
    const signIns = out.flatMap((login) => this.signIns(login));
    const logins = [...new Set(out.flatMap((login) => this.endsWith(login)))].filter((each) => each !== own);
    if (out.length < signedOut.length) logins.push(own);
    const over = new Set(signIns.map(({ digest }) => digest));
    const stays = this.sql
      .exec<{ login: string }>(
        "SELECT handle_hash AS login FROM auth_sessions WHERE member=? AND active=1 AND expires>?",
        member,
        this.now(),
      )
      .toArray()
      .filter((each) => !logins.includes(each.login))
      .flatMap((each) => this.signIns(each.login).map((row) => row.digest))
      .filter((each) => !over.has(each));
    return { member, logins, stays, signIns };
  }
  /**
   * Ends them, and keeps their Access assertions from starting a new login. The logins never renew with another sign-in
   * either, also one whose last assertion ran out. The passkey sign-ins of this person end too (`passkeyEnded`).
   */
  end({ member, logins, signIns }: Pick<Ending, "member" | "logins" | "signIns">) {
    let ended = this.sql.exec(
      "UPDATE auth_sessions SET active=0 WHERE active=1 AND handle_hash IN (SELECT value FROM json_each(?))",
      JSON.stringify(logins),
    ).rowsWritten;
    for (const { digest, expires } of signIns)
      ended += this.sql.exec(
        "INSERT INTO auth_signouts VALUES(?,?) ON CONFLICT DO NOTHING",
        digest,
        expires,
      ).rowsWritten;
    // A sign-out that ends nothing more leaves the passkey sign-ins from after the first one.
    if (ended > 0)
      this.sql.exec(
        "INSERT INTO auth_signouts VALUES(?,?) ON CONFLICT(digest) DO UPDATE SET expires=excluded.expires",
        passkeysOf(member),
        this.now() + accessWindow,
      );
  }
  /** What these logins call themselves, in this order. */
  namesOf(logins: readonly string[]): readonly string[] {
    return this.sql
      .exec<{ name: string }>(
        `SELECT s.name FROM json_each(?) j JOIN auth_sessions s ON s.handle_hash=j.value AND s.active=1
          ORDER BY j.key`,
        JSON.stringify(logins),
      )
      .toArray()
      .map(({ name }) => name);
  }
  /** The logins that verify with this device, and end when somebody removes it. */
  loginsOf(device: string, member: string): readonly string[] {
    return this.sql
      .exec<{ login: string }>(
        "SELECT handle_hash AS login FROM auth_sessions WHERE active=1 AND device=? AND member=? ORDER BY rowid",
        device,
        member,
      )
      .toArray()
      .map(({ login }) => login);
  }
  revokeKey(session: string, id: string) {
    const login = this.live(session);
    this.key(login, id);
    this.sql.exec("UPDATE verification_keys SET revoked=1 WHERE id=?", id);
  }
  nextExpiry() {
    return this.sql
      .exec<{ due: number | null }>(
        `SELECT min(due) AS due FROM (
      SELECT min(expires) AS due FROM auth_signouts UNION ALL SELECT min(expires) FROM auth_sessions
      UNION ALL SELECT min(expires) FROM verification_challenges UNION ALL SELECT min(expires) FROM verification_proofs
    )`,
      )
      .one().due;
  }
  sweep() {
    for (const table of [
      "auth_sessions",
      "auth_signouts",
      "verification_challenges",
      "verification_proofs",
    ]) {
      this.sql.exec(
        `DELETE FROM ${table} WHERE rowid IN
        (SELECT rowid FROM ${table} WHERE expires<=? ORDER BY expires LIMIT 32)`,
        this.now(),
      );
    }
  }
}
