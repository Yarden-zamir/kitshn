// What the Secrets & values panel shows of the metadata of a key (`values_meta.keys.<KEY>`): its expiry and the health of
// its `testAction`, as stickers, and the one-click tests that make a hidden `http` Action for a key.
import {
  ACTION_NAME,
  canonicalJson,
  hidesKey,
  keyExpiry,
  rotateUrlProblem,
  withoutStamps,
  type Card,
  type JsonObject,
  type KeyMeta,
  isRecord,
} from "@kitshn/core/client";
import { capabilityConfig } from "@kitshn/core/client";
import { ago } from "../panels/history.ts";
import type { TagTone } from "../primitives/Tag.tsx";
import type { ActionSchedule } from "../rooms/actions.ts";

/** One sticker of a key row; `tip` is the scrubbed error of a failing test, shown in a tooltip. */
export interface KeySticker {
  readonly text: string;
  readonly tone: TagTone;
  readonly tip: string | null;
}

/**
 * The stickers of a key: `Expires in 5d` or `Expired`, and `Test failed · 2h ago` or `OK · 3h ago`. A key with no
 * expiry within its warning time and no test run has none, so a healthy plain key shows nothing.
 */
export function keyStickers(
  meta: KeyMeta | undefined,
  test: ActionSchedule | null,
  now: number,
): KeySticker[] {
  const stickers: KeySticker[] = [];
  const expiry = keyExpiry(meta, now);
  if (expiry?.status === "expired") stickers.push({ text: "Expired", tone: "coral", tip: null });
  else if (expiry?.status === "expiring")
    stickers.push({ text: `Expires in ${expiry.daysLeft}d`, tone: "warning", tip: null });
  if (test !== null && test.lastCheckedAt !== null) {
    const when = ago(test.lastCheckedAt, now);
    if (test.lastStatus === "failing")
      stickers.push({ text: `Test failed · ${when}`, tone: "coral", tip: test.lastError });
    else if (test.lastStatus === "ok") stickers.push({ text: `OK · ${when}`, tone: "green", tip: null });
  }
  return stickers;
}

/** The `rotateUrl` of a key when the map may link it: https, no credentials, no control characters. */
export const safeRotateUrl = (meta: KeyMeta | undefined): string | null =>
  meta?.rotateUrl !== undefined && rotateUrlProblem(meta.rotateUrl) === null ? meta.rotateUrl : null;

/** The day of an epoch time in UTC, as the expiry field shows it (`2027-03-01`). */
export const dayOf = (at: number) => new Date(at).toISOString().slice(0, 10);

/** The epoch time of a typed day (`YYYY-MM-DD`), at the end of that UTC day; null when the text is no such day. */
export function dayToTime(text: string): number | null {
  const [year, month, day] = text.split("-").map(Number);
  if (text.length !== 10 || year === undefined || month === undefined || day === undefined) return null;
  const at = Date.UTC(year, month - 1, day, 23, 59, 59);
  return Number.isFinite(at) && dayOf(at) === text ? at : null;
}

/** The one-click tests of a key: kinds of `http` Action that check the key against its service. */
export const TEST_PRESETS = ["cloudflare", "github", "bearer", "custom"] as const;
export type TestPreset = (typeof TEST_PRESETS)[number];
export const PRESET_LABELS: Readonly<Record<TestPreset, string>> = {
  cloudflare: "Cloudflare token",
  github: "GitHub token",
  bearer: "Bearer GET",
  custom: "Custom HTTPS",
};
/** Every 8 hours (3 times a day), in UTC. */
export const TEST_SCHEDULE = "0 */8 * * *";

/** What a person fills in for a preset: the URL of `bearer` and `custom`, and the one header of `custom`. */
export interface PresetDraft {
  readonly preset: TestPreset;
  readonly url: string;
  readonly header: string;
  readonly value: string;
}

const NAME_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789";

/**
 * A new name for the one-click test of a key: `test_key_` and 6 random characters. It never holds the key name, which
 * the map, `actions.schedules`, Jobs and pushes show to people who may not name the key (pillar 3).
 */
export function newTestActionName(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return `test_key_${[...bytes].map((byte) => NAME_CHARS[byte % NAME_CHARS.length]).join("")}`;
}

/**
 * The `testAction` of a key that a one-click test may update in place: a hidden `http` Action of the card, as a
 * one-click test makes it. Null when the key has none, or when it names another kind of Action, which stays as it is.
 */
export function ownTestAction(card: Card, meta: KeyMeta | undefined): string | null {
  const name = meta?.testAction;
  const action = name === undefined ? undefined : capabilityConfig(card, "actions")?.[name];
  return name !== undefined && isRecord(action) && action["kind"] === "http" && action["hidden"] === true
    ? name
    : null;
}

/** The template that sends a key: `{secret:KEY}` for a secret, `{value:KEY}` for a plain value. */
export const keyRef = (key: string, secret: boolean) => `{${secret ? "secret" : "value"}:${key}}`;

