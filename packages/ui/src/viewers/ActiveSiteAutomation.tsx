// The Automation section of an Active Site: outgoing hooks, op buttons, inbound webhooks and crons. Each list edits one
// record of the `active` config; `site.configure` checks the rest (targets exist, the caller uses them, names match).
import { ASKED } from "../lib/op.ts";
import type { Card, CardId, Graph } from "@kitshn/core/client";
import { useState } from "react";
import { Blocked, useLoad } from "../panels/load.tsx";
import { OutcomeNote, StandingRow, standingCall, type Outcome } from "../rooms/Standing.tsx";
import { Field } from "../primitives/Field.tsx";
import { Segmented } from "../primitives/Segmented.tsx";
import { cardFace } from "../rooms/face.ts";
import {
  withEntry,
  withKey,
  type ActiveConfig,
  type CronConfig,
  type HookConfig,
  type InboundConfig,
  type Json,
  type OpButtonConfig,
  type SitesSource,
} from "./active-site.ts";
import {
  ConfigSection,
  NumberField,
  Pick,
  TextArea,
  cardOptions,
  jsonOf,
  listOf,
  storeOptions,
  textOf,
  type Save,
} from "./ActiveSiteParts.tsx";

export interface ActiveSiteAutomationProps {
  readonly card: Card;
  readonly graph: Graph;
  readonly config: ActiveConfig;
  readonly editable: boolean;
  readonly save: Save;
  readonly sites: SitesSource;
}

type RecordKey = "hooks" | "ops" | "inbound" | "crons";
type Entry<K extends RecordKey> = NonNullable<ActiveConfig[K]>[string];

const WORKS = {
  hook: { runs: "Works", over: "It takes no calls." },
  webhook: { runs: "Works", over: "It takes no calls." },
  button: { runs: "Works", over: "Nobody can press it." },
};

