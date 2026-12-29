// The Data and Deliveries sections of an Active Site. Data: the collections and named queries of the config, the
// shared state document, the rows of each collection, a read-only SQL console, and Export / Import. Deliveries: the
// queued hook calls, with Replay.
import { VISITOR_ID, type Card, type Graph } from "@kitshn/core/client";
import { useEffect, useRef, useState } from "react";
import { downloadFile } from "../lib/download.ts";
import { useAskedRead } from "../lib/asked-read.ts";
import { BACKGROUND, PluginOpRefused, type ReadCall } from "../lib/plugin-op.ts";
import { NeedsApproval } from "../panels/load.tsx";
import { Button } from "../primitives/Button.tsx";
import { Field } from "../primitives/Field.tsx";
import { Segmented } from "../primitives/Segmented.tsx";
import { Tag, type TagTone } from "../primitives/Tag.tsx";
import { GateTag } from "../rooms/ActionGate.tsx";
import { cardFace } from "../rooms/face.ts";
import { UploadStarts } from "../rooms/UploadStarts.tsx";
import { ago } from "../panels/history.ts";
import {
  CREATE_RULES,
  DEFAULT_ROW_RULES,
  ROW_RULES,
  STATE_KEY,
  importOf,
  withEntry,
  withKey,
  type ActiveConfig,
  type CollectionConfig,
  type EntryView,
  type HookDelivery,
  type Json,
  type QueryConfig,
  type QueryResult,
  type RowsPage,
  type SiteImport,
  type SitesSource,
} from "./active-site.ts";
import { ConfigSection, Pick, TextArea, listOf, textOf, type Save } from "./ActiveSiteParts.tsx";
import type { SiteGates } from "./ActiveSitePanel.tsx";
import { BlockButton, useBlock } from "./ActiveSiteVisitors.tsx";
import { useDraftHold, useHold } from "../lib/reload.ts";

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export interface ActiveSiteDataProps {
  /** The look that shows this, or the own shares. Another one shows other entries. */
  readonly seen: string;
  readonly card: Card;
  readonly graph: Graph;
  readonly now: number;
  readonly config: ActiveConfig;
  readonly editable: boolean;
  readonly save: Save;
  readonly sites: SitesSource;
  readonly gates: SiteGates;
  readonly onNotice: (message: string) => void;
}

export function ActiveSiteData({
  card,
  graph,
  now,
  seen,
  config,
  editable,
  save,
  sites,
  gates,
  onNotice,
}: ActiveSiteDataProps) {
  const collections = Object.keys(config.collections ?? {}).sort();
  const hasData = config.state === true || config.kv === true || collections.length > 0;
  const [dataGen, setDataGen] = useState(0);
  return (
    <div className="as-section">
      <ConfigSection<CollectionConfig, CollectionForm>
        title="Collections"
        hint="Rows of JSON that pages list, add, edit and delete at /_kitshn/data/<name>, under these rules."
        entries={config.collections}
        editable={editable}
        route={(name) => `/_kitshn/data/${name}`}
        summary={(collection) => {
          const rules = { ...DEFAULT_ROW_RULES, ...collection.rules };
          return `read ${rules.read} · add ${rules.create} · edit ${rules.update} · delete ${rules.delete}`;
        }}
        toForm={collectionForm}
        fromForm={collectionOf}
        editor={(form, set, name) => (
          <>
            <CollectionEditor form={form} set={set} />
            <UploadStarts
              graph={graph}
              now={now}
              change={{ rows: { cardId: card.id, create: { ...addRules(config), [name]: form.create } } }}
              lead="If you save this:"
            />
          </>
        )}
        onSave={(name, entry, before) =>
          save(withKey(config, "collections", withEntry(config.collections, name, entry, before)))
        }
        addLabel="Add collection"
      />
      <ConfigSection<QueryConfig, QueryForm>
        title="Named queries"
        hint="Read-only SQL that pages run at /_kitshn/query/<name>. :me is the visitor."
        entries={config.queries}
        editable={editable}
        route={(name) => `/_kitshn/query/${name}`}
        summary={(query) => `needs ${query.level ?? "view"} · ${query.params?.length ?? 0} params`}
        toForm={queryForm}
        fromForm={queryOf}
        editor={(form, set) => <QueryEditor form={form} set={set} />}
        onSave={(name, entry, before) =>
          save(withKey(config, "queries", withEntry(config.queries, name, entry, before)))
        }
        addLabel="Add query"
      />
      {/* The line above asks for these. A look that ends takes them away again. */}
      {config.state === true && !gates.view.several && (
        <StateEditor key={`state-${seen}-${dataGen}`} card={card} sites={sites} gates={gates} />
      )}
      {collections.length > 0 && !gates.view.several && (
        <RowsBrowser
          key={`rows-${seen}-${dataGen}`}
          card={card}
          collections={collections}
          sites={sites}
          gates={gates}
          onNotice={onNotice}
        />
      )}
      {hasData && <SqlConsole card={card} sites={sites} gates={gates} />}
      {hasData && (
        <Transfer
          card={card}
          sites={sites}
          gates={gates}
          onNotice={onNotice}
          onImported={() => setDataGen((n) => n + 1)}
        />
      )}
    </div>
  );
}