/** The hidden `http` Action of a preset for a key, as `actions.configure` takes it. */
export function presetAction(draft: PresetDraft, key: string, secret: boolean): JsonObject {
  const ref = keyRef(key, secret);
  // The title names no key: it shows wherever the Action does (pillar 3).
  const base = { kind: "http", title: "Key test", level: "control", hidden: true };
  const call =
    draft.preset === "cloudflare"
      ? {
          url: "https://api.cloudflare.com/client/v4/user/tokens/verify",
          headers: { Authorization: `Bearer ${ref}` },
          expectJsonPath: { path: "result.status", equals: "active" },
        }
      : draft.preset === "github"
        ? {
            url: "https://api.github.com/user",
            headers: {
              Authorization: `Bearer ${ref}`,
              Accept: "application/vnd.github+json",
              "User-Agent": "kitshn",
            },
          }
        : draft.preset === "bearer"
          ? { url: draft.url, headers: { Authorization: `Bearer ${ref}` } }
          : { url: draft.url, headers: { [draft.header]: draft.value } };
  return { ...base, ...call, schedule: TEST_SCHEDULE };
}

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * The preset that a saved test Action was made from, so Details opens on the saved test and never resets it to the
 * Cloudflare preset. An `http` Action that no preset makes exactly reads as Custom HTTPS with its first header. Null
 * for no Action or another kind of Action.
 */
export function presetOf(action: unknown, key: string, secret: boolean): PresetDraft | null {
  if (!isRecord(action) || action["kind"] !== "http" || typeof action["url"] !== "string") return null;
  const url = action["url"];
  const value = `Bearer ${keyRef(key, secret)}`;
  for (const preset of ["cloudflare", "github", "bearer"] as const) {
    const draft: PresetDraft = { preset, url, header: "Authorization", value };
    const made = presetAction(draft, key, secret);
    if (
      made["url"] === url &&
      sameJson(made["headers"], action["headers"]) &&
      sameJson(made["expectJsonPath"], action["expectJsonPath"])
    )
      return draft;
  }
  const headers = isRecord(action["headers"]) ? Object.entries(action["headers"]) : [];
  const first = headers.find((entry): entry is [string, string] => typeof entry[1] === "string");
  return { preset: "custom", url, header: first?.[0] ?? "Authorization", value: first?.[1] ?? value };
}

/** Whether the card holds this Action already as it is, so a save that waited for a passkey goes on with its next step. */
export function holdsAction(card: Card, name: string, action: JsonObject): boolean {
  const current = capabilityConfig(card, "actions") ?? {};
  const held = Object.hasOwn(current, name) ? current[name] : undefined;
  return isRecord(held) && canonicalJson(withoutStamps(held) as JsonObject) === canonicalJson(action);
}

/** The field of a preset that a problem of `presetProblem` is about. */
export const presetProblemField = (draft: PresetDraft): "url" | "value" =>
  draft.preset !== "cloudflare" &&
  draft.preset !== "github" &&
  (!draft.url.startsWith("https://") || !URL.canParse(draft.url))
    ? "url"
    : "value";

/**
 * Why a preset cannot be saved yet, or null. A custom header sends the key by the reference of its kind (`{secret:KEY}`
 * for a secret, `{value:KEY}` for a plain value), so a pasted key never lands in the Actions of the card. The Worker checks the Action again.
 */
export function presetProblem(draft: PresetDraft, key: string, secret: boolean): string | null {
  if (draft.preset === "cloudflare" || draft.preset === "github") return null;
  if (!draft.url.startsWith("https://") || !URL.canParse(draft.url)) return "The URL starts with https://.";
  if (draft.preset === "custom" && (draft.header.trim() === "" || draft.value.trim() === ""))
    return "A custom test sends one header with the key.";
  // The Worker reads a secret only through {secret:KEY} and a plain value only through {value:KEY}.
  if (draft.preset === "custom" && !draft.value.includes(keyRef(key, secret)))
    return `The header sends the key as ${keyRef(key, secret)}, never the key itself.`;
  return null;
}

/**
 * The Actions of a card with `name` set to `action`, as `actions.configure` takes them: kitshn writes some fields
 * itself (`ACTION_STAMPS`), so they go, and keeps them on each Action that stays as it was. An error when the card holds a
 * key reference that this viewer cannot see, since writing it back would break that Action, or when `name` is an
 * Action of the card other than `replaces`, which this write must not overwrite.
 */
export function withAction(
  card: Card,
  name: string,
  action: JsonObject,
  replaces: string | null,
): { readonly actions: JsonObject } | { readonly error: string } {
  const current = capabilityConfig(card, "actions") ?? {};
  if (hidesKey(JSON.stringify(current)))
    return {
      error: "This card has Actions that send keys you cannot see, so only their owner changes them.",
    };
  if (!ACTION_NAME.test(name)) return { error: `${name} is no Action name.` };
  if (Object.hasOwn(current, name) && name !== replaces)
    return { error: `This card has an Action ${name} already. Try again for a new name.` };
  const actions: Record<string, JsonObject> = {};
  for (const [each, value] of Object.entries(current)) {
    if (!isRecord(value)) continue;
    actions[each] = withoutStamps(value) as JsonObject;
  }
  actions[name] = action;
  return { actions };
}
