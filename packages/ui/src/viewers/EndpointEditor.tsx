// The panel of an `endpoint` card: where callers reach it (the proxy route and the loopback mesh name), then its config,
// which `endpoint.configure` saves as a whole. The panel names the secret store and key only: it never reads a value.
import type { Card, Graph, MemberId } from "@kitshn/core/client";
import { useEffect, useState } from "react";
import { Button } from "../primitives/Button.tsx";
import { CopyButton } from "../primitives/CopyButton.tsx";
import { Field } from "../primitives/Field.tsx";
import { Icon } from "../primitives/Icons.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { Checkbox, Switch } from "../primitives/Toggle.tsx";
import { GateTag, gateSentence } from "../rooms/ActionGate.tsx";
import { cardOpGate, worstGate, type GateOptions } from "../rooms/impact.ts";
import { Pick, storeOptions } from "./ActiveSiteParts.tsx";
import {
  ENDPOINT_CONFIGURE_OP,
  ENDPOINT_METHODS,
  ENDPOINT_PROXY_OP,
  MAX_FIXED_HEADERS,
  endpointOf,
  endpointPath,
  formOf,
  formProblems,
  inputOf,
  meshUrl,
  type EndpointForm,
  type EndpointsSource,
  type HeaderRow,
} from "./endpoint.ts";
// `Pick` draws with `.as-pick`.
import "./active-site.css";
import "./endpoint.css";

export interface EndpointEditorProps {
  readonly card: Card;
  readonly graph: Graph;
  readonly viewer: MemberId;
  readonly now: number;
  readonly endpoints: EndpointsSource;
  readonly gateOptions: GateOptions;
}

/** A read-only address with a copy button. */
function Route({ label, text }: { readonly label: string; readonly text: string }) {
  return (
    <div className="ep-route">
      <span className="label">{label}</span>
      <span className="address">
        <code className="mono clip">{text}</code>
        <CopyButton text={text} label={`Copy ${text}`} />
      </span>
    </div>
  );
}

