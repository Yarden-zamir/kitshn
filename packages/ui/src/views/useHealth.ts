// The one Health list of a tab: the count on the Health tab and the view read the same issues, so they always agree.
// While the view is closed, the owner reads run once and then every hour. The open view follows the live events.
import type { Graph } from "@kitshn/core/client";
import { useState } from "react";
import { useLoad, type Load } from "../panels/load.tsx";
import type { PanelsSource } from "../panels/source.ts";
import type { RoomsSnapshot } from "../rooms/source.ts";
import { activeRules, healthIssues, issueMutesFor, splitIssues, type MuteUntil } from "./health.ts";

const HOUR = 60 * 60_000;

export interface HealthReadProps {
  readonly panels: PanelsSource;
  /** null until the map loads. */
  readonly graph: Graph | null;
  readonly snapshot: RoomsSnapshot | null;
  readonly now: number;
  readonly open: boolean;
  readonly liveTick: number;
  readonly systemTick: number;
}

const dataOf = <T>(load: Load<T>): T | null => (load.status === "ready" ? load.data : null);

export function useHealth(props: HealthReadProps) {
  const { panels, graph, snapshot, now, open, liveTick, systemTick } = props;
  const admin = snapshot?.admin === true;
  const [start] = useState(now);
  // Opening reads once more. Closing reads nothing: the count and the events stay where they were.
  const [seen, setSeen] = useState({ open, opened: 0, tick: systemTick });
  if (seen.open !== open || (open && seen.tick !== systemTick))
    setSeen({
      open,
      opened: seen.opened + (open && !seen.open ? 1 : 0),
      tick: open ? systemTick : seen.tick,
    });
  const mutesSource = issueMutesFor(panels);
  /** A read that runs only while `on`: null stands for "not read". */
  const when =
    <T>(on: boolean, read: () => Promise<T>) =>
    async () =>
      on ? await read() : null;
  const key = `${admin} ${snapshot !== null} ${seen.opened} ${Math.floor((now - start) / HOUR)}`;
  const { tick } = seen;
  const diagnostics = useLoad(when(admin, panels.diagnostics), key, tick);
  const usage = useLoad(when(admin, panels.usage), key, tick);
  const mutes = useLoad(when(snapshot !== null, mutesSource.read), key, tick);
  // These never need somebody now, so only the view reads them.
  const shown = open && snapshot !== null;
  const failures = useLoad(
    when(shown, async () => (await panels.history({ status: "failed", limit: 50, counts: false })).items),
    `${admin} ${shown}`,
    open ? liveTick : 0,
  );
  const runs = useLoad(when(shown, panels.waitingRuns), `${admin} ${shown}`, tick);
  const [allowed, setAllowed] = useState<ReadonlySet<string>>(new Set());

  const checks = [
    ["Machines and Cloudflare", diagnostics],
    ["Free plan", usage],
    ["Failed jobs", failures],
    ["Waiting runs", runs],
    ["Ignored issues", mutes],
  ] as const;
  const viewerMutes = dataOf(mutes.state) ?? {};
  const all =
    graph === null || snapshot === null
      ? []
      : healthIssues({
          ...snapshot,
          graph,
          now,
          diagnostics: admin ? dataOf(diagnostics.state) : null,
          usage: admin ? dataOf(usage.state) : null,
          failures: dataOf(failures.state) ?? [],
          waitingRuns: (dataOf(runs.state) ?? []).filter((run) => !allowed.has(run.runId)),
        });
  // A failed read of the mutes hides nothing: every issue shows, and the gap says why.
  const { visible, ignored } = splitIssues(all, viewerMutes, now);
  return {
    now: visible.filter((issue) => issue.when === "now"),
    later: visible.filter((issue) => issue.when === "later"),
    ignored,
    mutes: viewerMutes,
    rules: activeRules(viewerMutes, now),
    usage: admin ? dataOf(usage.state) : null,
    loading: checks.some(([, { state }]) => state.status === "loading"),
    /** The reads that failed: the list may miss issues, and the view says which. */
    gaps: checks.flatMap(([name, { state }]) =>
      state.status === "failed" ? [`${name}: ${state.message}`] : [],
    ),
    retry: () => {
      for (const [, check] of checks) if (check.state.status === "failed") check.reload();
    },
    /** Hides an issue kind for the viewer, on one card or everywhere. null shows it again. */
    mute: async (kind: string, cardId: string | null, until: MuteUntil | null) => {
      await mutesSource.mute(kind, cardId, until);
      mutes.reload();
    },
    /** GitHub lists an allowed run until it starts again. */
    ranAgain: (runId: string) => setAllowed((before) => new Set(before).add(runId)),
  };
}
export type Health = ReturnType<typeof useHealth>;
