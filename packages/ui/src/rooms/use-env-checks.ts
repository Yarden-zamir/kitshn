// The env of each app that kitshn may check with no Ask or passkey (`stores.check`), once for the whole page: Health says
// whose next deploy it stops, and the Map draws it at the links between the apps and their stores.
import type { AppEnvCheck } from "@kitshn/edge/store-env";
import type { CardId, Graph, MemberId } from "@kitshn/core/client";
import { useEffect, useMemo, useState } from "react";
import { bindingsOf, canCheckEnv, type StoresSource } from "../viewers/stores.ts";
import { appKindOf } from "./app-ops.ts";
import type { RoomsSnapshot } from "./source.ts";

export type EnvChecks = ReadonlyMap<CardId, AppEnvCheck>;
const NO_CHECKS: EnvChecks = new Map();

export interface EnvRound {
  readonly checks: EnvChecks;
  /** The last read failed, so an app with a problem may be missing. */
  readonly failed: boolean;
  readonly retry: () => void;
}

/** Reads the env of the apps once for each change of its inputs. graph and snapshot are null until the map loads. */
export function useEnvChecks(
  graph: Graph | null,
  snapshot: RoomsSnapshot | null,
  now: number,
  checkMany: StoresSource["checkMany"],
): EnvRound {
  const viewer = snapshot?.viewer ?? null;
  const recipeCards = snapshot?.recipeCards;
  // The server revision covers stored recipes, value edits and the viewer's grants on the sources.
  // Partial snapshots and the demo can also change the app set or bindings locally.
  const revision = snapshot?.storesRevision;
  const checkable = useMemo(() => {
    if (graph === null || viewer === null) return "";
    const recipes = recipeCards && new Set(recipeCards);
    return [...graph.cards.values()]
      .filter(
        (card) =>
          (!recipes || recipes.has(card.id)) &&
          appKindOf(card) !== null &&
          canCheckEnv(graph, viewer, card.id, now),
      )
      .map((card) => card.id)
      .sort()
      .join("\0");
  }, [graph, viewer, now, recipeCards]);
  const checkKey = useMemo(
    () =>
      JSON.stringify([
        viewer,
        revision,
        checkable,
        graph !== null && checkable
          ? checkable.split("\0").map((id) => bindingsOf(graph.cards.get(id as CardId)!))
          : [],
      ]),
    [viewer, revision, checkable, graph],
  );
  const [result, setResult] = useState<{
    readonly viewer: MemberId;
    /** null: the read failed. */
    readonly answers: readonly AppEnvCheck[] | null;
  } | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (viewer === null || !checkable) return;
    const controller = new AbortController();
    const start = () => {
      if (document.visibilityState === "hidden") {
        document.addEventListener("visibilitychange", start, { once: true });
        return;
      }
      void checkMany(checkable.split("\0") as CardId[], controller.signal).then(
        (answers) => {
          if (!controller.signal.aborted) setResult({ viewer, answers });
        },
        () => {
          if (!controller.signal.aborted) setResult({ viewer, answers: null });
        },
      );
    };
    const timer = setTimeout(start, 100);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", start);
      controller.abort();
    };
  }, [checkKey, checkMany, checkable, viewer, attempt]);
  // Keep the last answers during a refresh, but never across viewers or for a card that lost access.
  const mine = result !== null && result.viewer === viewer && checkable !== "" ? result : null;
  const answers = mine?.answers;
  const checks = useMemo(() => {
    if (!answers) return NO_CHECKS;
    const allowed = new Set(checkable.split("\0"));
    return new Map(
      answers
        .filter((answer) => allowed.has(answer.cardId))
        .map((answer) => [answer.cardId as CardId, answer]),
    );
  }, [answers, checkable]);
  return { checks, failed: mine !== null && mine.answers === null, retry: () => setAttempt((n) => n + 1) };
}
