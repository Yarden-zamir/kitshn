import {
  OPERATION_SOURCES,
  utcDay,
  type OperationDays,
  type OperationSource,
  type UsageSummary,
} from "@kitshn/core/usage";
import { builtinOperations } from "../builtins.generated.ts";
import { getMeta, OPERATION_USAGE_KEY, putMeta } from "../db/store.ts";

export { builtinOperations, OPERATION_SOURCES };

// The object can hibernate after a single call. Store the first day and each new date synchronously,
// independently of the free-plan counters. One object owns the row, so repeats need no SQL while awake.
export class OperationUsage {
  private dates: Record<string, string> | undefined;

  private load(sql: SqlStorage) {
    return (this.dates ??= JSON.parse(getMeta(sql, OPERATION_USAGE_KEY) ?? "{}") as Record<string, string>);
  }

  private save(sql: SqlStorage, dates: Record<string, string>) {
    putMeta(sql, OPERATION_USAGE_KEY, JSON.stringify(dates));
    this.dates = dates;
  }

  record(sql: SqlStorage, name: string, source: OperationSource, now: number) {
    if (!builtinOperations.has(name)) return;
    const dates = this.load(sql);
    const day = utcDay(now);
    const key = source + ":" + name;
    if (dates[key] === day) return;
    this.save(sql, { ...dates, since: dates["since"] ?? day, [key]: day });
  }

  report(sql: SqlStorage, now: number): NonNullable<UsageSummary["operationUsage"]> {
    const dates = this.load(sql);
    const since = dates["since"] ?? utcDay(now);
    // An owner may read the report before anyone has called an operation. Keep that start day too.
    if (!dates["since"]) this.save(sql, { since });
    const lastUsed: Record<string, OperationDays> = {};
    for (const name of builtinOperations) {
      const days: OperationDays = {};
      for (const source of OPERATION_SOURCES) {
        const day = dates[source + ":" + name];
        if (day) days[source] = day;
      }
      lastUsed[name] = days;
    }
    return { since, lastUsed };
  }
}
