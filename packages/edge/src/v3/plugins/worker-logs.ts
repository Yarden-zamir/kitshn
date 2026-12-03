// K-1806, K-1807: the Worker logs of the v3 `cf-app` plugin: a copy of the v2 helpers (`src/worker/logs.ts`), so
// `src/v3` needs nothing from `src/worker`, which goes at the cutover.
import { LOG_LINES, type LogAnswer, type LogSearch, telemetryLine } from "../../core/logs.ts";
import { CloudflareError } from "./cloudflare.ts";

type Api = <T>(method: "GET" | "POST" | "PUT" | "DELETE", path: string, body?: unknown) => Promise<T>;

/** K-1806: the events of one Worker script that match; checked against the live API on 2026-10-28. */
export async function searchWorker(
  api: Api,
  account: string,
  script: string,
  search: LogSearch,
): Promise<LogAnswer> {
  let result: { events?: { count?: number; events?: ReadonlyArray<unknown> } };
  try {
    result = await api("POST", `/accounts/${account}/workers/observability/telemetry/query`, {
      queryId: "kitshn-logs",
      view: "events",
      limit: LOG_LINES,
      // A dry query keeps no saved query in the account.
      dry: true,
      timeframe: { from: search.from, to: search.to },
      parameters: {
        filters: [{ key: "$metadata.service", operation: "eq", type: "string", value: script }],
        ...(search.text === "" ? {} : { needle: { value: search.text } }),
      },
    });
  } catch (error) {
    // The token answers 403 "Forbidden" without "Account > Workers Observability > Edit".
    if (error instanceof CloudflareError && error.status === 403) return { state: "needs-permission" };
    throw error;
  }
  const events = result.events?.events ?? [];
  const lines = events.map(telemetryLine).sort((a, b) => a.at - b.at);
  return { state: "lines", lines, matched: Math.max(result.events?.count ?? 0, lines.length), cut: false };
}

/** K-1807: a tail of one Worker script; the map connects to `url` itself. */
export const startWorkerTail = (api: Api, account: string, script: string) =>
  api<{ id: string; url: string }>("POST", `/accounts/${account}/workers/scripts/${script}/tails`, {});
