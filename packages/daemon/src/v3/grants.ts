// K-706: the grant table of this machine. The Worker pushes `placeGrantTable` from `@kitshn/core`; the daemon answers
// `check` for its plugins from it, so no plugin parses an Access token or evaluates a Wire. Only full-level, no-ask
// grants of persons and tokens reach this table; the `/op` middleware alone enforces `ops` and `asks` Wires.
import { atLeast, type CardId, type DaemonGrants, type Level, type ReachVerifier } from "@kitshn/core/client";
import { type JWTVerifyGetKey, createRemoteJWKSet, jwtVerify } from "jose";
import type { CardAccess } from "./protocol.ts";

/** A visitor that the daemon verified from the Access token of its request. */
export interface Visitor {
  readonly verifier: ReachVerifier;
  readonly externalId: string;
  /** K-1723: the token came from a passkey Access application. */
  readonly passkey: boolean;
}

export type GrantsListener = (changed: readonly CardId[]) => void;

export class GrantTable {
  #tables = new Map<CardId, DaemonGrants>();
  #hash: string | null = null;
  readonly #listeners = new Set<GrantsListener>();

  get hash() {
    return this.#hash;
  }

  /** Replaces the whole table and tells the listeners which cards changed. Returns those cards. */
  replace(tables: readonly DaemonGrants[], hash: string): readonly CardId[] {
    const next = new Map(tables.map((table) => [table.cardId, table]));
    if (next.size !== tables.length) throw new Error("the grant table names a card twice");
    const changed = [...new Set([...this.#tables.keys(), ...next.keys()])].filter(
      (cardId) => JSON.stringify(this.#tables.get(cardId)) !== JSON.stringify(next.get(cardId)),
    );
    this.#tables = next;
    this.#hash = hash;
    if (changed.length > 0) for (const listener of this.#listeners) listener(changed);
    return changed;
  }

  onChange(listener: GrantsListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** The number of cards that the table names. */
  get size(): number {
    return this.#tables.size;
  }

  get(cardId: CardId): DaemonGrants | null {
    return this.#tables.get(cardId) ?? null;
  }

  /** A card is on this machine when the Worker placed it: the table names every card of the place. */
  has(cardId: CardId): boolean {
    return this.#tables.has(cardId);
  }

  /** A card that the table does not name gets nothing: the Worker has not placed it on this machine. */
  check(cardId: CardId, visitor: Visitor | null, level: Level): boolean {
    const table = this.#tables.get(cardId);
    if (table === undefined) return false;
    if (table.public && level === "view") return true;
    if (visitor === null) return false;
    return table.rows.some(
      (row) =>
        row.verifier === visitor.verifier &&
        row.externalId === visitor.externalId &&
        atLeast(row.level, level) &&
        (!row.needsPasskey || visitor.passkey),
    );
  }
}

/** The Access settings of this machine's cards, as the Worker pushes them. */
export class AccessTable {
  teamDomain: string | null = null;
  #cards = new Map<CardId, CardAccess["audiences"]>();

  replace(teamDomain: string, cards: readonly CardAccess[]) {
    this.teamDomain = teamDomain;
    this.#cards = new Map(cards.map((card) => [card.cardId, card.audiences]));
  }

  audiences(cardId: CardId): CardAccess["audiences"] {
    return this.#cards.get(cardId) ?? [];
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

/**
 * Verifies the Access token of a request to a card. A person token has an `email`; a service token has the client
 * id as `common_name` and no email. Returns null for a missing or invalid token.
 */
export async function verifyVisitor(
  access: AccessTable,
  cardId: CardId,
  headers: Readonly<Record<string, string>>,
  keys: (teamDomain: string) => JWTVerifyGetKey = accessKeys,
): Promise<Visitor | null> {
  const token = Object.entries(headers).find(([name]) => name.toLowerCase() === ACCESS_TOKEN_HEADER)?.[1];
  const audiences = access.audiences(cardId);
  if (token === undefined || access.teamDomain === null || audiences.length === 0) return null;
  let payload;
  try {
    ({ payload } = await jwtVerify(token, keys(access.teamDomain), {
      issuer: `https://${access.teamDomain}`,
      audience: audiences.map((audience) => audience.aud),
    }));
  } catch {
    return null;
  }
  const tokenAudiences = typeof payload.aud === "string" ? [payload.aud] : (payload.aud ?? []);
  const passkey = audiences.some((audience) => audience.passkey && tokenAudiences.includes(audience.aud));
  const email = payload["email"];
  if (typeof email === "string" && email !== "")
    return { verifier: "person", externalId: email.toLowerCase(), passkey };
  const clientId = payload["common_name"];
  if (typeof clientId === "string" && clientId !== "")
    return { verifier: "token", externalId: clientId, passkey: false };
  return null;
}