export function ActiveSiteAutomation({
  card,
  graph,
  config,
  editable,
  save,
  sites,
}: ActiveSiteAutomationProps) {
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const entries = [config.hooks, config.inbound, config.ops].flatMap((all) => Object.values(all ?? {}));
  // Also without approvals: one can need them, and then it takes no calls. The time of the last End is in no config, so the End itself loads again.
  const approvals = useLoad(
    async (call) => (entries.length > 0 ? sites.approvals(card.id, call) : null),
    `${card.id} ${card.capabilities.data?.version} ${entries.length > 0}`,
  );
  const views = approvals.state.status === "ready" ? approvals.state.data : null;
  const send = async (...call: Parameters<typeof standingCall>) => {
    setBusy(true);
    setOutcome(await standingCall(...call));
    setBusy(false);
    approvals.reload();
  };
  const standing = (kind: "hook" | "webhook" | "button") => (name: string) => {
    const key = `${kind}:${name}`;
    const approval = views?.get(key);
    if (!approval) return null;
    return (
      <StandingRow
        approval={approval}
        graph={graph}
        busy={busy}
        words={WORKS[kind]}
        onEnd={() =>
          void send(
            "card.look_end",
            { cardId: card.id, request: approval.request, action: key },
            { done: `${name} does not work any more.`, asked: "" },
          )
        }
        onAgain={() =>
          void send(
            "site.configure",
            { cardId: card.id, again: key },
            {
              done: `${name} works again.`,
              asked: `${ASKED} After it, press Ask again once more, and ${name} works.`,
            },
          )
        }
      />
    );
  };
  /** Saves `config` with one entry of `key` set, removed (null) or renamed (`before`). */
  const saveEntry =
    <K extends RecordKey>(key: K) =>
    (name: string, entry: Entry<K> | null, before: string | null) =>
      save(
        withKey(
          config,
          key,
          withEntry(config[key] as Readonly<Record<string, Entry<K>>> | undefined, name, entry, before) as
            ActiveConfig[K] | undefined,
        ),
      );
  const title = (cardId: string) => {
    const found = graph.cards.get(cardId as CardId);
    return found === undefined ? cardId : cardFace(found).title;
  };
  const hookNames = Object.keys(config.hooks ?? {}).sort();
  const collections = Object.keys(config.collections ?? {}).sort();
  return (
    <div className="as-section">
      <p className="muted">
        Saving signs every hook, op button and inbound webhook with your own access: they keep working while
        you hold it. One that rests on approvals keeps them until somebody changes it.
      </p>
      <Blocked load={approvals} what="who approved them" />
      {approvals.state.status === "failed" && !approvals.locked && !approvals.asks && (
        <p className="muted">Who approved them is hidden: {approvals.state.message}</p>
      )}
      {outcome !== null && <OutcomeNote outcome={outcome} />}
      <ConfigSection<HookConfig, HookForm>
        title="Outgoing hooks"
        hint="A page POSTs to the hook; kitshn forwards it to a card or a secret URL, with no token in the browser."
        entries={config.hooks}
        editable={editable}
        route={(name) => `/_kitshn/hook/${name}`}
        below={standing("hook")}
        summary={(hook) =>
          `${hook.target.kind === "card" ? `${title(hook.target.cardId)} ${hook.target.path}` : `URL in ${title(hook.target.urlStore.storeId)}`} · ${hook.delivery ?? "sync"}`
        }
        toForm={hookForm}
        fromForm={hookOf}
        editor={(form, set) => <HookEditor form={form} set={set} graph={graph} site={card.id} />}
        onSave={saveEntry("hooks")}
        addLabel="Add hook"
      />
      <ConfigSection<OpButtonConfig, OpForm>
        title="Op buttons"
        hint="A button on a page runs one op on one card, under the visitor's own Wires."
        entries={config.ops}
        editable={editable}
        route={(name) => `/_kitshn/op/${name}`}
        below={standing("button")}
        summary={(button) => `${button.op} on ${title(button.cardId)} · needs ${button.level ?? "use"}`}
        toForm={opForm}
        fromForm={opOf}
        editor={(form, set) => <OpEditor form={form} set={set} graph={graph} />}
        onSave={saveEntry("ops")}
        addLabel="Add button"
      />
      <ConfigSection<InboundConfig, InboundForm>
        title="Inbound webhooks"
        hint="Another service POSTs here; kitshn writes the body as a row or a KV key."
        entries={config.inbound}
        editable={editable}
        route={(name) => `/_kitshn/in/${name}`}
        below={standing("webhook")}
        summary={(inbound) =>
          `${inbound.auth === "wire" ? "kitshn login" : "shared secret"} → ${inbound.target.kind === "collection" ? `rows of ${inbound.target.collection}` : `key ${inbound.target.key}`}`
        }
        toForm={inboundForm}
        fromForm={inboundOf}
        editor={(form, set) => (
          <InboundEditor form={form} set={set} graph={graph} collections={collections} />
        )}
        onSave={saveEntry("inbound")}
        addLabel="Add webhook"
      />
      <ConfigSection<CronConfig, CronForm>
        title="Crons"
        hint="Calls a hook on a schedule: 5 fields in UTC (minute hour day month weekday)."
        entries={config.crons}
        editable={editable}
        summary={(cron) => (
          <>
            <span className="mono">{cron.schedule}</span> → {cron.hook}
          </>
        )}
        toForm={cronForm}
        fromForm={cronOf}
        editor={(form, set) => <CronEditor form={form} set={set} hooks={hookNames} />}
        onSave={saveEntry("crons")}
        addLabel="Add cron"
      />
    </div>
  );
}

// ── Rate limits ──────────────────────────────────────────────────────────────

type RateMode = "default" | "off" | "custom";
interface RateForm {
  readonly rate: RateMode;
  readonly max: string;
  readonly windowSec: string;
}
type RateLimit = HookConfig["rateLimit"];

const rateForm = (limit: RateLimit): RateForm =>
  limit === undefined
    ? { rate: "default", max: "30", windowSec: "60" }
    : limit === false
      ? { rate: "off", max: "30", windowSec: "60" }
      : { rate: "custom", max: String(limit.max), windowSec: String(limit.windowSec) };

