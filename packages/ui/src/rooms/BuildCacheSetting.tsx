// How much build cache of Docker a machine keeps (`place.set_build_cache`), and what its daemon says about the clean-up.
import {
  BUILD_CACHE_GB,
  buildCacheFor,
  isBuildCache,
  storageText,
  type BuildCache,
  type PlaceLive,
} from "@kitshn/core/client";
import { useState } from "react";
import { useDraftHold } from "../lib/reload.ts";
import { ago } from "../panels/history.ts";
import { Button } from "../primitives/Button.tsx";
import { Field } from "../primitives/Field.tsx";
import { Segmented } from "../primitives/Segmented.tsx";
import { Tag } from "../primitives/Tag.tsx";

const OPTIONS = [
  { value: "default", label: "Default" },
  { value: "size", label: "Keep at most" },
  { value: "off", label: "Off" },
] as const;

const DEFAULT = `${BUILD_CACHE_GB.default} GB`;

/** What the machine does now, and why. Null for `value`: only the machine knows whose Docker it has. */
export function buildCacheStatus(
  set: BuildCache | null,
  live: Pick<PlaceLive, "buildCache"> | undefined,
  now: number,
): { readonly value: BuildCache | null; readonly note: string; readonly last: string } {
  const said = live?.buildCache;
  if (said === undefined) {
    const start = `${DEFAULT} where Docker runs without root in the account of kitshn, and off everywhere else.`;
    const waits =
      live === undefined
        ? "The last clean-up shows here while the machine is connected."
        : "Its kitshn did not say anything about it yet. An older version learns it with its update.";
    return { value: set, note: set === null ? `${start} ${waits}` : waits, last: "" };
  }
  const value = said.docker === "none" ? set : buildCacheFor(set, said.docker);
  const { last } = said;
  const lastText =
    last === undefined
      ? value === "off" || said.docker === "none" || said.old
        ? ""
        : "No clean-up yet: it runs after each build of an app."
      : last.freed === null
        ? `The clean-up ${ago(last.at, now)} did not work. The log of kitshn on the machine says why.`
        : `Last clean-up ${ago(last.at, now)}: ${last.freed === 0 ? "nothing to remove" : `${storageText(last.freed)} removed`}.`;
  const shared = said.docker === "shared";
  const note =
    said.docker === "none"
      ? "No Docker answers on this machine, so there is nothing to remove."
      : value === "off"
        ? set === null
          ? "Off, because others may use this Docker too, and their cache would go too. A size turns it on."
          : "kitshn removes no build cache here."
        : said.old
          ? "This Docker is too old: a limit needs Buildx 0.18 and BuildKit 0.17 or later. Until then kitshn removes nothing."
          : `After a build, what was used longest ago and least often goes first, also cache ${shared ? "of others who use this Docker" : "that you make by hand with the account of kitshn"}.`;
  return { value, note, last: lastText };
}

export function BuildCacheSetting(props: {
  readonly title: string;
  readonly set: BuildCache | null;
  readonly live: PlaceLive | undefined;
  readonly now: number;
  readonly disabled: boolean;
  readonly onSet: (value: BuildCache | "default") => void;
}) {
  const { value, ...now } = buildCacheStatus(props.set, props.live, props.now);
  const size = typeof value === "number" ? value : BUILD_CACHE_GB.default;
  const [draft, setDraft] = useState<string | null>(null);
  useDraftHold(draft, null);
  const wanted = draft === null ? size : draft.trim() === "" ? Number.NaN : Number(draft);
  const wrong = !isBuildCache(wanted);
  // Before Save, the words are about the new size.
  const { note, last } =
    draft === null ? now : buildCacheStatus(isBuildCache(wanted) ? wanted : size, props.live, props.now);
  // A size waits for Save.
  const choice =
    draft !== null ? "size" : props.set === null ? "default" : props.set === "off" ? "off" : "size";
  return (
    <div className="capability-head">
      <span className="muted">Build cache</span>
      <Segmented
        label={`Build cache of ${props.title}`}
        options={OPTIONS}
        value={choice}
        disabled={props.disabled}
        onChange={(next) => {
          if (next === "size") return setDraft(String(size));
          setDraft(null);
          if (next !== (props.set ?? "default")) props.onSet(next);
        }}
      />
      {choice === "default" && value !== null && (
        <Tag tone="stone">{value === "off" ? "Now · Off" : `Now · At most ${value} GB`}</Tag>
      )}
      {choice === "size" && (
        <form
          className="build-cache-size"
          onSubmit={(event) => {
            event.preventDefault();
            if (!wrong && typeof wanted === "number") props.onSet(wanted);
          }}
        >
          <Field
            label="GB"
            type="number"
            inputMode="numeric"
            min={BUILD_CACHE_GB.min}
            max={BUILD_CACHE_GB.max}
            step={1}
            required
            disabled={props.disabled}
            value={draft ?? String(size)}
            onChange={(event) => setDraft(event.target.value)}
            error={
              wrong
                ? `A whole number from ${BUILD_CACHE_GB.min} to ${BUILD_CACHE_GB.max.toLocaleString("en-US")}.`
                : null
            }
          />
          {draft !== null && wanted !== props.set && (
            <Button type="submit" size="sm" variant="primary" disabled={wrong}>
              Save
            </Button>
          )}
        </form>
      )}
      <span className="muted capability-sum" role="status">
        {draft !== null && wanted !== props.set && "Not saved yet. "}
        {note}
        {last !== "" && ` ${last}`}
      </span>
    </div>
  );
}
