// The panel of a card with a `proxy` capability: where callers reach it (the proxy route and the loopback mesh name), then its config,
// which `proxy.configure` saves as a whole, then the tokens that callers off the mesh use (`/join/proxy/<cardId>/*`). The
// panel names the card and key of each secret only: it never reads a value, and shows an issued token once.
import {
  MAX_AUTH_HEADERS,
  MAX_FIXED_HEADERS,
  MAX_PROXY_RULES,
  PROXY_CALL_OP,
  PROXY_METHODS,
  proxySetupProblem,
  secretReadOp,
  type Card,
  type Graph,
  type MemberId,
} from "@kitshn/core/client";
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
import { Locked, NeedsApproval, useLoad } from "../panels/load.tsx";
import { Segmented } from "../primitives/Segmented.tsx";
import {
  DEFAULT_TOKEN_LIFETIME,
  ENDPOINT_CONFIGURE_OP,
  ISSUE_TOKEN_OP,
  LIST_TOKENS_OP,
  REVOKE_TOKEN_OP,
  TOKEN_LIFETIMES,
  joinProxyPath,
  lifetimeDays,
  rulesOf,
  rulesProblem,
  tokenCurl,
  type IssuedToken,
  type ProxyRouteRule,
  type ProxyToken,
  type ProxyTokensSource,
  type TokenLifetime,
  MESH_PORT,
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
  type AuthRow,
  type RuleRow,
} from "./endpoint.ts";
// `Pick` draws with `.as-pick`.
import "./active-site.css";
import "./endpoint.css";
import "./accounts.css";
import { useHold } from "../lib/reload.ts";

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
  /** Stable keys of the rule and secret header rows, so removing one keeps the focus and text of the others. */
  const [ruleKeys, setRuleKeys] = useState<readonly number[]>(() => form.rules.map((_, index) => index));
  const [authKeys, setAuthKeys] = useState<readonly number[]>(() => form.moreAuth.map((_, index) => index));
  const [nextKey, setNextKey] = useState(() => 1000);
  const resetKeys = (next: EndpointForm) => {
    setRuleKeys(next.rules.map((_, index) => index));
    setAuthKeys(next.moreAuth.map((_, index) => index));
  };
  const [touched, setTouched] = useState(false);
  const [saving, setSaving] = useState(false);
  const [alert, setAlert] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  useHold(touched);
  // A new card body or optimistic save resets an untouched form (keyed on stable `card`/`localConfig`, not the freshly
  // allocated `endpointOf(card)` object).
  useEffect(() => {
    if (!touched) {
      const next = formOf(localConfig ?? endpointOf(card));
      setForm(next);
      setRowIds(next.headers.map((_, index) => index));
      setNextRowId(next.headers.length);
      resetKeys(next);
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
  const setAuth = (index: number, patch: Partial<AuthRow>) =>
    edit({ moreAuth: form.moreAuth.map((row, at) => (at === index ? { ...row, ...patch } : row)) });
  const setRule = (index: number, patch: Partial<RuleRow>) =>
    edit({ rules: form.rules.map((row, at) => (at === index ? { ...row, ...patch } : row)) });
  const takeKey = () => {
    setNextKey((key) => key + 1);
    return nextKey;
  };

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
            {form.moreAuth.map((row, index) => (
              <div
                className="ep-row"
                key={authKeys[index] ?? index}
                role="group"
                aria-label={`Secret header ${index + 2}`}
              >
                <Field
                  label={`Key name ${index + 2}`}
                  className="mono"
                  value={row.key}
                  placeholder="ORG_ID"
                  disabled={!editable}
                  spellCheck={false}
                  onChange={(event) => setAuth(index, { key: event.currentTarget.value })}
                />
                <Field
                  label={`Header ${index + 2}`}
                  className="mono"
                  value={row.header}
                  placeholder="x-org-id"
                  disabled={!editable}
                  spellCheck={false}
                  onChange={(event) => setAuth(index, { header: event.currentTarget.value })}
                />
                <Field
                  label={`Prefix ${index + 2} (optional)`}
                  className="mono"
                  value={row.prefix}
                  maxLength={64}
                  disabled={!editable}
                  spellCheck={false}
                  onChange={(event) => setAuth(index, { prefix: event.currentTarget.value })}
                />
                <Button
                  size="sm"
                  className="ep-row-end"
                  aria-label={`Remove secret header ${row.header || index + 2}`}
                  disabled={!editable}
                  onClick={() => {
                    setAuthKeys((current) => current.filter((_, at) => at !== index));
                    edit({ moreAuth: form.moreAuth.filter((_, at) => at !== index) });
                  }}
                >
                  <Icon name="x" />
                </Button>
              </div>
            ))}
            {shown("moreAuth") !== null && <span className="field-error">{shown("moreAuth")}</span>}
            <Button
              size="sm"
              className="ep-add"
              disabled={!editable || form.moreAuth.length + 1 >= MAX_AUTH_HEADERS}
              onClick={() => {
                setAuthKeys((current) => [...current, takeKey()]);
                edit({ moreAuth: [...form.moreAuth, { key: "", header: "", prefix: "" }] });
              }}
            >
              <Icon name="plus" /> Add secret header
            </Button>
            {granter !== undefined && config?.auth !== undefined && (
              <p className="muted">
                kitshn reads the key as {granter.name}, who saved this config. It stops when they lose{" "}
                <code>control</code> with <code>{secretReadOp(config.auth.key)}</code> on the card that holds
                it.
              </p>
            )}
          </div>
        )}

        <fieldset className="ep-methods" disabled={!editable || form.rules.length > 0}>
          <legend className="label">
            Allowed methods{form.rules.length > 0 ? " · set by each rule" : ""}
          </legend>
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

        <div className="ep-headers" role="group" aria-label="Route rules">
          <span className="label">Route rules</span>
          <p className="muted">
            {form.rules.length === 0
              ? "No rules: callers may use any path with the methods above. Add a rule to allow only some routes."
              : "Callers may use only these routes. A path ending in /* allows everything below it."}
          </p>
          {form.rules.map((rule, index) => (
            <div
              className="ep-rule"
              key={ruleKeys[index] ?? index}
              role="group"
              aria-label={`Rule ${index + 1}`}
            >
              <Field
                label={`Rule ${index + 1} path`}
                className="mono"
                value={rule.path}
                placeholder="/v1/messages or /v1/*"
                disabled={!editable}
                spellCheck={false}
                onChange={(event) => setRule(index, { path: event.currentTarget.value })}
              />
              <div className="ep-chips" role="group" aria-label={`Rule ${index + 1} methods`}>
                {PROXY_METHODS.map((method) => (
                  <Checkbox
                    key={method}
                    label={<span className="mono">{method}</span>}
                    checked={rule.methods.includes(method)}
                    disabled={!editable}
                    onChange={(event) =>
                      setRule(index, {
                        methods: event.currentTarget.checked
                          ? [...rule.methods, method]
                          : rule.methods.filter((each) => each !== method),
                      })
                    }
                  />
                ))}
              </div>
              <Button
                size="sm"
                className="ep-add"
                aria-label={`Remove rule ${rule.path || index + 1}`}
                disabled={!editable}
                onClick={() => {
                  setRuleKeys((current) => current.filter((_, at) => at !== index));
                  edit({ rules: form.rules.filter((_, at) => at !== index) });
                }}
              >
                <Icon name="x" /> Remove rule
              </Button>
            </div>
          ))}
          {shown("rules") !== null && <span className="field-error">{shown("rules")}</span>}
          <Button
            size="sm"
            className="ep-add"
            disabled={!editable || form.rules.length >= MAX_PROXY_RULES}
            onClick={() => {
              setRuleKeys((current) => [...current, takeKey()]);
              edit({ rules: [...form.rules, { methods: ["GET"], path: "" }] });
            }}
          >
            <Icon name="plus" /> Add rule
          </Button>
        </div>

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

        <Field
          label="Pass on these response headers (optional)"
          className="mono"
          value={form.exposeHeaders}
          placeholder="x-ratelimit-remaining, retry-after"
          disabled={!editable}
          spellCheck={false}
          onChange={(event) => edit({ exposeHeaders: event.currentTarget.value })}
          error={shown("exposeHeaders")}
        />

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
              resetKeys(reset);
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

      {endpoints.tokens !== undefined && config !== null && (
        <ProxyTokens
          card={card}
          graph={graph}
          viewer={viewer}
          now={now}
          tokens={endpoints.tokens}
          gateOptions={gateOptions}
          proxyRules={config.rules ?? null}
        />
      )}
    </section>
  );
}

