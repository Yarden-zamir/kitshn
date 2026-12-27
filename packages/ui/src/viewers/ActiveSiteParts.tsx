// The small controls that the Active Site sections share: number and text-area fields, the card, store and Member
// pickers, and `ConfigSection`, the list editor of one record of the config (collections, queries, hooks, ...).
import type { Card, CardId, Graph, MemberId } from "@kitshn/core/client";
import { useId, useState, type ReactNode } from "react";
import { Button } from "../primitives/Button.tsx";
import { cx } from "../primitives/cx.ts";
import { Field } from "../primitives/Field.tsx";
import { EVERYONE_MEMBER_ID } from "../rooms/model.ts";
import { cardFace } from "../rooms/face.ts";
import { MenuButton } from "./MenuButton.tsx";
import { isVault } from "./stores.ts";
import { SLUG, type ActiveConfig } from "./active-site.ts";
import { useHold } from "../lib/reload.ts";

/** Saves the whole `active` config: the error text, or null when it saved. */
export type Save = (next: ActiveConfig) => Promise<string | null>;

export function NumberField(props: {
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly placeholder?: string;
  readonly error?: string | null;
}) {
  return (
    <Field
      label={props.label}
      inputMode="decimal"
      value={props.value}
      placeholder={props.placeholder}
      error={props.error ?? null}
      onChange={(event) => props.onChange(event.currentTarget.value)}
    />
  );
}

/** A multi-line `.field`, for JSON and SQL. */
export function TextArea(props: {
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly rows?: number;
  readonly error?: string | null;
  readonly placeholder?: string;
  readonly hint?: string;
  readonly readOnly?: boolean;
}) {
  const id = useId();
  const error = props.error ?? null;
  return (
    <div className="field-wrap">
      <label htmlFor={id} className="label">
        {props.label}
      </label>
      <textarea
        id={id}
        className="field as-textarea mono"
        rows={props.rows ?? 4}
        spellCheck={false}
        value={props.value}
        placeholder={props.placeholder}
        readOnly={props.readOnly}
        aria-invalid={error === null ? undefined : true}
        aria-describedby={
          [props.hint && `${id}-hint`, error !== null && `${id}-error`].filter(Boolean).join(" ") || undefined
        }
        onChange={(event) => props.onChange(event.currentTarget.value)}
      />
      {props.hint && (
        <span id={`${id}-hint`} className="muted">
          {props.hint}
        </span>
      )}
      {error !== null && (
        <span id={`${id}-error`} className="field-error">
          {error}
        </span>
      )}
    </div>
  );
}

/** A labelled pick of one value from a menu, with the current value on the button. */
export function Pick<T extends string>(props: {
  readonly label: string;
  readonly value: T | null;
  readonly options: readonly { readonly value: T; readonly label: string }[];
  readonly onChange: (value: T) => void;
  readonly placeholder?: string;
  readonly disabled?: boolean;
}) {
  const current = props.options.find((option) => option.value === props.value);
  return (
    <div className="field-wrap">
      <span className="label">{props.label}</span>
      <MenuButton
        label={props.label}
        aria-label={`${props.label}: ${current?.label ?? props.placeholder ?? "none"}`}
        disabled={props.disabled ?? false}
        className="as-pick"
        items={props.options.map((option) => ({
          id: option.value,
          label: option.label,
          onSelect: () => props.onChange(option.value),
        }))}
      >
        <span className="clip">{current?.label ?? props.placeholder ?? "Pick…"}</span>
      </MenuButton>
    </div>
  );
}

const cardOption = (card: Card) => ({ value: card.id, label: cardFace(card).title });

/** Every card (or every card except `except`), by title. */
export const cardOptions = (graph: Graph, except?: CardId) =>
  [...graph.cards.values()]
    .filter((card) => except === undefined || card.id !== except)
    .map(cardOption)
    .sort((a, b) => a.label.localeCompare(b.label));

/**
 * The vaults (cards with `values_meta`), whose secrets hold a hook URL or a shared secret. `self`: a card that may hold
 * its own key, such as a proxy card, which comes first as `This card`.
 */
export const storeOptions = (graph: Graph, self?: Card) => [
  ...(self === undefined ? [] : [{ value: self.id, label: `This card · ${cardFace(self).title}` }]),
  ...[...graph.cards.values()]
    .filter((card) => isVault(card) && card.id !== self?.id)
    .map(cardOption)
    .sort((a, b) => a.label.localeCompare(b.label)),
];

/** Adds a Member that a push reaches: anyone but `everyone`, which has no devices. */
export function MemberPicker(props: {
  readonly graph: Graph;
  readonly exclude: readonly string[];
  readonly disabled: boolean;
  readonly onPick: (id: MemberId) => void;
}) {
  const members = [...props.graph.members.values()]
    .filter((member) => member.id !== EVERYONE_MEMBER_ID && !props.exclude.includes(member.id))
    .sort((a, b) => a.name.localeCompare(b.name));
  return (
    <MenuButton
      label="Add recipient"
      disabled={props.disabled || members.length === 0}
      items={members.map((member) => ({
        id: member.id,
        label: member.name,
        hint: member.kind === "leaf" ? member.verifier : member.kind,
        onSelect: () => props.onPick(member.id),
      }))}
    >
      Add recipient
    </MenuButton>
  );
}

/** Comma-separated names to a list, and back. */
export const listOf = (text: string) =>
  text
    .split(",")
    .map((each) => each.trim())
    .filter((each) => each !== "");
export const textOf = (list: readonly string[] | undefined) => (list ?? []).join(", ");

