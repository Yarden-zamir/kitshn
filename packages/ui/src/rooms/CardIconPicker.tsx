import {
  lookCapability,
  type Card,
  CARD_ICON_TYPES as IMAGE_TYPES,
  CARD_ICON_COLORS as ICON_COLORS,
  CARD_ICON_SYMBOLS as ICON_SYMBOLS,
} from "@kitshn/core/client";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { messageOf } from "../panels/load.tsx";
import { Button } from "../primitives/Button.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import { Field } from "../primitives/Field.tsx";
import { Icon } from "../primitives/Icons.tsx";
import { Segmented } from "../primitives/Segmented.tsx";
import { GateTag } from "./ActionGate.tsx";
import { cardFace, cardWebsite, lookName, lookOf } from "./face.ts";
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

const MAX_KIB = 100;
const modes = [
  { value: "auto", label: "Automatic" },
  { value: "custom", label: "Custom" },
] as const;

type Source = "auto" | "builtin" | "favicon" | "symbol" | "emoji" | "image" | "upload";
const custom = (source: Source) => source !== "auto" && source !== "builtin" && source !== "favicon";
const capitalize = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);

export function CardIconPicker({ card, siteMeta, gate, stageGate, onClose, onSave }: CardIconPickerProps) {
  const { title, icon, address } = cardFace(card);
  const website = cardWebsite(card);
  const defaultSource = lookCapability(card) ? lookName(lookOf(card)) : null;
  const defaultLabel =
    icon.kind === "text"
      ? (defaultSource ?? "Capability") + " · Supplied icon"
      : "Kitshn · " + (defaultSource ?? "Card") + " symbol";
  const { state, refresh } = useSiteMeta(siteMeta, card.id, address);
  const meta = readyMeta(state);
  const fromSite = meta?.faviconSource === "site";
  const [broken, setBroken] = useState<string | null>(null);
  // The Worker reuses its favicon path across refreshes. Demo icons are already data URLs.
  const favicon = faviconUrl(meta);
  const available = favicon && broken !== favicon;
  const live = available && fromSite;
  const loading = !state || state.status === "loading";

  const [kind, name, tone] = card.icon?.split(":") ?? [];
  const saved = kind === "image" && card.icon ? iconUrl(card) : null;
  const [source, setSource] = useState<Source>(
    kind === "builtin" || kind === "favicon" || kind === "image" || kind === "emoji" || kind === "symbol"
      ? kind
      : "auto",
  );
  const [symbol, setSymbol] = useState(ICON_SYMBOLS.find((item) => item === name) ?? ICON_SYMBOLS[0]);
  const [lastCustom, setLastCustom] = useState<Source>("symbol");
  const [color, setColor] = useState(ICON_COLORS.find((item) => item === tone) ?? ICON_COLORS[0]);
  const [emoji, setEmoji] = useState(kind === "emoji" ? (name ?? "") : "");
  const [upload, setUpload] = useState<{ file: File; url: string } | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const controls = useRef<HTMLFieldSetElement>(null);
  useEffect(() => {
    if (!saving) return;
    const dialog = controls.current?.closest("dialog");
    const keepOpen = (event: Event) => event.preventDefault();
    dialog?.addEventListener("cancel", keepOpen);
    return () => dialog?.removeEventListener("cancel", keepOpen);
  }, [saving]);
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
    if (!IMAGE_TYPES.some((type) => type === file.type) || file.size > MAX_KIB * 1024 || file.size === 0) {
      setUpload(null);
      setError(`Choose a PNG, JPEG or WebP up to ${MAX_KIB} KiB.`);
      return;
    }
    setUpload({ file, url: URL.createObjectURL(file) });
  }

  const emojiError =
    source === "emoji" && (emoji.trim().length > 64 || !/^\p{RGI_Emoji}$/v.test(emoji.trim()));
  const choices = {
    auto: null,
    builtin: "builtin",
    favicon: "favicon",
    image: card.icon,
    symbol: `symbol:${symbol}:${color}`,
    emoji: emojiError ? undefined : `emoji:${emoji.trim()}`,
    upload: upload?.file,
  };
  const choice = choices[source];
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
  let description =
    source === "favicon" && !live
      ? "Favicon unavailable · Using " +
        (icon.kind === "text" ? "supplied icon" : (defaultSource ?? "card") + " symbol")
      : defaultLabel;
  if ((source === "auto" && available) || (source === "favicon" && live)) {
    preview = siteImage;
    description = fromSite
      ? (website?.provider ?? "Website") + " · Website favicon"
      : meta?.faviconSource === "fallback"
        ? "Kitshn · Deployment artwork"
        : "Cached icon";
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

  function option(value: Source, label: string, detail: string, art: ReactNode) {
    return (
      <Button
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
      onClose={() => {
        if (!saving) onClose();
      }}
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
      <fieldset ref={controls} disabled={saving}>
        <Segmented
          label="Icon mode"
          options={modes}
          value={isCustom ? "custom" : "auto"}
          onChange={(value) => select(value === "auto" ? "auto" : isCustom ? source : lastCustom)}
        />
        {isCustom ? (
          <>
            <small className="icon-origin muted">
              {website
                ? "Your icon stays on the map even if the " + website.provider + " favicon changes."
                : "Your icon stays on the map when capabilities change."}
            </small>
            <div className="icon-palette" role="group" aria-label="Symbol">
              {ICON_SYMBOLS.map((item) => (
                <Button
                  key={item}
                  aria-label={capitalize(item)}
                  pressed={source === "symbol" && item === symbol}
                  onClick={() => {
                    setSymbol(item);
                    select("symbol");
                  }}
                >
                  <Icon name={item} />
                </Button>
              ))}
            </div>
            <div className="icon-palette" role="group" aria-label="Symbol color">
              {ICON_COLORS.map((item) => (
                <Button
                  key={item}
                  data-color={item}
                  aria-label={capitalize(item)}
                  pressed={source === "symbol" && item === color}
                  onClick={() => {
                    setColor(item);
                    select("symbol");
                  }}
                >
                  {item === color && source === "symbol" && <Icon name="check" />}
                </Button>
              ))}
            </div>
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
                <small className="muted">PNG, JPEG, WebP · ≤{MAX_KIB} KiB</small>
              </div>
            </div>
          </>
        ) : (
          <div className="icon-options">
            {option(
              "auto",
              "Best available",
              website ? "Prefer the favicon when available" : "Follow the card default",
              <Icon name="auto" />,
            )}
            {icon.kind === "glyph" &&
              option(
                "builtin",
                "Built-in symbol",
                defaultSource ? "Kitshn default for " + defaultSource : "Kitshn card",
                builtin,
              )}
            {(website || icon.kind === "text") && (
              <span className="label icon-source-heading">From capabilities</span>
            )}
            {website && (
              <div className="icon-site">
                {option(
                  "favicon",
                  "Website favicon",
                  website.provider +
                    " · " +
                    (loading ? "Checking site…" : live ? website.address : "Favicon unavailable"),
                  live ? siteImage : <Icon name="globe" />,
                )}
                <Button
                  size="sm"
                  disabled={loading || state.refreshing || gate.kind === "deny"}
                  onClick={() => {
                    setRefreshError(null);
                    refresh().catch((reason: unknown) => setRefreshError(messageOf(reason)));
                  }}
                >
                  {!loading && state.refreshing ? "Refreshing…" : "Refresh"}
                </Button>
              </div>
            )}
            {icon.kind === "text" &&
              option("builtin", "Supplied icon", defaultSource ?? "Connected capability", builtin)}
            {meta?.faviconSource === "fallback" && (
              <small className="muted icon-origin">
                Best available uses Kitshn’s deployment artwork until the website supplies a favicon.
              </small>
            )}
            {refreshError && (
              <div role="alert" className="field-error">
                {refreshError}
              </div>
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
