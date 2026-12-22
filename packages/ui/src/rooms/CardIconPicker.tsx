import {
  capabilityKeys,
  isCapabilityKey,
  isCardEmoji,
  parseCardIcon,
  suppliedIcon,
  type CapabilityKey,
  CARD_ICON_MAX_BYTES as MAX_BYTES,
  type Card,
  CARD_ICON_TYPES as IMAGE_TYPES,
  CARD_ICON_COLORS as ICON_COLORS,
  CARD_ICON_SYMBOLS as ICON_SYMBOLS,
  storageText,
} from "@kitshn/core/client";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useUiPrefs } from "../lib/prefs.ts";
import { messageOf } from "../panels/load.tsx";
import { Button } from "../primitives/Button.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import { Field } from "../primitives/Field.tsx";
import { Icon } from "../primitives/Icons.tsx";
import { Segmented } from "../primitives/Segmented.tsx";
import { GateTag } from "./ActionGate.tsx";
import { useSiteFace } from "./site-face.ts";
import { cardWebsite, lookName, lookOf } from "./face.ts";
import { worstGate, type Gate } from "./impact.ts";
import { glyph, iconUrl, faviconUrl } from "./CardMark.tsx";
import { readyMeta, useSiteMeta, type SiteMetaStore } from "./site-meta.ts";
import "./card-icon-picker.css";

interface CardIconPickerProps {
  readonly card: Card;
  readonly siteMeta: SiteMetaStore;
  readonly gate: Gate;
  readonly stageGate: Gate;
  readonly onClose: () => void;
  readonly onSave: (choice: string | null | File) => Promise<void>;
}

const modes = [
  { value: "auto", label: "Automatic" },
  { value: "custom", label: "Custom" },
] as const;

type Source = "auto" | "builtin" | "favicon" | "symbol" | "emoji" | "image" | "upload" | CapabilityKey;
const custom = (source: Source) =>
  source === "symbol" || source === "emoji" || source === "image" || source === "upload";
const capitalize = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);

