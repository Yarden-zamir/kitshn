import { machinePlace, previewOf, workloadDriver, type Card, type Graph } from "@kitshn/core/client";
import { useId, useState } from "react";
import { messageOf } from "../panels/load.tsx";
import { Button } from "../primitives/Button.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import { Field } from "../primitives/Field.tsx";
import { Icon } from "../primitives/Icons.tsx";
import { Segmented } from "../primitives/Segmented.tsx";
import { Switch } from "../primitives/Toggle.tsx";
import type { StoresSource } from "../viewers/stores.ts";
import { addAction, newAction, type ActionDraft } from "./add-action.ts";
import { cardFace, cardTitle } from "./face.ts";
import "./add-action.css";

interface AddActionProps {
  readonly card: Card;
  readonly graph: Graph;
  readonly stores: StoresSource;
  readonly scheduled: boolean;
  readonly onClose: () => void;
  readonly onSaved: () => void;
}

export function AddAction({ card, graph, stores, scheduled, onClose, onSaved }: AddActionProps) {
  const formId = useId();
  const [draft, setDraft] = useState(() => newAction(card, scheduled));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const machine = machinePlace(card);
  const preview = previewOf(card) !== null;
  const update = (change: Partial<ActionDraft>) => {
    setDraft({ ...draft, ...change });
    setError(null);
  };

  async function save() {
    if (saving) return;
    const result = addAction(card, draft);
    if ("error" in result) {
      setError(result.error);
      return;
    }
    setError(null);
    setSaving(true);
    try {
      await stores.configureActions(card.id, result.actions, "append");
    } catch (cause) {
      setError(messageOf(cause));
      setSaving(false);
      return;
    }
    onSaved();
  }

  return (
    <Dialog
      open
      className="add-action"
      heading={
        <>
          <Icon name={draft.scheduled ? "clock" : "bolt"} />
          {draft.scheduled ? "Schedule an action" : "Add an action"}
          <span className="muted clip">{cardFace(card).title}</span>
        </>
      }
      onClose={onClose}
      footer={
        <>
          {error !== null && (
            <span className="field-error" role="alert">
              {error}
            </span>
          )}
          <Button onClick={onClose}>{saving ? "Close" : "Cancel"}</Button>
          <Button type="submit" form={formId} variant="primary" disabled={saving}>
            {saving ? "Saving…" : draft.scheduled ? "Schedule action" : "Add action"}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        autoComplete="off"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <fieldset className="form" disabled={saving}>
          <Field
            label="Action name"
            value={draft.title}
            placeholder={draft.kind === "http" ? "Check API health" : "Check disk space"}
            onChange={(event) => update({ title: event.target.value })}
            maxLength={80}
            autoFocus
          />
          <div className="add-action-kinds" role="group" aria-label="Action type">
            <Button
              pressed={draft.kind === "command"}
              disabled={machine === null}
              onClick={() => update({ kind: "command" })}
            >
              <Icon name="machine" /> Run a command
            </Button>
            <Button pressed={draft.kind === "http"} onClick={() => update({ kind: "http" })}>
              <Icon name="globe" /> Call an API
            </Button>
          </div>
          {machine === null && <p className="matrix-note">Commands need a card on a machine.</p>}
          {draft.kind === "command" ? (
            <>
              <Field
                label="Command"
                className="mono"
                placeholder="df -h"
                value={draft.command}
                spellCheck={false}
                autoCapitalize="none"
                onChange={(event) => update({ command: event.target.value })}
              />
              <p className="matrix-note">
                Kitshn runs the program directly. Quote arguments with spaces. Keep secrets out of commands.
              </p>
              {workloadDriver(card) === "compose" && (
                <Field
                  label="Compose service (optional)"
                  placeholder="Leave blank to run on the host"
                  value={draft.service}
                  maxLength={4096}
                  autoCapitalize="none"
                  onChange={(event) => update({ service: event.target.value })}
                />
              )}
              {machine !== null && !draft.service.trim() && (
                <p className="matrix-note">
                  You need permission to run commands on <strong>{cardTitle(graph, machine)}</strong>.
                </p>
              )}
            </>
          ) : (
            <>
              <Segmented
                label="HTTP method"
                options={(["GET", "POST", "HEAD"] as const).map((method) => ({
                  value: method,
                  label: method,
                }))}
                value={draft.method}
                onChange={(method) => update({ method })}
              />
              <Field
                label="Public HTTPS URL"
                className="mono"
                placeholder="https://example.org"
                value={draft.url}
                inputMode="url"
                spellCheck={false}
                autoCapitalize="none"
                maxLength={2048}
                onChange={(event) => update({ url: event.target.value })}
              />
              {draft.method === "POST" && (
                <label className="field-wrap">
                  <span className="label">Request body (optional)</span>
                  <textarea
                    className="field mono"
                    rows={3}
                    value={draft.body}
                    spellCheck={false}
                    onChange={(event) => update({ body: event.target.value })}
                  />
                </label>
              )}
              <p className="matrix-note">
                Kitshn calls this URL from the edge. Keep secrets out of the URL.
                {draft.method === "POST" && (
                  <>
                    {" "}
                    To send a secret from this card, use <code>{"{secret:KEY}"}</code> in the body.
                  </>
                )}
              </p>
            </>
          )}
          <div className="add-action-row">
            <span className="label">Who can run it</span>
            <Segmented
              label="Who can run it"
              options={[
                { value: "control", label: "Control only" },
                { value: "use", label: "Use or control" },
              ]}
              value={draft.level}
              onChange={(level) => update({ level })}
            />
          </div>
          <Switch
            label="Run on a schedule"
            disabled={preview}
            checked={draft.scheduled}
            onChange={(event) => update({ scheduled: event.target.checked })}
          />
          {preview && <p className="matrix-note">Preview cards cannot run actions on a schedule.</p>}
          {draft.scheduled && (
            <>
              <Segmented
                label="Repeat"
                options={[
                  { value: "hourly", label: "Hourly" },
                  { value: "daily", label: "Daily" },
                  { value: "custom", label: "Custom" },
                ]}
                value={draft.frequency}
                onChange={(frequency) => update({ frequency })}
              />
              {draft.frequency === "daily" && (
                <Field
                  label="Time (UTC)"
                  className="mono"
                  value={draft.time}
                  placeholder="03:00"
                  maxLength={5}
                  onChange={(event) => update({ time: event.target.value })}
                />
              )}
              {draft.frequency === "custom" && (
                <Field
                  label="Cron (UTC) · minute hour day month weekday"
                  className="mono"
                  value={draft.cron}
                  maxLength={128}
                  onChange={(event) => update({ cron: event.target.value })}
                />
              )}
              <p className="matrix-note">
                {draft.frequency === "hourly" && "Runs at the start of each hour. "}
                Scheduled runs use your permissions. You can still run this action by hand.
              </p>
            </>
          )}
        </fieldset>
      </form>
    </Dialog>
  );
}
