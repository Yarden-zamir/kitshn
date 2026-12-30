import { cardLook, previewOf } from "@kitshn/core/client";
// The Env & Stores tab of an app card: every key of its stored recipe with the state that `stores.check` gives it in
// production and in previews, the stores wired to it, and the fixes in place (attach, detach, pin, alias, set a
// value). Secret values never come back from the Worker: a secret row shows pass or fail only.
import type { Card, CardId, Graph } from "@kitshn/core/client";
import {
  conventionStore,
  type AppEnvCheck,
  type EnvBindings,
  type EnvSpec,
  type KeyCheck,
  type SecretSpec,
  type StoredRecipe,
  type ValueSpec,
} from "@kitshn/edge/store-env";
import { useEffect, useRef, useState } from "react";
import { isLocked, type ReadCall } from "../lib/plugin-op.ts";
import { Locked, messageOf, useLoad, AskLine } from "../panels/load.tsx";
import { Button } from "../primitives/Button.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import { Field } from "../primitives/Field.tsx";
import { Icon } from "../primitives/Icons.tsx";
import { Menu, type MenuItem } from "../primitives/Menu.tsx";
import { Segmented } from "../primitives/Segmented.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { Toast, ToastRegion } from "../primitives/Toast.tsx";
import { Switch } from "../primitives/Toggle.tsx";
import { cx } from "../primitives/cx.ts";
import { cardFace, cardTitle, cardReference } from "../rooms/face.ts";
import { PRIVATE_ROOM_ID } from "../rooms/model.ts";
import type { EntityNav } from "../rooms/EntityText.tsx";
import {
  STATUS,
  alias,
  attach,
  checklist,
  detach,
  generateSecret,
  impactOf,
  impactWords,
  messageIn,
  bindingsChange,
  pin,
  previewOnly,
  previewRule,
  problemKeys,
  similarKeys,
  statusIn,
  storeKindFor,
  typeLabel,
  unalias,
  type EnvMode,
  type Impact,
} from "./env-model.ts";
import { MenuButton } from "./MenuButton.tsx";
import { appOfCard, type RecipesSource } from "./recipes.ts";
import { SECRET_STORE, VALUE_STORE, isVault, type StoreList, type StoresSource } from "./stores.ts";
import "./env.css";
import { useDraftHold } from "../lib/reload.ts";

const MASK = "••••••••";
const CHECK_DEBOUNCE_MS = 300;
const UNDO_MS = 7000;

type Filter = "all" | "attention" | "secret" | "value";

interface Ready {
  readonly recipe: StoredRecipe;
  readonly appKey: string;
  readonly env: Readonly<Record<string, EnvSpec>>;
  readonly check: AppEnvCheck;
}

