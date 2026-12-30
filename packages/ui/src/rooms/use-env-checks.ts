// The env of each app that kitshn may check with no Ask or passkey (`stores.check`), once for the whole page: Health says
// whose next deploy it stops, and the Map draws it at the links between the apps and their stores.
import type { AppEnvCheck } from "@kitshn/edge/store-env";
import type { CardId, Graph, MemberId } from "@kitshn/core/client";
import { useEffect, useMemo, useRef, useState } from "react";
import type { StoresSource } from "../viewers/stores.ts";
import { envInputs, fullBudget, takeRead, type ReadBudget } from "./env-inputs.ts";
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
  const storesRevision = snapshot?.storesRevision;
  // Strings, so a reload of the map that changes neither starts no read.
  const { checkable, checkKey } = useMemo(() => {
    if (graph === null || viewer === null) return { checkable: "", checkKey: "" };
    const { cardIds, key } = envInputs(graph, { viewer, recipeCards, storesRevision }, now);
    return { checkable: cardIds.join("\0"), checkKey: key };
  }, [graph, viewer, now, recipeCards, storesRevision]);
  const [result, setResult] = useState<{
    readonly viewer: MemberId;
    /** null: the read failed. */
    readonly answers: readonly AppEnvCheck[] | null;
  } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const budget = useRef<ReadBudget | null>(null);
  /** The last try that a person asked for: it takes no place in the budget. */
  const asked = useRef(0);
  useEffect(() => {
    if (viewer === null || !checkable) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const start = () => {
      if (document.visibilityState === "hidden") {
        document.addEventListener("visibilitychange", start, { once: true });
        return;
      }
      if (asked.current === attempt) {
        const now = Date.now();
        const { budget: left, wait } = takeRead(budget.current ?? fullBudget(now), now);
        budget.current = left;
        if (wait > 0) {
          timer = setTimeout(start, wait);
          return;
        }
      }
      asked.current = attempt;
      void checkMany(checkable.split("\0") as CardId[], controller.signal).then(
        (answers) => {
          if (!controller.signal.aborted) setResult({ viewer, answers });
        },
        () => {
          if (!controller.signal.aborted) setResult({ viewer, answers: null });
        },
      );
    };
    timer = setTimeout(start, 100);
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
