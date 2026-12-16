// Plugin attestations (docs/v3/architecture.md section 1.3): a daemon signs, with its machine key, a short-lived token
// that names one subject of one local plugin, such as `t3:thread-abc`. The Worker then treats the call as the leaf
// `(place, "<placeId>/<plugin>:<subject>")`. That leaf never inherits the grants of the machine's own place leaf.
// Pure: the daemon and the Worker both import this file.
import { signText, verifyText, type MachinePrivateKey } from "./machine.ts";

/** The header that carries an attestation on `/op/*`, `/mcp`, `/proxy/*` and local `plugins.sock` `check`. */
export const ATTEST_HEADER = "x-kitshn-attest";
/**
 * The header of a call that carries no attestation (bare `call-op`): a plugin-call token that the machine key signs
 * (`signPluginCall`), so the Access service token of a machine alone cannot name a plugin.
 */
export const PLUGIN_HEADER = "x-kitshn-plugin";
/** A plugin-call token proves one call, so it lives this long. */
export const PLUGIN_CALL_TTL_MS = 60_000;
/**
 * The header of a signed card delegation token (`signCardCall`): the daemon of `placeId` signs a short-lived token
 * naming the Compose `cardId` calling `proxyId`, so the host machine does not need a Wire on the proxy card.
 */
export const CARD_CALL_HEADER = "x-kitshn-card-call";
/** A card-call token proves one proxied request from one Compose card, so it lives this long. */
export const CARD_CALL_TTL_MS = 60_000;

/** A plugin name: lowercase, the part of an op or card kind before the dot. */
export const PLUGIN_NAME = /^[a-z][a-z0-9-]{0,39}$/;

export const ATTEST_DEFAULT_TTL_MS = 60 * 60 * 1000;
export const ATTEST_MAX_TTL_MS = 24 * 60 * 60 * 1000;
/** A token may carry an `exp` this much later than the longest TTL, for clock skew between machine and Worker. */
const CLOCK_SKEW_MS = 60_000;
const MAX_LABELS = 16;
const MAX_LABEL_KEY = 64;
const MAX_LABEL_VALUE = 256;
const MAX_SUBJECT = 128;

export interface AttestPayload {
  readonly v: 1;
  readonly placeId: string;
  readonly plugin: string;
  readonly subject: string;
  readonly labels?: Readonly<Record<string, string>>;
  /**
   * The group of the subject, with the form of a plugin name, such as `agents`. On the first call of a subject, the
   * Worker puts its new leaf in the Member set of `<placeId>/<plugin>:<group>`, never again after that.
   */
  readonly group?: string;
  /**
   * Optional audience restriction, such as `accounts:<cardId>`. An audience-scoped attestation is rejected by
   * `plugins.sock` `forward` and `/proxy/*` and accepted only by the matching local audience check.
   */
  readonly aud?: string;
  /** Epoch ms. The token is valid while `now < exp`. */
  readonly exp: number;
}

/** The claim of a card-call token: the daemon of `placeId` sends this call on behalf of Compose card `cardId` to `proxyId`. */
export interface CardCallPayload {
  readonly v: 1;
  readonly placeId: string;
  readonly cardId: string;
  readonly proxyId: string;
  /** Epoch ms. The token is valid while `now < exp`. */
  readonly exp: number;
}

/** The claim of a plugin-call token: the daemon of `placeId` sends this call for its plugin `plugin`. */
export interface PluginCallPayload {
  readonly v: 1;
  readonly placeId: string;
  readonly plugin: string;
  /** Epoch ms. The token is valid while `now < exp`. */
  readonly exp: number;
}

export type TokenCheck<P> =
  { readonly ok: true; readonly payload: P } | { readonly ok: false; readonly reason: string };
export type AttestCheck = TokenCheck<AttestPayload>;
export type PluginCallCheck = TokenCheck<PluginCallPayload>;
export type CardCallCheck = TokenCheck<CardCallPayload>;

const isControl = (code: number) => code <= 0x1f || (code >= 0x7f && code <= 0x9f);
const hasControl = (text: string) => [...text].some((char) => isControl(char.codePointAt(0)!));
/** `trim` removes exactly the characters that count as whitespace in JavaScript. */
const hasWhitespace = (text: string) => [...text].some((char) => char.trim() === "");

