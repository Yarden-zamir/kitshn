// The tabs of an app card panel: Overview (the panel as it always was: address, access, display, ops, logs), Env &
// Stores and Recipe. The card panel keeps its own content and hides it when another tab shows.
import type { Card, CardId, Graph, MemberId } from "@kitshn/core/client";
import { useEffect, useId, useState, type KeyboardEvent, type ReactNode } from "react";
import { Button } from "../primitives/Button.tsx";
import { Tag } from "../primitives/Tag.tsx";
import type { AppOpsSource } from "../rooms/app-ops.ts";
import { DriftBanner } from "../rooms/CardDeployments.tsx";
import type { EntityNav } from "../rooms/EntityText.tsx";
import type { GateOptions } from "../rooms/impact.ts";
import { EnvPanel } from "./EnvPanel.tsx";
import { previewOnly } from "./env-model.ts";
import { RecipePanel } from "./RecipePanel.tsx";
import type { RecipesSource } from "./recipes.ts";
import { canCheckEnv, type StoresSource } from "./stores.ts";
import "./env.css";

export type AppTab = "overview" | "env" | "recipe";
const TABS: readonly { readonly id: AppTab; readonly label: string }[] = [
  { id: "overview", label: "Overview" },
  { id: "env", label: "Env & Stores" },
  { id: "recipe", label: "Recipe" },
];

export interface AppTabsProps {
  readonly card: Card;
  readonly graph: Graph;
  readonly viewer: MemberId;
  readonly now: number;
  readonly stores: StoresSource;
  readonly recipes: RecipesSource;
  readonly nav?: EntityNav | undefined;
  readonly tab: AppTab;
  readonly onTab: (tab: AppTab) => void;
  /** The app ops, for Redeploy on an app whose store values changed after its deploy. */
  readonly apps: AppOpsSource;
  readonly gateOptions: GateOptions;
}

type Summary = { readonly blocks: number; readonly previews: number } | null;

/** A key that the next app panel opens on (a store panel links to the Env row of an app that reads it). */
let pendingFocus: { readonly cardId: CardId; readonly key: string } | null = null;
export function requestEnvFocus(cardId: CardId, key: string) {
  pendingFocus = { cardId, key };
}

export function AppTabs(props: AppTabsProps) {
  const { card, graph, viewer, now, stores, recipes, nav, tab, onTab } = props;
  const id = useId();
  const [summary, setSummary] = useState<Summary>(null);
  const [focusKey] = useState(() => {
    const wanted = pendingFocus?.cardId === card.id ? pendingFocus.key : null;
    pendingFocus = null;
    return wanted;
  });
  useEffect(() => {
    if (focusKey !== null) onTab("env");
  }, []);
  useEffect(() => {
    // Do not fire a passive `stores.check` when the viewer's rule requires an Ask or a passkey.
    if (!canCheckEnv(graph, viewer, card.id, now)) return;
    let live = true;
    // A card with no stored recipe has no env yet: no badge, and the Env tab says why.
    stores.check({ cardId: card.id }).then(
      (check) => {
        if (live) setSummary({ blocks: check.blocksDeploy.length, previews: previewOnly(check).length });
      },
      () => {},
    );
    return () => {
      live = false;
    };
    // Once per card; the Env tab reports every later change through `onSummary`.
  }, []);

  return (
    <>
      <CardTabBar
        id={id}
        tabs={TABS.map((each) => ({
          id: each.id,
          label: (
            <>
              {each.label}
              {each.id === "env" && summary !== null && summary.blocks > 0 && (
                <Tag tone="coral">{summary.blocks}</Tag>
              )}
              {each.id === "env" && summary !== null && summary.blocks === 0 && summary.previews > 0 && (
                <Tag tone="warning">{summary.previews}</Tag>
              )}
            </>
          ),
        }))}
        tab={tab}
        onTab={onTab}
      />
      {tab === "overview" && (
        <DriftBanner
          card={card}
          graph={graph}
          viewer={viewer}
          now={now}
          gateOptions={props.gateOptions}
          source={props.apps}
        />
      )}
      {tab === "overview" && summary !== null && summary.blocks + summary.previews > 0 && (
        <p className="app-overview-env" role="status">
          <Tag tone={summary.blocks > 0 ? "coral" : "warning"}>env</Tag>
          <span>
            {summary.blocks > 0 &&
              `${summary.blocks} env ${summary.blocks === 1 ? "key blocks" : "keys block"} the next deploy. `}
            {summary.previews > 0 &&
              `${summary.previews} ${summary.previews === 1 ? "key breaks" : "keys break"} PR previews.`}
          </span>
          <Button size="sm" variant="primary" onClick={() => onTab("env")}>
            Open Env & Stores
          </Button>
        </p>
      )}
      {tab !== "overview" && (
        <div id={`${id}-panel`} role="tabpanel" aria-labelledby={`${id}-${tab}`}>
          {tab === "env" ? (
            <EnvPanel
              card={card}
              graph={graph}
              stores={stores}
              recipes={recipes}
              nav={nav}
              focusKey={focusKey}
              onSummary={setSummary}
            />
          ) : (
            <RecipePanel cardId={card.id} recipes={recipes} nav={nav} graph={graph} />
          )}
        </div>
      )}
    </>
  );
}

export interface CardTabBarProps<T extends string> {
  /** The prefix of the tab ids; the panel of a tab other than `overview` has the id `<id>-panel`. */
  readonly id: string;
  readonly tabs: readonly { readonly id: T; readonly label: ReactNode }[];
  readonly tab: T;
  readonly onTab: (tab: T) => void;
}

/** The tab bar of a card panel. Arrow keys move the tab; the Overview tab keeps the panel content as it always was. */
export function CardTabBar<T extends string>({ id, tabs, tab, onTab }: CardTabBarProps<T>) {
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
    if (step === undefined) return;
    event.preventDefault();
    const at = tabs.findIndex((each) => each.id === tab);
    const next = tabs[(at + step + tabs.length) % tabs.length]!;
    onTab(next.id);
    document.getElementById(`${id}-${next.id}`)?.focus();
  };
  return (
    <div className="app-tabs" role="tablist" aria-label="Card sections" onKeyDown={onKeyDown}>
      {tabs.map((each) => (
        <button
          key={each.id}
          id={`${id}-${each.id}`}
          type="button"
          role="tab"
          aria-selected={tab === each.id}
          aria-controls={tab === each.id && tab !== "overview" ? `${id}-panel` : undefined}
          tabIndex={tab === each.id ? 0 : -1}
          onClick={() => onTab(each.id)}
        >
          {each.label}
        </button>
      ))}
    </div>
  );
}
