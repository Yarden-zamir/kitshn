// The env of each app that kitshn may check with no Ask or passkey (`stores.check`): the Map tags an app whose next
// deploy it stops, and the List says so in the line of the card.
import type { AppEnvCheck } from "@kitshn/edge/store-env";
import type { CardId, Graph, MemberId } from "@kitshn/core/client";
import { useEffect, useMemo, useRef, useState } from "react";
import { bindingsOf, canCheckEnv, type StoresSource } from "../viewers/stores.ts";
import { appKindOf } from "./app-ops.ts";
import type { RoomsSnapshot } from "./source.ts";

export type EnvChecks = ReadonlyMap<CardId, AppEnvCheck>;
const NO_CHECKS: EnvChecks = new Map();

/** The last answers. Two hooks, because the Map only knows from its lens, which draws them, whether to ask. */
export function useEnvAnswers(graph: Graph, snapshot: RoomsSnapshot, now: number) {
  const checkable = useMemo(() => {
    const recipes = snapshot.recipeCards && new Set(snapshot.recipeCards);
    return [...graph.cards.values()]
      .filter(
        (card) =>
          (!recipes || recipes.has(card.id)) &&
          appKindOf(card) !== null &&
          canCheckEnv(graph, snapshot.viewer, card.id, now),
      )
      .map((card) => card.id)
      .sort()
      .join("\0");
  }, [graph, snapshot.viewer, now, snapshot.recipeCards]);
  const checkKey = useMemo(
    () =>
      JSON.stringify([
        snapshot.viewer,
        snapshot.storesRevision,
        checkable,
        checkable ? checkable.split("\0").map((id) => bindingsOf(graph.cards.get(id as CardId)!)) : [],
      ]),
    [snapshot.viewer, snapshot.storesRevision, checkable, graph],
  );
  const [result, setResult] = useState<{ viewer: MemberId; answers: readonly AppEnvCheck[] } | null>(null);
  // Keep the last badges during refresh, but never across viewers or for a card that lost access.
  const checks = useMemo(() => {
    if (!result || result.viewer !== snapshot.viewer || !checkable) return NO_CHECKS;
    const allowed = new Set(checkable.split("\0"));
    return new Map(
      result.answers
        .filter((answer) => allowed.has(answer.cardId))
        .map((answer) => [answer.cardId as CardId, answer]),
    );
  }, [result, snapshot.viewer, checkable]);
  return { checks, checkable, checkKey, setResult };
}

/** Reads the env of the apps while `wanted`, once for each change of its inputs. */
export function useEnvRound(
  { checkable, checkKey, setResult }: ReturnType<typeof useEnvAnswers>,
  viewer: MemberId,
  checkMany: StoresSource["checkMany"] | undefined,
  wanted: boolean,
) {
  // An ended hover can still populate this round. Retire it only when its inputs change or the view closes.
  const round = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      round.current?.abort();
      round.current = null;
    },
    [checkKey, checkMany],
  );
  useEffect(() => {
    if (!wanted || !checkMany || !checkable || round.current) return;
    const start = () => {
      if (document.visibilityState === "hidden") {
        document.addEventListener("visibilitychange", start, { once: true });
        return;
      }
      const controller = new AbortController();
      round.current = controller;
      void checkMany(checkable.split("\0") as CardId[], controller.signal).then(
        (answers) => {
          if (!controller.signal.aborted) setResult({ viewer: viewer, answers });
        },
        () => {
          if (!controller.signal.aborted) {
            round.current = null;
            setResult(null);
          }
        },
      );
    };
    const timer = setTimeout(start, 100);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", start);
    };
  }, [checkKey, checkMany, checkable, wanted, viewer]);
}
