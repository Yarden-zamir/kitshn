// "Keep History for 90 days" in Settings (`diagnostics.set_history`): how long kitshn keeps what is over, what that takes,
// and what a shorter time deletes.
import { HISTORY_KEPT, HISTORY_KEPT_MIN_DAYS, type HistoryKept } from "@kitshn/core/history";
import { storageText } from "@kitshn/core/client";
import { useState, type FormEvent } from "react";
import { useDraftHold } from "../lib/reload.ts";
import { Button } from "../primitives/Button.tsx";
import { Field } from "../primitives/Field.tsx";
import { Facts, Row } from "../views/Row.tsx";
import { messageOf } from "./load.tsx";
import type { InstallationRead, PanelsSource } from "./source.ts";

const FIELDS = [
  { key: "days", label: "Days for changes and requests", min: HISTORY_KEPT_MIN_DAYS },
  { key: "jobDays", label: "Days for Jobs", min: HISTORY_KEPT_MIN_DAYS },
  { key: "changes", label: "Newest changes at most", min: 1 },
] as const;
const count = (value: number) => value.toLocaleString("en");
const texts = (kept: HistoryKept) => ({
  days: String(kept.days),
  jobDays: String(kept.jobDays),
  changes: String(kept.changes),
});

export function HistoryKeptRow(props: {
  readonly history: InstallationRead["history"];
  readonly set: PanelsSource["setHistory"];
  readonly onSaved: () => void;
  readonly now: number;
  readonly open: boolean;
  readonly onToggle: () => void;
}) {
  const { history, onSaved } = props;
  const { kept } = history;
  const [draft, setDraft] = useState(texts(kept));
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const wanted = FIELDS.map((field) => ({ ...field, value: Number(draft[field.key]) }));
  const changed = wanted.filter(({ key, value }) => value !== kept[key]);
  const wrong = (min: number, value: number) => !Number.isSafeInteger(value) || value < min;
  useDraftHold(draft, texts(kept));
  const less = changed.some(({ key, value }) => value < kept[key]);
  const save = async (event: FormEvent) => {
    event.preventDefault();
    setSending(true);
    try {
      await props.set(Object.fromEntries(changed.map(({ key, value }) => [key, value])));
      setNotice("Saved.");
      onSaved();
    } catch (error) {
      setNotice(messageOf(error));
    }
    setSending(false);
  };
  return (
    <Row
      icon="clock"
      tone="stone"
      name={`Keeps History for ${count(kept.days)} days`}
      text={`Jobs for ${count(kept.jobDays)} days, and at most the newest ${count(kept.changes)} changes`}
      now={props.now}
      open={props.open}
      onToggle={props.onToggle}
      status={notice}
      action={
        <Button size="sm" onClick={props.onToggle}>
          {props.open ? "Close" : "Change…"}
        </Button>
      }
    >
      <form className="history-kept" onSubmit={(event) => void save(event)}>
        {wanted.map(({ key, label, min, value }) => (
          <Field
            key={key}
            label={label}
            type="number"
            inputMode="numeric"
            min={min}
            step={1}
            required
            value={draft[key]}
            onChange={(event) => {
              setNotice(null);
              setDraft({ ...draft, [key]: event.target.value });
            }}
            error={
              !wrong(min, value)
                ? null
                : min === 1
                  ? "At least 1."
                  : `At least ${min}: the same call can come back for ${min} days, and kitshn then looks for what it did.`
            }
          />
        ))}
        <p>
          {less
            ? `What is older goes for good within some days, and Undo works only for a change that is still there. The last ${HISTORY_KEPT_MIN_DAYS} days always stay. Every owner gets a message on each device with notifications.`
            : "A longer time brings nothing back that is gone. It takes more space, and searches read more of what Cloudflare allows for a day."}{" "}
          A request that something still needs stays longer.
        </p>
        <Button
          type="submit"
          variant={less ? "danger" : "primary"}
          size="sm"
          disabled={sending || changed.length === 0 || wanted.some(({ min, value }) => wrong(min, value))}
        >
          {less ? "Save and delete what is older" : "Save"}
        </Button>
      </form>
      <Facts
        facts={[
          ["Changes now", `about ${count(history.changes)}`],
          ["Database of kitshn", storageText(history.bytes)],
          [
            "Default",
            `${HISTORY_KEPT.days} days, Jobs ${HISTORY_KEPT.jobDays} days, ${count(HISTORY_KEPT.changes)} changes`,
          ],
        ]}
      />
    </Row>
  );
}