/** Why a subject is not valid, or null: 1 to 128 characters, no whitespace, no control character and no `/`. */
export function subjectProblem(subject: string): string | null {
  if (subject.length < 1 || subject.length > MAX_SUBJECT)
    return `a subject has 1 to ${MAX_SUBJECT} characters`;
  if (hasWhitespace(subject) || hasControl(subject))
    return "a subject has no whitespace or control character";
  if (subject.includes("/")) return "a subject has no /";
  return null;
}

function labelsProblem(labels: unknown): string | null {
  if (typeof labels !== "object" || labels === null || Array.isArray(labels)) return "labels are an object";
  const entries = Object.entries(labels);
  if (entries.length > MAX_LABELS) return `at most ${MAX_LABELS} labels`;
  for (const [key, value] of entries) {
    if (key.length < 1 || key.length > MAX_LABEL_KEY || hasControl(key))
      return `a label name has 1 to ${MAX_LABEL_KEY} characters and no control character`;
    if (typeof value !== "string" || value.length > MAX_LABEL_VALUE || hasControl(value))
      return `a label value is text of at most ${MAX_LABEL_VALUE} characters with no control character`;
  }
  return null;
}

/** The TTL of a new token: the default when none is asked, at most `ATTEST_MAX_TTL_MS`. */
export function attestTtl(ttlMs: number | undefined): number {
  if (ttlMs === undefined) return ATTEST_DEFAULT_TTL_MS;
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1) throw new Error("ttlMs is a positive whole number of ms");
  return Math.min(ttlMs, ATTEST_MAX_TTL_MS);
}

/**
 * The ops that a plugin may call with the machine's own identity, with no attested subject (bare `call-op`). They reach
 * only cards that hold the plugin's own `external:<plugin>` capability.
 */
export const BARE_PLUGIN_OPS = [
  "client.propose",
  "client.status",
  "client.disconnect",
  "card.create",
  "card.set_data",
  "card.set_capability",
  "card.delete",
] as const;

/**
 * Why a drop accept of a plugin is not its own, or null: its `op` must be a `call` op of the plugin. The card that a
 * drop makes always holds the plugin's own `external:<plugin>` capability, so a forged report cannot make the map
 * create another plugin's card or call another plugin's op.
 */
export function acceptProblem(
  plugin: string,
  ops: readonly { readonly name: string; readonly mode: string }[],
  accept: { readonly op: string },
): string | null {
  if (!accept.op.startsWith(`${plugin}.`) || !ops.some((op) => op.mode === "call" && op.name === accept.op))
    return `${accept.op} is no call op of ${plugin}`;
  return null;
}

/** Why an audience claim is not valid, or null: 1 to 128 characters, no whitespace or control character. */
export function audProblem(aud: string): string | null {
  if (aud.length < 1 || aud.length > MAX_SUBJECT)
    return `an audience has 1 to ${MAX_SUBJECT} characters`;
  if (hasWhitespace(aud) || hasControl(aud))
    return "an audience has no whitespace or control character";
  return null;
}

/** Why a group name is not valid, or null. A group name has the form of a plugin name. */
export const groupProblem = (group: string): string | null =>
  PLUGIN_NAME.test(group) ? null : "a group name has the form of a plugin name, such as agents";

/** The name of the Member set of an attested group. */
export const attestedGroupName = (placeId: string, plugin: string, group: string) =>
  `${placeId}/${plugin}:${group}`;

/** The externalId of the `place` leaf of an attested subject. */
export const attestedExternalId = (placeId: string, plugin: string, subject: string) =>
  `${placeId}/${plugin}:${subject}`;

const toBase64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
const fromBase64url = (text: string) =>
  Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (char) => char.charCodeAt(0));

/** The domain prefix of each token kind keeps a connect or forward signature, or another token, from passing as one. */
const ATTEST_DOMAIN = "kitshn-attest-v1";
const PLUGIN_CALL_DOMAIN = "kitshn-plugin-call-v1";
const CARD_CALL_DOMAIN = "kitshn-card-call-v1";

/** `<base64url JSON payload>.<signature of the domain and the payload>`. */
async function signToken(key: MachinePrivateKey, domain: string, payload: object): Promise<string> {
  const body = toBase64url(new TextEncoder().encode(JSON.stringify(payload)));
  return `${body}.${await signText(key, `${domain}\n${body}`)}`;
}