// ── Config editors ───────────────────────────────────────────────────────────

type Rules = NonNullable<CollectionConfig["rules"]>;
type RuleName = keyof Rules;
/** Who may add a row, by collection. */
const addRules = ({ collections }: ActiveConfig) =>
  Object.fromEntries(
    Object.entries(collections ?? {}).map(([name, { rules }]) => [
      name,
      rules?.create ?? DEFAULT_ROW_RULES.create,
    ]),
  );
interface CollectionForm {
  readonly read: (typeof ROW_RULES)[number];
  readonly create: (typeof CREATE_RULES)[number];
  readonly update: (typeof ROW_RULES)[number];
  readonly delete: (typeof ROW_RULES)[number];
  readonly indexes: string;
}

const collectionForm = (collection: CollectionConfig | null): CollectionForm => ({
  ...DEFAULT_ROW_RULES,
  ...collection?.rules,
  indexes: textOf(collection?.indexes),
});

function collectionOf(form: CollectionForm, base: CollectionConfig | null): CollectionConfig {
  const indexes = listOf(form.indexes);
  const { indexes: _old, ...rest } = base ?? {};
  return {
    ...rest,
    rules: { read: form.read, create: form.create, update: form.update, delete: form.delete },
    ...(indexes.length === 0 ? {} : { indexes }),
  };
}

const RULE_LABEL: Readonly<Record<RuleName, string>> = {
  read: "Read",
  create: "Add",
  update: "Edit",
  delete: "Delete",
};
const ruleOptions = (rules: readonly string[]) => rules.map((value) => ({ value, label: value }));

function CollectionEditor({
  form,
  set,
}: {
  readonly form: CollectionForm;
  readonly set: (form: CollectionForm) => void;
}) {
  return (
    <>
      <div className="as-row">
        {(["read", "create", "update", "delete"] as const).map((rule) => (
          <Pick
            key={rule}
            label={RULE_LABEL[rule]}
            value={form[rule]}
            options={ruleOptions(rule === "create" ? CREATE_RULES : ROW_RULES)}
            onChange={(value) => set({ ...form, [rule]: value })}
          />
        ))}
      </div>
      <Field
        label="Indexed fields (comma-separated)"
        className="mono"
        value={form.indexes}
        onChange={(event) => set({ ...form, indexes: event.currentTarget.value })}
      />
    </>
  );
}

interface QueryForm {
  readonly level: "view" | "use" | "control";
  readonly sql: string;
  readonly params: string;
}

const queryForm = (query: QueryConfig | null): QueryForm => ({
  level: query?.level ?? "view",
  sql: query?.sql ?? "SELECT id, data FROM rows WHERE collection = :collection LIMIT 50",
  params: textOf(query?.params ?? (query === null ? ["collection"] : [])),
});

