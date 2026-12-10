// What the Secrets & values panel shows of the metadata of a key (`values_meta.keys.<KEY>`): its expiry and the health of
// its `testAction`, as stickers, and the one-click tests that make a hidden `http` Action for a key.
import {
  ACTION_NAME,
  keyExpiry,
  rotateUrlProblem,
  type Card,
  type JsonObject,
  type KeyMeta,
} from "@kitshn/core/client";
import { capabilityConfig } from "@kitshn/core/client";
import { isRecord } from "../lib/kernel.ts";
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

/** The name of the test Action of a key, `test_<key>` in lower case, cut to the 40 characters of an Action name. */
export const testActionName = (key: string) => `test_${key.toLowerCase()}`.slice(0, 40);

/** The template that sends a key: `{secret:KEY}` for a secret, `{value:KEY}` for a plain value. */
export const keyRef = (key: string, secret: boolean) => `{${secret ? "secret" : "value"}:${key}}`;

/** The hidden `http` Action of a preset for a key, as `actions.configure` takes it. */
export function presetAction(draft: PresetDraft, key: string, secret: boolean): JsonObject {
  const ref = keyRef(key, secret);
  const base = { kind: "http", title: `Test ${key}`.slice(0, 80), level: "control", hidden: true };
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

/** Why a preset cannot be saved yet, or null. The Worker checks the Action again. */
export function presetProblem(draft: PresetDraft): string | null {
  if (draft.preset === "cloudflare" || draft.preset === "github") return null;
  if (!draft.url.startsWith("https://") || !URL.canParse(draft.url)) return "The URL starts with https://.";
  if (draft.preset === "custom" && (draft.header.trim() === "" || draft.value.trim() === ""))
    return "A custom test sends one header with the key.";
  return null;
}

/** A key reference that `shownCard` hid from a viewer who may not name the key. */
const HIDDEN_REF = ":[hidden]}";

/**
 * The Actions of a card with `name` set to `action`, as `actions.configure` takes them: kitshn writes `grantedBy` and
 * `webhookNonce` itself, so they go. Null when the card holds a key reference that this viewer cannot see, since
 * writing it back would break that Action.
 */
export function withAction(card: Card, name: string, action: JsonObject): JsonObject | null {
  const current = capabilityConfig(card, "actions") ?? {};
  if (JSON.stringify(current).includes(HIDDEN_REF)) return null;
  const actions: Record<string, JsonObject> = {};
  for (const [each, value] of Object.entries(current)) {
    if (!isRecord(value)) continue;
    const { grantedBy: _granted, webhookNonce: _nonce, ...rest } = value;
    actions[each] = rest as JsonObject;
  }
  if (!ACTION_NAME.test(name)) return null;
  actions[name] = action;
  return actions;
}
