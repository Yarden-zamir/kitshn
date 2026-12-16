import { cloudflarePage } from "../plugins/cloudflare.ts";
import { CALLS_PER_RUN } from "./engine.ts";

// Require room for both collections before starting. Never infer completeness from a short page.
// Only used by the disabled planner. Count every attempted request against K-406.
export async function mcpInventory(token: string, account: string, budget: number) {
  const limit = Math.min(8, CALLS_PER_RUN, budget);
  let calls = 0;
  async function list(collection: "apps" | "policies") {
    const rows: unknown[] = [];
    const ids = new Set<string>();
    let total: number | undefined;
    for (let page = 1; calls < limit; page++) {
      calls++;
      const { result, result_info } = await cloudflarePage(
        token,
        `/accounts/${account}/access/${collection}?page=${page}&per_page=1000`,
      );
      if (!Array.isArray(result) || !result_info || typeof result_info !== "object") return null;
      const info = result_info as Record<string, unknown>;
      const count = info.total_count;
      const size = info.per_page;
      if (
        info.page !== page ||
        info.count !== result.length ||
        typeof count !== "number" ||
        !Number.isSafeInteger(count) ||
        count < 0 ||
        typeof size !== "number" ||
        !Number.isSafeInteger(size) ||
        size < 1 ||
        size > 1000 ||
        (total !== undefined && total !== count) ||
        rows.length !== (page - 1) * size ||
        result.length !== Math.min(size, count - rows.length) ||
        (info.total_pages !== undefined &&
          info.total_pages !== Math.ceil(count / size) &&
          !(count === 0 && info.total_pages === 1))
      )
        return null;
      if (Math.ceil(count / size) - page + (collection === "apps" ? 1 : 0) > limit - calls) return null;
      total = count;
      for (const row of result) {
        if (typeof row?.id !== "string" || !row.id || ids.has(row.id)) return null;
        ids.add(row.id);
        rows.push(row);
      }
      if (rows.length === count) return rows;
    }
    return null;
  }
  if (!Number.isSafeInteger(budget) || limit < 2) return { calls, inventory: null };
  try {
    const apps = await list("apps");
    const policies = apps && (await list("policies"));
    return {
      calls,
      inventory: apps && policies ? { fresh: true, complete: true, listing: { apps, policies } } : null,
    };
  } catch {
    return { calls, inventory: null };
  }
}