export interface EnvPanelProps {
  readonly card: Card;
  readonly graph: Graph;
  readonly stores: StoresSource;
  readonly recipes: RecipesSource;
  readonly nav?: EntityNav | undefined;
  /** A key to scroll to once the check loads. */
  readonly focusKey?: string | null;
  /** The summary of the key states, for the tab badge and the overview line. */
  readonly onSummary?: (summary: { readonly blocks: number; readonly previews: number }) => void;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
const storeIcon = (kind: string) => (kind === SECRET_STORE ? "key" : "sliders");

/** The vaults of the map (cards with `values_meta`), by id. Any card holds secrets and values both. */
const storeCards = (graph: Graph) => [...graph.cards.values()].filter(isVault);

/** The stores that reach the app: the wired ones, then the convention stores that exist and are not turned off. */
function reachingStores(graph: Graph, cardId: CardId, bindings: EnvBindings) {
  const wired = (bindings.stores ?? []).map((id) => ({ id, byName: false }));
  const named =
    bindings.noConvention === true
      ? []
      : (["secret", "value"] as const)
          .map((kind) => conventionStore(cardId, kind))
          .filter((id) => graph.cards.has(id as CardId) && !wired.some((each) => each.id === id))
          .map((id) => ({ id, byName: true }));
  return [...wired, ...named];
}

export function EnvPanel({ card, graph, stores, recipes, nav, focusKey = null, onSummary }: EnvPanelProps) {
  const got = useRef<Awaited<ReturnType<typeof recipes.read>> | undefined>(undefined);
  /** null: no production deploy stored a recipe for this card. */
  const checked = useLoad<Ready | null>(async (call) => {
    const recipe = got.current === undefined ? await recipes.read({ cardId: card.id }, call) : got.current;
    // One approval opened it, and the check may still wait for another.
    got.current = call.interactive ? recipe : undefined;
    const app = recipe === null ? null : appOfCard(recipe, card.id);
    if (recipe === null || app === null) return null;
    const check = await stores.check({ cardId: card.id }, undefined, call);
    got.current = undefined;
    onSummary?.({ blocks: check.blocksDeploy.length, previews: previewOnly(check).length });
    return { recipe, appKey: app.key, env: app.env, check };
  });
  const loaded = checked.state;
  const readStores = async (call: ReadCall) => {
    let locked: string | null = null;
    const entries = await Promise.all(
      (isVault(card) ? storeCards(graph) : [...storeCards(graph), card]).map(async (each) => {
        try {
          return [each.id as string, await stores.list(each.id, call)] as const;
        } catch (error) {
          // A store that the viewer may not list shows no keys: its rows stay unchecked.
          if (isLocked(error)) locked ??= messageOf(error);
          return null;
        }
      }),
    );
    return { locked, lists: new Map(entries.filter((entry) => entry !== null)) };
  };
  const stored = useLoad(readStores, "", 0, (data) => data.locked);
  const lists: ReadonlyMap<string, StoreList> =
    stored.state.status === "ready" ? stored.state.data.lists : new Map();
  const [mode, setMode] = useState<EnvMode>("prod");
  const [filter, setFilter] = useState<Filter>("all");
  const [editing, setEditing] = useState<{ readonly key: string; readonly tab: "set" | "map" } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [undo, setUndo] = useState<{
    readonly text: string;
    readonly bindings: EnvBindings;
    readonly after: EnvBindings;
  } | null>(null);
  const [detaching, setDetaching] = useState<{ readonly storeId: string; readonly impact: Impact } | null>(
    null,
  );
  const [attachHints, setAttachHints] = useState<ReadonlyMap<string, string>>(new Map());
  const undoTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const focused = useRef(false);
  useEffect(() => {
    if (loaded.status !== "ready" || focusKey === null || focused.current) return;
    focused.current = true;
    const row = document.getElementById(`env-row-${card.id}-${focusKey}`);
    row?.scrollIntoView({ block: "center" });
    row?.focus({ preventScroll: true });
  }, [loaded.status]);

  // The card panel is keyed by card; the graph changes after every save, and the save reloads itself.
  useEffect(
    () => () => {
      if (undoTimer.current !== null) clearTimeout(undoTimer.current);
    },
    [],
  );

  if (loaded.status === "loading") return <p className="muted">Checking the env…</p>;
  if (checked.locked)
    return (
      <Locked
        what="the env of this app"
        why={checked.why}
        onUnlock={() => {
          checked.unlock();
          stored.unlock();
        }}
      />
    );
  if (checked.asks) return <AskLine load={checked} what="the env of this app" />;
  if (loaded.status === "failed")
    return (
      <p className="matrix-alert" role="alert">
        Could not check the env: {loaded.message}
      </p>
    );
  if (loaded.data === null)
    return (
      <p className="env-empty">
        No stored recipe for this card yet. kitshn stores the compiled <code>kitshn.recipe.ts</code> on the
        first production deploy; until then the map has no env to check.
      </p>
    );

  const ready = loaded.data;
  const { check, env } = ready;
  const bindings = check.bindings;
  const reaching = reachingStores(graph, card.id, bindings);

  /** Runs one change, then checks again. */
  const change = async (action: () => Promise<void>) => {
    setNotice(null);
    try {
      await action();
    } catch (error) {
      setNotice(errorText(error));
    }
    checked.reload();
    stored.reload();
  };
  const setBindings = (next: EnvBindings, undoText: string | null, before = bindings) =>
    change(async () => {
      const { bindings: added, remove } = bindingsChange(before, next);
      await stores.setBindings(card.id, added, remove);
      if (undoText !== null) {
        setUndo({ text: undoText, bindings, after: next });
        if (undoTimer.current !== null) clearTimeout(undoTimer.current);
        undoTimer.current = setTimeout(() => setUndo(null), UNDO_MS);
      }
    });
  const simulate = async (next: EnvBindings, call?: ReadCall) =>
    impactOf(
      check,
      await stores.check({ cardId: card.id, ...bindingsChange(bindings, next) }, undefined, call),
    );

  const app = cardFace(card).title;
  const cardOf = (id: string) => graph.cards.get(id as CardId);
  const isPrivate = (id: string) => cardOf(id)?.roomId === PRIVATE_ROOM_ID;
  const attachable = storeCards(graph).filter((each) => !reaching.some((wired) => wired.id === each.id));
  const loadAttachHints = () => {
    for (const each of attachable)
      void simulate(attach(bindings, each.id)).then(
        (impact) => {
          const words = impactWords(impact);
          if (isPrivate(each.id)) words.push("blooms out of Private");
          setAttachHints((current) =>
            new Map(current).set(each.id, words.join(" · ") || "changes nothing yet"),
          );
        },
        () => {},
      );
  };
  const attachItems = (): MenuItem[] =>
    attachable.length === 0
      ? [{ id: "none", label: "Every store is wired", onSelect: () => {}, disabled: true }]
      : attachable.map((each) => ({
          id: each.id,
          label: `${cardReference(graph, each.id)} · ${cardLook(each)}`,
          hint: attachHints.get(each.id) ?? "checking…",
          onSelect: () =>
            void setBindings(attach(bindings, each.id), `Attached ${cardTitle(graph, each.id)}.`),
        }));

  const problems = problemKeys(check, mode);
  const onlyPreviews = previewOnly(check);
  const jump = (key: string) => {
    setFilter("all");
    requestAnimationFrame(() => {
      const row = document.getElementById(`env-row-${card.id}-${key}`);
      row?.scrollIntoView({ block: "center" });
      row?.focus({ preventScroll: true });
    });
  };
  const chip = (key: KeyCheck["key"]) => {
    const entry = check.keys.find((each) => each.key === key);
    if (!entry) return null;
    const status = mode === "prod" && check.blocksDeploy.includes(key) ? entry.status : entry.previewStatus;
    return (
      <button key={key} type="button" className="env-jump mono" onClick={() => jump(key)}>
        {key} <Tag tone={STATUS[status].tone}>{STATUS[status].text}</Tag>
      </button>
    );
  };

  const shown = check.keys.filter((entry) => {
    if (filter === "secret" || filter === "value") return entry.kind === filter;
    if (filter === "attention")
      return mode === "prod"
        ? check.blocksDeploy.includes(entry.key) || check.breaksPreviews.includes(entry.key)
        : check.breaksPreviews.includes(entry.key);
    return true;
  });
  const count = (kind: "secret" | "value") => check.keys.filter((entry) => entry.kind === kind).length;
  const attention =
    mode === "prod"
      ? new Set([...check.blocksDeploy, ...check.breaksPreviews]).size
      : check.breaksPreviews.length;
  const previewHost = (() => {
    const app = ready.recipe.current.apps[ready.appKey];
    const previews =
      typeof app === "object" && app !== null ? (app as Record<string, unknown>).previews : null;
    const host =
      typeof previews === "object" && previews !== null
        ? (previews as Record<string, unknown>).hostname
        : null;
    return typeof host === "string" ? host : null;
  })();

  return (
    <div className="env" aria-label={`Env and stores of ${app}`}>
      {stored.state.status === "ready" && stored.state.data.locked !== null && (
        <Locked what="the keys of its stores" onUnlock={stored.unlock} why={stored.why} />
      )}
      {mode === "prod" ? (
        <div
          className={cx("env-sum", problems.length > 0 ? "bad" : onlyPreviews.length > 0 ? "warn" : "ok")}
          role="status"
        >
          <Icon name={problems.length > 0 ? "warn" : "check"} />
          <div className="env-sum-body">
            <span>
              <strong>
                {problems.length > 0
                  ? `Next deploy of ${app} fails: ${problems.length} ${problems.length === 1 ? "key needs" : "keys need"} you.`
                  : onlyPreviews.length > 0
                    ? "Prod is ready."
                    : "Ready: every required key resolves, in prod and in previews."}
              </strong>{" "}
              {onlyPreviews.length > 0 &&
                `${onlyPreviews.length} ${onlyPreviews.length === 1 ? "key breaks" : "keys break"} PR previews.`}
            </span>
            {(problems.length > 0 || onlyPreviews.length > 0) && (
              <span className="env-chips">
                {problems.length > 0 && <span className="label">Blocks next deploy</span>}
                {problems.map(chip)}
                {onlyPreviews.length > 0 && <span className="label">Breaks PR previews</span>}
                {onlyPreviews.map(chip)}
              </span>
            )}
          </div>
        </div>
      ) : (
        <div className={cx("env-sum", problems.length > 0 ? "bad" : "ok")} role="status">
          <Icon name={problems.length > 0 ? "warn" : "check"} />
          <div className="env-sum-body">
            <span>
              <strong>
                {problems.length > 0
                  ? `PR previews fail: ${problems.length} ${problems.length === 1 ? "key" : "keys"}.`
                  : "PR previews get every key they need."}
              </strong>{" "}
              {check.keys.filter((each) => each.previewStatus === "preview-off").length} kept out of previews.
            </span>
            {problems.length > 0 && <span className="env-chips">{problems.map(chip)}</span>}
          </div>
        </div>
      )}

      <div className="env-sec-head">
        <span className="label">Wired stores</span>
        <MenuButton label="Attach a store" items={attachItems} onOpen={loadAttachHints}>
          <Icon name="plus" />
          Attach store
        </MenuButton>
      </div>
      <div className="env-wired">
        {reaching.length === 0 && (
          <span className="muted">No store reaches {app}, so it takes only the keys of this card.</span>
        )}
        {reaching.map(({ id, byName }) => {
          const used = check.keys.filter((each) => each.source?.storeId === id).length;
          return (
            <span
              key={id}
              className={cx(
                "env-store",
                byName && "by-name",
                lists.get(id)?.kind === VALUE_STORE ? "value" : "secret",
              )}
              data-store={id}
            >
              <Icon name={storeIcon(lists.get(id)?.kind ?? SECRET_STORE)} />
              <button
                type="button"
                className="env-store-name"
                onClick={() => nav?.onOpenCard?.(id as CardId)}
              >
                {cardTitle(graph, id)}
              </button>
              <span className="muted mono">{used} used</span>
              {byName && <Tag tone="plain">by name</Tag>}
              {isPrivate(id) && <Tag tone="stone">Private</Tag>}
              <Button
                size="sm"
                icon
                aria-label={`Detach ${cardReference(graph, id)}`}
                onClick={() =>
                  void simulate(detach(bindings, id), { interactive: true }).then(
                    (impact) => setDetaching({ storeId: id, impact }),
                    (error: unknown) => setNotice(errorText(error)),
                  )
                }
              >
                <Icon name="x" />
              </Button>
            </span>
          );
        })}
      </div>

      <div className="env-toolbar">
        <Segmented
          label="Filter keys"
          value={filter}
          onChange={setFilter}
          options={[
            {
              value: "all",
              label: (
                <>
                  All <span className="count">{check.keys.length}</span>
                </>
              ),
            },
            {
              value: "attention",
              label: (
                <>
                  Needs you <span className="count">{attention}</span>
                </>
              ),
            },
            {
              value: "secret",
              label: (
                <>
                  Secrets <span className="count">{count("secret")}</span>
                </>
              ),
            },
            {
              value: "value",
              label: (
                <>
                  Values <span className="count">{count("value")}</span>
                </>
              ),
            },
          ]}
        />
        <Segmented
          label="Which deploy"
          value={mode}
          onChange={setMode}
          options={[
            { value: "prod", label: "Prod" },
            { value: "preview", label: "PR preview" },
          ]}
        />
      </div>
      {mode === "preview" && (
        <p className="env-note">
          <Icon name="eye" />
          <span>
            What {previewHost === null ? "a PR preview" : <code>{previewHost}</code>} gets: the recipe's
            preview values win, then store preview values, then prod values that the store lets through.
          </span>
        </p>
      )}

      {(["secret", "value", "literal"] as const).map((kind) => {
        const rows = shown.filter((entry) => entry.kind === kind);
        if (rows.length === 0) return null;
        const title = { secret: "Secrets", value: "Values", literal: "Constants" }[kind];
        const note = {
          secret: "from card secrets · checked on the Worker, never shown",
          value: "from card values · typed, with defaults",
          literal: "literal in kitshn.recipe.ts",
        }[kind];
        return (
          <section key={kind} aria-label={title}>
            <div className="env-group-head">
              <span className="label">{title}</span>
              <span className="muted">{note}</span>
            </div>
            <ul className="env-list">
              {rows.map((entry) => (
                <EnvRow
                  key={entry.key}
                  card={card}
                  graph={graph}
                  entry={entry}
                  spec={env[entry.key]!}
                  mode={mode}
                  blocks={check.blocksDeploy.includes(entry.key)}
                  breaksPreview={check.breaksPreviews.includes(entry.key)}
                  bindings={bindings}
                  reaching={reaching.map((each) => each.id)}
                  lists={lists}
                  stores={stores}
                  nav={nav}
                  editing={editing?.key === entry.key ? editing.tab : null}
                  onEdit={(tab) => setEditing(tab === null ? null : { key: entry.key, tab })}
                  onBindings={(next, text) => {
                    setEditing(null);
                    void setBindings(next, text);
                  }}
                  onChange={(action) => {
                    setEditing(null);
                    void change(action);
                  }}
                />
              ))}
            </ul>
          </section>
        );
      })}
      {shown.length === 0 && <p className="muted">Nothing needs you here.</p>}

      {notice !== null && (
        <p className="matrix-alert" role="alert">
          {notice}
        </p>
      )}

      <Dialog
        open={detaching !== null}
        onClose={() => setDetaching(null)}
        heading={`Detach ${detaching === null ? "" : cardReference(graph, detaching.storeId)}?`}
        footer={
          <>
            <Button onClick={() => setDetaching(null)}>Cancel</Button>
            <Button
              variant="danger"
              onClick={() => {
                if (detaching === null) return;
                setDetaching(null);
                void setBindings(
                  detach(bindings, detaching.storeId),
                  `Detached ${cardTitle(graph, detaching.storeId)}.`,
                );
              }}
            >
              Detach
            </Button>
          </>
        }
      >
        {detaching !== null && (
          <div className="env-detach">
            {!(bindings.stores ?? []).includes(detaching.storeId) && (
              <p>
                {cardTitle(graph, detaching.storeId)} reaches {app} by ID. Detaching turns the convention
                stores off for {app} (<code>noConvention</code>).
              </p>
            )}
            {impactWords(detaching.impact).length === 0 ? (
              <p>No key of {app} changes.</p>
            ) : (
              <>
                <p>These keys of {app} change:</p>
                <ul className="env-impact">
                  {detaching.impact.breaks.map((key) => (
                    <li key={key}>
                      <code>{key}</code> <Tag tone="coral">breaks</Tag>
                    </li>
                  ))}
                  {detaching.impact.fixes.map((key) => (
                    <li key={key}>
                      <code>{key}</code> <Tag tone="green">fixed</Tag>
                    </li>
                  ))}
                  {detaching.impact.ambiguous.map((key) => (
                    <li key={key}>
                      <code>{key}</code> <Tag tone="warning">ambiguous</Tag>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </div>
        )}
      </Dialog>

      {undo !== null && (
        <ToastRegion>
          <Toast
            action={{
              label: "Undo",
              onClick: () => {
                setUndo(null);
                void setBindings(undo.bindings, null, undo.after);
              },
            }}
            onDismiss={() => setUndo(null)}
          >
            {undo.text}
          </Toast>
        </ToastRegion>
      )}
    </div>
  );
}

interface EnvRowProps {
  readonly card: Card;
  readonly graph: Graph;
  readonly entry: KeyCheck;
  readonly spec: EnvSpec;
  readonly mode: EnvMode;
  /** The key stops the next production deploy (`blocksDeploy`). */
  readonly blocks: boolean;
  /** The key stops a pull request preview (`breaksPreviews`). */
  readonly breaksPreview: boolean;
  readonly bindings: EnvBindings;
  readonly reaching: readonly string[];
  readonly lists: ReadonlyMap<string, StoreList>;
  readonly stores: StoresSource;
  readonly nav?: EntityNav | undefined;
  readonly editing: "set" | "map" | null;
  readonly onEdit: (tab: "set" | "map" | null) => void;
  readonly onBindings: (next: EnvBindings, undoText: string | null) => void;
  readonly onChange: (action: () => Promise<void>) => void;
}

const VIA_TEXT = {
  from: "from recipe",
  alias: "alias",
  pin: "pinned",
  wired: "wired",
  convention: "by name",
  own: "on this card",
} as const;

/** The value of a plain key in the list of a card, for the row and the editor; null for a secret. */
const listValue = (list: StoreList | undefined, key: string, preview: boolean) =>
  list === undefined ? null : ((preview ? list.previewValues : list.values)[key] ?? null);

function EnvRow(props: EnvRowProps) {
  const { card, entry, spec, mode, bindings, lists, nav, editing, onEdit, onBindings } = props;
  const status = statusIn(entry, mode);
  const message = messageIn(entry, mode);
  // The Worker's lists decide what breaks which deploy; the row only paints them.
  const bad = mode === "prod" ? props.blocks : props.breaksPreview;
  const previewBreak = mode === "prod" && !props.blocks && props.breaksPreview;
  const source = entry.source;
  const shownValue = (() => {
    if (spec.kind === "literal") return spec.value;
    if (status === "optional" || status === "preview-off") return null;
    if (spec.kind === "secret") return status === "valid" ? MASK : null;
    if (mode === "preview" && typeof spec.preview === "object") return spec.preview.value;
    if (status === "default") return spec.default ?? null;
    if (source === null) return null;
    const list = lists.get(source.storeId);
    return (
      (mode === "preview" ? listValue(list, source.storeKey, true) : null) ??
      listValue(list, source.storeKey, false)
    );
  })();
  // The type is on the row already: the constraint text repeats it for a value with no other rule.
  const constraints = entry.constraint
    .split(", ")
    .filter(
      (part) => part !== entry.kind && part !== "constant" && (spec.kind !== "value" || part !== spec.type),
    );
  const similar =
    spec.kind !== "literal" &&
    status === "missing" &&
    mode === "prod" &&
    bindings.aliases?.[entry.key] === undefined
      ? props.reaching.flatMap((storeId) => {
          const list = lists.get(storeId);
          if (list === undefined || list.kind !== storeKindFor(spec.kind)) return [];
          return similarKeys(
            entry.key,
            list.keys.map((each) => each.key),
          ).map((key) => ({ storeId, key }));
        })
      : [];
  const menu: MenuItem[] = [
    ...(spec.kind === "literal"
      ? []
      : [{ id: "alias", label: "Use another key", onSelect: () => onEdit("map") }]),
    ...(bindings.aliases?.[entry.key] !== undefined
      ? [
          {
            id: "unalias",
            label: "Remove the mapping",
            onSelect: () => onBindings(unalias(bindings, entry.key), `Removed the mapping of ${entry.key}.`),
          },
        ]
      : []),
    ...(bindings.pins?.[entry.key] !== undefined
      ? [
          {
            id: "unpin",
            label: "Remove the pin",
            onSelect: () => {
              const { [entry.key]: _gone, ...pins } = bindings.pins ?? {};
              onBindings({ ...bindings, pins }, `Removed the pin of ${entry.key}.`);
            },
          },
        ]
      : []),
    ...(source !== null
      ? [
          {
            id: "open",
            label: `Open ${cardTitle(props.graph, source.storeId)}`,
            onSelect: () => nav?.onOpenCard?.(source.storeId as CardId),
          },
        ]
      : []),
  ];

  return (
    <li
      id={`env-row-${card.id}-${entry.key}`}
      tabIndex={-1}
      className={cx(
        "env-row",
        bad && (status === "ambiguous" ? "amb" : "problem"),
        previewBreak && "warn",
        editing !== null && "editing",
      )}
      aria-label={`${entry.key}: ${STATUS[status].text}`}
    >
      <span className="env-status">
        <Tag tone={STATUS[status].tone}>{STATUS[status].text}</Tag>
      </span>
      <span className="env-main">
        <span className="env-key mono">{entry.key}</span>
        <span className="env-type mono">{typeLabel(spec)}</span>
        {shownValue !== null && <span className="env-val mono clip">{shownValue}</span>}
        {mode === "preview" && spec.kind === "value" && typeof spec.preview === "object" && (
          <Tag tone="violet">from recipe</Tag>
        )}
      </span>
      <span className="env-actions">
        {spec.kind === "literal" ? (
          <span className="env-src none">
            <Icon name="lock" />
            recipe
          </span>
        ) : source !== null ? (
          <button
            type="button"
            className="env-src mono"
            onClick={() => nav?.onOpenCard?.(source.storeId as CardId)}
          >
            {source.storeKey !== entry.key && "← "}
            {cardTitle(props.graph, source.storeId)}
            {source.storeKey !== entry.key && `.${source.storeKey}`}
            <span className="env-via">{VIA_TEXT[source.via]}</span>
          </button>
        ) : (
          <span className="env-src none">
            {status === "default"
              ? "recipe default"
              : status === "given"
                ? `KITSHN_${entry.key}`
                : status === "ambiguous"
                  ? `${entry.candidates.length} stores`
                  : "no source"}
          </span>
        )}
        {spec.kind !== "literal" && status !== "ambiguous" && (
          <Button
            size="sm"
            variant={bad ? "primary" : "default"}
            pressed={editing === "set"}
            aria-expanded={editing !== null}
            onClick={() => onEdit(editing === null ? "set" : null)}
          >
            {bad || previewBreak
              ? "Fix"
              : spec.kind === "secret"
                ? source === null
                  ? "Set"
                  : "Replace"
                : "Edit"}
          </Button>
        )}
        {menu.length > 0 && <Menu label={`More for ${entry.key}`} items={menu} />}
      </span>
      <span className="env-meta">
        {constraints.map((part) => (
          <span key={part} className="tag hollow mono">
            {part}
          </span>
        ))}
        {previewRule(spec) !== null && (
          <Tag tone={spec.kind !== "literal" && spec.preview === "block" ? "stone" : "violet"}>
            {previewRule(spec)}
          </Tag>
        )}
        {spec.kind !== "literal" && spec.description !== undefined && (
          <span className="muted">{spec.description}</span>
        )}
      </span>
      {(message !== null || previewBreak || similar.length > 0) && (
        <span className="env-msg">
          {message !== null && <span className="env-why">{message}</span>}
          {previewBreak && (
            <>
              <Tag tone="warning">PR preview</Tag>
              <span className="env-why">{entry.previewMessage}</span>
            </>
          )}
          {spec.kind === "secret" && status === "invalid" && (
            <span className="muted">Checked on the Worker: only pass or fail comes back.</span>
          )}
          {similar.length > 0 && spec.kind !== "literal" && (
            <span className="env-suggest">
              Similar key:
              {similar.map(({ storeId, key }) => (
                <SimilarKey key={`${storeId}.${key}`} {...props} storeId={storeId} storeKey={key} />
              ))}
            </span>
          )}
        </span>
      )}
      {status === "ambiguous" && mode === "prod" && <AmbiguousPick {...props} />}
      {editing === "set" && spec.kind !== "literal" && <SetEditor {...props} spec={spec} />}
      {editing === "map" && spec.kind !== "literal" && <AliasPicker {...props} spec={spec} />}
    </li>
  );
}

/** The state of a key under other bindings, from `stores.check`; null while it loads. */
function useSimulated(props: EnvRowProps, next: EnvBindings | null) {
  const [status, setStatus] = useState<KeyCheck["status"] | null>(null);
  const text = next === null ? "" : JSON.stringify(next);
  useEffect(() => {
    if (next === null) return;
    let live = true;
    props.stores.check({ cardId: props.card.id, ...bindingsChange(props.bindings, next) }).then(
      (check) => {
        if (live) setStatus(check.keys.find((each) => each.key === props.entry.key)?.status ?? null);
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, [text]);
  return status;
}

function PassTag({ status }: { readonly status: KeyCheck["status"] | null }) {
  if (status === null) return <Tag tone="plain">checking</Tag>;
  if (status === "hidden") return <Tag tone="stone">not checked</Tag>;
  return status === "valid" ? (
    <Tag tone="green">passes</Tag>
  ) : (
    <Tag tone="coral">{status === "invalid" ? "fails" : STATUS[status].text.toLowerCase()}</Tag>
  );
}

function SimilarKey(props: EnvRowProps & { readonly storeId: string; readonly storeKey: string }) {
  const next = attach(alias(props.bindings, props.entry.key, props.storeId, props.storeKey), props.storeId);
  const status = useSimulated(props, next);
  return (
    <button
      type="button"
      className="env-jump mono"
      onClick={() =>
        props.onBindings(
          next,
          `${props.entry.key} now reads ${cardTitle(props.graph, props.storeId)}.${props.storeKey}.`,
        )
      }
    >
      Map ← {cardReference(props.graph, props.storeId)}.{props.storeKey} <PassTag status={status} />
    </button>
  );
}

function AmbiguousOption(props: EnvRowProps & { readonly storeId: string }) {
  const next = pin(props.bindings, props.entry.key, props.storeId);
  const status = useSimulated(props, next);
  return (
    <button
      type="button"
      className="env-opt"
      onClick={() =>
        props.onBindings(next, `${cardTitle(props.graph, props.storeId)} now wins ${props.entry.key}.`)
      }
    >
      <Icon name="key" />
      {cardReference(props.graph, props.storeId)} <PassTag status={status} />
    </button>
  );
}

function AmbiguousPick(props: EnvRowProps) {
  return (
    <div className="env-pick" role="group" aria-label={`Pick which store wins for ${props.entry.key}`}>
      <span className="env-pick-q">Which store wins?</span>
      {props.entry.candidates.map((storeId) => (
        <AmbiguousOption key={storeId} {...props} storeId={storeId} />
      ))}
    </div>
  );
}

/**
 * Where a new value goes: the source of the key, its alias store, its convention store, the card of the app, else the
 * first wired store, which other apps may read too. A key that the recipe, the map or the workflow gives a source, or
 * that has a default, never comes from the card of the app.
 */
function writeTargets(props: EnvRowProps, spec: SecretSpec | ValueSpec) {
  // Any card holds a key of either kind, so every reaching card fits.
  const fit = props.reaching.filter((id) => props.graph.cards.has(id as CardId));
  const aliased = props.bindings.aliases?.[props.entry.key];
  const elsewhere =
    props.entry.status === "given" ||
    spec.from !== undefined ||
    aliased !== undefined ||
    (spec.kind === "value" && spec.default !== undefined);
  if (!elsewhere && !fit.includes(props.card.id)) fit.unshift(props.card.id);
  const first =
    props.entry.source?.storeId ??
    aliased?.storeId ??
    fit.find((id) => id === conventionStore(props.card.id, spec.kind)) ??
    fit[0] ??
    null;
  return { first, fit: first === null || fit.includes(first) ? fit : [first, ...fit] };
}

function SetEditor(props: EnvRowProps & { readonly spec: SecretSpec | ValueSpec }) {
  const { entry, spec, stores, card, lists, onChange, onEdit } = props;
  const targets = writeTargets(props, spec);
  const [target, setTarget] = useState(targets.first);
  const storeKey =
    target === null
      ? entry.key
      : entry.source?.storeId === target
        ? entry.source.storeKey
        : props.bindings.aliases?.[entry.key]?.storeId === target
          ? props.bindings.aliases[entry.key]!.key
          : entry.key;
  const current = target === null ? null : listValue(lists.get(target), storeKey, false);
  const [value, setValue] = useState(spec.kind === "value" ? (current ?? spec.default ?? "") : "");
  const [previewValue, setPreviewValue] = useState("");
  useDraftHold([value, previewValue]);
  const [show, setShow] = useState(false);
  const [after, setAfter] = useState<KeyCheck | null>(null);
  const typed = value !== "" && !(spec.kind === "value" && value === current);
  const lines = checklist(spec, value);
  const valueOk = !typed || lines.every((line) => line.state !== "bad");
  const previewOk =
    previewValue === "" || checklist(spec, previewValue).every((line) => line.state !== "bad");

  // The Worker checks the unsaved value too, so a store rule or a pin that the panel does not see still shows.
  useEffect(() => {
    if (target === null || !typed) {
      setAfter(null);
      return;
    }
    let live = true;
    const timer = setTimeout(() => {
      stores.check({ cardId: card.id, candidate: { storeId: target, key: storeKey, value } }).then(
        (check) => {
          if (live) setAfter(check.keys.find((each) => each.key === entry.key) ?? null);
        },
        () => {},
      );
    }, CHECK_DEBOUNCE_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [target, storeKey, value]);

  if (target === null)
    return (
      <div className="env-edit">
        <p>
          <strong>No store reaches {cardFace(card).title}.</strong> Attach one above, or use another key.
        </p>
        <Button size="sm" onClick={() => onEdit("map")}>
          Use another key
        </Button>
      </div>
    );

  const destination = cardReference(props.graph, target);
  const generated = spec.kind === "secret" ? generateSecret(spec) : null;
  const save = () =>
    onChange(async () => {
      // The kind of the env key decides whether the value is sealed.
      const secret = spec.kind === "secret";
      if (typed) await stores.set(target as CardId, storeKey, value, false, secret);
      if (previewValue !== "") await stores.set(target as CardId, storeKey, previewValue, true, secret);
    });
  const control = (() => {
    if (spec.kind === "secret")
      return (
        <div className="env-edit-row">
          <Field
            label={`New value for ${entry.key}`}
            className="mono"
            type={show ? "text" : "password"}
            autoComplete="off"
            spellCheck={false}
            placeholder={entry.source === null ? "Type the secret" : "Type a new value to replace it"}
            value={value}
            error={valueOk ? null : (lines.find((line) => line.state === "bad")?.text ?? null)}
            onChange={(event) => setValue(event.target.value)}
          />
          <Button size="sm" pressed={show} onClick={() => setShow(!show)}>
            {show ? "Hide" : "Show"}
          </Button>
          {generated !== null && (
            <Button
              size="sm"
              onClick={() => setValue(generateSecret(spec)?.value ?? "")}
              aria-label={`Generate ${generated.shape}`}
            >
              Generate
            </Button>
          )}
        </div>
      );
    if (spec.type === "oneOf")
      return (
        <div className="env-edit-row">
          <MenuButton
            label={`Values of ${entry.key}`}
            aria-label={`${entry.key}: ${value || "pick a value"}`}
            items={(spec.values ?? []).map((option) => ({
              id: option,
              label: option,
              onSelect: () => setValue(option),
            }))}
          >
            <code>{value || "pick a value"}</code>
          </MenuButton>
          {value === spec.default && <Tag tone="info">default</Tag>}
        </div>
      );
    if (spec.type === "bool")
      return (
        <div className="env-edit-row">
          <Switch
            label={value === "true" ? "On" : "Off"}
            checked={value === "true"}
            onChange={(event) => setValue(String(event.target.checked))}
          />
        </div>
      );
    if (spec.type === "int") {
      const step = (delta: number) => {
        const next = (Number.parseInt(value, 10) || 0) + delta;
        setValue(String(Math.min(spec.max ?? next, Math.max(spec.min ?? next, next))));
      };
      return (
        <div className="env-edit-row env-stepper">
          <Button size="sm" aria-label="Decrease" onClick={() => step(-1)}>
            −
          </Button>
          <Field
            label={entry.key}
            className="mono"
            inputMode="numeric"
            value={value}
            error={valueOk ? null : (lines.find((line) => line.state === "bad")?.text ?? null)}
            onChange={(event) => setValue(event.target.value)}
          />
          <Button size="sm" aria-label="Increase" onClick={() => step(1)}>
            +
          </Button>
        </div>
      );
    }
    return (
      <div className="env-edit-row">
        <Field
          label={entry.key}
          className="mono"
          inputMode={spec.type === "url" ? "url" : "text"}
          spellCheck={false}
          placeholder={spec.type === "url" ? "https://…" : ""}
          value={value}
          error={valueOk ? null : (lines.find((line) => line.state === "bad")?.text ?? null)}
          onChange={(event) => setValue(event.target.value)}
        />
      </div>
    );
  })();

  const previewPart = (() => {
    if (spec.preview === "block")
      return <p className="muted">Never sent to previews (recipe: preview off).</p>;
    if (spec.kind === "value" && typeof spec.preview === "object")
      return (
        <p className="muted">
          Previews get <code>{spec.preview.value}</code> from the recipe.
        </p>
      );
    const ownKey = target === card.id && spec.from === undefined && !props.reaching.includes(card.id);
    if (ownKey && previewOf(card) === null)
      return (
        <p className="muted">
          Previews take no key from this card. To share it, add <code>from: "{card.id}"</code> in the recipe.
        </p>
      );
    return (
      <Field
        label={
          spec.preview === "override"
            ? "Preview value (required: previews get only this)"
            : "Preview value (empty: previews get the value)"
        }
        className="mono"
        type={spec.kind === "secret" && !show ? "password" : "text"}
        autoComplete="off"
        value={previewValue}
        error={previewOk ? null : "The preview value breaks the rules."}
        onChange={(event) => setPreviewValue(event.target.value)}
      />
    );
  })();

  return (
    <div className="env-edit" role="group" aria-label={`Set ${entry.key}`}>
      <div className="env-edit-grid">
        <span className="label">Write to</span>
        <div className="env-edit-row">
          <MenuButton
            label="Store to write to"
            aria-label={`Write to ${destination}${storeKey !== entry.key ? `.${storeKey}` : ""}`}
            items={targets.fit.map((id) => ({
              id,
              label: cardReference(props.graph, id),
              onSelect: () => setTarget(id),
            }))}
          >
            <Icon name={storeIcon(spec.kind === "secret" ? SECRET_STORE : VALUE_STORE)} />
            {destination}
            {storeKey !== entry.key && `.${storeKey}`}
          </MenuButton>
          <span className="muted">only {storeKindFor(spec.kind)}</span>
        </div>
        <span className="label">Value</span>
        <div className="env-edit-value">
          {control}
          {spec.kind === "secret" ||
          spec.type === "int" ||
          spec.type === "url" ||
          spec.minLength !== undefined ||
          spec.pattern !== undefined ? (
            <ul className="env-checks" aria-live="polite">
              {lines.map((line) => (
                <li key={line.text} className={line.state}>
                  {line.text}
                </li>
              ))}
            </ul>
          ) : null}
          {after !== null && (
            <span className="env-after">
              On save: <Tag tone={STATUS[after.status].tone}>{STATUS[after.status].text}</Tag>
              {after.message !== null && <span className="muted">{after.message}</span>}
            </span>
          )}
        </div>
        <span className="label">PR previews</span>
        <div>{previewPart}</div>
      </div>
      <div className="env-edit-foot">
        <Button
          size="sm"
          variant="primary"
          disabled={!(typed || previewValue !== "") || !valueOk || !previewOk}
          onClick={save}
        >
          Save to {destination}
        </Button>
        {spec.kind === "value" && spec.default !== undefined && current !== null && (
          <Button
            size="sm"
            onClick={() => onChange(() => stores.delete(target as CardId, storeKey, false, false))}
          >
            Use default ({spec.default})
          </Button>
        )}
        <Button size="sm" onClick={() => onEdit(null)}>
          Cancel
        </Button>
        <span className="muted env-edit-note">
          {spec.kind === "secret"
            ? "The value goes to the Worker, encrypted at rest. This page never shows it again."
            : "Values are not secret: anyone who can view the store sees them."}
        </span>
      </div>
    </div>
  );
}

function AliasKey(
  props: EnvRowProps & {
    readonly storeId: string;
    readonly storeKey: string;
    readonly picked: boolean;
    readonly onPick: () => void;
  },
) {
  const next = attach(alias(props.bindings, props.entry.key, props.storeId, props.storeKey), props.storeId);
  const status = useSimulated(props, next);
  return (
    <button
      type="button"
      role="radio"
      aria-checked={props.picked}
      className="env-alias-key mono"
      onClick={props.onPick}
    >
      {props.storeKey} <PassTag status={status} />
    </button>
  );
}

/** "Use another key": every store of the map, the ones of the other kind turned off with the reason. */
function AliasPicker(props: EnvRowProps & { readonly spec: SecretSpec | ValueSpec }) {
  const { entry, spec, graph, lists, bindings, onBindings, onEdit } = props;
  const current = bindings.aliases?.[entry.key];
  const [picked, setPicked] = useState<{ readonly storeId: string; readonly key: string } | null>(
    current === undefined ? null : { storeId: current.storeId, key: current.key },
  );
  useDraftHold(picked);
  const kind = storeKindFor(spec.kind);
  const fromCode = `${spec.kind === "secret" ? "secret.string" : `value.${spec.type}`}({ from: "${picked?.storeId ?? "<store>"}", key: "${picked?.key ?? "<KEY>"}" })`;
  return (
    <div className="env-edit" role="group" aria-label={`Use another key for ${entry.key}`}>
      <p className="env-edit-intro">
        Read <code>{entry.key}</code> from a key with another name. Pass and fail come from the Worker's check
        against <code>{entry.constraint}</code>.
      </p>
      <div className="env-alias-list">
        {storeCards(graph).map((store) => {
          const keys = lists.get(store.id)?.keys.map((each) => each.key) ?? [];
          return (
            <div key={store.id} className="env-alias-store">
              <div className="env-alias-head">
                <Icon name={storeIcon(lists.get(store.id)?.kind ?? kind)} />
                {cardReference(graph, store.id)}
                {props.reaching.includes(store.id) ? (
                  <Tag tone="green">wired</Tag>
                ) : (
                  <Tag tone="warning">not wired: attaches</Tag>
                )}
              </div>
              <div
                className="env-alias-keys"
                role="radiogroup"
                aria-label={`Keys of ${cardReference(graph, store.id)}`}
              >
                {keys.length === 0 && <span className="muted">No keys.</span>}
                {keys.map((key) => (
                  <AliasKey
                    key={key}
                    {...props}
                    storeId={store.id}
                    storeKey={key}
                    picked={picked?.storeId === store.id && picked.key === key}
                    onPick={() => setPicked({ storeId: store.id, key })}
                  />
                ))}
              </div>
            </div>
          );
        })}
      </div>
      <p className="env-arrow mono" aria-live="polite">
        {picked === null ? (
          <span className="muted">Pick a key above.</span>
        ) : (
          <>
            {entry.key} ← {cardReference(graph, picked.storeId)}.{picked.key}
            {!props.reaching.includes(picked.storeId) && (
              <Tag tone="warning">also attaches {cardTitle(graph, picked.storeId)}</Tag>
            )}
          </>
        )}
      </p>
      <div className="env-edit-foot">
        <Button
          size="sm"
          variant="primary"
          disabled={picked === null}
          onClick={() =>
            picked !== null &&
            onBindings(
              attach(alias(bindings, entry.key, picked.storeId, picked.key), picked.storeId),
              `${entry.key} now reads ${cardTitle(graph, picked.storeId)}.${picked.key}.`,
            )
          }
        >
          Map key
        </Button>
        {current !== undefined && (
          <Button
            size="sm"
            onClick={() => onBindings(unalias(bindings, entry.key), `Removed the mapping of ${entry.key}.`)}
          >
            Remove mapping
          </Button>
        )}
        <Button size="sm" onClick={() => onEdit(null)}>
          Cancel
        </Button>
        <span className="muted env-edit-note">
          This mapping lives on the map. To fix it in <code>kitshn.recipe.ts</code> instead:{" "}
          <code>{fromCode}</code>.
        </span>
      </div>
    </div>
  );
}
