// The store → app connectors of the map (K-808): each store that reaches an app card, drawn while the pointer is on
// one of them or one of them is selected. Solid: wired on the map. Dashed: the convention store found by name. Coral:
// a key of the store fails the app's rules. Amber: the store and another wired store give the same key. Each line
// carries the count of keys that the app takes from the store. An app card with keys that stop its next deploy gets an
// `env` tag, and a Private store that an app reads blooms like a card that gained a Wire.
import {
  cardTarget,
  targetKey,
  type Card,
  type CardId,
  type Graph,
  type MemberId,
} from "@kitshn/core/client";
import { conventionStore, type AppEnvCheck } from "@kitshn/edge/store-env";
import { useEffect, useMemo, useState } from "react";
import { cx } from "../primitives/cx.ts";
import { bindingsOf, canCheckEnv, isStoreCard, type StoresSource } from "../viewers/stores.ts";
import { appKindOf } from "./app-ops.ts";
import { PRIVATE_ROOM_ID, type RoomBox } from "./model.ts";
import { connectorPath, itemBox } from "./PendingMoves.tsx";
import type { Box } from "./grid.ts";
import "./store-connectors.css";

export interface StoreLink {
  readonly storeId: CardId;
  readonly appId: CardId;
  /** Found by name (`<cardId>-secrets`, `<cardId>-values`), not wired on the map. */
  readonly byName: boolean;
}

/** Every store that reaches an app card, from the bindings on the map. Needs no call. */
export function storeLinks(graph: Graph): StoreLink[] {
  const links: StoreLink[] = [];
  for (const app of graph.cards.values()) {
    if (appKindOf(app.kind) === null) continue;
    const bindings = bindingsOf(app);
    const isStore = (id: string) => {
      const found = graph.cards.get(id as CardId);
      return found !== undefined && isStoreCard(found);
    };
    for (const storeId of bindings.stores ?? [])
      if (isStore(storeId)) links.push({ storeId: storeId as CardId, appId: app.id, byName: false });
    if (bindings.noConvention === true) continue;
    for (const kind of ["secret", "value"] as const) {
      const storeId = conventionStore(app.id, kind);
      if (isStore(storeId) && !(bindings.stores ?? []).includes(storeId))
        links.push({ storeId: storeId as CardId, appId: app.id, byName: true });
    }
  }
  return links;
}

/** What a check says of one link: the keys that the app takes from the store, and whether one fails or clashes. */
export function linkState(check: AppEnvCheck | undefined, storeId: string) {
  if (check === undefined) return { keys: null, bad: false, amb: false };
  const mine = check.keys.filter((key) => key.source?.storeId === storeId);
  return {
    keys: mine.length,
    bad: mine.some((key) => key.status === "invalid"),
    amb: check.keys.some((key) => key.status === "ambiguous" && key.candidates.includes(storeId)),
  };
}

const boxOfCard = (boxes: readonly RoomBox[], card: Card): Box | null => {
  const key = targetKey(cardTarget(card.id));
  for (const box of boxes) {
    const item = box.items.find((each) => each.rect.id === key);
    if (item) return itemBox(box, item.rect);
  }
  return null;
};

export interface StoreConnectorsProps {
  readonly graph: Graph;
  readonly viewer: MemberId;
  readonly now: number;
  readonly boxes: readonly RoomBox[];
  /** The selected cards: one selected card shows its connectors as hover does. */
  readonly selection: ReadonlySet<CardId>;
  readonly check?: StoresSource["check"] | undefined;
}

