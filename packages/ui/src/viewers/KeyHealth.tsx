// The health and metadata of one key in the Secrets & values panel: its stickers (expiry, last test), Test now,
// Rotate → and Rotate now, and the editor of its metadata with the one-click tests (key-health.ts).
import {
  ACTION_NAME,
  DEFAULT_WARN_BEFORE_DAYS,
  KEY_DESCRIPTION_MAX,
  MAX_WARN_BEFORE_DAYS,
  rotateUrlProblem,
  type KeyMeta,
} from "@kitshn/core/client";
import { MenuButton } from "./MenuButton.tsx";
import { useState } from "react";
import { Button } from "../primitives/Button.tsx";
import { Field } from "../primitives/Field.tsx";
import { Segmented } from "../primitives/Segmented.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { Tooltip } from "../primitives/Tooltip.tsx";
import type { ActionSchedule } from "../rooms/actions.ts";
import {
  PRESET_LABELS,
  TEST_PRESETS,
  dayOf,
  dayToTime,
  keyRef,
  keyStickers,
  presetOf,
  presetProblem,
  presetProblemField,
  safeRotateUrl,
  type PresetDraft,
  type TestPreset,
} from "./key-health.ts";
import { useDraftHold } from "../lib/reload.ts";

export interface KeyHealthProps {
  readonly keyName: string;
  readonly meta: KeyMeta | undefined;
  /** The `actions.schedules` row of the `testAction` of the key; null without one. */
  readonly test: ActionSchedule | null;
  readonly now: number;
  /** The Action that runs now (Test now or Rotate now), so its button says so. */
  readonly busy: string | null;
  readonly onRun: (actionName: string) => void;
}

/** The stickers and the buttons of a key; nothing at all for a key with no metadata to show. */
export function KeyHealth({ keyName, meta, test, now, busy, onRun }: KeyHealthProps) {
  const stickers = keyStickers(meta, test, now);
  const rotateUrl = safeRotateUrl(meta);
  const description = meta?.description ?? "";
  const testAction = meta?.testAction;
  const rotateAction = meta?.rotateAction;
  if (
    stickers.length === 0 &&
    description === "" &&
    rotateUrl === null &&
    testAction === undefined &&
    rotateAction === undefined
  )
    return null;
  return (
    <div className="store-health" role="group" aria-label={`Health of ${keyName}`}>
      {description !== "" && <span className="store-desc">{description}</span>}
      {stickers.map((sticker) =>
        sticker.tip === null ? (
          <Tag key={sticker.text} tone={sticker.tone}>
            {sticker.text}
          </Tag>
        ) : (
          <Tooltip key={sticker.text} content={sticker.tip}>
            <span className="store-sticker" tabIndex={0}>
              <Tag tone={sticker.tone}>{sticker.text}</Tag>
            </span>
          </Tooltip>
        ),
      )}
      <span className="store-health-actions">
        {testAction !== undefined && (
          <Button size="sm" disabled={busy !== null} onClick={() => onRun(testAction)}>
            {busy === testAction ? "Testing…" : "Test now"}
          </Button>
        )}
        {rotateUrl !== null && (
          <Tooltip content={`Opens ${new URL(rotateUrl).hostname}`}>
            <a className="btn sm" href={rotateUrl} target="_blank" rel="noopener noreferrer">
              Rotate →
            </a>
          </Tooltip>
        )}
        {rotateAction !== undefined && (
          <Button size="sm" disabled={busy !== null} onClick={() => onRun(rotateAction)}>
            {busy === rotateAction ? "Rotating…" : "Rotate now"}
          </Button>
        )}
      </span>
    </div>
  );
}

interface MetaDraft {
  readonly description: string;
  readonly expires: string;
  readonly warnBeforeDays: string;
  readonly rotateUrl: string;
  readonly testAction: string;
  readonly rotateAction: string;
}

const draftOf = (meta: KeyMeta | undefined): MetaDraft => ({
  description: meta?.description ?? "",
  expires: meta?.expiresAt === undefined ? "" : dayOf(meta.expiresAt),
  warnBeforeDays: meta?.warnBeforeDays === undefined ? "" : String(meta.warnBeforeDays),
  rotateUrl: meta?.rotateUrl ?? "",
  testAction: meta?.testAction ?? "",
  rotateAction: meta?.rotateAction ?? "",
});

