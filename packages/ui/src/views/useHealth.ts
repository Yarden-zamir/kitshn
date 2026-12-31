// The one Health list of a tab: the count on the Health tab and the view read the same issues, so they always agree.
// While the view is closed, the owner reads run once and then every hour. The open view follows the live events.
import type { Graph, MemberId } from "@kitshn/core/client";
import { useState } from "react";
import { ownsKitshn } from "../panels/copies.ts";
import { useLoad, type Load } from "../panels/load.tsx";
import type { PanelsSource } from "../panels/source.ts";
import type { RoomsSnapshot } from "../rooms/source.ts";
import type { EnvRound } from "../rooms/use-env-checks.ts";
import { activeRules, healthIssues, issueMutesFor, splitIssues, type MuteUntil } from "./health.ts";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

export interface HealthReadProps {
  readonly panels: PanelsSource;
  /** null until the map loads. */
  readonly graph: Graph | null;
  readonly snapshot: RoomsSnapshot | null;
  readonly now: number;
  readonly open: boolean;
  readonly liveTick: number;
  readonly systemTick: number;
  /** The env of the apps, which the Map reads too. */
  readonly env: EnvRound;
}

interface Read<T> {
  readonly viewer: MemberId | null;
  readonly data: T | null;
}

export function useHealth(props: HealthReadProps) {
  const { panels, graph, snapshot, now, open, liveTick, systemTick, env } = props;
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
  const viewer = snapshot?.viewer ?? null;
  const mutesSource = issueMutesFor(panels);
  /** A read that runs only while `on`: null stands for "not read". Its answer belongs to this viewer. */
  const when =
    <T>(on: boolean, read: () => Promise<T>) =>
    async () => ({ viewer, data: on ? await read() : null });
  /** What was read for this viewer. The answer for another one goes at once, before the next read lands. */
  const dataOf = <T>(load: Load<Read<T>>): T | null =>
    load.status === "ready" && load.data.viewer === viewer ? load.data.data : null;
  const key = `${viewer} ${admin} ${snapshot !== null} ${seen.opened} ${Math.floor((now - start) / HOUR)}`;
  const { tick } = seen;
  const diagnostics = useLoad(when(admin, panels.diagnostics), key, tick);
  const usage = useLoad(when(admin, panels.usage), key, tick);
  // One failed night is no news, so this follows no event.
  const owner = admin && graph !== null && viewer !== null && ownsKitshn(graph, viewer, now);
  const installation = useLoad(
    when(owner, panels.installation),
    `${viewer} ${owner} ${seen.opened} ${Math.floor((now - start) / DAY)}`,
  );
  // After Resume only: before it, the dialog holds the list.
  const left = owner && snapshot?.returned === "left";
  const returned = useLoad(when(left, panels.returned.read), `${viewer} ${left} ${seen.opened}`, systemTick);
  const mutes = useLoad(when(snapshot !== null, mutesSource.read), key, tick);
  // These never need somebody now, so only the view reads them.
  const shown = open && snapshot !== null;
  const failures = useLoad(
    when(shown, async () => (await panels.history({ status: "failed", limit: 50, counts: false })).items),
    `${viewer} ${admin} ${shown}`,
    open ? liveTick : 0,
  );
  const runs = useLoad(when(shown, panels.waitingRuns), `${viewer} ${admin} ${shown}`, tick);
  const [allowed, setAllowed] = useState<ReadonlySet<string>>(new Set());

  const checks = [
    ["Machines and Cloudflare", diagnostics],
    ["Cloudflare plan", usage],
    ["Copies and GitHub", installation],
    ["What is left after the return", returned],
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
          copies: owner ? (dataOf(installation.state)?.copies ?? null) : null,
          github: owner ? (dataOf(installation.state)?.github ?? null) : null,
          oldPrograms: owner ? (dataOf(installation.state)?.oldPrograms ?? null) : null,
          version: owner ? (dataOf(installation.state)?.version ?? null) : null,
          approvalsWait: owner ? (dataOf(installation.state)?.approvalsWait ?? null) : null,
          passkeyLogin: owner ? (dataOf(installation.state)?.passkeyLogin ?? null) : null,
          passkeyOnly: owner && dataOf(installation.state)?.passkeyOnly === true,
          sharesSinceMove: owner ? (dataOf(installation.state)?.sharesSinceMove ?? []) : [],
          returned: left ? dataOf(returned.state) : null,
          failures: dataOf(failures.state) ?? [],
          envChecks: env.checks,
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
    /** The version of the Worker, for an owner. */
    version: (admin ? dataOf(diagnostics.state)?.plugins.runtime.version : null) ?? null,
    /** Reads it again after somebody named the plan. */
    readUsage: usage.reload,
    loading: checks.some(
      ([, { state }]) =>
        state.status === "loading" || (state.status === "ready" && state.data.viewer !== viewer),
    ),
    /** Cloudflare problems that the Worker left out, less bad than the ones here. */
    more: admin ? (dataOf(diagnostics.state)?.moreProblems ?? 0) : 0,
    /** The reads that failed: the list may miss issues, and the view says which. */
    gaps: [
      ...checks.flatMap(([name, { state }]) =>
        state.status === "failed" ? [`${name}: ${state.message}`] : [],
      ),
      ...(env.failed ? ["Env of the apps"] : []),
    ],
    /** The env of the apps misses the changes since then. null: it is current, or `gaps` names it. */
    envMissesSince: env.missesSince,
    readEnv: env.retry,
    retry: () => {
      if (env.failed) env.retry();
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
