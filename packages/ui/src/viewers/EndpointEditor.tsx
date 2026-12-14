// The panel of a card with a `proxy` capability: where callers reach it (the proxy route and the loopback mesh name), then its config,
// which `proxy.configure` saves as a whole. The panel names the card and key of the secret only: it never reads a value.
import { proxySetupProblem, secretReadOp, type Card, type Graph, type MemberId } from "@kitshn/core/client";
import { useEffect, useRef, useState } from "react";
import { Button } from "../primitives/Button.tsx";
import { CopyButton } from "../primitives/CopyButton.tsx";
import { Field } from "../primitives/Field.tsx";
import { Icon } from "../primitives/Icons.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { Checkbox, Switch } from "../primitives/Toggle.tsx";
import { GateTag, gateSentence } from "../rooms/ActionGate.tsx";
import { cardFace } from "../rooms/face.ts";
import { cardOpGate, worstGate, type GateOptions } from "../rooms/impact.ts";
import { Pick, storeOptions } from "./ActiveSiteParts.tsx";
import {
  ENDPOINT_CONFIGURE_OP,
  MESH_PORT,
  PROXY_METHODS,
  PROXY_CALL_OP,
  MAX_FIXED_HEADERS,
  endpointOf,
  proxyPath,
  formOf,
  formProblems,
  inputOf,
  meshUrl,
  type ProxyConfig,
  type EndpointForm,
  type EndpointsSource,
  type HeaderRow,
} from "./endpoint.ts";
// `Pick` draws with `.as-pick`.
import "./active-site.css";
import "./endpoint.css";

export interface EndpointEditorProps {
  readonly focusRequest?: number;
  readonly card: Card;
  readonly graph: Graph;
  readonly viewer: MemberId;
  readonly now: number;
  readonly endpoints: EndpointsSource;
  readonly gateOptions: GateOptions;
}

/** A read-only address with a copy button (`copyText` lets a display placeholder like `/<path>` stay out of the clipboard). */
function Route({
  label,
  text,
  copyText = text,
}: {
  readonly label: string;
  readonly text: string;
  readonly copyText?: string;
}) {
  return (
    <div className="ep-route">
      <span className="label">{label}</span>
      <span className="address">
        <code className="mono clip">{text}</code>
        <CopyButton text={copyText} label={`Copy ${copyText}`} />
      </span>
    </div>
  );
}

