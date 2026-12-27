// The name and notes of a card in its panel, which `card.set_data` saves (control on the card). A viewer who may not
// change them reads the notes only.
import { CARD_NAME_MAX, type Card, type Graph, type MemberId } from "@kitshn/core/client";
import { useState } from "react";
import { resultNotice } from "../lib/plugin-op.ts";
import { Button } from "../primitives/Button.tsx";
import { Field } from "../primitives/Field.tsx";
import { TextArea } from "../viewers/ActiveSiteParts.tsx";
import { GateTag } from "./ActionGate.tsx";
import "./capabilities.css";
import { kernelGate, type GateOptions } from "./impact.ts";
import type { RoomsStore } from "./store.ts";
import { draftKey } from "../lib/drafts.ts";
import { useHold } from "../lib/reload.ts";

interface Draft {
  /** null: untouched, so it follows a change that somebody else makes. */
  readonly name: string | null;
  readonly notes: string | null;
}
const UNTOUCHED: Draft = { name: null, notes: null };
/** What somebody typed stays in this tab when they close the card, until they save or reset it. */
function useDraft(viewer: MemberId, cardId: string) {
  const key = draftKey(viewer, cardId);
  const [draft, setDraft] = useState<Draft>(() => {
    try {
      return { ...UNTOUCHED, ...(JSON.parse(sessionStorage.getItem(key) ?? "{}") as Partial<Draft>) };
    } catch {
      return UNTOUCHED;
    }
  });
  const keep = (next: Draft) => {
    setDraft(next);
    try {
      if (next.name === null && next.notes === null) sessionStorage.removeItem(key);
      else sessionStorage.setItem(key, JSON.stringify(next));
    } catch {
      // Blocked storage keeps the draft only while the card is open.
    }
  };
  return [draft, keep] as const;
}

/** The limit of `card.set_data` (`Notes` of the core ops). */
const MAX_NOTES = 4000;

export interface CardAboutProps {
  readonly card: Card;
  readonly graph: Graph;
  readonly viewer: MemberId;
  readonly now: number;
  readonly gateOptions: GateOptions;
  readonly store: Pick<RoomsStore, "run">;
}

export function CardAbout({ card, graph, viewer, now, gateOptions, store }: CardAboutProps) {
  const [draft, setDraft] = useDraft(viewer, card.id);
  const name = draft.name ?? card.name;
  const notes = draft.notes ?? card.notes;
  const [saving, setSaving] = useState(false);
  const [alert, setAlert] = useState<string | null>(null);
  useHold(name.trim() !== card.name || notes !== card.notes);
  const gate = kernelGate(
    graph,
    viewer,
    { op: "card.set_data", input: { cardId: card.id } },
    now,
    gateOptions,
  );
  if (gate.kind === "deny")
    return card.notes === "" ? null : (
      <section className="card-about" aria-label="Notes">
        <span className="label">Notes</span>
        <p className="card-notes">{card.notes}</p>
      </section>
    );
  const title = name.trim();
  const changed = {
    ...(title !== card.name ? { name: title } : {}),
    ...(notes !== card.notes ? { notes } : {}),
  };
  const nameError = title === "" ? "Give the card a name." : null;
  const ready = Object.keys(changed).length > 0 && nameError === null && !saving;
  const reset = () => setDraft(UNTOUCHED);
  const save = async () => {
    setSaving(true);
    setAlert(null);
    const result = await store.run("card.set_data", { cardId: card.id, ...changed });
    setSaving(false);
    if (!result.ok) setAlert(resultNotice(result) ?? "The card was not saved.");
    else reset();
  };
  return (
    <form
      className="card-about"
      aria-label="Name and notes"
      onSubmit={(event) => {
        event.preventDefault();
        if (ready) void save();
      }}
    >
      <Field
        label="Name"
        value={name}
        maxLength={CARD_NAME_MAX}
        error={nameError}
        onChange={({ target }) =>
          setDraft({ ...draft, name: target.value === card.name ? null : target.value })
        }
      />
      <TextArea
        label="Notes"
        value={notes}
        rows={3}
        placeholder="What this card is for"
        onChange={(next) => setDraft({ ...draft, notes: next === card.notes ? null : next })}
      />
      {notes.length > MAX_NOTES && <span className="field-error">At most {MAX_NOTES} characters.</span>}
      <span className="card-about-actions">
        <GateTag gate={gate} />
        <Button size="sm" disabled={saving || Object.keys(changed).length === 0} onClick={reset}>
          Reset
        </Button>
        <Button type="submit" size="sm" variant="primary" disabled={!ready || notes.length > MAX_NOTES}>
          {saving ? "Saving…" : "Save"}
        </Button>
      </span>
      {alert !== null && (
        <p className="matrix-alert" role="alert">
          {alert}
        </p>
      )}
    </form>
  );
}