/** Optional JSON text to a value; undefined for blank, a problem for text that does not parse. */
export function jsonOf(text: string): { readonly value: unknown } | { readonly problem: string } | undefined {
  if (text.trim() === "") return undefined;
  try {
    return { value: JSON.parse(text) };
  } catch {
    return { problem: "Not valid JSON." };
  }
}

export const nameProblem = (name: string) =>
  SLUG.test(name) ? null : "A lowercase slug: a-z, 0-9, _ and -, at most 64 characters.";

/** The form of one entry: its name and its editable fields as text, plus the stored entry it started from. */
export interface Draft<F> {
  readonly before: string | null;
  readonly name: string;
  readonly form: F;
}

export interface ConfigSectionProps<T, F> {
  readonly title: string;
  readonly hint: ReactNode;
  readonly entries: Readonly<Record<string, T>> | undefined;
  readonly editable: boolean;
  /** The route of an entry, such as `/_kitshn/hook/<name>`; null for none. */
  readonly route?: (name: string) => string;
  /** One line about an entry, beside its name. */
  readonly summary: (entry: T) => ReactNode;
  readonly toForm: (entry: T | null) => F;
  /** The entry of a form, or a problem for people. */
  readonly fromForm: (form: F, base: T | null) => T | { readonly problem: string };
  readonly editor: (form: F, set: (form: F) => void, name: string) => ReactNode;
  /** Writes the record with `name` set to `entry` (null removes it) and `before` renamed. */
  readonly onSave: (name: string, entry: T | null, before: string | null) => Promise<string | null>;
  readonly addLabel?: string;
  /** What stands under an entry. */
  readonly below?: (name: string) => ReactNode;
}

const isProblem = (value: unknown): value is { readonly problem: string } =>
  typeof value === "object" && value !== null && "problem" in value;

/** The list of one config record: each entry as a scannable row, with an inline editor for one entry at a time. */
export function ConfigSection<T, F>(props: ConfigSectionProps<T, F>) {
  const { title, entries, editable, summary } = props;
  const [draft, setDraft] = useState<Draft<F> | null>(null);
  useHold(draft !== null);
  const [problem, setProblem] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const names = Object.keys(entries ?? {}).sort();
  const open = (name: string | null) => {
    setProblem(null);
    setRemoving(null);
    setDraft({ before: name, name: name ?? "", form: props.toForm(name === null ? null : entries![name]!) });
  };
  const submit = async () => {
    if (draft === null) return;
    const bad = nameProblem(draft.name);
    if (bad !== null) return setProblem(`Name: ${bad}`);
    if (draft.name !== draft.before && Object.hasOwn(entries ?? {}, draft.name))
      return setProblem(`${title} already holds ${draft.name}.`);
    const base = draft.before === null ? null : (entries?.[draft.before] ?? null);
    const entry = props.fromForm(draft.form, base);
    if (isProblem(entry)) return setProblem(entry.problem);
    const error = await props.onSave(draft.name, entry, draft.before);
    if (error === null) setDraft(null);
    else setProblem(error);
  };
  const editor =
    draft === null ? null : (
      <div
        className="as-editor"
        role="group"
        aria-label={draft.before === null ? `New ${title}` : `Edit ${draft.before}`}
      >
        <Field
          label="Name"
          value={draft.name}
          className="mono"
          autoFocus
          onChange={(event) => setDraft({ ...draft, name: event.currentTarget.value })}
        />
        {props.editor(draft.form, (form) => setDraft({ ...draft, form }), draft.name)}
        {problem !== null && (
          <p className="as-problem" role="alert">
            {problem}
          </p>
        )}
        <div className="as-row">
          <Button size="sm" variant="primary" disabled={!editable} onClick={() => void submit()}>
            Save
          </Button>
          <Button size="sm" onClick={() => setDraft(null)}>
            Cancel
          </Button>
        </div>
      </div>
    );
  return (
    <section className="as-group" aria-label={title}>
      <div className="as-group-head">
        <span className="label">{title}</span>
        <span className="tag plain">{names.length}</span>
        <span className="grow" />
        <Button size="sm" disabled={!editable || draft !== null} onClick={() => open(null)}>
          {props.addLabel ?? "Add"}
        </Button>
      </div>
      <p className="muted as-hint">{props.hint}</p>
      {draft?.before === null && editor}
      {names.length > 0 && (
        <ul className="as-list">
          {names.map((name) => (
            <li key={name} className={cx("as-item", draft?.before === name && "editing")}>
              {draft?.before === name ? (
                editor
              ) : (
                <>
                  <div className="as-item-main">
                    <span className="as-item-name mono">{name}</span>
                    <span className="as-item-summary">{summary(entries![name]!)}</span>
                    {props.route && <span className="as-item-route mono muted">{props.route(name)}</span>}
                    {props.below?.(name)}
                  </div>
                  {removing === name ? (
                    <div className="as-row">
                      <span>Remove {name}?</span>
                      <Button
                        size="sm"
                        variant="danger"
                        disabled={!editable}
                        onClick={() => void props.onSave(name, null, null).then(() => setRemoving(null))}
                      >
                        Remove
                      </Button>
                      <Button size="sm" onClick={() => setRemoving(null)}>
                        Cancel
                      </Button>
                    </div>
                  ) : (
                    <div className="as-row">
                      <Button
                        size="sm"
                        aria-label={`Edit ${name}`}
                        disabled={!editable || draft !== null}
                        onClick={() => open(name)}
                      >
                        Edit
                      </Button>
                      <Button
                        size="sm"
                        aria-label={`Remove ${name}`}
                        disabled={!editable || draft !== null}
                        onClick={() => setRemoving(name)}
                      >
                        Remove
                      </Button>
                    </div>
                  )}
                </>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