export function CardIconPicker({ card, siteMeta, gate, stageGate, onClose, onSave }: CardIconPickerProps) {
  const { title, icon, address } = useSiteFace(card);
  const website = address ? cardWebsite(card) : null;
  const { favicons } = useUiPrefs();
  const supplied = capabilityKeys(card).filter((key) => suppliedIcon(card, key));
  const defaultSource = lookName(lookOf(card));
  const defaultLabel =
    icon.kind === "text" ? defaultSource + " · Supplied icon" : "Kitshn · " + defaultSource + " symbol";
  const { state, refresh } = useSiteMeta(siteMeta, card.id, address);
  const meta = readyMeta(state);
  const fromSite = meta?.faviconSource === "site";
  const [broken, setBroken] = useState<string | null>(null);
  // The Worker reuses its favicon path across refreshes. Demo icons are already data URLs.
  const favicon = faviconUrl(meta);
  const available = favicon && broken !== favicon;
  const live = available && fromSite;
  const loading = !state || state.status === "loading";

  const current = parseCardIcon(card.icon);
  const saved = current?.kind === "image" ? iconUrl(card) : null;
  const [source, setSource] = useState<Source>(
    current?.kind === "cap" ? current.key : (current?.kind ?? "auto"),
  );
  const [lastCustom, setLastCustom] = useState<Source>("symbol");
  const [symbol, setSymbol] = useState(current?.kind === "symbol" ? current.symbol : ICON_SYMBOLS[0]);
  const [color, setColor] = useState(current?.kind === "symbol" ? current.color : ICON_COLORS[0]);
  const [emoji, setEmoji] = useState(current?.kind === "emoji" ? current.text : "");
  const [upload, setUpload] = useState<{ file: File; url: string } | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(
    () => () => {
      if (upload) URL.revokeObjectURL(upload.url);
    },
    [upload],
  );

  function select(next: Source) {
    if (custom(source) && !custom(next)) setLastCustom(source === "upload" && !upload ? "symbol" : source);
    setSource(next);
    setError(null);
  }

  function chooseFile(file: File) {
    select("upload");
    if (!IMAGE_TYPES.some((type) => type === file.type) || file.size > MAX_BYTES || file.size === 0) {
      setUpload(null);
      setError(`Choose a PNG, JPEG or WebP up to ${storageText(MAX_BYTES)}.`);
      return;
    }
    setUpload({ file, url: URL.createObjectURL(file) });
  }

  const emojiError = source === "emoji" && !isCardEmoji(emoji.trim());
  const choices = {
    auto: null,
    builtin: "builtin",
    favicon: "favicon",
    image: card.icon,
    symbol: `symbol:${symbol}:${color}`,
    emoji: emojiError ? undefined : `emoji:${emoji.trim()}`,
    upload: upload?.file,
  };
  const selected = isCapabilityKey(source) ? suppliedIcon(card, source) : null;
  const choice = isCapabilityKey(source) ? (selected ? "cap:" + source : undefined) : choices[source];
  const saveGate = source === "upload" ? worstGate([gate, stageGate]) : gate;
  const disabled =
    (source === "favicon" && !live) ||
    saving ||
    saveGate.kind === "deny" ||
    choice === undefined ||
    choice === card.icon;
  async function save() {
    if (disabled) return;
    setSaving(true);
    setError(null);
    try {
      await onSave(choice);
      onClose();
    } catch (reason) {
      setError(messageOf(reason));
      setSaving(false);
    }
  }

  const builtin = glyph(icon);
  const siteImage = available ? <img alt="" src={favicon} onError={() => setBroken(favicon)} /> : builtin;
  let preview: ReactNode = builtin;
  let description = source === "favicon" && !live ? "Favicon unavailable · " + defaultLabel : defaultLabel;
  if ((source === "auto" && favicons && available) || (source === "favicon" && live)) {
    preview = siteImage;
    description = fromSite
      ? (website?.provider ?? "Website") + " · Website favicon"
      : meta?.faviconSource === "fallback"
        ? "Kitshn · Deployment artwork"
        : "Cached icon";
  } else if (isCapabilityKey(source)) {
    preview = selected ?? builtin;
    description = lookName(source) + (selected ? " · Supplied icon" : " unavailable · Using card default");
  } else if (source === "symbol") {
    preview = <Icon name={symbol} />;
    description = `Custom · ${capitalize(color)} ${symbol}`;
  } else if (source === "emoji" && !emojiError) {
    preview = emoji.trim();
    description = "Custom · Emoji";
  } else if (source === "image" && saved) {
    preview = <img alt="" src={saved} />;
    description = "Custom · Saved image";
  } else if (source === "upload" && upload) {
    preview = (
      <img
        alt=""
        src={upload.url}
        onError={() => {
          setUpload(null);
          setError("Cannot open this image. Choose another file.");
        }}
      />
    );
    description = "Custom · " + upload.file.name;
  }
  const isCustom = custom(source);

  function palette<T extends string>(
    label: string,
    items: readonly T[],
    value: T,
    change: (item: T) => void,
    art?: (item: T) => ReactNode,
  ) {
    return (
      <div className="icon-palette" role="group" aria-label={label}>
        {items.map((item) => {
          const active = source === "symbol" && item === value;
          return (
            <Button
              key={item}
              data-color={art ? undefined : item}
              aria-label={capitalize(item)}
              pressed={active}
              onClick={() => {
                change(item);
                select("symbol");
              }}
            >
              {art ? art(item) : active && <Icon name="check" />}
            </Button>
          );
        })}
      </div>
    );
  }

  function option(value: Source, label: string, detail: string, art: ReactNode) {
    return (
      <Button
        key={value}
        className="icon-option"
        disabled={value === "favicon" && !live}
        pressed={source === value}
        onClick={() => select(value)}
      >
        <span className="icon-sample" aria-hidden="true">
          {art}
        </span>
        <span className="icon-copy">
          {label}
          <small>{detail}</small>
        </span>
        {source === value && <Icon name="check" />}
      </Button>
    );
  }

  return (
    <Dialog
      open
      className="card-icon-picker"
      heading="Card icon"
      headerActions={<GateTag gate={saveGate} />}
      busy={saving}
      onClose={onClose}
      footer={
        <>
          <span className="muted">Map only</span>
          <Button disabled={saving} onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={disabled} onClick={save}>
            {saving ? "Saving…" : "Save icon"}
          </Button>
        </>
      }
    >
      <div className="icon-preview" aria-live="polite">
        <div className="icon-pair" aria-hidden="true">
          <span data-color={source === "symbol" ? color : undefined}>{preview}</span>
          <span data-color={source === "symbol" ? color : undefined}>{preview}</span>
        </div>
        <div className="icon-copy">
          <strong className="clip">{title}</strong>
          <small>{description}</small>
        </div>
      </div>
      <fieldset disabled={saving}>
        <Segmented
          size="lg"
          label="Icon mode"
          options={modes}
          value={isCustom ? "custom" : "auto"}
          onChange={(value) => select(value === "auto" ? "auto" : isCustom ? source : lastCustom)}
        />
        {isCustom ? (
          <>
            <small className="icon-origin muted">Your icon stays on the map when other icons change.</small>
            {palette("Symbol", ICON_SYMBOLS, symbol, setSymbol, (item) => (
              <Icon name={item} />
            ))}
            {palette("Symbol color", ICON_COLORS, color, setColor)}
            <div className="icon-inputs">
              <Field
                label="Emoji"
                value={emoji}
                placeholder="Paste"
                autoComplete="off"
                error={emojiError ? "Enter one emoji." : null}
                onChange={(event) => {
                  setEmoji(event.target.value);
                  select("emoji");
                }}
                onClick={() => {
                  if (emoji) select("emoji");
                }}
              />
              <div>
                <input
                  hidden
                  ref={input}
                  type="file"
                  accept={IMAGE_TYPES.join(",")}
                  aria-label="Icon file"
                  onChange={(event) => {
                    const file = event.target.files?.[0];
                    if (file) chooseFile(file);
                    event.target.value = "";
                  }}
                />
                <Button disabled={stageGate.kind === "deny"} onClick={() => input.current?.click()}>
                  Upload image
                </Button>
                {stageGate.kind !== "allow" && <small>{stageGate.reason}</small>}
                <small className="muted">PNG, JPEG, WebP · ≤{storageText(MAX_BYTES)}</small>
              </div>
            </div>
          </>
        ) : (
          <div className="icon-options">
            {option(
              "auto",
              "Best available",
              !website
                ? "Follow the card default"
                : favicons
                  ? "Prefer the favicon when available"
                  : "Automatic favicons are off in this browser",
              <Icon name="auto" />,
            )}
            {(icon.kind === "glyph" || card.icon === "builtin") &&
              option(
                "builtin",
                icon.kind === "glyph" ? "Built-in symbol" : "Card default",
                defaultLabel,
                builtin,
              )}
            {(website || supplied.length > 0) && (
              <span className="label icon-source-heading">From capabilities</span>
            )}
            {website && (
              <div className="icon-site">
                {option(
                  "favicon",
                  website.provider,
                  "Website favicon · " +
                    (loading ? "Checking site…" : live ? website.address : "Favicon unavailable"),
                  live ? siteImage : <Icon name="globe" />,
                )}
                <Button
                  size="sm"
                  disabled={loading || state.refreshing || gate.kind === "deny"}
                  onClick={() => {
                    setError(null);
                    refresh().catch((reason: unknown) => setError(messageOf(reason)));
                  }}
                >
                  {!loading && state.refreshing ? "Refreshing…" : "Refresh"}
                </Button>
              </div>
            )}
            {supplied.map((key) => option(key, lookName(key), "Supplied icon", suppliedIcon(card, key)))}
            {favicons && meta?.faviconSource === "fallback" && (
              <small className="muted icon-origin">
                Best available uses Kitshn’s deployment artwork until the website supplies a favicon.
              </small>
            )}
          </div>
        )}
        {saved && option("image", "Saved image", "Keep this image", <img src={saved} alt="" />)}
      </fieldset>
      {gate.kind === "deny" && <small className="muted">{gate.reason}</small>}
      {error && (
        <div className="field-error" role="alert">
          {error}
        </div>
      )}
    </Dialog>
  );
}