const isCount = (text: string) => text.trim() !== "" && Number.isInteger(Number(text)) && Number(text) >= 1;

function rateOf(form: RateForm): { readonly limit: RateLimit } | { readonly problem: string } {
  if (form.rate === "default") return { limit: undefined };
  if (form.rate === "off") return { limit: false };
  if (!isCount(form.max) || !isCount(form.windowSec))
    return { problem: "A rate limit takes whole numbers of calls and seconds." };
  return { limit: { max: Number(form.max), windowSec: Number(form.windowSec) } };
}

function RateEditor<F extends RateForm>({
  form,
  set,
}: {
  readonly form: F;
  readonly set: (form: F) => void;
}) {
  return (
    <div className="as-row">
      <div className="field-wrap">
        <span className="label">Rate limit</span>
        <Segmented
          label="Rate limit"
          options={[
            { value: "default", label: "Default" },
            { value: "off", label: "Off" },
            { value: "custom", label: "Custom" },
          ]}
          value={form.rate}
          onChange={(rate) => set({ ...form, rate })}
        />
      </div>
      {form.rate === "custom" && (
        <>
          <NumberField label="Calls" value={form.max} onChange={(max) => set({ ...form, max })} />
          <NumberField
            label="Per seconds"
            value={form.windowSec}
            onChange={(windowSec) => set({ ...form, windowSec })}
          />
        </>
      )}
    </div>
  );
}

/** The entry with `key` set, or without it for undefined (`exactOptionalPropertyTypes`). */
function withField<T extends object, K extends keyof T>(entry: T, key: K, value: T[K] | undefined): T {
  const { [key]: _old, ...rest } = entry;
  return (value === undefined ? rest : { ...rest, [key]: value }) as T;
}

// ── Hooks ────────────────────────────────────────────────────────────────────

interface HookForm extends RateForm {
  readonly kind: "card" | "external";
  readonly cardId: CardId | null;
  readonly path: string;
  readonly storeId: CardId | null;
  readonly storeKey: string;
  readonly method: "POST" | "PUT" | "PATCH";
  readonly delivery: "sync" | "queue";
  readonly envelope: "kitshn" | "raw";
}

const hookForm = (hook: HookConfig | null): HookForm => ({
  kind: hook?.target.kind ?? "card",
  cardId: hook?.target.kind === "card" ? hook.target.cardId : null,
  path: hook?.target.kind === "card" ? hook.target.path : "/",
  storeId: hook?.target.kind === "external" ? hook.target.urlStore.storeId : null,
  storeKey: hook?.target.kind === "external" ? hook.target.urlStore.key : "",
  method: hook?.target.method ?? "POST",
  delivery: hook?.delivery ?? "sync",
  envelope: hook?.envelope ?? "kitshn",
  ...rateForm(hook?.rateLimit),
});

function hookOf(form: HookForm, base: HookConfig | null): HookConfig | { readonly problem: string } {
  const rate = rateOf(form);
  if ("problem" in rate) return rate;
  let target: HookConfig["target"];
  if (form.kind === "card") {
    if (form.cardId === null) return { problem: "Pick the card that the hook calls." };
    if (!form.path.startsWith("/")) return { problem: "The path starts with /." };
    target = { kind: "card", cardId: form.cardId, path: form.path, method: form.method };
  } else {
    if (form.storeId === null || form.storeKey.trim() === "")
      return { problem: "Pick the card and the secret that holds the URL." };
    target = {
      kind: "external",
      urlStore: { storeId: form.storeId, key: form.storeKey.trim() },
      method: form.method,
    };
  }
  const hook: HookConfig = { ...base, target, delivery: form.delivery, envelope: form.envelope };
  return withField(hook, "rateLimit", rate.limit);
}