/**
 * Opens a token of `signToken`: `decode` checks the payload, and the signature must come from the key of the place that
 * the payload names. `keyOf` returns null for a place with no key, which fails closed like a bad signature. The caller
 * checks the expiry.
 */
async function openToken<P extends { readonly placeId: string }>(
  token: string,
  domain: string,
  decode: (value: Record<string, unknown>) => P | string,
  keyOf: (placeId: string) => string | null,
): Promise<TokenCheck<P>> {
  const dot = token.indexOf(".");
  if (dot < 1 || dot !== token.lastIndexOf("."))
    return { ok: false, reason: "the token is not <payload>.<signature>" };
  const body = token.slice(0, dot);
  let value: unknown;
  try {
    value = JSON.parse(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(fromBase64url(body)),
    );
  } catch {
    return { ok: false, reason: "the token is not base64url JSON" };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return { ok: false, reason: "the token holds no object" };
  const payload = decode(value as Record<string, unknown>);
  if (typeof payload === "string") return { ok: false, reason: payload };
  const publicKey = keyOf(payload.placeId);
  if (publicKey === null) return { ok: false, reason: `the place ${payload.placeId} has no machine key` };
  if (!(await verifyText(publicKey, `${domain}\n${body}`, token.slice(dot + 1))))
    return { ok: false, reason: "the token does not carry a signature of its machine" };
  return { ok: true, payload };
}

/** Why an expiry is not valid at `now`, or null. An expiry may lie at most `maxTtlMs` and the clock skew ahead. */
function expiryProblem(exp: number, now: number, maxTtlMs: number): string | null {
  if (now >= exp) return "the token expired";
  if (exp > now + maxTtlMs + CLOCK_SKEW_MS) return "the token lives longer than the longest TTL";
  return null;
}

/** Signs a token for one subject of one plugin. Throws for a subject, plugin, labels or TTL that the rules refuse. */
export async function signAttestation(
  key: MachinePrivateKey,
  claim: {
    readonly placeId: string;
    readonly plugin: string;
    readonly subject: string;
    readonly labels?: Readonly<Record<string, string>> | undefined;
    readonly group?: string | undefined;
    readonly aud?: string | undefined;
  },
  now: number,
  ttlMs?: number,
): Promise<{ readonly token: string; readonly exp: number }> {
  if (!PLUGIN_NAME.test(claim.plugin)) throw new Error(`${claim.plugin} is no plugin name`);
  const problem =
    subjectProblem(claim.subject) ??
    (claim.labels === undefined ? null : labelsProblem(claim.labels)) ??
    (claim.group === undefined ? null : groupProblem(claim.group)) ??
    (claim.aud === undefined ? null : audProblem(claim.aud));
  if (problem !== null) throw new Error(problem);
  const exp = now + attestTtl(ttlMs);
  const payload: AttestPayload = {
    v: 1,
    placeId: claim.placeId,
    plugin: claim.plugin,
    subject: claim.subject,
    ...(claim.labels === undefined ? {} : { labels: claim.labels }),
    ...(claim.group === undefined ? {} : { group: claim.group }),
    ...(claim.aud === undefined ? {} : { aud: claim.aud }),
    exp,
  };
  return { token: await signToken(key, ATTEST_DOMAIN, payload), exp };
}

function decodeAttestPayload(value: Record<string, unknown>): AttestPayload | string {
  const { v, placeId, plugin, subject, labels, group, aud, exp } = value;
  if (v !== 1) return "the token has an unknown version";
  if (typeof placeId !== "string" || placeId === "") return "the token names no place";
  if (typeof plugin !== "string" || !PLUGIN_NAME.test(plugin)) return "the token names no valid plugin";
  if (typeof subject !== "string") return "the token names no subject";
  if (group !== undefined && typeof group !== "string") return "the token names a group that is no text";
  if (aud !== undefined && typeof aud !== "string") return "the token names an audience that is no text";
  const problem =
    subjectProblem(subject) ??
    (labels === undefined ? null : labelsProblem(labels)) ??
    (group === undefined ? null : groupProblem(group)) ??
    (aud === undefined ? null : audProblem(aud));
  if (problem !== null) return problem;
  if (typeof exp !== "number" || !Number.isSafeInteger(exp)) return "the token has no expiry";
  return {
    v,
    placeId,
    plugin,
    subject,
    ...(labels === undefined ? {} : { labels: labels as Record<string, string> }),
    ...(group === undefined ? {} : { group }),
    ...(aud === undefined ? {} : { aud }),
    exp,
  };
}

/**
 * Verifies a token against the public key of the place that it names. `keyOf` returns null for a place with no key,
 * which fails closed like a bad signature, an expired token or an expiry beyond the longest TTL.
 */
export async function verifyAttestation(
  token: string,
  keyOf: (placeId: string) => string | null,
  now: number,
): Promise<AttestCheck> {
  const check = await openToken(token, ATTEST_DOMAIN, decodeAttestPayload, keyOf);
  if (!check.ok) return check;
  const problem = expiryProblem(check.payload.exp, now, ATTEST_MAX_TTL_MS);
  return problem === null ? check : { ok: false, reason: problem };
}

/** Signs the plugin-call token of one bare `call-op` of `plugin` (`PLUGIN_HEADER`). */
export function signPluginCall(
  key: MachinePrivateKey,
  claim: { readonly placeId: string; readonly plugin: string },
  now: number,
): Promise<string> {
  if (!PLUGIN_NAME.test(claim.plugin)) throw new Error(`${claim.plugin} is no plugin name`);
  const payload: PluginCallPayload = {
    v: 1,
    placeId: claim.placeId,
    plugin: claim.plugin,
    exp: now + PLUGIN_CALL_TTL_MS,
  };
  return signToken(key, PLUGIN_CALL_DOMAIN, payload);
}

function decodePluginCallPayload(value: Record<string, unknown>): PluginCallPayload | string {
  const { v, placeId, plugin, exp } = value;
  if (v !== 1) return "the token has an unknown version";
  if (typeof placeId !== "string" || placeId === "") return "the token names no place";
  if (typeof plugin !== "string" || !PLUGIN_NAME.test(plugin)) return "the token names no valid plugin";
  if (typeof exp !== "number" || !Number.isSafeInteger(exp)) return "the token has no expiry";
  return { v, placeId, plugin, exp };
}

/** Verifies a plugin-call token against the public key of the place that it names, like `verifyAttestation`. */
export async function verifyPluginCall(
  token: string,
  keyOf: (placeId: string) => string | null,
  now: number,
): Promise<PluginCallCheck> {
  const check = await openToken(token, PLUGIN_CALL_DOMAIN, decodePluginCallPayload, keyOf);
  if (!check.ok) return check;
  const problem = expiryProblem(check.payload.exp, now, PLUGIN_CALL_TTL_MS);
  return problem === null ? check : { ok: false, reason: problem };
}

/** Signs a card-call delegation token (`CARD_CALL_HEADER`) proving Compose `cardId` on `placeId` calls `proxyId`. */
export function signCardCall(
  key: MachinePrivateKey,
  claim: { readonly placeId: string; readonly cardId: string; readonly proxyId: string },
  now: number,
): Promise<string> {
  if (claim.placeId === "" || claim.cardId === "" || claim.proxyId === "")
    throw new Error("a card-call token names placeId, cardId and proxyId");
  const payload: CardCallPayload = {
    v: 1,
    placeId: claim.placeId,
    cardId: claim.cardId,
    proxyId: claim.proxyId,
    exp: now + CARD_CALL_TTL_MS,
  };
  return signToken(key, CARD_CALL_DOMAIN, payload);
}

function decodeCardCallPayload(value: Record<string, unknown>): CardCallPayload | string {
  const { v, placeId, cardId, proxyId, exp } = value;
  if (v !== 1) return "the token has an unknown version";
  if (typeof placeId !== "string" || placeId === "") return "the token names no place";
  if (typeof cardId !== "string" || cardId === "") return "the token names no card";
  if (typeof proxyId !== "string" || proxyId === "") return "the token names no proxy";
  if (typeof exp !== "number" || !Number.isSafeInteger(exp)) return "the token has no expiry";
  return { v, placeId, cardId, proxyId, exp };
}

/** Verifies a card-call token against the public key of the place that it names, like `verifyPluginCall`. */
export async function verifyCardCall(
  token: string,
  keyOf: (placeId: string) => string | null,
  now: number,
): Promise<CardCallCheck> {
  const check = await openToken(token, CARD_CALL_DOMAIN, decodeCardCallPayload, keyOf);
  if (!check.ok) return check;
  const problem = expiryProblem(check.payload.exp, now, CARD_CALL_TTL_MS);
  return problem === null ? check : { ok: false, reason: problem };
}