const LIFETIME_OPTIONS = TOKEN_LIFETIMES.map((value) => ({ value, label: value }));

const dateOf = (at: number) => new Date(at).toLocaleDateString(undefined, { dateStyle: "medium" });

const rulesLine = (rules: readonly { methods: readonly string[]; path: string }[]) =>
  rules.map((rule) => `${rule.methods.join(",")} ${rule.path}`).join(" · ");

/**
 * The off-mesh tokens of the proxy: each is a `proxy_token` Member with an expiring `use` Wire that names `proxy.call`,
 * so the map, History, Pause and Wire expiry all apply to it. Issuing needs control and `proxy.call` on the card, and
 * the token shows once.
 */
function ProxyTokens({
  card,
  graph,
  viewer,
  now,
  tokens,
  gateOptions,
  proxyRules,
}: {
  readonly card: Card;
  readonly graph: Graph;
  readonly viewer: MemberId;
  readonly now: number;
  readonly tokens: ProxyTokensSource;
  readonly gateOptions: GateOptions;
  readonly proxyRules: readonly ProxyRouteRule[] | null;
}) {
  const [tick, setTick] = useState(0);
  const listGate = cardOpGate(graph, viewer, card, "control", LIST_TOKENS_OP, now, gateOptions);
  const issueGate = worstGate([
    cardOpGate(graph, viewer, card, "control", ISSUE_TOKEN_OP, now, gateOptions),
    cardOpGate(graph, viewer, card, "use", PROXY_CALL_OP, now, gateOptions),
  ]);
  const revokeGate = cardOpGate(graph, viewer, card, "control", REVOKE_TOKEN_OP, now, gateOptions);
  const list = useLoad<readonly ProxyToken[]>(
    async (call) => (listGate.kind === "deny" ? [] : tokens.list(card.id, call)),
    `${card.id} ${listGate.kind}`,
    tick,
    undefined,
    LIST_TOKENS_OP,
  );
  const [name, setName] = useState("");
  const [lifetime, setLifetime] = useState<TokenLifetime>(DEFAULT_TOKEN_LIFETIME);
  const [narrow, setNarrow] = useState(false);
  const [rules, setRules] = useState<readonly RuleRow[]>([]);
  const [busy, setBusy] = useState(false);
  const [alert, setAlert] = useState<string | null>(null);
  const [revealed, setRevealed] = useState<IssuedToken | null>(null);
  // kitshn shows a new token once.
  useHold(name !== "" || rules.length > 0 || revealed !== null);
  const rulesWrong = narrow
    ? rules.length === 0
      ? "Add at least one rule."
      : rulesProblem(rules)
    : undefined;
  const nameWrong = name.trim() === "" || name.trim().length > 80;
  const canIssue = issueGate.kind !== "deny" && !busy && !nameWrong && rulesWrong === undefined;
  const origin = typeof window === "undefined" ? "" : window.location.origin;

  const issue = async () => {
    if (!canIssue) return;
    setBusy(true);
    setAlert(null);
    try {
      const answer = await tokens.issue(card.id, {
        name: name.trim(),
        expiresInDays: lifetimeDays(lifetime),
        ...(narrow ? { rules: rulesOf(rules) } : {}),
      });
      setRevealed(answer);
      setName("");
      setRules([]);
      setNarrow(false);
      setTick((n) => n + 1);
    } catch (error) {
      setAlert(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };
  const revoke = async (token: ProxyToken) => {
    setBusy(true);
    setAlert(null);
    try {
      await tokens.revoke(card.id, token.memberId);
      setTick((n) => n + 1);
    } catch (error) {
      setAlert(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="ep-group ep-tokens" role="group" aria-label="Issued proxy tokens">
      <div className="ep-head">
        <Icon name="token" />
        <strong>Issued proxy tokens</strong>
        <span className="grow" />
        <GateTag gate={issueGate} />
      </div>
      <p className="muted">
        A token calls this proxy from outside the mesh at <code>{joinProxyPath(card.id)}/&lt;path&gt;</code>.
        Each one ends on its date and shows on the map as a Member with a Wire, so revoking or pausing works
        as for any Wire.
      </p>
      {listGate.kind === "deny" ? (
        <p className="muted">{gateSentence(listGate)} Only control on the card lists its tokens.</p>
      ) : list.state.status === "loading" ? (
        <p className="label">Loading tokens…</p>
      ) : list.asks ? (
        <NeedsApproval
          what="The list of tokens."
          who={listGate.approverName}
          asked={list.asked}
          onAsk={list.ask}
          why={list.why}
        />
      ) : list.locked ? (
        <Locked what="the tokens" onUnlock={list.unlock} why={list.why} />
      ) : list.state.status === "failed" ? (
        <p className="matrix-alert" role="alert">
          Could not list the tokens: {list.state.message}{" "}
          <Button size="sm" onClick={list.reload}>
            Retry
          </Button>
        </p>
      ) : list.state.data.length === 0 ? (
        <p className="muted">No tokens yet.</p>
      ) : (
        <ul className="ep-token-list">
          {list.state.data.map((token) => {
            const active = token.active ?? (token.endsAt !== null && token.endsAt > now);
            const statusLabel = active
              ? "Active"
              : token.endsAt === null
                ? "Wire removed"
                : token.endsAt <= now
                  ? "Expired"
                  : "Inactive";
            return (
              <li key={token.memberId} className={active ? "ep-token" : "ep-token expired"}>
                <div className="ep-token-head">
                  <strong>{token.name}</strong>
                  <Tag tone={active ? "green" : "stone"}>{statusLabel}</Tag>
                  {token.endsAt !== null && (
                    <span className="muted">
                      {active ? "ends" : "ended"} {dateOf(token.endsAt)}
                    </span>
                  )}
                  <span className="grow" />
                  <Button
                    size="sm"
                    variant="danger"
                    disabled={busy || revokeGate.kind === "deny"}
                    aria-label={`Revoke ${token.name}`}
                    onClick={() => void revoke(token)}
                  >
                    Revoke
                  </Button>
                </div>
                <span className="muted mono">
                  {token.rules === null
                    ? proxyRules === null
                      ? "Every route of the proxy"
                      : `The proxy's rules: ${rulesLine(proxyRules)}`
                    : rulesLine(token.rules)}
                </span>
              </li>
            );
          })}
        </ul>
      )}

      {revealed !== null && (
        <div className="ep-token-reveal" role="status" aria-label="New proxy token">
          <div className="ep-token-head">
            <Tag tone="coral">Shown once</Tag>
            <strong>Copy the token now.</strong>
          </div>
          <p className="muted">
            kitshn keeps only its check and never shows it again. It ends {dateOf(revealed.endsAt)}.
          </p>
          <span className="address">
            <code className="mono clip">{revealed.token}</code>
            <CopyButton text={revealed.token} label="Copy the proxy token" />
          </span>
          <span className="label">Example</span>
          <span className="address">
            <code className="mono clip">{tokenCurl(origin, card.id, revealed.token)}</code>
            <CopyButton text={tokenCurl(origin, card.id, revealed.token)} label="Copy the example call" />
          </span>
          <Button size="sm" className="ep-add" onClick={() => setRevealed(null)}>
            I copied it
          </Button>
        </div>
      )}

      {issueGate.kind !== "deny" && (
        <form
          className="ep-tokens"
          aria-label="Issue a proxy token"
          onSubmit={(event) => {
            event.preventDefault();
            void issue();
          }}
        >
          <Field
            label="Token name"
            value={name}
            placeholder="CI on GitHub"
            maxLength={80}
            disabled={busy}
            onChange={(event) => setName(event.currentTarget.value)}
          />
          <div className="ep-row">
            <span className="label">Lifetime</span>
            <Segmented
              label="Token lifetime"
              options={LIFETIME_OPTIONS}
              value={lifetime}
              disabled={busy}
              onChange={setLifetime}
            />
          </div>
          <Switch
            label="Allow only some routes"
            checked={narrow}
            disabled={busy}
            onChange={(event) => {
              const on = event.currentTarget.checked;
              setNarrow(on);
              if (on && rules.length === 0) setRules([{ methods: ["GET"], path: "" }]);
            }}
          />
          {narrow &&
            rules.map((rule, index) => (
              <div className="ep-rule" key={index} role="group" aria-label={`Token rule ${index + 1}`}>
                <Field
                  label={`Token rule ${index + 1} path`}
                  className="mono"
                  value={rule.path}
                  placeholder="/v1/messages"
                  spellCheck={false}
                  onChange={(event) => {
                    const path = event.currentTarget.value;
                    setRules((current) =>
                      current.map((each, at) => (at === index ? { ...each, path } : each)),
                    );
                  }}
                />
                <div className="ep-chips" role="group" aria-label={`Token rule ${index + 1} methods`}>
                  {PROXY_METHODS.map((method) => (
                    <Checkbox
                      key={method}
                      label={<span className="mono">{method}</span>}
                      checked={rule.methods.includes(method)}
                      onChange={(event) => {
                        const on = event.currentTarget.checked;
                        setRules((current) =>
                          current.map((each, at) =>
                            at !== index
                              ? each
                              : {
                                  ...each,
                                  methods: on
                                    ? [...each.methods, method]
                                    : each.methods.filter((m) => m !== method),
                                },
                          ),
                        );
                      }}
                    />
                  ))}
                </div>
              </div>
            ))}
          {narrow && (
            <Button
              size="sm"
              className="ep-add"
              disabled={rules.length >= MAX_PROXY_RULES}
              onClick={() => setRules((current) => [...current, { methods: ["GET"], path: "" }])}
            >
              <Icon name="plus" /> Add token rule
            </Button>
          )}
          {narrow && rulesWrong !== undefined && rules.some((rule) => rule.path !== "") && (
            <span className="field-error">{rulesWrong}</span>
          )}
          {narrow && (
            <p className="muted">kitshn checks a call against both these rules and the rules of the proxy.</p>
          )}
          {alert !== null && (
            <p className="matrix-alert" role="alert">
              {alert}
            </p>
          )}
          <div className="ep-actions">
            <Button type="submit" variant="primary" disabled={!canIssue}>
              {busy ? "Issuing…" : "Issue token"}
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}