function HookEditor({
  form,
  set,
  graph,
  site,
}: {
  readonly form: HookForm;
  readonly set: (form: HookForm) => void;
  readonly graph: Graph;
  readonly site: CardId;
}) {
  return (
    <>
      <div className="as-row">
        <div className="field-wrap">
          <span className="label">Target</span>
          <Segmented
            label="Hook target"
            options={[
              { value: "card", label: "A card" },
              { value: "external", label: "A secret URL" },
            ]}
            value={form.kind}
            onChange={(kind) => set({ ...form, kind })}
          />
        </div>
        <div className="field-wrap">
          <span className="label">Method</span>
          <Segmented
            label="Method"
            options={(["POST", "PUT", "PATCH"] as const).map((value) => ({ value, label: value }))}
            value={form.method}
            onChange={(method) => set({ ...form, method })}
          />
        </div>
      </div>
      {form.kind === "card" ? (
        <div className="as-row">
          <Pick
            label="Card"
            value={form.cardId}
            options={cardOptions(graph, site)}
            onChange={(cardId) => set({ ...form, cardId })}
          />
          <Field
            label="Path"
            className="mono"
            value={form.path}
            onChange={(event) => set({ ...form, path: event.currentTarget.value })}
          />
        </div>
      ) : (
        <div className="as-row">
          <Pick
            label="Card with the secret"
            value={form.storeId}
            options={storeOptions(graph)}
            placeholder="No card"
            onChange={(storeId) => set({ ...form, storeId })}
          />
          <Field
            label="Key with the URL"
            className="mono"
            value={form.storeKey}
            onChange={(event) => set({ ...form, storeKey: event.currentTarget.value })}
          />
        </div>
      )}
      <div className="as-row">
        <div className="field-wrap">
          <span className="label">Delivery</span>
          <Segmented
            label="Delivery"
            options={[
              { value: "sync", label: "Sync" },
              { value: "queue", label: "Queue + retry" },
            ]}
            value={form.delivery}
            onChange={(delivery) => set({ ...form, delivery })}
          />
        </div>
        <div className="field-wrap">
          <span className="label">Body</span>
          <Segmented
            label="Envelope"
            options={[
              { value: "kitshn", label: "With sender" },
              { value: "raw", label: "Raw" },
            ]}
            value={form.envelope}
            onChange={(envelope) => set({ ...form, envelope })}
          />
        </div>
      </div>
      <RateEditor form={form} set={set} />
    </>
  );
}

// ── Op buttons ───────────────────────────────────────────────────────────────

interface OpForm {
  readonly cardId: CardId | null;
  readonly op: string;
  readonly level: "use" | "control";
  readonly allowInputKeys: string;
  readonly fixedInput: string;
}

const opForm = (button: OpButtonConfig | null): OpForm => ({
  cardId: button?.cardId ?? null,
  op: button?.op ?? "",
  level: button?.level ?? "use",
  allowInputKeys: textOf(button?.allowInputKeys),
  fixedInput: button?.fixedInput === undefined ? "" : JSON.stringify(button.fixedInput, null, 2),
});

function opOf(form: OpForm, base: OpButtonConfig | null): OpButtonConfig | { readonly problem: string } {
  if (form.cardId === null) return { problem: "Pick the card that the op acts on." };
  if (form.op.trim() === "") return { problem: "Name the op, such as compose.restart." };
  const fixed = jsonOf(form.fixedInput);
  if (fixed !== undefined && "problem" in fixed) return { problem: `Fixed input: ${fixed.problem}` };
  if (
    fixed !== undefined &&
    (typeof fixed.value !== "object" || fixed.value === null || Array.isArray(fixed.value))
  )
    return { problem: "Fixed input is a JSON object." };
  const keys = listOf(form.allowInputKeys);
  let button: OpButtonConfig = { ...base, cardId: form.cardId, op: form.op.trim(), level: form.level };
  button = withField(button, "allowInputKeys", keys.length === 0 ? undefined : keys);
  return withField(button, "fixedInput", fixed?.value as OpButtonConfig["fixedInput"]);
}

