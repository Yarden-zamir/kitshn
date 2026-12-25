// K-706: the grant table of this machine. The Worker pushes `placeGrantTable` from `@kitshn/core`; the daemon answers
// `check` for its plugins from it, so no plugin parses an Access token or evaluates a Wire. Only full-level, no-ask
// grants of persons, tokens and places reach `check`. Client permissions stay separate from visitor access.
import {
  EMAIL_PATTERN,
  ACCOUNT_SLOT_ID,
  accessPathOrder,
  atLeast,
  externalCapability,
  isAccountUseOp,
  type CardId,
  type ClientGrant,
  type ClientGrants,
  type DaemonGrants,
  type DaemonVerifier,
  type GrantRow,
  type Level,
  type ReachVerifier,
} from "@kitshn/core/client";
import { createHash } from "node:crypto";
import { type AttestPayload, attestedExternalId, attestedGroupName } from "@kitshn/core/attest";
import { type JWTPayload, type JWTVerifyGetKey, createRemoteJWKSet, jwtVerify } from "jose";
import { doorOp, type CardAccess, type Checked, type PlaceClient } from "./protocol.ts";

/** One concrete slot op: `accounts.use.<slotId>`, never the `accounts.use.*` pattern of a Wire. */
export const ACCOUNT_USE_OP = new RegExp(`^accounts\\.use\\.${ACCOUNT_SLOT_ID.source.slice(1, -1)}$`);

/** A visitor that the daemon verified from the Access token of its request. */
export interface Visitor {
  readonly verifier: DaemonVerifier;
  readonly externalId: string;
  /** K-1723: the token came from a passkey Access application. */
  readonly passkey: boolean;
}

export type GrantsListener = (changed: readonly CardId[]) => void;

function changedCards<T>(
  before: ReadonlyMap<CardId, T>,
  after: ReadonlyMap<CardId, T>,
  also: (id: CardId) => boolean = () => false,
) {
  return [...new Set([...before.keys(), ...after.keys()])].filter(
    (id) => also(id) || JSON.stringify(before.get(id)) !== JSON.stringify(after.get(id)),
  );
}

/** The grant table of a card with what only the daemon reads (`CardGrants` of protocol.ts). */
export type PlacedGrants = DaemonGrants & {
  readonly siteRoute?: boolean;
  readonly tunnelHosts?: readonly string[];
};

export class GrantTable {
  authority = () => true;
  /** Read deadlines on the same clock that advances machine policy. */
  policyTime = () => Date.now();
  /** Worker time of the snapshot itself. Local wall time cannot prove that a change was observed. */
  policyIssuedAt = 0;
  policyRevision = 0;
  validUntil = Infinity;
  #tables = new Map<CardId, PlacedGrants>();
  #clients = new Map<CardId, ClientGrants>();
  /** The place of each machine's Access service token client id, as the Worker pushed it. */
  #places = new Map<string, CardId>();
  #hash: string | null = null;
  readonly #listeners = new Set<GrantsListener>();
  readonly #plugins = new Set<GrantsListener>();

  get hash() {
    return this.#hash;
  }

