// K-1801 to K-1808: the logs of Compose and Worker cards. Shared by the Worker, the map and the daemon.

/** One log line. `source` names the Compose service or the Worker event, such as `web-1` or `GET /`. */
export interface LogLine {
  readonly at: number;
  readonly source: string;
  readonly text: string;
}

/** K-1801: the text and the time range of a search, in milliseconds since the epoch. */
export interface LogSearch {
  readonly text: string;
  readonly from: number;
  readonly to: number;
}

/** K-1801: a search shows at most this many lines, the newest. */
export const LOG_LINES = 500;

/**
 * K-1801: `matched` counts every line that matched, also the ones beyond `LOG_LINES`. `cut` is true when the
 * daemon stopped the search at its time limit, so the newest lines of the range may be missing (K-1804).
 */
export type LogAnswer =
  | {
      readonly state: "lines";
      readonly lines: ReadonlyArray<LogLine>;
      readonly matched: number;
      readonly cut: boolean;
    }
  | { readonly state: "error"; readonly error: string }
  /** K-1806: the token has no "Account > Workers Observability > Edit". */
  | { readonly state: "needs-permission" };
const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const text = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value));

/** K-1806: one event of the Workers Logs query API (view `events`). */
export function telemetryLine(event: unknown): LogLine {
  const body = record(event);
  const meta = record(body["$metadata"]);
  const message = meta["message"] ?? meta["error"] ?? record(body["source"])["message"] ?? body["source"];
  return {
    at: typeof body["timestamp"] === "number" ? body["timestamp"] : 0,
    source: [meta["level"], meta["trigger"]].filter((part) => typeof part === "string").join(" "),
    text: text(message ?? ""),
  };
}