function OpEditor({
  form,
  set,
  graph,
}: {
  readonly form: OpForm;
  readonly set: (form: OpForm) => void;
  readonly graph: Graph;
}) {
  return (
    <>
      <div className="as-row">
        <Pick
          label="Card"
          value={form.cardId}
          options={cardOptions(graph)}
          onChange={(cardId) => set({ ...form, cardId })}
        />
        <Field
          label="Op"
          className="mono"
          placeholder="compose.restart"
          value={form.op}
          onChange={(event) => set({ ...form, op: event.currentTarget.value })}
        />
        <div className="field-wrap">
          <span className="label">Visitor needs</span>
          <Segmented
            label="Level a visitor needs"
            options={[
              { value: "use", label: "Use" },
              { value: "control", label: "Control" },
            ]}
            value={form.level}
            onChange={(level) => set({ ...form, level })}
          />
        </div>
      </div>
      <Field
        label="Input keys a page may send (comma-separated)"
        className="mono"
        value={form.allowInputKeys}
        onChange={(event) => set({ ...form, allowInputKeys: event.currentTarget.value })}
      />
      <TextArea
        label="Fixed input (JSON object, optional)"
        value={form.fixedInput}
        rows={3}
        placeholder='{ "service": "web" }'
        hint="Everybody who sees this card can read these values. Put no secret here."
        onChange={(fixedInput) => set({ ...form, fixedInput })}
      />
    </>
  );
}

// ── Inbound webhooks ─────────────────────────────────────────────────────────

interface InboundForm extends RateForm {
  readonly auth: "wire" | "secret";
  readonly storeId: CardId | null;
  readonly storeKey: string;
  readonly target: "collection" | "kv";
  readonly collection: string | null;
  readonly key: string;
  readonly mode: "put" | "patch";
}

const inboundForm = (inbound: InboundConfig | null): InboundForm => ({
  auth: inbound === null || inbound.auth === "wire" ? "wire" : "secret",
  storeId: inbound !== null && inbound.auth !== "wire" ? inbound.auth.secretStore.storeId : null,
  storeKey: inbound !== null && inbound.auth !== "wire" ? inbound.auth.secretStore.key : "",
  target: inbound?.target.kind ?? "collection",
  collection: inbound?.target.kind === "collection" ? inbound.target.collection : null,
  key: inbound?.target.kind === "kv" ? inbound.target.key : "",
  mode: inbound?.target.kind === "kv" ? (inbound.target.mode ?? "put") : "put",
  ...rateForm(inbound?.rateLimit),
});

function inboundOf(
  form: InboundForm,
  base: InboundConfig | null,
): InboundConfig | { readonly problem: string } {
  const rate = rateOf(form);
  if ("problem" in rate) return rate;
  let auth: InboundConfig["auth"] = "wire";
  if (form.auth === "secret") {
    if (form.storeId === null || form.storeKey.trim() === "")
      return { problem: "Pick the card and the secret that holds the shared secret." };
    auth = { secretStore: { storeId: form.storeId, key: form.storeKey.trim() } };
  }
  let target: InboundConfig["target"];
  if (form.target === "collection") {
    if (form.collection === null) return { problem: "Pick the collection that gets the rows." };
    target = { kind: "collection", collection: form.collection };
  } else {
    if (form.key.trim() === "") return { problem: "Name the KV key that gets the body." };
    target = { kind: "kv", key: form.key.trim(), mode: form.mode };
  }
  return withField({ ...base, auth, target }, "rateLimit", rate.limit);
}

