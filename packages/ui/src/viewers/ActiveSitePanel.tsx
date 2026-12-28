// The Active Site tab of a `site` card: who can open the site, in plain words, then its runtime features in five
// sections (Overview, Data, Visitors, Deliveries, Automation). Every config change goes through `site.configure` with the whole
// `active` config; the card body then changes on the map, and the panel reads the config from it again.
import {
  type Card,
  type Graph,
  MAX_UPLOAD_BYTES,
  type MemberId,
  signedInLevel,
  storageText,
} from "@kitshn/core/client";
import { useEffect, useState } from "react";
import { BACKGROUND, type ReadCall } from "../lib/plugin-op.ts";
import { Button } from "../primitives/Button.tsx";
import { Segmented } from "../primitives/Segmented.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { Switch } from "../primitives/Toggle.tsx";
import { GateTag, gateSentence } from "../rooms/ActionGate.tsx";
import { MemberChip, type EntityNav } from "../rooms/EntityText.tsx";
import { cardOpGate, type Gate, type GateOptions } from "../rooms/impact.ts";
import { dataOf, LookInside, openLookInto } from "../rooms/LookInside.tsx";
import {
  LEVEL_WORDS,
  accessSummary,
  activeOf,
  isActive,
  withKey,
  type ActiveConfig,
  type SitesSource,
  type UploadStats,
} from "./active-site.ts";
import { UnlimitedUploads, UploadStarts } from "../rooms/UploadStarts.tsx";
import { ActiveSiteAutomation } from "./ActiveSiteAutomation.tsx";
import { ActiveSiteData, ActiveSiteDeliveries } from "./ActiveSiteData.tsx";
import { ActiveSiteVisitors } from "./ActiveSiteVisitors.tsx";
import { MemberPicker, NumberField, type Save } from "./ActiveSiteParts.tsx";
import "./active-site.css";
import { useDraftHold } from "../lib/reload.ts";

export interface ActiveSitePanelProps {
  readonly initialSection?: Section | undefined;
  readonly card: Card;
  readonly graph: Graph;
  readonly viewer: MemberId;
  readonly now: number;
  readonly sites: SitesSource;
  readonly gateOptions: GateOptions;
  readonly nav?: EntityNav | undefined;
  readonly onNotice: (message: string) => void;
}

type Section = "overview" | "data" | "visitors" | "deliveries" | "automation";

/** The gate of a `site` op for the viewer, and whether a passive read of it may run on open (no Ask, no passkey). */
export interface SiteGates {
  readonly control: Gate;
  readonly use: Gate;
  readonly view: Gate;
  /** What only `control` reads: the visitors and the calls of the hooks. */
  readonly reads: Gate;
}

