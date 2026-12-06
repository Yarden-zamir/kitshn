// The Recipe tab of an app card: the compiled recipe that the last production deploy stored (`deploy.recipe_read`),
// with a diff against the one before it. The map reads this stored copy and never runs repo code.
import type { CardId, Graph } from "@kitshn/core/client";
import type { EnvSpec, RecipeSnapshot, StoredRecipe } from "@kitshn/edge/store-env";
import { useEffect, useState, type ReactNode } from "react";
import { CopyButton } from "../primitives/CopyButton.tsx";
import { Icon } from "../primitives/Icons.tsx";
import { Segmented } from "../primitives/Segmented.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { Switch } from "../primitives/Toggle.tsx";
import { cx } from "../primitives/cx.ts";
import type { EntityNav } from "../rooms/EntityText.tsx";
import { typeLabel } from "./env-model.ts";
import { recipeApps, type RecipesSource } from "./recipes.ts";
import { envChanges, foldDiff, lineDiff, specText, type DiffLine } from "./recipe-diff.ts";
import "./env.css";

type Loaded =
  | { readonly status: "loading" }
  | { readonly status: "failed"; readonly message: string }
  | { readonly status: "none" }
  | { readonly status: "ready"; readonly recipe: StoredRecipe };

const MINUTE = 60_000;