function InboundEditor({
  form,
  set,
  graph,
  collections,
}: {
  readonly form: InboundForm;
  readonly set: (form: InboundForm) => void;
  readonly graph: Graph;
  readonly collections: readonly string[];
}) {
  return (
    <>
      <div className="as-row">
        <div className="field-wrap">
          <span className="label">Who may call</span>
          <Segmented
            label="Inbound auth"
            options={[
              { value: "wire", label: "A kitshn login with use" },
              { value: "secret", label: "A shared secret" },
            ]}
            value={form.auth}
            onChange={(auth) => set({ ...form, auth })}
          />
        </div>
      </div>
      {form.auth === "secret" && (
        <div className="as-row">
          <Pick
            label="Card with the secret"
            value={form.storeId}
            options={storeOptions(graph)}
            placeholder="No card"
            onChange={(storeId) => set({ ...form, storeId })}
          />
          <Field
            label="Key with the secret"
            className="mono"
            value={form.storeKey}
            onChange={(event) => set({ ...form, storeKey: event.currentTarget.value })}
          />
        </div>
      )}
      <div className="as-row">
        <div className="field-wrap">
          <span className="label">Writes to</span>
          <Segmented
            label="Inbound target"
            options={[
              { value: "collection", label: "A collection" },
              { value: "kv", label: "A KV key" },
            ]}
            value={form.target}
            onChange={(target) => set({ ...form, target })}
          />
        </div>
        {form.target === "collection" ? (
          <Pick
            label="Collection"
            value={form.collection}
            options={collections.map((name) => ({ value: name, label: name }))}
            placeholder={collections.length === 0 ? "Add a collection in Data" : "Pick…"}
            onChange={(collection) => set({ ...form, collection })}
          />
        ) : (
          <>
            <Field
              label="Key"
              className="mono"
              value={form.key}
              onChange={(event) => set({ ...form, key: event.currentTarget.value })}
            />
            <div className="field-wrap">
              <span className="label">Mode</span>
              <Segmented
                label="KV write mode"
                options={[
                  { value: "put", label: "Replace" },
                  { value: "patch", label: "Merge" },
                ]}
                value={form.mode}
                onChange={(mode) => set({ ...form, mode })}
              />
            </div>
          </>
        )}
      </div>
      <RateEditor form={form} set={set} />
    </>
  );
}

// ── Crons ────────────────────────────────────────────────────────────────────

interface CronForm {
  readonly schedule: string;
  readonly hook: string | null;
  readonly payload: string;
}

const cronForm = (cron: CronConfig | null): CronForm => ({
  schedule: cron?.schedule ?? "0 * * * *",
  hook: cron?.hook ?? null,
  payload: cron?.payload === undefined ? "" : JSON.stringify(cron.payload, null, 2),
});

function cronOf(form: CronForm, base: CronConfig | null): CronConfig | { readonly problem: string } {
  // The Worker parses the schedule (`cronProblem`); the map checks only that it has 5 fields.
  const fields = form.schedule.split(" ").filter((each) => each !== "");
  const schedule = fields.join(" ");
  if (fields.length !== 5) return { problem: "A schedule has 5 fields: minute hour day month weekday." };
  if (form.hook === null) return { problem: "Pick the hook that the cron calls." };
  const payload = jsonOf(form.payload);
  if (payload !== undefined && "problem" in payload) return { problem: `Payload: ${payload.problem}` };
  return withField({ ...base, schedule, hook: form.hook }, "payload", payload?.value as Json | undefined);
}

function CronEditor({
  form,
  set,
  hooks,
}: {
  readonly form: CronForm;
  readonly set: (form: CronForm) => void;
  readonly hooks: readonly string[];
}) {
  return (
    <>
      <div className="as-row">
        <Field
          label="Schedule (UTC)"
          className="mono"
          placeholder="*/15 * * * *"
          value={form.schedule}
          onChange={(event) => set({ ...form, schedule: event.currentTarget.value })}
        />
        <Pick
          label="Hook"
          value={form.hook}
          options={hooks.map((name) => ({ value: name, label: name }))}
          placeholder={hooks.length === 0 ? "Add a hook first" : "Pick…"}
          onChange={(hook) => set({ ...form, hook })}
        />
      </div>
      <TextArea
        label="Payload (JSON, optional)"
        value={form.payload}
        rows={3}
        onChange={(payload) => set({ ...form, payload })}
      />
    </>
  );
}
