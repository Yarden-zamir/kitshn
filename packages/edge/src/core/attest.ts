// Plugin attestations (docs/v3/architecture.md section 1.3): a daemon signs, with its machine key, a short-lived token
// that names one subject of one local plugin, such as `t3:thread-abc`. The Worker then treats the call as the leaf
// `(place, "<placeId>/<plugin>:<subject>")`. That leaf never inherits the grants of the machine's own place leaf.
// Pure: the daemon and the Worker both import this file.
import { signText, verifyText, type MachinePrivateKey } from "./machine.ts";

/** The header that carries an attestation on `/op/*` and `/mcp`. */
export const ATTEST_HEADER = "x-kitshn-attest";
/** The header with which the daemon names the plugin of a call that carries no attestation (bare `call-op`). */
export const PLUGIN_HEADER = "x-kitshn-plugin";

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
  /** Epoch ms. The token is valid while `now < exp`. */
  readonly exp: number;
}

export type AttestCheck =
  { readonly ok: true; readonly payload: AttestPayload } | { readonly ok: false; readonly reason: string };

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

/** The ops that a plugin may call with the machine's own identity, with no attested subject (bare `call-op`). */
export const BARE_PLUGIN_OPS = ["card.create", "card.set_data", "card.delete"] as const;

/**
 * The card kinds of a plugin: its name, or its name and a dash, such as `t3` or `t3-thread`. A card kind has no dot
 * (core `CardKind`), so a dash is the namespace. Known limit: a plugin `claude` also owns `claude-proxy-*` kinds;
 * revisit when the allowlist takes two plugins whose names share such a prefix.
 */
export const pluginOwnsKind = (plugin: string, kind: string) =>
  kind === plugin || kind.startsWith(`${plugin}-`);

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

/** The domain prefix keeps a connect or forward signature from passing as an attestation. */
const signedText = (body: string) => `kitshn-attest-v1\n${body}`;

/** Signs a token for one subject of one plugin. Throws for a subject, plugin, labels or TTL that the rules refuse. */
export async function signAttestation(
  key: MachinePrivateKey,
  claim: {
    readonly placeId: string;
    readonly plugin: string;
    readonly subject: string;
    readonly labels?: Readonly<Record<string, string>> | undefined;
    readonly group?: string | undefined;
  },
  now: number,
  ttlMs?: number,
): Promise<{ readonly token: string; readonly exp: number }> {
  if (!PLUGIN_NAME.test(claim.plugin)) throw new Error(`${claim.plugin} is no plugin name`);
  const problem =
    subjectProblem(claim.subject) ??
    (claim.labels === undefined ? null : labelsProblem(claim.labels)) ??
    (claim.group === undefined ? null : groupProblem(claim.group));
  if (problem !== null) throw new Error(problem);
  const exp = now + attestTtl(ttlMs);
  const payload: AttestPayload = {
    v: 1,
    placeId: claim.placeId,
    plugin: claim.plugin,
    subject: claim.subject,
    ...(claim.labels === undefined ? {} : { labels: claim.labels }),
    ...(claim.group === undefined ? {} : { group: claim.group }),
    exp,
  };
  const body = toBase64url(new TextEncoder().encode(JSON.stringify(payload)));
  return { token: `${body}.${await signText(key, signedText(body))}`, exp };
}

function decodePayload(body: string): AttestPayload | string {
  let value: unknown;
  try {
    value = JSON.parse(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(fromBase64url(body)),
    );
  } catch {
    return "the token is not base64url JSON";
  }
  if (typeof value !== "object" || value === null) return "the token holds no object";
  const { v, placeId, plugin, subject, labels, group, exp } = value as Record<string, unknown>;
  if (v !== 1) return "the token has an unknown version";
  if (typeof placeId !== "string" || placeId === "") return "the token names no place";
  if (typeof plugin !== "string" || !PLUGIN_NAME.test(plugin)) return "the token names no valid plugin";
  if (typeof subject !== "string") return "the token names no subject";
  if (group !== undefined && typeof group !== "string") return "the token names a group that is no text";
  const problem =
    subjectProblem(subject) ??
    (labels === undefined ? null : labelsProblem(labels)) ??
    (group === undefined ? null : groupProblem(group));
  if (problem !== null) return problem;
  if (typeof exp !== "number" || !Number.isSafeInteger(exp)) return "the token has no expiry";
  return {
    v,
    placeId,
    plugin,
    subject,
    ...(labels === undefined ? {} : { labels: labels as Record<string, string> }),
    ...(group === undefined ? {} : { group }),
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
  const dot = token.indexOf(".");
  if (dot < 1 || dot !== token.lastIndexOf("."))
    return { ok: false, reason: "the token is not <payload>.<signature>" };
  const body = token.slice(0, dot);
  const payload = decodePayload(body);
  if (typeof payload === "string") return { ok: false, reason: payload };
  const publicKey = keyOf(payload.placeId);
  if (publicKey === null) return { ok: false, reason: `the place ${payload.placeId} has no machine key` };
  if (!(await verifyText(publicKey, signedText(body), token.slice(dot + 1))))
    return { ok: false, reason: "the token does not carry a signature of its machine" };
  if (now >= payload.exp) return { ok: false, reason: "the token expired" };
  if (payload.exp > now + ATTEST_MAX_TTL_MS + CLOCK_SKEW_MS)
    return { ok: false, reason: "the token lives longer than the longest TTL" };
  return { ok: true, payload };
}