export function ActiveSitePanel(props: ActiveSitePanelProps) {
  const { card, graph, viewer, now, sites, gateOptions, nav, onNotice } = props;
  const serverConfig = activeOf(card);
  const [localConfig, setLocalConfig] = useState<ActiveConfig | null>(null);
  // Reset optimistic config once the live snapshot delivers a fresh card body.
  useEffect(() => {
    setLocalConfig(null);
  }, [card.capabilities.data?.version]);
  const config = localConfig ?? serverConfig;
  const active = isActive(config);
  const hooks = Object.keys(config.hooks ?? {}).length;
  const [section, setSection] = useState<Section>(props.initialSection ?? "overview");
  const [saving, setSaving] = useState(false);
  const gate = (level: "view" | "use" | "control", op: string) =>
    cardOpGate(graph, viewer, card, level, op, now, gateOptions);
  const gates: SiteGates = {
    control: gate("control", "site.configure"),
    use: gate("use", "site.kv_set"),
    view: gate("view", "site.kv_get"),
    reads: gate("control", "site.deliveries"),
  };
  const look = dataOf(graph, viewer, card, now, gateOptions);
  /** What a look showed goes with it, and the page loads what the viewer sees without it. */
  const seen = openLookInto(card, viewer, now, gateOptions)?.id ?? "own";

  /** Saves the whole config; updates local base immediately so consecutive saves never clobber each other. */
  const save: Save = async (next) => {
    setSaving(true);
    try {
      await sites.configure(card.id, next);
      setLocalConfig(next);
      return null;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      onNotice(message);
      return message;
    } finally {
      setSaving(false);
    }
  };

  const signedIn = signedInLevel(graph, card.id, now) !== null;
  const sections: readonly { readonly value: Section; readonly label: string }[] = [
    { value: "overview", label: "Overview" },
    { value: "data", label: "Data" },
    ...((active || signedIn) && gates.control.kind !== "deny"
      ? [{ value: "visitors" as const, label: "Visitors" }]
      : []),
    ...(hooks > 0 && gates.control.kind !== "deny"
      ? [{ value: "deliveries" as const, label: "Deliveries" }]
      : []),
    { value: "automation", label: "Automation" },
  ];
  // A section can go away (the last hook removed): fall back to Overview.
  const shown = sections.some((each) => each.value === section) ? section : "overview";
  const editable = gates.control.kind !== "deny" && !saving;

  return (
    <div className="as-panel">
      <AccessBox graph={graph} card={card} now={now} nav={nav} />
      <div className="as-head">
        <Segmented
          label="Active Site section"
          options={sections}
          value={shown}
          onChange={setSection}
          className="as-sections"
        />
        <span className="grow" />
        {active ? <Tag tone="green">Active</Tag> : <Tag tone="stone">Static</Tag>}
        <GateTag gate={gates.control} />
      </div>
      {gates.control.kind === "deny" && (
        <p className="muted">{gateSentence(gates.control)} Only control changes it.</p>
      )}
      {saving && (
        <p className="muted" role="status">
          Saving…
        </p>
      )}
      {look && <LookInside key={viewer} card={card} look={look} />}
      {shown === "overview" && (
        <Overview
          card={card}
          graph={graph}
          now={now}
          config={config}
          active={active}
          editable={editable}
          save={save}
          sites={sites}
          gates={gates}
          nav={nav}
        />
      )}
      {shown === "data" && (
        <ActiveSiteData
          seen={seen}
          card={card}
          graph={graph}
          now={now}
          config={config}
          editable={editable}
          save={save}
          sites={sites}
          gates={gates}
          onNotice={onNotice}
        />
      )}
      {shown === "visitors" && (
        <ActiveSiteVisitors
          key={`visitors-${seen}`}
          card={card}
          config={config}
          now={now}
          editable={editable}
          save={save}
          sites={sites}
          gates={gates}
          signedIn={signedIn}
          onNotice={onNotice}
        />
      )}
      {shown === "deliveries" && (
        <ActiveSiteDeliveries
          key={`deliveries-${seen}`}
          card={card}
          now={now}
          sites={sites}
          gates={gates}
          onNotice={onNotice}
        />
      )}
      {shown === "automation" && (
        <ActiveSiteAutomation
          card={card}
          graph={graph}
          config={config}
          editable={editable}
          save={save}
          sites={sites}
        />
      )}
    </div>
  );
}

/** Who can open the site, from the live graph: the headline, the deciding Wire and the Members at each level. */
export function AccessBox({
  graph,
  card,
  now,
  nav,
}: {
  readonly graph: Graph;
  readonly card: Card;
  readonly now: number;
  readonly nav?: EntityNav | undefined;
}) {
  const summary = accessSummary(graph, card.id, now);
  return (
    <section className={`as-access ${summary.exposure}`} aria-label="Who can open this site">
      <div className="as-access-head">
        <Tag
          tone={summary.exposure === "private" ? "stone" : summary.exposure === "public" ? "coral" : "green"}
        >
          {summary.exposure}
        </Tag>
        <strong>{summary.headline}</strong>
      </div>
      {summary.rule !== null && <span className="mono as-rule">{summary.rule}</span>}
      {summary.levels.length > 0 && (
        <dl className="as-levels">
          {summary.levels.map(({ level, who }) => (
            <div key={level} className="as-level">
              <dt className="label">{LEVEL_WORDS[level]}</dt>
              <dd>
                {who.map((id) => {
                  const member = graph.members.get(id);
                  return member === undefined ? (
                    <span key={id} className="mono">
                      {id}
                    </span>
                  ) : (
                    <MemberChip key={id} member={member} nav={nav} />
                  );
                })}
              </dd>
            </div>
          ))}
        </dl>
      )}
      {summary.limited > 0 && (
        <p className="muted">
          {summary.limited === 1
            ? "1 more share opens parts of it, or needs an approval first."
            : `${summary.limited} more shares open parts of it, or need an approval first.`}
        </p>
      )}
    </section>
  );
}