/** `5m ago`, `2h ago`, `3d ago`. */
export function ago(at: number, now: number): string {
  const minutes = Math.max(0, Math.round((now - at) / MINUTE));
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours}h ago` : `${Math.round(hours / 24)}d ago`;
}

const short = (commit: string | null) => (commit === null ? "no commit" : commit.slice(0, 7));
const json = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value));
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export interface RecipePanelProps {
  readonly cardId: CardId;
  readonly recipes: RecipesSource;
  readonly graph: Graph;
  readonly nav?: EntityNav | undefined;
  /** For tests: the clock of the "stored … ago" line. */
  readonly now?: number;
}

export function RecipePanel({ cardId, recipes, graph, nav, now = Date.now() }: RecipePanelProps) {
  const [loaded, setLoaded] = useState<Loaded>({ status: "loading" });
  const [appKey, setAppKey] = useState<string | null>(null);
  const [view, setView] = useState<"summary" | "json">("summary");
  const [diff, setDiff] = useState(true);
  const [onlyChanges, setOnlyChanges] = useState(false);
  useEffect(() => {
    let live = true;
    recipes.read({ cardId }).then(
      (recipe) => {
        if (!live) return;
        setLoaded(recipe === null ? { status: "none" } : { status: "ready", recipe });
        if (recipe !== null)
          setAppKey(recipeApps(recipe.current).find((app) => app.cardId === cardId)?.key ?? null);
      },
      (error: unknown) => {
        if (live)
          setLoaded({ status: "failed", message: error instanceof Error ? error.message : String(error) });
      },
    );
    return () => {
      live = false;
    };
  }, [cardId]);

  if (loaded.status === "loading") return <p className="muted">Reading the stored recipe…</p>;
  if (loaded.status === "failed")
    return (
      <p className="matrix-alert" role="alert">
        Could not read the stored recipe: {loaded.message}
      </p>
    );
  if (loaded.status === "none")
    return (
      <p className="env-empty">
        No stored recipe for this card yet. The first production deploy stores the compiled{" "}
        <code>kitshn.recipe.ts</code>.
      </p>
    );

  const { recipe } = loaded;
  const { current, previous } = recipe;
  const apps = recipeApps(current);
  const app = apps.find((each) => each.key === appKey) ?? apps[0]!;
  const before =
    previous === null ? null : (recipeApps(previous).find((each) => each.key === app.key) ?? null);
  const diffOn = diff && previous !== null;
  const inputs = current.inputs;

  return (
    <div className="recipe">
      <dl className="recipe-kv">
        <dt>repo</dt>
        <dd className="mono">{recipe.repo}</dd>
        <dt>commit</dt>
        <dd>
          <code>{short(current.source.commit)}</code> · stored {ago(current.at, now)} by a production deploy
        </dd>
        <dt>sha256</dt>
        <dd className="recipe-sha">
          <code className="clip">{current.source.sha256}</code>
          <CopyButton text={current.source.sha256} label="Copy sha256" />
        </dd>
        {previous !== null && (
          <>
            <dt>previous</dt>
            <dd>
              <code>{short(previous.source.commit)}</code> · {ago(previous.at, now)}
            </dd>
          </>
        )}
        <dt>inputs</dt>
        <dd className="recipe-inputs mono">
          <span>zone {inputs.zone}</span>
          {inputs.zones.length > 1 && <span>zones {inputs.zones.join(", ")}</span>}
          <span>
            repo.name {inputs.repo.name} → repo.slug {inputs.repo.slug}
          </span>
        </dd>
      </dl>
      <p className="env-note">
        <Icon name="lock" />
        <span>
          Saved on production deploys only; PR previews never overwrite it. The map, MCP and agents read this
          copy and never run repo code. Compare a working copy with <code>kitshn check --server</code>.
        </span>
      </p>

      {apps.length > 1 && (
        <Segmented
          label="App of the recipe"
          value={app.key}
          onChange={setAppKey}
          options={apps.map((each) => ({
            value: each.key,
            label: (
              <>
                {each.key}
                <span className="muted"> → {each.cardId ?? "new card"}</span>
              </>
            ),
          }))}
        />
      )}

      <div className="recipe-bar">
        <Segmented
          label="Recipe view"
          value={view}
          onChange={setView}
          options={[
            { value: "summary", label: "Summary" },
            { value: "json", label: "JSON" },
          ]}
        />
        {previous !== null && (
          <Switch
            label={`Diff vs ${short(previous.source.commit)}`}
            checked={diff}
            onChange={(event) => setDiff(event.target.checked)}
          />
        )}
        <Switch
          label={view === "json" ? "Only changes (±3 lines)" : "Only changed keys"}
          checked={onlyChanges && diffOn}
          disabled={!diffOn}
          onChange={(event) => setOnlyChanges(event.target.checked)}
        />
        <CopyButton text={JSON.stringify(current, null, 2)} label="Copy the compiled JSON" />
      </div>

      {view === "summary" ? (
        <Summary
          app={app}
          before={before}
          diffOn={diffOn}
          onlyChanges={onlyChanges && diffOn}
          previous={previous}
          graph={graph}
          nav={nav}
        />
      ) : (
        <JsonDiff current={current} previous={diffOn ? previous : null} onlyChanges={onlyChanges && diffOn} />
      )}
    </div>
  );
}

type App = ReturnType<typeof recipeApps>[number];

function Section({
  title,
  changed,
  extra,
  children,
}: {
  readonly title: string;
  readonly changed: boolean;
  readonly extra?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <section className={cx("recipe-sec", changed && "changed")} aria-label={title}>
      <div className="recipe-sec-head">
        <h3>{title}</h3>
        {changed && <Tag tone="warning">changed</Tag>}
        {extra}
      </div>
      {children}
    </section>
  );
}

function Kv({ value }: { readonly value: Readonly<Record<string, unknown>> }) {
  return (
    <dl className="recipe-kv">
      {Object.entries(value).map(([key, each]) => (
        <div key={key} className="recipe-kv-row">
          <dt>{key}</dt>
          <dd>
            <code>{json(each)}</code>
          </dd>
        </div>
      ))}
    </dl>
  );
}

const asRecord = (value: unknown): Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : { value };

function Summary({
  app,
  before,
  diffOn,
  onlyChanges,
  previous,
  graph,
  nav,
}: {
  readonly app: App;
  readonly before: App | null;
  readonly diffOn: boolean;
  readonly onlyChanges: boolean;
  readonly previous: RecipeSnapshot | null;
  readonly graph: Graph;
  readonly nav?: EntityNav | undefined;
}) {
  const env = envChanges(app.env, diffOn ? (before?.env ?? {}) : null);
  const changedEnv = env.filter((each) => each.change !== "same");
  // Every field of the app in the order the recipe compiled it; env and actions get tables, the rest key and value.
  const fields = diffOn
    ? [...new Set([...Object.keys(app.fields), ...Object.keys(before?.fields ?? {})])]
    : Object.keys(app.fields);
  const changedFields = diffOn
    ? fields.filter((field) => !same(app.fields[field], before?.fields[field]))
    : [];
  const card = app.cardId === null ? undefined : graph.cards.get(app.cardId as CardId);
  return (
    <div className="recipe-summary">
      {diffOn && previous !== null && (
        <div className="recipe-banner">
          <Tag tone={changedFields.length > 0 ? "warning" : "green"}>
            {changedFields.length} {changedFields.length === 1 ? "section changed" : "sections changed"}
          </Tag>
          <span>
            since <code>{short(previous.source.commit)}</code>
            {changedEnv.length > 0 && ": "}
            {changedEnv.map((each, at) => (
              <span key={each.key}>
                {at > 0 && " · "}
                <code>{each.key}</code>{" "}
                {each.change === "add"
                  ? "added"
                  : each.change === "del"
                    ? "removed"
                    : each.spec.kind === "literal"
                      ? "new value"
                      : "rules changed"}
              </span>
            ))}
          </span>
        </div>
      )}
      <Section title="Card" changed={false}>
        <p className="recipe-card">
          app <code>{app.key}</code> deploys to{" "}
          {card !== undefined && nav?.onOpenCard ? (
            <button
              type="button"
              className="entity-chip entity-card"
              onClick={() => nav.onOpenCard?.(card.id)}
            >
              {card.id}
            </button>
          ) : (
            <code>{app.cardId ?? "a new card"}</code>
          )}
        </p>
      </Section>
      {fields.map((field) => {
        const value = app.fields[field];
        const changed = changedFields.includes(field);
        if (onlyChanges && !changed) return null;
        if (field === "env")
          return (
            <Section key={field} title="Env schema" changed={changed}>
              <EnvTable rows={onlyChanges ? changedEnv : env} />
            </Section>
          );
        if (value === undefined)
          return (
            <Section key={field} title={field} changed={changed}>
              <p className="muted">Removed since the previous deploy.</p>
            </Section>
          );
        if (field === "actions")
          return (
            <Section key={field} title="Actions" changed={changed}>
              <table className="recipe-table">
                <thead>
                  <tr>
                    <th>Action</th>
                    <th>Level</th>
                    <th>Runs</th>
                  </tr>
                </thead>
                <tbody>
                  {Object.entries(asRecord(value)).map(([name, action]) => {
                    const fieldsOf = asRecord(action);
                    return (
                      <tr key={name}>
                        <td className="mono">{name}</td>
                        <td>
                          <Tag tone={fieldsOf.level === "control" ? "coral" : "warning"}>
                            {json(fieldsOf.level)}
                          </Tag>
                        </td>
                        <td>
                          <code>
                            {Array.isArray(fieldsOf.run) ? fieldsOf.run.join(" ") : json(fieldsOf.run)}
                          </code>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </Section>
          );
        return (
          <Section
            key={field}
            title={field}
            changed={changed}
            extra={
              field === "suggest" ? (
                <span className="tag hollow">read once, on the first deploy</span>
              ) : undefined
            }
          >
            <Kv value={asRecord(value)} />
          </Section>
        );
      })}
    </div>
  );
}

function EnvTable({ rows }: { readonly rows: ReturnType<typeof envChanges> }) {
  const mark = { same: "", add: "+", del: "−", chg: "~" } as const;
  return (
    <div className="recipe-scroll">
      <table className="recipe-table">
        <thead>
          <tr>
            <th>Key</th>
            <th>Type</th>
            <th>Rules or value</th>
            <th>Preview</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.key} className={cx(row.change !== "same" && `d-${row.change}`)}>
              <td className="mono">
                {row.change !== "same" && (
                  <span
                    className="recipe-mark"
                    aria-label={{ add: "added", del: "removed", chg: "changed" }[row.change]}
                  >
                    {mark[row.change]}
                  </span>
                )}
                {row.key}
              </td>
              <td>
                <code>{typeLabel(row.spec)}</code>
              </td>
              <td>
                {row.change === "chg" && row.was !== null && (
                  <span className="recipe-was">
                    <code>{specText(row.was)}</code>
                  </span>
                )}{" "}
                <code>{specText(row.spec)}</code>
                {row.change === "chg" && row.spec.kind === "literal" && (
                  <span className="tag hollow">new each deploy</span>
                )}
              </td>
              <td>{previewText(row.spec)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const previewText = (spec: EnvSpec) =>
  spec.kind === "literal" || spec.preview === undefined ? (
    ""
  ) : (
    <code>{typeof spec.preview === "string" ? spec.preview : JSON.stringify(spec.preview.value)}</code>
  );

function JsonDiff({
  current,
  previous,
  onlyChanges,
}: {
  readonly current: RecipeSnapshot;
  readonly previous: RecipeSnapshot | null;
  readonly onlyChanges: boolean;
}) {
  const after = JSON.stringify(current, null, 2).split("\n");
  const all: DiffLine[] =
    previous === null
      ? after.map((text, at) => ({ kind: "same", text, line: at + 1 }))
      : lineDiff(JSON.stringify(previous, null, 2).split("\n"), after);
  const lines = onlyChanges ? foldDiff(all) : all;
  return (
    <pre className="recipe-code mono" aria-label="Compiled recipe JSON" tabIndex={0}>
      {lines.map((line, at) =>
        line.kind === "gap" ? (
          <div key={at} className="ln gap">
            <span className="n" />
            <span className="m" />
            <span className="t">⋯ {line.count} unchanged lines</span>
          </div>
        ) : (
          <div key={at} className={cx("ln", line.kind !== "same" && line.kind)}>
            <span className="n">{line.kind === "del" ? "" : line.line}</span>
            <span
              className="m"
              aria-label={line.kind === "add" ? "added" : line.kind === "del" ? "removed" : undefined}
            >
              {line.kind === "add" ? "+" : line.kind === "del" ? "−" : ""}
            </span>
            <span className="t">{line.text}</span>
          </div>
        ),
      )}
    </pre>
  );
}