function queryOf(form: QueryForm, base: QueryConfig | null): QueryConfig | { readonly problem: string } {
  if (form.sql.trim() === "") return { problem: "Write the SQL of the query." };
  const params = listOf(form.params);
  const { params: _old, ...rest } = base ?? {};
  return { ...rest, level: form.level, sql: form.sql.trim(), ...(params.length === 0 ? {} : { params }) };
}

function QueryEditor({ form, set }: { readonly form: QueryForm; readonly set: (form: QueryForm) => void }) {
  return (
    <>
      <div className="as-row">
        <div className="field-wrap">
          <span className="label">Visitor needs</span>
          <Segmented
            label="Level a visitor needs"
            options={[
              { value: "view", label: "View" },
              { value: "use", label: "Use" },
              { value: "control", label: "Control" },
            ]}
            value={form.level}
            onChange={(level) => set({ ...form, level })}
          />
        </div>
        <Field
          label="Params (comma-separated)"
          className="mono"
          value={form.params}
          onChange={(event) => set({ ...form, params: event.currentTarget.value })}
        />
      </div>
      <TextArea
        label="SQL (SELECT or WITH)"
        value={form.sql}
        rows={4}
        onChange={(sql) => set({ ...form, sql })}
      />
    </>
  );
}

// ── Explorer ─────────────────────────────────────────────────────────────────

const pretty = (value: unknown) => JSON.stringify(value, null, 2);

function StateEditor({ card, sites, gates }: Pick<ActiveSiteDataProps, "card" | "sites" | "gates">) {
  const [entry, setEntry] = useState<EntryView | null>(null);
  const [text, setText] = useState("");
  useDraftHold(text, entry === null ? "" : entry.version === 0 ? "{}" : pretty(entry.value));
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const typed = useRef(text);
  typed.current = text;
  /** Shows the state of the Site, unless somebody typed since `before`. */
  const show = (next: EntryView, before: string) => {
    if (typed.current !== before) return false;
    setEntry(next);
    setText(next.version === 0 ? "{}" : pretty(next.value));
    return true;
  };
  const load = (call?: ReadCall) => {
    setBusy(true);
    setProblem(null);
    sites
      .kvGet(card.id, STATE_KEY, call)
      .then(
        (value) => {
          if (!show(value, text))
            setProblem("You typed meanwhile, so your text stays. Reload shows the state.");
        },
        (error: unknown) => setProblem(message(error)),
      )
      .finally(() => setBusy(false));
  };
  useEffect(() => {
    if (gates.view.kind === "allow") load(BACKGROUND);
  }, []);
  const store = () => {
    let value: Json;
    try {
      value = JSON.parse(text) as Json;
    } catch {
      return setProblem("Not valid JSON.");
    }
    setBusy(true);
    setProblem(null);
    sites
      .kvSet(
        card.id,
        STATE_KEY,
        value,
        (entry && "revision" in entry ? entry.revision : undefined) ?? entry?.version,
      )
      .then(
        // What somebody typed meanwhile is a change of the state that is saved now.
        (next) => void (show(next, text) || setEntry(next)),
        (error: unknown) => setProblem(message(error)),
      )
      .finally(() => setBusy(false));
  };
  return (
    <section className="as-group" aria-label="Shared state">
      <div className="as-group-head">
        <span className="label">Shared state</span>
        {entry !== null && <span className="tag plain">v{entry.version}</span>}
        <span className="grow" />
        <Button size="sm" disabled={busy} onClick={() => load()}>
          {entry === null ? "Load" : "Reload"}
        </Button>
      </div>
      {entry !== null && (
        <>
          <TextArea label="State document (JSON)" value={text} rows={6} onChange={setText} error={problem} />
          <div className="as-row">
            <Button size="sm" variant="primary" disabled={busy || gates.use.kind === "deny"} onClick={store}>
              Save state
            </Button>
            <GateTag gate={gates.use} />
            {entry.updatedAt !== null && (
              <span className="muted">Saved {ago(entry.updatedAt, Date.now())}</span>
            )}
          </div>
        </>
      )}
      {entry === null && problem !== null && (
        <p className="as-problem" role="alert">
          {problem}
        </p>
      )}
    </section>
  );
}