interface OverviewProps {
  readonly card: Card;
  readonly graph: Graph;
  readonly now: number;
  readonly config: ActiveConfig;
  readonly active: boolean;
  readonly editable: boolean;
  readonly save: Save;
  readonly sites: SitesSource;
  readonly gates: SiteGates;
  readonly nav?: EntityNav | undefined;
}

const FEATURES = [
  {
    key: "state",
    label: "Shared state",
    hint: "One JSON document that every visitor reads at /_kitshn/state.",
  },
  {
    key: "kv",
    label: "Key-value store",
    hint: "Shared keys, plus a private set of keys for each signed-in person.",
  },
  {
    key: "live",
    label: "Live updates",
    hint: "A WebSocket that sends every change and shows who is online.",
  },
  {
    key: "visitorChoices",
    label: "Visitor choices",
    hint: "Visitors at the same table can share temporary picks without sharing their names.",
  },
] as const;

const MB = 1_000_000;

function Overview({ card, graph, now, config, active, editable, save, sites, gates, nav }: OverviewProps) {
  const [confirmOff, setConfirmOff] = useState(false);
  return (
    <div className="as-section">
      {!active && (
        <div className="as-hero">
          <strong>This is a plain static site.</strong>
          <p className="muted">
            Turn on Active Site to give its pages shared state, a key-value store and live updates. You can
            add data, hooks and buttons after.
          </p>
          <Switch
            label="Active Site"
            checked={false}
            disabled={!editable}
            onChange={() => void save({ ...config, state: true, kv: true, live: true })}
          />
        </div>
      )}
      <section className="as-group" aria-label="Features">
        <div className="label">Features</div>
        {FEATURES.map((feature) => (
          <div key={feature.key} className="as-feature">
            <Switch
              label={feature.label}
              checked={config[feature.key] === true}
              disabled={!editable}
              onChange={(event) =>
                void save(withKey(config, feature.key, event.currentTarget.checked ? true : undefined))
              }
            />
            <span className="muted">{feature.hint}</span>
          </div>
        ))}
      </section>
      <Uploads
        card={card}
        graph={graph}
        now={now}
        config={config}
        editable={editable}
        save={save}
        sites={sites}
        gates={gates}
      />
      <Notify graph={graph} config={config} editable={editable} save={save} nav={nav} />
      {active && (
        <div className="as-danger">
          {confirmOff ? (
            <>
              <span>
                Turn off every feature and clear all collections, queries, hooks, op buttons, inbound
                webhooks, crons and notification rules? Stored data stays intact until re-configured or
                deleted; Undo restores the config.
              </span>
              <Button
                size="sm"
                variant="danger"
                disabled={!editable}
                // These two are no features: a plain Site closes to strangers too, and the limits count again later.
                onClick={() =>
                  void save({
                    ...(config.contact !== undefined && { contact: config.contact }),
                    ...(config.visitorLimits !== undefined && { visitorLimits: config.visitorLimits }),
                  }).then(() => setConfirmOff(false))
                }
              >
                Turn off
              </Button>
              <Button size="sm" onClick={() => setConfirmOff(false)}>
                Cancel
              </Button>
            </>
          ) : (
            <Button size="sm" variant="danger" disabled={!editable} onClick={() => setConfirmOff(true)}>
              Turn off Active Site
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

/** One decimal. Only a limit under 0.1 MB shows every digit, because it would read as 0. */
const mbOf = (bytes: number | undefined) =>
  bytes === undefined ? "" : String(bytes < MB / 10 ? bytes / MB : Number((bytes / MB).toFixed(1)));
/** The limit in a field. A text that nobody edited keeps the exact saved limit, which can have more digits. */
const limitOf = (text: string, saved: number | undefined) =>
  text === mbOf(saved) ? saved : text.trim() === "" ? undefined : Math.round(Number(text) * MB);

function Uploads({
  card,
  graph,
  now,
  config,
  editable,
  save,
  sites,
  gates,
}: Pick<OverviewProps, "card" | "graph" | "now" | "config" | "editable" | "save" | "sites" | "gates">) {
  const uploads = config.uploads;
  const enabled = uploads?.enabled === true;
  const [maxFile, setMaxFile] = useState(mbOf(uploads?.maxBytes));
  const [maxTotal, setMaxTotal] = useState(mbOf(uploads?.maxTotalBytes));
  useDraftHold([maxFile, maxTotal], [mbOf(uploads?.maxBytes), mbOf(uploads?.maxTotalBytes)]);
  useEffect(() => {
    setMaxFile(mbOf(uploads?.maxBytes));
    setMaxTotal(mbOf(uploads?.maxTotalBytes));
  }, [uploads?.maxBytes, uploads?.maxTotalBytes]);
  const [stats, setStats] = useState<UploadStats | { readonly problem: string } | null>(null);
  const passive = gates.view.kind === "allow";
  const load = (call?: ReadCall) =>
    sites.uploadStats(card.id, call).then(
      (value) => setStats(value),
      (error: unknown) => setStats({ problem: error instanceof Error ? error.message : String(error) }),
    );
  // Only a read that runs with no Ask or passkey starts on its own; else the viewer presses Count.
  useEffect(() => {
    if (enabled && passive) void load(BACKGROUND);
  }, [enabled, passive]);

  const maxBytes = limitOf(maxFile, uploads?.maxBytes);
  const maxTotalBytes = limitOf(maxTotal, uploads?.maxTotalBytes);
  const limitProblem = (
    bytes: number | undefined,
    saved: number | undefined,
    max = Infinity,
  ): string | null => {
    if (bytes === undefined || bytes === saved) return null;
    if (!Number.isFinite(bytes) || bytes < 1) return "A positive number.";
    return bytes > max ? `At most ${mbOf(max)} MB.` : null;
  };
  const fileErr = limitProblem(maxBytes, uploads?.maxBytes, MAX_UPLOAD_BYTES);
  const totalErr = limitProblem(maxTotalBytes, uploads?.maxTotalBytes);
  const create = uploads?.create ?? "use";

  const { data: _, ...workloadOnly } = card.capabilities;

  const saveLimits = () => {
    const { maxBytes: _a, maxTotalBytes: _b, ...rest } = uploads ?? { enabled: true };
    void save({
      ...config,
      uploads: {
        ...rest,
        enabled: true,
        ...(maxBytes === undefined ? {} : { maxBytes }),
        ...(maxTotalBytes === undefined ? {} : { maxTotalBytes }),
      },
    });
  };

  return (
    <section className="as-group" aria-label="Uploads">
      <div className="label">Uploads</div>
      <div className="as-feature">
        <Switch
          label="File uploads"
          checked={enabled}
          disabled={!editable}
          onChange={(event) =>
            void save(
              withKey(
                config,
                "uploads",
                event.currentTarget.checked
                  ? { ...uploads, enabled: true }
                  : uploads === undefined
                    ? undefined
                    : { ...uploads, enabled: false },
              ),
            )
          }
        />
        <span className="muted">Visitors upload files to R2 at /_kitshn/uploads.</span>
      </div>
      {!enabled && (
        <UploadStarts
          graph={graph}
          now={now}
          change={{ uploads: { cardId: card.id, create, maxTotalBytes } }}
          lead="If you turn this on:"
        />
      )}
      {enabled && (
        <>
          <div className="as-row">
            <span className="as-stat" role="status">
              {stats === null
                ? passive
                  ? "Counting uploads…"
                  : "Not counted yet."
                : "problem" in stats
                  ? stats.problem
                  : `${stats.count} ${stats.count === 1 ? "file" : "files"} · ${storageText(stats.totalBytes)}${uploads.maxTotalBytes === undefined ? "" : ` of ${storageText(uploads.maxTotalBytes)}`}`}
            </span>
            <Button size="sm" onClick={() => void load()}>
              {stats === null && !passive ? "Count uploads" : "Recount"}
            </Button>
          </div>
          <div className="as-row">
            <NumberField
              label="Max file size (MB)"
              value={maxFile}
              placeholder={mbOf(MAX_UPLOAD_BYTES)}
              error={fileErr}
              onChange={setMaxFile}
            />
            <NumberField
              label="Total storage (MB)"
              value={maxTotal}
              placeholder="No limit"
              error={totalErr}
              onChange={setMaxTotal}
            />
            <Button
              size="sm"
              disabled={!editable || fileErr !== null || totalErr !== null}
              onClick={saveLimits}
              className="as-row-end"
            >
              Save limits
            </Button>
          </div>
          {/* Compared with this Site without uploads, so it also says what holds already. */}
          <UnlimitedUploads
            graph={{
              ...graph,
              cards: new Map(graph.cards).set(card.id, { ...card, capabilities: workloadOnly }),
            }}
            now={now}
            change={{ uploads: { cardId: card.id, create, maxTotalBytes } }}
            lead={uploads.maxTotalBytes === undefined ? "" : "If you save this:"}
          />
        </>
      )}
    </section>
  );
}

function Notify({
  graph,
  config,
  editable,
  save,
  nav,
}: Pick<OverviewProps, "graph" | "config" | "editable" | "save" | "nav">) {
  const notify = config.notify;
  const enabled = notify?.enabled === true;
  const recipients = notify?.recipients ?? [];
  const change = (patch: Partial<NonNullable<ActiveConfig["notify"]>>) =>
    void save({ ...config, notify: { enabled: true, recipients, ...notify, ...patch } });
  return (
    <section className="as-group" aria-label="Notifications">
      <div className="label">Notifications</div>
      <div className="as-feature">
        <Switch
          label="Push notifications"
          checked={enabled}
          disabled={!editable}
          onChange={(event) =>
            void save(
              withKey(
                config,
                "notify",
                event.currentTarget.checked
                  ? { recipients, ...notify, enabled: true }
                  : notify === undefined
                    ? undefined
                    : { ...notify, enabled: false },
              ),
            )
          }
        />
        <span className="muted">Pages send a push to the Members below at /_kitshn/notify.</span>
      </div>
      {enabled && (
        <>
          <div className="as-row">
            <span className="as-row-label">Recipients</span>
            {recipients.length === 0 && <span className="muted">No one yet.</span>}
            {recipients.map((id) => {
              const member = graph.members.get(id as MemberId);
              return (
                <span key={id} className="as-chip">
                  {member === undefined ? (
                    <span className="mono">{id}</span>
                  ) : (
                    <MemberChip member={member} nav={nav} />
                  )}
                  <Button
                    size="sm"
                    icon
                    aria-label={`Remove ${member?.name ?? id}`}
                    disabled={!editable}
                    onClick={() => change({ recipients: recipients.filter((each) => each !== id) })}
                  >
                    ×
                  </Button>
                </span>
              );
            })}
            <MemberPicker
              graph={graph}
              exclude={recipients}
              disabled={!editable}
              onPick={(id) => change({ recipients: [...recipients, id] })}
            />
          </div>
          <div className="as-row">
            <span className="as-row-label">Who can send</span>
            <Segmented
              label="Who can send notifications"
              options={[
                { value: "use", label: "Use" },
                { value: "control", label: "Control" },
              ]}
              value={notify?.level ?? "use"}
              disabled={!editable}
              onChange={(level) => change({ level })}
            />
          </div>
        </>
      )}
    </section>
  );
}