export function EndpointEditor({ card, graph, viewer, now, endpoints, gateOptions }: EndpointEditorProps) {
  const config = endpointOf(card);
  const [form, setForm] = useState<EndpointForm>(() => formOf(config));
  const [touched, setTouched] = useState(false);
  const [saving, setSaving] = useState(false);
  const [alert, setAlert] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  // A new card body (a save here, an Undo, another person's change) resets an untouched form, so a saved form shows
  // the config as the Worker stored it.
  useEffect(() => {
    if (!touched) setForm(formOf(endpointOf(card)));
  }, [card.body, touched]);

  const store =
    form.useKey && form.storeId !== null ? graph.cards.get(form.storeId as Card["id"]) : undefined;
  const gate = worstGate([
    cardOpGate(graph, viewer, card, "control", ENDPOINT_CONFIGURE_OP, now, gateOptions),
    // `endpoint.configure` also needs `use` on the store whose key the endpoint borrows.
    ...(store === undefined
      ? []
      : [cardOpGate(graph, viewer, store, "use", ENDPOINT_CONFIGURE_OP, now, gateOptions)]),
  ]);
  const editable = gate.kind !== "deny" && !saving;
  const problems = formProblems(form);
  const ready = editable && touched && Object.keys(problems).length === 0;
  const shown = (field: keyof typeof problems) => (touched ? (problems[field] ?? null) : null);

  const edit = (patch: Partial<EndpointForm>) => {
    setForm((current) => ({ ...current, ...patch }));
    setTouched(true);
    setSaved(false);
  };
  const setRow = (index: number, patch: Partial<HeaderRow>) =>
    edit({ headers: form.headers.map((row, at) => (at === index ? { ...row, ...patch } : row)) });

  const save = async () => {
    setSaving(true);
    setAlert(null);
    try {
      await endpoints.configure(card.id, inputOf(form));
      setTouched(false);
      setSaved(true);
    } catch (error) {
      setAlert(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  };

  const origin = typeof window === "undefined" ? "" : window.location.origin;
  const granter =
    config?.grantedBy === undefined ? undefined : graph.members.get(config.grantedBy as MemberId);

  return (
    <section className="ep" aria-label={`Endpoint ${card.id}`}>
      <div className="ep-group">
        <div className="ep-head">
          <Icon name="plug" />
          <strong>Call it</strong>
          <span className="grow" />
          {config === null ? <Tag tone="stone">Not configured</Tag> : <Tag tone="green">Configured</Tag>}
        </div>
        <Route label="Proxy" text={`${origin}${endpointPath(card.id)}/<path>`} />
        <Route label="On a machine (loopback mesh)" text={meshUrl(card)} />
        <p className="muted">
          A caller needs <code>use</code> on this card, or a Wire that names <code>{ENDPOINT_PROXY_OP}</code>,
          with no approval and no passkey. kitshn adds the key, so the caller never sees it. A machine reaches
          it on the mesh when its daemon runs with <code>KITSHN_MESH_PORT=on</code>.
        </p>
      </div>

      <form
        className="ep-group"
        aria-label="Endpoint config"
        onSubmit={(event) => {
          event.preventDefault();
          if (ready) void save();
        }}
      >
        <div className="ep-head">
          <strong>Config</strong>
          <span className="grow" />
          <GateTag gate={gate} />
        </div>
        {gate.kind === "deny" && (
          <p className="muted">{gateSentence(gate)} Only control on the card changes it.</p>
        )}
        <Field
          label="Base URL"
          className="mono"
          value={form.baseUrl}
          placeholder="https://api.example.com/v1"
          disabled={!editable}
          spellCheck={false}
          onChange={(event) => edit({ baseUrl: event.currentTarget.value })}
          error={shown("baseUrl")}
        />

        <Switch
          label="Send an API key from a secret store"
          checked={form.useKey}
          disabled={!editable}
          onChange={(event) => edit({ useKey: event.currentTarget.checked })}
        />
        {form.useKey && (
          <div className="ep-auth">
            <Pick
              label="Secret store"
              value={form.storeId}
              options={storeOptions(graph)}
              placeholder="Pick a secret store…"
              disabled={!editable}
              onChange={(storeId) => edit({ storeId })}
            />
            {shown("storeId") !== null && <span className="field-error">{shown("storeId")}</span>}
            <div className="ep-row">
              <Field
                label="Key name"
                className="mono"
                value={form.key}
                placeholder="ANTHROPIC_API_KEY"
                disabled={!editable}
                spellCheck={false}
                onChange={(event) => edit({ key: event.currentTarget.value })}
                error={shown("key")}
              />
              <Field
                label="Header"
                className="mono"
                value={form.header}
                placeholder="x-api-key"
                disabled={!editable}
                spellCheck={false}
                onChange={(event) => edit({ header: event.currentTarget.value })}
                error={shown("header")}
              />
              <Field
                label="Prefix (optional)"
                className="mono"
                value={form.prefix}
                placeholder="Bearer "
                maxLength={64}
                disabled={!editable}
                spellCheck={false}
                onChange={(event) => edit({ prefix: event.currentTarget.value })}
              />
            </div>
            {granter !== undefined && config?.auth !== undefined && (
              <p className="muted">
                kitshn reads the key as {granter.name}, who saved this config. It stops when they lose{" "}
                <code>use</code> on the store.
              </p>
            )}
          </div>
        )}

        <fieldset className="ep-methods" disabled={!editable}>
          <legend className="label">Allowed methods</legend>
          <div className="ep-chips">
            {ENDPOINT_METHODS.map((method) => (
              <Checkbox
                key={method}
                label={<span className="mono">{method}</span>}
                checked={form.methods.includes(method)}
                onChange={(event) =>
                  edit({
                    methods: event.currentTarget.checked
                      ? [...form.methods, method]
                      : form.methods.filter((each) => each !== method),
                  })
                }
              />
            ))}
          </div>
          {shown("methods") !== null && <span className="field-error">{shown("methods")}</span>}
        </fieldset>

        <div className="ep-headers">
          <span className="label">Fixed headers (no secrets)</span>
          {form.headers.map((row, index) => (
            <div className="ep-row" key={index}>
              <Field
                label={`Header ${index + 1} name`}
                className="mono"
                value={row.name}
                placeholder="anthropic-version"
                disabled={!editable}
                spellCheck={false}
                onChange={(event) => setRow(index, { name: event.currentTarget.value })}
              />
              <Field
                label={`Header ${index + 1} value`}
                className="mono"
                value={row.value}
                placeholder="2023-06-01"
                disabled={!editable}
                spellCheck={false}
                onChange={(event) => setRow(index, { value: event.currentTarget.value })}
              />
              <Button
                size="sm"
                className="ep-row-end"
                aria-label={`Remove header ${row.name || index + 1}`}
                disabled={!editable}
                onClick={() => edit({ headers: form.headers.filter((_, at) => at !== index) })}
              >
                <Icon name="x" />
              </Button>
            </div>
          ))}
          {shown("headers") !== null && <span className="field-error">{shown("headers")}</span>}
          <Button
            size="sm"
            className="ep-add"
            disabled={!editable || form.headers.length >= MAX_FIXED_HEADERS}
            onClick={() => edit({ headers: [...form.headers, { name: "", value: "" }] })}
          >
            <Icon name="plus" /> Add header
          </Button>
        </div>

        {alert !== null && (
          <p className="matrix-alert" role="alert">
            {alert}
          </p>
        )}
        {saved && alert === null && (
          <p className="muted" role="status">
            Saved.
          </p>
        )}
        <div className="ep-actions">
          <Button
            disabled={!touched || saving}
            onClick={() => {
              setForm(formOf(config));
              setTouched(false);
              setAlert(null);
            }}
          >
            Reset
          </Button>
          <Button type="submit" variant="primary" disabled={!ready}>
            {saving ? "Saving…" : "Save endpoint"}
          </Button>
        </div>
      </form>
    </section>
  );
}