/** `field=value` to a `where` filter: numbers, true, false and null keep their JSON type. */
type Where = Record<string, string | number | boolean | null>;
function whereOf(text: string): { readonly where: Where } | { readonly problem: string } {
  const where: Where = {};
  for (const part of text.split(",").map((each) => each.trim())) {
    if (part === "") continue;
    const at = part.indexOf("=");
    if (at <= 0) return { problem: "Filter as field=value, separated by commas." };
    const field = part.slice(0, at).trim();
    const raw = part.slice(at + 1).trim();
    let value: string | number | boolean | null = raw;
    if (raw === "true" || raw === "false" || raw === "null" || (raw !== "" && Number.isFinite(Number(raw)))) {
      try {
        value = JSON.parse(raw) as number | boolean | null;
      } catch {
        value = raw;
      }
    }
    where[field] = value;
  }
  return { where };
}

function RowsBrowser({
  card,
  collections,
  sites,
  gates,
  onNotice,
}: Pick<ActiveSiteDataProps, "card" | "sites" | "gates" | "onNotice"> & {
  readonly collections: readonly string[];
}) {
  const [collection, setCollection] = useState(collections[0]!);
  const [filter, setFilter] = useState("");
  const [page, setPage] = useState<RowsPage | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const current = collections.includes(collection) ? collection : collections[0]!;
  const reqId = useRef(0);

  const load = (name: string, more: boolean, call?: ReadCall) => {
    const filters = whereOf(filter);
    if ("problem" in filters) return setProblem(filters.problem);
    const { where } = filters;
    setProblem(null);
    const seq = ++reqId.current;
    const cursor = more && page?.cursor != null ? page.cursor : undefined;
    sites
      .rows(
        card.id,
        {
          collection: name,
          ...(Object.keys(where).length === 0 ? {} : { where }),
          ...(cursor === undefined ? {} : { cursor }),
        },
        call,
      )
      .then(
        (next) => {
          if (reqId.current !== seq) return;
          if (!more || page === null) return setPage(next);
          const blocked = [...(page.blocked ?? []), ...(next.blocked ?? [])];
          setPage({
            rows: [...page.rows, ...next.rows],
            cursor: next.cursor,
            ...(page.blocked || next.blocked ? { blocked } : {}),
          });
        },
        (error: unknown) => {
          if (reqId.current === seq) setProblem(message(error));
        },
      );
  };
  useEffect(() => {
    if (gates.view.kind === "allow") load(current, false, BACKGROUND);
  }, [current]);

  const { busy, change } = useBlock(sites, card.id, onNotice, (id, block) =>
    setPage((old) => {
      const others = old?.blocked?.filter((each) => each !== id) ?? [];
      return old && { ...old, blocked: block ? [...others, id] : others };
    }),
  );
  const blockOf = (id: string | null) =>
    id !== null && VISITOR_ID.test(id) && page?.blocked !== undefined && gates.control.kind !== "deny" ? (
      <BlockButton id={id} blocked={page.blocked.includes(id)} disabled={busy} change={change} />
    ) : null;

  const remove = (id: string, ifVersion: string | number) =>
    sites.deleteRow(card.id, current, id, ifVersion).then(
      () => {
        setDeleting(null);
        setPage((old) => (old === null ? old : { ...old, rows: old.rows.filter((row) => row.id !== id) }));
      },
      (error: unknown) => onNotice(message(error)),
    );

  return (
    <section className="as-group" aria-label="Rows">
      <div className="as-group-head">
        <span className="label">Rows</span>
        <span className="grow" />
        <GateTag gate={gates.view} />
      </div>
      <div className="as-row">
        {collections.length > 1 ? (
          <Segmented
            label="Collection"
            options={collections.map((name) => ({ value: name, label: name }))}
            value={current}
            onChange={(name) => {
              setCollection(name);
              setPage(null);
            }}
          />
        ) : (
          <span className="mono">{current}</span>
        )}
      </div>
      <form
        className="as-row"
        onSubmit={(event) => {
          event.preventDefault();
          load(current, false);
        }}
      >
        <Field
          label="Filter"
          className="mono"
          placeholder="status=open, votes=3"
          value={filter}
          onChange={(event) => setFilter(event.currentTarget.value)}
        />
        <Button size="sm" type="submit" className="as-row-end">
          {page === null ? "Load rows" : "Apply"}
        </Button>
      </form>
      {problem !== null && (
        <p className="as-problem" role="alert">
          {problem}
        </p>
      )}
      {page !== null && page.rows.length === 0 && <p className="muted">No rows.</p>}
      {page !== null && page.rows.length > 0 && (
        <ul className="as-list" aria-label={`Rows of ${current}`}>
          {page.rows.map((row) => (
            <li key={row.id} className="as-item as-row-item">
              <div className="as-item-main">
                <span className="as-item-name mono">{row.id}</span>
                <span className="muted">
                  v{row.version} · {row.createdBy ?? "anonymous"} · {ago(row.updatedAt, Date.now())}
                </span>
              </div>
              <pre className="as-json mono">{pretty(row.data)}</pre>
              {deleting === row.id ? (
                <div className="as-row">
                  <span>Delete {row.id}?</span>
                  <Button
                    size="sm"
                    variant="danger"
                    onClick={() => void remove(row.id, row.revision ?? row.version)}
                  >
                    Delete
                  </Button>
                  <Button size="sm" onClick={() => setDeleting(null)}>
                    Cancel
                  </Button>
                </div>
              ) : (
                <div className="as-row">
                  {gates.use.kind !== "deny" && (
                    <Button size="sm" aria-label={`Delete row ${row.id}`} onClick={() => setDeleting(row.id)}>
                      Delete
                    </Button>
                  )}
                  {blockOf(row.createdBy)}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {page?.cursor != null && (
        <Button size="sm" onClick={() => load(current, true)}>
          Load more
        </Button>
      )}
    </section>
  );
}

function SqlConsole({ card, sites, gates }: Pick<ActiveSiteDataProps, "card" | "sites" | "gates">) {
  const [sql, setSql] = useState("SELECT collection, count(*) AS rows FROM rows GROUP BY collection");
  useDraftHold(sql);
  const [result, setResult] = useState<QueryResult | { readonly problem: string } | null>(null);
  const { asked, ask, reset } = useAskedRead();
  if (gates.control.kind === "deny") return null;
  const asks = gates.control.kind === "ask" || asked.at === "waits";
  const run = () =>
    ask(
      (call) => sites.sql(card.id, sql, call),
      setResult,
      (error) => setResult({ problem: message(error) }),
    );
  const columns =
    result === null || "problem" in result
      ? []
      : [...new Set(result.rows.flatMap((row) => Object.keys(row)))];
  return (
    <section className="as-group" aria-label="SQL">
      <div className="as-group-head">
        <span className="label">SQL</span>
        <span className="muted">read-only · tables rows, kv, uploads</span>
        <span className="grow" />
        <GateTag gate={gates.control} />
      </div>
      <TextArea
        label="Query"
        value={sql}
        rows={3}
        onChange={(text) => {
          // The approvals are for the query as it was.
          reset();
          setSql(text);
        }}
      />
      {asks ? (
        <NeedsApproval
          what="this query, as you wrote it"
          who={gates.control.approverName}
          asked={asked}
          disabled={sql.trim() === ""}
          onAsk={run}
        />
      ) : (
        <div className="as-row">
          <Button
            size="sm"
            variant="primary"
            disabled={asked.at === "asking" || sql.trim() === ""}
            onClick={run}
          >
            Run
          </Button>
        </div>
      )}
      {result !== null && "problem" in result && (
        <p className="as-problem" role="alert">
          {result.problem}
        </p>
      )}
      {result !== null && !("problem" in result) && (
        <>
          <div className="as-table-wrap" tabIndex={0} role="region" aria-label="SQL result">
            <table className="as-table mono">
              <thead>
                <tr>
                  {columns.map((column) => (
                    <th key={column}>{column}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {result.rows.map((row, index) => (
                  <tr key={index}>
                    {columns.map((column) => (
                      <td key={column}>{String(row[column] ?? "")}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="muted">
            {result.rows.length} {result.rows.length === 1 ? "row" : "rows"}
            {result.truncated ? " (cut at 500)" : ""}
          </p>
        </>
      )}
    </section>
  );
}

const jsonFile = (name: string, value: unknown) =>
  new File([JSON.stringify(value, null, 2)], name, { type: "application/json" });

const MAX_IMPORT_BYTES = 16 * 1024 * 1024;

function Transfer({
  card,
  sites,
  gates,
  onNotice,
  onImported,
}: Pick<ActiveSiteDataProps, "card" | "sites" | "gates" | "onNotice"> & {
  readonly onImported: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [pending, setPending] = useState<{ readonly file: string; readonly snapshot: SiteImport } | null>(
    null,
  );
  const [problem, setProblem] = useState<string | null>(null);
  const [sending, setBusy] = useState(false);
  const { asked, ask } = useAskedRead();
  const busy = sending || asked.at === "asking";
  useHold(pending !== null || busy);
  if (gates.control.kind === "deny") return null;
  const title = cardFace(card).title;
  const asks = gates.control.kind === "ask" || asked.at === "waits";
  const exportData = () =>
    ask(
      (call) => sites.exportData(card.id, call),
      (snapshot) => {
        downloadFile(jsonFile(`${title}-${new Date().toISOString().slice(0, 10)}.json`, snapshot));
        onNotice(`Exported ${snapshot.kv.length} keys and ${snapshot.rows.length} rows of ${title}.`);
      },
      (error) => onNotice(message(error)),
    );
  const pick = async (file: File | undefined) => {
    if (file === undefined) return;
    if (file.size > MAX_IMPORT_BYTES) {
      setPending(null);
      return setProblem("The file is larger than the 16 MB import limit.");
    }
    let text: string;
    try {
      text = await file.text();
    } catch (error) {
      setPending(null);
      return setProblem(message(error));
    }
    const parsed = importOf(text);
    if ("problem" in parsed) {
      setPending(null);
      return setProblem(parsed.problem);
    }
    setProblem(null);
    setPending({ file: file.name, snapshot: parsed });
  };
  const importData = (snapshot: SiteImport) => {
    setBusy(true);
    sites
      .importData(card.id, snapshot)
      .then(
        (counts) => {
          setPending(null);
          onImported();
          onNotice(`Imported ${counts.kv} keys and ${counts.rows} rows into ${title}.`);
        },
        (error: unknown) => {
          // The request is out, so there is nothing here to cancel any more.
          if (error instanceof PluginOpRefused && error.request) setPending(null);
          setProblem(message(error));
        },
      )
      .finally(() => setBusy(false));
  };
  const parts = (snapshot: SiteImport) =>
    [
      snapshot.kv === undefined ? null : `all keys (${snapshot.kv.length} in the file)`,
      snapshot.rows === undefined ? null : `all rows (${snapshot.rows.length} in the file)`,
    ]
      .filter((each) => each !== null)
      .join(" and ");
  return (
    <section className="as-group" aria-label="Export and import">
      <div className="as-group-head">
        <span className="label">Export and import</span>
        <span className="grow" />
        <GateTag gate={gates.control} />
      </div>
      <p className="muted as-hint">
        A JSON snapshot of keys and rows. It names the uploaded files, and <code>site.upload_read</code> of
        the command line gives their bytes. Queued hook calls stay out.
      </p>
      {asks && (
        <NeedsApproval
          what="one copy of all the data, with its files"
          who={gates.control.approverName}
          asked={asked}
          disabled={busy}
          onAsk={exportData}
        />
      )}
      <div className="as-row">
        {!asks && (
          <Button size="sm" disabled={busy} onClick={exportData}>
            Export .json
          </Button>
        )}
        <Button size="sm" disabled={busy} onClick={() => input.current?.click()}>
          Import .json…
        </Button>
        <input
          ref={input}
          type="file"
          accept="application/json,.json"
          hidden
          aria-label="Import file"
          onChange={(event) => {
            void pick(event.currentTarget.files?.[0]);
            event.currentTarget.value = "";
          }}
        />
      </div>
      {problem !== null && (
        <p className="as-problem" role="alert">
          {problem}
        </p>
      )}
      {pending !== null && (
        <div className="as-confirm" role="alertdialog" aria-label="Confirm import">
          <span>
            Replace {parts(pending.snapshot)} of {title} with <span className="mono">{pending.file}</span>?
            Open pages read the new data at once. This cannot be undone here: export first to keep a copy.
          </span>
          <div className="as-row">
            <Button size="sm" variant="danger" disabled={busy} onClick={() => importData(pending.snapshot)}>
              Replace data
            </Button>
            <Button size="sm" onClick={() => setPending(null)}>
              Cancel
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}

// ── Deliveries ───────────────────────────────────────────────────────────────

const STATUS_TONE: Readonly<Record<HookDelivery["status"], TagTone>> = {
  queued: "info",
  retrying: "warning",
  delivered: "green",
  completed: "green",
  failed: "coral",
};

export function ActiveSiteDeliveries({
  card,
  now,
  sites,
  gates,
  onNotice,
}: {
  readonly card: Card;
  readonly now: number;
  readonly sites: SitesSource;
  readonly gates: Pick<ActiveSiteDataProps["gates"], "control" | "reads">;
  readonly onNotice: (message: string) => void;
}) {
  const [list, setList] = useState<readonly HookDelivery[] | { readonly problem: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const load = (call?: ReadCall) =>
    sites.deliveries(card.id, call).then(setList, (error: unknown) => setList({ problem: message(error) }));
  useEffect(() => {
    if (gates.reads.kind === "allow") void load(BACKGROUND);
  }, []);
  const replay = (delivery: HookDelivery) => {
    setBusy(delivery.id);
    sites
      .replay(card.id, delivery.id)
      .then(
        (next) => {
          onNotice(`Replaying the ${delivery.hook} call.`);
          setList((old) =>
            old === null || "problem" in old ? old : [next, ...old.filter((each) => each.id !== next.id)],
          );
        },
        (error: unknown) => onNotice(message(error)),
      )
      .finally(() => setBusy(null));
  };
  return (
    <div className="as-section">
      <section className="as-group" aria-label="Deliveries">
        <div className="as-group-head">
          <span className="label">Queued hook calls</span>
          <span className="grow" />
          <GateTag gate={gates.reads} />
          <Button size="sm" onClick={() => void load()}>
            {list === null ? "Load" : "Refresh"}
          </Button>
        </div>
        <p className="muted as-hint">
          Calls of hooks with queue delivery, newest first. Sync hooks keep no log.
        </p>
        {list !== null && "problem" in list && (
          <p className="as-problem" role="alert">
            {list.problem}
          </p>
        )}
        {list !== null && !("problem" in list) && list.length === 0 && <p className="muted">No calls yet.</p>}
        {list !== null && !("problem" in list) && list.length > 0 && (
          <ul className="as-list" aria-label="Hook calls">
            {list.map((delivery) => (
              <li key={delivery.id} className="as-item as-delivery">
                <div className="as-item-main">
                  <Tag tone={STATUS_TONE[delivery.status]}>{delivery.status}</Tag>
                  <span className="as-item-name mono">{delivery.hook}</span>
                  <span className="muted">
                    try {delivery.attempts}/{delivery.maxAttempts}
                    {delivery.lastStatus !== null ? ` · HTTP ${delivery.lastStatus}` : ""} ·{" "}
                    {ago(delivery.updatedAt, now)}
                  </span>
                </div>
                {delivery.lastError !== null && <span className="as-error mono">{delivery.lastError}</span>}
                {delivery.status === "retrying" && delivery.nextRetryAt !== null && (
                  <span className="muted">
                    Next try {new Date(delivery.nextRetryAt).toLocaleTimeString()}
                  </span>
                )}
                {(delivery.status === "delivered" ||
                  delivery.status === "completed" ||
                  delivery.status === "failed") && (
                  <div className="as-row">
                    <Button
                      size="sm"
                      aria-label={`Replay ${delivery.hook} call ${delivery.id}`}
                      disabled={busy !== null}
                      onClick={() => replay(delivery)}
                    >
                      Replay
                    </Button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