/** A field of the draft that does not fit, and why: it shows next to that field. */
interface DraftProblem {
  readonly error: string;
  readonly field: keyof MetaDraft;
}

/** The metadata of a draft, or the first field that does not fit. Empty fields drop out. */
function metaOf(draft: MetaDraft, before: KeyMeta | undefined): KeyMeta | DraftProblem {
  const expiresAt = draft.expires === "" ? undefined : dayToTime(draft.expires);
  if (expiresAt === null) return { error: "Expires on is a day, like 2027-03-01.", field: "expires" };
  const warn = draft.warnBeforeDays === "" ? undefined : Number(draft.warnBeforeDays);
  if (warn !== undefined && !(Number.isInteger(warn) && warn >= 1 && warn <= MAX_WARN_BEFORE_DAYS))
    return {
      error: `A whole number of days from 1 to ${MAX_WARN_BEFORE_DAYS}.`,
      field: "warnBeforeDays",
    };
  const url = draft.rotateUrl.trim();
  const urlProblem = url === "" ? null : rotateUrlProblem(url);
  if (urlProblem !== null) return { error: urlProblem, field: "rotateUrl" };
  for (const field of ["testAction", "rotateAction"] as const) {
    const name = draft[field];
    if (name !== "" && !ACTION_NAME.test(name))
      return { error: "An Action name: lower case letters, digits and _.", field };
  }
  return {
    ...(before?.allowInPreviews === undefined ? {} : { allowInPreviews: before.allowInPreviews }),
    ...(draft.description.trim() === "" ? {} : { description: draft.description.trim() }),
    ...(expiresAt === undefined ? {} : { expiresAt }),
    ...(warn === undefined ? {} : { warnBeforeDays: warn }),
    ...(url === "" ? {} : { rotateUrl: url }),
    ...(draft.testAction === "" ? {} : { testAction: draft.testAction }),
    ...(draft.rotateAction === "" ? {} : { rotateAction: draft.rotateAction }),
  };
}

export interface KeyDetailsProps {
  readonly keyName: string;
  readonly secret: boolean;
  readonly meta: KeyMeta | undefined;
  /** The name that a one-click test of this key takes: its own test Action, or a new `test_key_<random>`. */
  readonly testName: string;
  /** The Actions of the card, by name: Details offers them for the test and rotate Actions. */
  readonly actions: Readonly<Record<string, unknown>>;
  readonly onSave: (meta: KeyMeta) => void;
  readonly onSaveTest: (draft: PresetDraft) => void;
  readonly onCancel: () => void;
}