export function StoreConnectors({ graph, viewer, now, boxes, selection, check }: StoreConnectorsProps) {
  const links = useMemo(() => storeLinks(graph), [graph]);
  const [hover, setHover] = useState<CardId | null>(null);
  const [checks, setChecks] = useState<ReadonlyMap<CardId, AppEnvCheck>>(new Map());

  // One `stores.check` per app card that the viewer may check with no Ask or passkey, after each map change. Known
  // limit: N calls for N apps; revisit with a batch read if maps grow past a few dozen apps. A card with no stored
  // recipe answers not-found and draws no tag.
  const apps = useMemo(
    () => [...graph.cards.values()].filter((card) => appKindOf(card.kind) !== null).map((card) => card.id),
    [graph],
  );
  // Keyed by the checkable app ids so clock ticks (`now`) and layout changes do not re-fire `stores.check`.
  const checkableKey = apps.filter((cardId) => canCheckEnv(graph, viewer, cardId, now)).join("\0");
  useEffect(() => {
    if (check === undefined) return;
    if (checkableKey === "") {
      setChecks(new Map());
      return;
    }
    const checkable = checkableKey.split("\0") as CardId[];
    let live = true;
    void Promise.all(
      checkable.map((cardId) =>
        check({ cardId }).then(
          (answer) => [cardId, answer] as const,
          () => null,
        ),
      ),
    ).then((answers) => {
      if (live) setChecks(new Map(answers.filter((answer) => answer !== null)));
    });
    return () => {
      live = false;
    };
  }, [graph, check, checkableKey]);

  // The pointer on a store or an app tile shows its connectors; this layer never takes pointer events itself.
  useEffect(() => {
    const onOver = (event: PointerEvent) => {
      const tile = (event.target as Element | null)?.closest?.("[data-card]");
      const id = (tile?.getAttribute("data-card") ?? null) as CardId | null;
      setHover(id !== null && links.some((link) => link.storeId === id || link.appId === id) ? id : null);
    };
    document.addEventListener("pointerover", onOver);
    return () => document.removeEventListener("pointerover", onOver);
  }, [links]);

  const focus = hover ?? (selection.size === 1 ? [...selection][0]! : null);
  const shown = focus === null ? [] : links.filter((link) => link.storeId === focus || link.appId === focus);
  const drawn = shown.flatMap((link) => {
    const store = graph.cards.get(link.storeId);
    const app = graph.cards.get(link.appId);
    const from = store && boxOfCard(boxes, store);
    const to = app && boxOfCard(boxes, app);
    if (!from || !to) return [];
    return [
      {
        link,
        path: connectorPath(from, to),
        mid: {
          x: (from.x + from.width / 2 + to.x + to.width / 2) / 2,
          y: (from.y + from.height / 2 + to.y + to.height / 2) / 2,
        },
        state: linkState(checks.get(link.appId), link.storeId),
      },
    ];
  });
  const tags = apps.flatMap((appId) => {
    const answer = checks.get(appId);
    const app = graph.cards.get(appId);
    const box = app && boxOfCard(boxes, app);
    if (!answer || !box || answer.blocksDeploy.length === 0) return [];
    return [{ appId, box, count: answer.blocksDeploy.length }];
  });
  const bloomed = [...new Set(links.map((link) => link.storeId))].filter(
    (storeId) => graph.cards.get(storeId)?.roomId === PRIVATE_ROOM_ID,
  );

  return (
    <>
      {bloomed.length > 0 && (
        <style>
          {bloomed
            .map(
              (id) =>
                `.tile[data-card="${CSS.escape(id)}"].muted :is(.tile-icon, .tile-art) { filter: none; }`,
            )
            .join("\n")}
        </style>
      )}
      {drawn.length > 0 && (
        <svg className="store-links" aria-hidden="true">
          {drawn.map(({ link, path, state }) => (
            <g
              key={`${link.storeId}>${link.appId}`}
              className={cx("store-link", link.byName && "by-name", state.bad ? "bad" : state.amb && "amb")}
            >
              <path d={path} className="store-link-case" />
              <path d={path} className="store-link-line" />
            </g>
          ))}
        </svg>
      )}
      {drawn.map(({ link, mid, state }) =>
        state.keys === null ? null : (
          <span
            key={`label ${link.storeId}>${link.appId}`}
            className={cx("store-link-label", state.bad ? "bad" : state.amb && "amb")}
            style={{ left: mid.x, top: mid.y }}
            aria-hidden="true"
          >
            {state.keys} {state.keys === 1 ? "key" : "keys"}
          </span>
        ),
      )}
      {tags.map(({ appId, box, count }) => (
        <span
          key={`env ${appId}`}
          className="store-env-tag tag coral"
          style={{ left: box.x + box.width - 8, top: box.y - 8 }}
          role="note"
          aria-label={`${appId}: ${count} env ${count === 1 ? "key blocks" : "keys block"} the next deploy`}
        >
          ⚠ {count} env
        </span>
      ))}
    </>
  );
}