export function EndpointEditor({
  card,
  graph,
  viewer,
  now,
  endpoints,
  gateOptions,
  focusRequest,
}: EndpointEditorProps) {
  const baseInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (focusRequest) baseInput.current?.focus();
  }, [focusRequest]);
  const serverConfig = endpointOf(card);
  const [localConfig, setLocalConfig] = useState<ProxyConfig | null>(null);
  // Reset optimistic config once the live snapshot delivers a fresh card body.
  useEffect(() => {
    setLocalConfig(null);
  }, [card.capabilities.proxy?.version, card.links]);
  const config = localConfig ?? serverConfig;
  const [form, setForm] = useState<EndpointForm>(() => formOf(config));
  const [rowIds, setRowIds] = useState<readonly number[]>(() => form.headers.map((_, index) => index));
  const [nextRowId, setNextRowId] = useState(() => form.headers.length);
  const [touched, setTouched] = useState(false);
  const [saving, setSaving] = useState(false);
  const [alert, setAlert] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  // A new card body or optimistic save resets an untouched form (keyed on stable `card`/`localConfig`, not the freshly
  // allocated `endpointOf(card)` object).
  useEffect(() => {
    if (!touched) {
      const next = formOf(localConfig ?? endpointOf(card));
      setForm(next);
      setRowIds(next.headers.map((_, index) => index));
      setNextRowId(next.headers.length);
    }
  }, [card, localConfig, touched]);

  const cardGate = cardOpGate(graph, viewer, card, "control", ENDPOINT_CONFIGURE_OP, now, gateOptions);
  const store =
    form.useKey && form.storeId !== null ? graph.cards.get(form.storeId as Card["id"]) : undefined;
  const keyName = form.key.trim();
  // The Worker checks `secrets.read.<KEY>` at control on the card that holds the key (`configureNeeds` of the proxy
  // plugin): the proxy borrows the key, so saving needs the right to read it.
  const storeGate =
    store === undefined || keyName === ""
      ? null
      : cardOpGate(graph, viewer, store, "control", secretReadOp(keyName), now, gateOptions);
  // Card `control` decides whether the form is editable; reading the key gates saving so picking a card whose key the
  // viewer may not read never locks them out of choosing another card or turning the API key off.
  const gate = worstGate([cardGate, ...(storeGate === null ? [] : [storeGate])]);
  const routeProblem = proxySetupProblem(card);
  const editable = cardGate.kind !== "deny" && !saving && !routeProblem;
  const canSave = editable && gate.kind !== "deny";
  const problems = formProblems(form);
  const ready = canSave && touched && Object.keys(problems).length === 0;
  const shown = (field: keyof typeof problems) => (touched ? (problems[field] ?? null) : null);

  const edit = (patch: Partial<EndpointForm>) => {
    setForm((current) => ({ ...current, ...patch }));
    setTouched(true);
    setSaved(false);
  };
  const setRow = (index: number, patch: Partial<HeaderRow>) =>
    edit({ headers: form.headers.map((row, at) => (at === index ? { ...row, ...patch } : row)) });

  const save = async () => {
    if (!ready) return;
    setSaving(true);
    setAlert(null);
    try {
      const next = inputOf(form);
      await endpoints.configure(card.id, next);
      // Keep the saved config locally so consecutive saves before `graph.changed` never snap back or clobber edits.
      setLocalConfig({ ...next, grantedBy: viewer });
      setTouched(false);
      setSaved(true);
    } catch (error) {
      setAlert(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  };

  const origin = typeof window === "undefined" ? "" : window.location.origin;
  const proxyBase = `${origin}${proxyPath(card.id)}`;
  const granter =
    config?.grantedBy === undefined ? undefined : graph.members.get(config.grantedBy as MemberId);

  return (
    <section className="ep" aria-label={`Proxy ${cardFace(card).title}`}>
      <div className="ep-group">
        <div className="ep-head">
          <Icon name="plug" />
          <strong>Call it</strong>
          <span className="grow" />
          {config === null ? <Tag tone="stone">Not configured</Tag> : <Tag tone="green">Configured</Tag>}
        </div>
        <Route label="Proxy" text={`${proxyBase}/<path>`} copyText={proxyBase} />
        {config === null ? (
          <p className="muted">Save a config first to publish a loopback mesh address.</p>
        ) : (
          <Route label="On a machine (loopback mesh)" text={meshUrl(card)} />
        )}
        <p className="muted">
          A caller needs <code>use</code> on this card, or a Wire that names <code>{PROXY_CALL_OP}</code>,
          with no approval and no passkey. kitshn adds the key, so the caller never sees it. Every joined
          machine runs the loopback mesh on port {MESH_PORT} by default, so a process there reaches it at the
          address above.
        </p>
      </div>

      <form
        className="ep-group"
        aria-label="Proxy config"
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
        {routeProblem && <p role="alert">{routeProblem}</p>}
        {cardGate.kind === "deny" && (
          <p className="muted">{gateSentence(cardGate)} Only control on the card changes it.</p>
        )}
        {cardGate.kind !== "deny" && storeGate !== null && storeGate.kind === "deny" && (
          <p className="muted">
            {gateSentence(storeGate)} Saving needs <code>control</code> with{" "}
            <code>{secretReadOp(keyName)}</code> on the card that holds the key: pick another card or turn the
            API key off.
          </p>
        )}
        <Field
          label="Base URL"
          ref={baseInput}
          className="mono"
          value={form.baseUrl}
          placeholder="https://api.example.com/v1"
          disabled={!editable}
          spellCheck={false}
          onChange={(event) => edit({ baseUrl: event.currentTarget.value })}
          error={shown("baseUrl")}
        />

        <Switch
          label="Send an API key from the secrets of a card"
          checked={form.useKey}
          disabled={!editable}
          onChange={(event) => edit({ useKey: event.currentTarget.checked })}
        />
        {form.useKey && (
          <div className="ep-auth">
            <Pick
              label="Card with the key"
              value={form.storeId}
              options={storeOptions(graph, card)}
              placeholder="Pick the card that holds the key…"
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
                <code>control</code> with <code>{secretReadOp(config.auth.key)}</code> on the card that holds
                it.
              </p>
            )}
          </div>
        )}

        <fieldset className="ep-methods" disabled={!editable}>
          <legend className="label">Allowed methods</legend>
          <div className="ep-chips">
            {PROXY_METHODS.map((method) => (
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
            <div className="ep-row" key={rowIds[index] ?? index}>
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
                onClick={() => {
                  setRowIds((current) => current.filter((_, at) => at !== index));
                  edit({ headers: form.headers.filter((_, at) => at !== index) });
                }}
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
            onClick={() => {
              setRowIds((current) => [...current, nextRowId]);
              setNextRowId((id) => id + 1);
              edit({ headers: [...form.headers, { name: "", value: "" }] });
            }}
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
              const reset = formOf(config);
              setForm(reset);
              setRowIds(reset.headers.map((_, index) => index));
              setNextRowId(reset.headers.length);
              setTouched(false);
              setSaved(false);
              setAlert(null);
            }}
          >
            Reset
          </Button>
          <Button type="submit" variant="primary" disabled={!ready}>
            {saving ? "Saving…" : "Save proxy"}
          </Button>
        </div>
      </form>
    </section>
  );
}