/** The editor of the metadata of a key and of its one-click test. */
export function KeyDetails({
  keyName,
  secret,
  meta,
  testName,
  actions,
  onSave,
  onSaveTest,
  onCancel,
}: KeyDetailsProps) {
  const [draft, setDraft] = useState<MetaDraft>(() => draftOf(meta));
  // The saved test opens as it was saved: a Custom HTTPS test keeps its URL and header.
  const [preset, setPreset] = useState<PresetDraft>(
    () =>
      (meta?.testAction === undefined ? null : presetOf(actions[meta.testAction], keyName, secret)) ?? {
        preset: "cloudflare",
        url: "",
        header: "Authorization",
        value: `Bearer ${keyRef(keyName, secret)}`,
      },
  );
  useDraftHold([draft, preset]);
  const next = metaOf(draft, meta);
  const errorOf = (field: keyof MetaDraft) => ("error" in next && next.field === field ? next.error : null);
  const presetError = presetProblem(preset, keyName, secret);
  const presetErrorOf = (field: "url" | "value") =>
    presetError !== null && presetProblemField(preset) === field && (field === "value" || preset.url !== "")
      ? presetError
      : null;
  const set = (patch: Partial<MetaDraft>) => setDraft({ ...draft, ...patch });
  const actionNames = Object.keys(actions).sort();
  const pick = (field: "testAction" | "rotateAction") =>
    actionNames.map((name) => ({ id: name, label: name, onSelect: () => set({ [field]: name }) }));
  return (
    <div className="store-edit store-details" role="group" aria-label={`Details of ${keyName}`}>
      <Field
        label="Description"
        maxLength={KEY_DESCRIPTION_MAX}
        placeholder="What the key is for"
        value={draft.description}
        onChange={(event) => set({ description: event.target.value })}
      />
      <div className="store-details-row">
        <Field
          label="Expires on (UTC)"
          className="mono"
          placeholder="YYYY-MM-DD"
          inputMode="numeric"
          value={draft.expires}
          error={errorOf("expires")}
          onChange={(event) => set({ expires: event.target.value })}
        />
        <Field
          label="Warn days before"
          className="mono"
          inputMode="numeric"
          placeholder={String(DEFAULT_WARN_BEFORE_DAYS)}
          value={draft.warnBeforeDays}
          error={errorOf("warnBeforeDays")}
          onChange={(event) => set({ warnBeforeDays: event.target.value })}
        />
      </div>
      <Field
        label="Rotate URL"
        placeholder="https://dash.example.com/tokens"
        spellCheck={false}
        value={draft.rotateUrl}
        error={errorOf("rotateUrl")}
        onChange={(event) => set({ rotateUrl: event.target.value })}
      />
      <div className="store-details-row">
        <Field
          label="Test Action"
          className="mono"
          placeholder={testName}
          spellCheck={false}
          value={draft.testAction}
          error={errorOf("testAction")}
          onChange={(event) => set({ testAction: event.target.value })}
        />
        <Field
          label="Rotate Action"
          className="mono"
          placeholder="rotate_token"
          spellCheck={false}
          value={draft.rotateAction}
          error={errorOf("rotateAction")}
          onChange={(event) => set({ rotateAction: event.target.value })}
        />
      </div>
      {actionNames.length > 0 && (
        <span className="store-actions">
          <MenuButton label="Actions of this card for the test" items={pick("testAction")}>
            Test Action from card
          </MenuButton>
          <MenuButton label="Actions of this card for rotation" items={pick("rotateAction")}>
            Rotate Action from card
          </MenuButton>
        </span>
      )}
      <span className="store-actions">
        <Button
          size="sm"
          variant="primary"
          disabled={"error" in next}
          onClick={() => !("error" in next) && onSave(next)}
        >
          Save details
        </Button>
        <Button size="sm" onClick={onCancel}>
          Cancel
        </Button>
      </span>

      <div className="store-preset" role="group" aria-label={`One-click test of ${keyName}`}>
        <span className="label">One-click test</span>
        <p className="muted">
          A hidden Action <code>{testName}</code> calls the service with the key every 8 hours, and again
          after each new value.
        </p>
        <Segmented<TestPreset>
          label="Test preset"
          options={TEST_PRESETS.map((value) => ({ value, label: PRESET_LABELS[value] }))}
          value={preset.preset}
          onChange={(value) => setPreset({ ...preset, preset: value })}
        />
        {(preset.preset === "bearer" || preset.preset === "custom") && (
          <Field
            label="URL"
            placeholder="https://api.example.com/v1/me"
            spellCheck={false}
            value={preset.url}
            error={presetErrorOf("url")}
            onChange={(event) => setPreset({ ...preset, url: event.target.value })}
          />
        )}
        {preset.preset === "custom" && (
          <div className="store-details-row">
            <Field
              label="Header"
              className="mono"
              spellCheck={false}
              value={preset.header}
              onChange={(event) => setPreset({ ...preset, header: event.target.value })}
            />
            <Field
              label="Value"
              className="mono"
              spellCheck={false}
              value={preset.value}
              error={presetErrorOf("value")}
              onChange={(event) => setPreset({ ...preset, value: event.target.value })}
            />
          </div>
        )}
        <span className="store-actions">
          <Button
            size="sm"
            variant="primary"
            disabled={presetError !== null}
            onClick={() => onSaveTest(preset)}
          >
            Save test
          </Button>
        </span>
      </div>
    </div>
  );
}