  /** Replaces the whole table and tells the listeners which cards changed. Returns those cards. */
  replace(
    tables: readonly PlacedGrants[],
    hash: string,
    places: readonly PlaceClient[] = [],
    validUntil = Infinity,
    issuedAt = 0,
    revision = 0,
  ): readonly CardId[] {
    const next = new Map<CardId, PlacedGrants>();
    const clients = new Map<CardId, ClientGrants>();
    for (const { clientGrants, ...table } of tables) {
      next.set(table.cardId, table);
      if (clientGrants && Number.isFinite(validUntil)) clients.set(table.cardId, clientGrants);
    }
    if (next.size !== tables.length) throw new Error("the grant table names a card twice");
    this.validUntil = validUntil;
    this.policyIssuedAt = issuedAt;
    this.policyRevision = revision;
    const before = this.#places;
    this.#places = new Map(places.map((place) => [place.clientId, place.placeId]));
    // Another machine with a new token changes only the cards that name one of the two.
    const moved = new Set<string>(
      [...before, ...this.#places].flatMap(([client, place]) =>
        before.get(client) === this.#places.get(client) ? [] : [client, place],
      ),
    );
    const changed = changedCards(this.#tables, next, (id) =>
      Boolean(next.get(id)?.rows.some((row) => row.verifier !== "person" && moved.has(row.externalId))),
    );
    // A client revocation must reach the plugin without closing unrelated visitor tunnels on this card.
    const pluginChanges = [...new Set([...changed, ...changedCards(this.#clients, clients)])];
    this.#tables = next;
    this.#clients = clients;
    this.#hash = hash;
    if (changed.length > 0) for (const listener of this.#listeners) listener(changed);
    if (pluginChanges.length > 0) for (const listener of this.#plugins) listener(pluginChanges);
    return changed;
  }

  onChange(listener: GrantsListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  onPluginChange(listener: GrantsListener): () => void {
    this.#plugins.add(listener);
    return () => this.#plugins.delete(listener);
  }

  clientGrants(plugin: string, cardId: CardId): ClientGrants | null {
    const capabilities = this.get(cardId)?.capabilities;
    if (!capabilities?.includes(externalCapability(plugin))) return null;
    const clients = this.#clients.get(cardId);
    if (!clients) return null;
    // A card can hold more than one external capability. The manager of an `accounts` card also reads its slots' uses.
    const accounts = capabilities.includes("accounts");
    return {
      paused: clients.paused,
      grants: clients.grants.filter(
        ({ op }) => op.startsWith(plugin + ".") || (accounts && isAccountUseOp(op)),
      ),
    };
  }

  /** Until when approvals open the port of this card for a person at one IP address (`doorOp`), or null. */
  doorEndsAt(cardId: CardId, externalId: string, ip: string): number | null {
    const clients = this.#clients.get(cardId);
    const now = this.policyTime();
    if (!clients || clients.paused || !(now < this.validUntil)) return null;
    const ends = clients.grants.flatMap((each) =>
      each.source === "wire" &&
      each.cardId === cardId &&
      each.externalId === externalId &&
      each.op === doorOp(ip) &&
      each.endsAt !== null &&
      now < each.endsAt
        ? [each.endsAt]
        : [],
    );
    return ends.length > 0 ? Math.max(...ends) : null;
  }

  /**
   * Whether one of `externalIds` may spend `op` (`accounts.use.<slotId>`) on the `accounts` card `cardId` that `plugin`
   * manages, from the lease alone. Fails closed during a Pause, after the lease ran out, and without a current Wire
   * grant (`source: "wire"`) for exactly that op whose `endsAt` has not passed.
   */
  checkAccountGrant(
    plugin: string,
    cardId: CardId,
    op: string,
    externalIds: readonly string[],
    subjectId?: string,
  ): { readonly allowed: boolean; readonly reason: string | null; readonly grant?: ClientGrant } {
    const refuse = (reason: string) => ({ allowed: false, reason });
    if (!ACCOUNT_USE_OP.test(op)) return refuse(`${op} is no accounts.use.<slotId> op`);
    const capabilities = this.get(cardId)?.capabilities;
    if (!capabilities) return refuse("the card is not placed on this machine");
    if (!capabilities.includes(externalCapability(plugin)) || !capabilities.includes("accounts"))
      return refuse("the card is outside this integration's accounts");
    const now = this.policyTime();
    if (!(now < this.validUntil)) return refuse("the machine lease ran out; it waits for kitshn");
    const clients = this.#clients.get(cardId);
    if (!clients) return refuse("no current account policy for this card");
    if (clients.paused) return refuse("kitshn is paused");
    const ids = new Set(externalIds);
    const grant = clients.grants.find(
      (each) =>
        each.source === "wire" &&
        each.cardId === cardId &&
        each.op === op &&
        each.externalId !== undefined &&
        ids.has(each.externalId) &&
        (subjectId === undefined || !(each.excluded?.includes(subjectId) ?? false)) &&
        (each.endsAt === null || now < each.endsAt),
    );
    return grant ? { allowed: true, reason: null, grant } : refuse(`the caller holds no ${op} on this card`);
  }

  /**
   * `checkAccountGrant` for an attested subject: its own leaf (`<placeId>/<plugin>:<subject>`) or, with a `group`, the
   * deterministic Member set of its group (`grp-<sha>`), so a new subject of the group needs no Member row, while a
   * subject an owner removed from the set (`excluded`) stays refused and a `group` claim can never collide with a leaf
   * subject of the same name. The caller verifies the token and its audience first.
   */
  checkAttestedOp(
    plugin: string,
    cardId: CardId,
    op: string,
    payload: Pick<AttestPayload, "placeId" | "plugin" | "subject" | "group">,
  ): ReturnType<GrantTable["checkAccountGrant"]> {
    const subjectId = attestedExternalId(payload.placeId, payload.plugin, payload.subject);
    const ids = [subjectId];
    if (payload.group !== undefined) {
      const groupName = attestedGroupName(payload.placeId, payload.plugin, payload.group);
      const groupId = `grp-${createHash("sha256").update(groupName).digest("hex").slice(0, 40)}`;
      ids.push(groupId);
    }
    return this.checkAccountGrant(plugin, cardId, op, ids, subjectId);
  }

  /** The number of cards that the table names. */
  get size(): number {
    return this.authority() ? this.#tables.size : 0;
  }

  /** Every card that the table names. */
  all(): readonly PlacedGrants[] {
    return [...this.#tables.values()];
  }

  get(cardId: CardId): PlacedGrants | null {
    return this.authority() ? (this.#tables.get(cardId) ?? null) : null;
  }

  /** A card is on this machine when the Worker placed it: the table names every card of the place. */
  has(cardId: CardId): boolean {
    return this.get(cardId) !== null;
  }

  /**
   * A service token of a machine is that machine's place leaf, as the Worker resolves it (K-1714). Every other visitor
   * stays as Access proved it.
   */
  resolve(visitor: Visitor | null): Visitor | null {
    if (visitor?.verifier !== "token") return visitor;
    const placeId = this.#places.get(visitor.externalId);
    return placeId === undefined ? visitor : { verifier: "place", externalId: placeId, passkey: false };
  }

  /**
   * Whether the visitor reaches the card at `level`, and why not. A card that the table does not name gets nothing:
   * the Worker has not placed it on this machine.
   */
  check(
    cardId: CardId,
    visitor: Visitor | null,
    level: Level,
  ): Pick<Checked, "allowed" | "reason"> & { grant?: GrantRow } {
    const refuse = (reason: string) => ({ allowed: false, reason });
    const table = this.get(cardId);
    if (table === null) return refuse("the card is not placed on this machine");
    const rows = visitor
      ? table.rows.filter((row) => row.verifier === visitor.verifier && row.externalId === visitor.externalId)
      : [];
    const enough = rows.filter((row) => atLeast(row.level, level));
    const grant = enough.find((row) => !row.needsPasskey || visitor?.passkey);
    if (grant) return { allowed: true, reason: null, grant };
    if (table.public && level === "view") return { allowed: true, reason: null };
    if (visitor === null) return refuse("no valid visitor token");
    if (rows.length === 0) return refuse("the visitor holds no grant on this card");
    if (enough.length === 0) return refuse(`the visitor holds less than ${level}`);
    return refuse("this grant needs a passkey login");
  }
}

// A newer observation can admit newer logins without invalidating existing ones.
function preservesAccess(before: CardAccess["audiences"], after: CardAccess["audiences"]) {
  return (
    before === after ||
    (before.length === after.length &&
      before.every((old, i) => {
        const next = after[i]!;
        return (
          old.aud === next.aud &&
          old.passkey === next.passkey &&
          old.signedOutAt === next.signedOutAt &&
          old.passkeyAfter === next.passkeyAfter &&
          JSON.stringify(old.passkeyFor) === JSON.stringify(next.passkeyFor) &&
          (old.passkeyBefore ?? 0) <= (next.passkeyBefore ?? 0)
        );
      }))
  );
}

const sameLogins = (before: CardAccess | null | undefined, after: CardAccess | undefined) =>
  !!before &&
  !!after &&
  JSON.stringify(before.paths) === JSON.stringify(after.paths) &&
  preservesAccess(before.audiences, after.audiences);

export interface AccessRules {
  readonly teamDomain: string | null;
  readonly card: CardAccess | null;
}

/** The Access settings of this machine's cards, as the Worker pushes them. */
export class AccessTable {
  teamDomain: string | null = null;
  readonly #listeners = new Set<GrantsListener>();
  onChange(listener: GrantsListener) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
  #cards = new Map<CardId, CardAccess>();
  requestCheck?: () => void;
  #pending: Promise<void> | undefined;
  #wake: (() => void) | undefined;

  async recheck(issued: number) {
    if (!this.requestCheck) return;
    if (!this.#pending) {
      // Access timestamps have one-second precision. Observe the policy after the issuance second.
      this.#pending = new Promise<void>((resolve) => {
        const send = setTimeout(
          () => this.requestCheck?.(),
          Math.max(0, (issued + 1) * 1000 - Date.now() + 100),
        );
        const timeout = setTimeout(() => this.#wake?.(), 5000);
        this.#wake = () => {
          clearTimeout(send);
          clearTimeout(timeout);
          this.#wake = undefined;
          this.#pending = undefined;
          resolve();
        };
      });
    }
    await this.#pending;
  }

  replace(teamDomain: string | null, cards: readonly CardAccess[]) {
    const next = new Map<CardId, CardAccess>();
    // Duplicate cards leave no authoritative set of audiences.
    for (const card of cards)
      next.set(
        card.cardId,
        next.has(card.cardId)
          ? { cardId: card.cardId, audiences: [] }
          : card.paths
            ? { ...card, paths: card.paths.toSorted(accessPathOrder) }
            : card,
      );
    const changed = changedCards(this.#cards, next, () => teamDomain !== this.teamDomain);
    if (teamDomain === this.teamDomain && changed.length === 0) return;
    const removed = changed.filter(
      (id) => teamDomain !== this.teamDomain || !sameLogins(this.#cards.get(id), next.get(id)),
    );
    this.teamDomain = teamDomain;
    this.#cards = next;
    this.#wake?.();
    if (removed.length) for (const listener of this.#listeners) listener(removed);
  }

  audiences(cardId: CardId): CardAccess["audiences"] {
    return this.#cards.get(cardId)?.audiences ?? [];
  }

  /** What the logins of a card depend on, for a stream that goes on in the next version of the daemon. */
  rulesOf(cardId: CardId): AccessRules {
    return { teamDomain: this.teamDomain, card: this.#cards.get(cardId) ?? null };
  }

  /** Whether a login that counted under `rules` still does. */
  keeps(cardId: CardId, { teamDomain, card }: AccessRules): boolean {
    const now = this.#cards.get(cardId);
    // A card without a login of its own had none to lose.
    return teamDomain === this.teamDomain && ((card === null && now === undefined) || sameLogins(card, now));
  }

  /** K-414: the client id of the hook token that kitshn's Sites use to call the card, or null. */
  hookClientId(cardId: CardId): string | null {
    return this.#cards.get(cardId)?.hookClientId ?? null;
  }

  paths(cardId: CardId) {
    return this.#cards.get(cardId)?.paths ?? [];
  }
}

const remoteKeys = new Map<string, JWTVerifyGetKey>();
/** The signing keys of an Access team, fetched once and cached by jose until a new key id comes. */
export const accessKeys = (teamDomain: string): JWTVerifyGetKey => {
  let keys = remoteKeys.get(teamDomain);
  if (keys === undefined) {
    keys = createRemoteJWKSet(new URL(`https://${teamDomain}/cdn-cgi/access/certs`));
    remoteKeys.set(teamDomain, keys);
  }
  return keys;
};

export const ACCESS_TOKEN_HEADER = "cf-access-jwt-assertion";

function cutoff(entry: CardAccess["audiences"][number], email: string) {
  if (!entry.passkeyFor) return entry.passkeyAfter;
  if (
    entry.passkey ||
    entry.passkeyAfter !== undefined ||
    !entry.passkeyFor.emails.includes(email.toLowerCase())
  )
    return undefined;
  return entry.passkeyFor.after;
}

function provesPasskey(audiences: CardAccess["audiences"], payload: JWTPayload, email: string): boolean {
  // jose accepts any overlap. Proof must identify one application and one rule for it.
  const tags = typeof payload.aud === "string" ? [payload.aud] : (payload.aud ?? []);
  if (tags.length !== 1) return false;
  const matches = audiences.filter(({ aud }) => aud === tags[0]);
  if (matches.length !== 1) return false;
  const entry = matches[0]!;
  const { passkeyBefore } = entry;
  const passkeyAfter = cutoff(entry, email);
  if (passkeyAfter === undefined) return entry.passkey && !entry.passkeyFor && passkeyBefore === undefined;
  const { iat, exp } = payload;
  const now = Math.floor(Date.now() / 1000);
  return (
    iat !== undefined &&
    Number.isSafeInteger(iat) &&
    iat > passkeyAfter &&
    passkeyBefore !== undefined &&
    iat < passkeyBefore &&
    iat <= now &&
    exp !== undefined &&
    Number.isSafeInteger(exp) &&
    exp > now &&
    EMAIL_PATTERN.test(email) &&
    (payload["common_name"] === undefined || payload["common_name"] === "")
  );
}

/** Who a verified token names under the current logins of the card. Null: nobody, or they signed out since. */
function visitorOf(access: AccessTable, cardId: CardId, payload: JWTPayload) {
  const audiences = access.audiences(cardId);
  const { email, common_name: clientId } = payload;
  if (typeof email === "string" && email !== "") {
    if (audiences.some(({ signedOutAt = 0 }) => (payload.iat ?? 0) < signedOutAt)) return null;
    return {
      verifier: "person" as const,
      externalId: email.toLowerCase(),
      passkey: provesPasskey(audiences, payload, email),
    };
  }
  if (typeof clientId === "string" && clientId !== "")
    return { verifier: "token" as const, externalId: clientId, passkey: false };
  return null;
}

/** The visitor of a token that `verifyVisitor` took before, now that the logins of the card changed. */
export function visitorAgain(access: AccessTable, cardId: CardId, payload: JWTPayload): Visitor | null {
  const tags = [payload.aud].flat();
  const counts =
    payload.iss === `https://${access.teamDomain}` &&
    (payload.exp ?? Infinity) > Date.now() / 1000 &&
    access.audiences(cardId).some(({ aud }) => tags.includes(aud));
  return counts ? visitorOf(access, cardId, payload) : null;
}

/**
 * Verifies the Access token of a request to a card. A person token has an `email`; a service token has the client
 * id as `common_name` and no email. Returns null for a missing or invalid token.
 */
export async function verifyVisitor(
  access: AccessTable,
  cardId: CardId,
  headers: Readonly<Record<string, string>>,
  keys: (teamDomain: string) => JWTVerifyGetKey = accessKeys,
): Promise<(Visitor & { readonly verifier: ReachVerifier }) | null> {
  const token = Object.entries(headers).find(([name]) => name.toLowerCase() === ACCESS_TOKEN_HEADER)?.[1];
  const audiences = access.audiences(cardId);
  const team = access.teamDomain;
  if (token === undefined || team === null || audiences.length === 0) return null;
  let payload;
  try {
    ({ payload } = await jwtVerify(token, keys(team), {
      issuer: `https://${team}`,
      audience: audiences.map((audience) => audience.aud),
    }));
  } catch {
    return null;
  }
  const stillValid = () => access.teamDomain === team && preservesAccess(audiences, access.audiences(cardId));
  if (!stillValid()) return null;
  const email = payload["email"];
  if (visitorOf(access, cardId, payload) === null) return null;
  if (typeof email === "string" && email !== "") {
    const tags = typeof payload.aud === "string" ? [payload.aud] : payload.aud;
    const observed = () =>
      tags?.length === 1 ? access.audiences(cardId).find((a) => a.aud === tags[0]) : undefined;
    const entry = observed();
    const after = entry && cutoff(entry, email);
    if (
      entry?.passkeyBefore !== undefined &&
      after !== undefined &&
      payload.exp !== undefined &&
      payload.iat !== undefined &&
      Number.isSafeInteger(payload.iat) &&
      payload.iat > after &&
      payload.iat >= entry.passkeyBefore &&
      payload.iat <= Math.floor(Date.now() / 1000) &&
      !payload["common_name"]
    ) {
      // A concurrent login may have joined a check started in its issuance second.
      // Retry once only if the observation advanced but still stopped short of this token.
      let before = entry.passkeyBefore;
      for (let attempt = 0; attempt < 2; attempt++) {
        await access.recheck(payload.iat);
        if (payload.exp <= Date.now() / 1000 || !stillValid()) return null;
        const latest = observed()?.passkeyBefore;
        if (latest === undefined || latest <= before || latest > payload.iat) break;
        before = latest;
      }
    }
  }
  return visitorOf(access, cardId, payload);
}
