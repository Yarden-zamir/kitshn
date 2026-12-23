import { CfApiError } from "./engine.ts";
import type { Api } from "./client.ts";
import { ACCESS_NAME_PREFIX } from "./plan.ts";

export type LoginMethods = {
  allowed_idps?: string[] | null;
  auto_redirect_to_identity?: boolean;
  allow_authenticate_via_warp?: boolean;
};

const invalid = () =>
  new CfApiError(409, "Cannot verify Access login methods. Check the application and provider inventory.");
const validId = (id: unknown): id is string => typeof id === "string" && /^[a-zA-Z0-9_-]+$/.test(id);

// Login methods belong to Access. Never replay a stale selection from the graph or the K-1623 cache.
export async function loginMethods(
  api: Api,
  account: string,
  id: string | null,
  read: <T>(run: () => Promise<T>) => Promise<T>,
): Promise<LoginMethods> {
  if (id !== null) {
    if (!validId(id)) throw invalid();
    const app = await read(() =>
      api<LoginMethods & { id: string; name: string }>("GET", `${account}/access/apps/${id}`),
    );
    if (app?.id !== id || typeof app.name !== "string" || !app.name.startsWith(ACCESS_NAME_PREFIX))
      throw invalid();
    const { allowed_idps, auto_redirect_to_identity, allow_authenticate_via_warp } = app;
    if (
      (allowed_idps != null && (!Array.isArray(allowed_idps) || !allowed_idps.every(validId))) ||
      (auto_redirect_to_identity !== undefined && typeof auto_redirect_to_identity !== "boolean") ||
      (allow_authenticate_via_warp !== undefined && typeof allow_authenticate_via_warp !== "boolean")
    )
      throw invalid();
    return {
      ...(allowed_idps === undefined ? {} : { allowed_idps }),
      ...(auto_redirect_to_identity === undefined ? {} : { auto_redirect_to_identity }),
      ...(allow_authenticate_via_warp === undefined ? {} : { allow_authenticate_via_warp }),
    };
  }

  // New applications must never opt in to Google through an empty (inherit-all) selection. When Google is the only
  // login method of the account, the owner already chose it for every login, so a new application names it.
  const seen = new Set<string>();
  const allowed_idps: string[] = [];
  const google: string[] = [];
  let total: number | undefined;
  for (let page = 1; ; page++) {
    const { result, result_info: info } = await read(() =>
      api<{
        result: Array<{ id: string; type: string }>;
        result_info?: {
          page: number;
          per_page: number;
          count: number;
          total_count: number;
          total_pages?: number;
        };
      }>("GET", `${account}/access/identity_providers?per_page=50&page=${page}`, undefined, true),
    );
    if (
      !Array.isArray(result) ||
      !info ||
      info.page !== page ||
      info.count !== result.length ||
      !Number.isSafeInteger(info.total_count) ||
      !Number.isSafeInteger(info.per_page) ||
      info.per_page < 1 ||
      (total !== undefined && info.total_count !== total) ||
      seen.size !== (page - 1) * info.per_page ||
      result.length !== Math.min(info.per_page, info.total_count - seen.size) ||
      (info.total_pages !== undefined && info.total_pages !== Math.ceil(info.total_count / info.per_page))
    )
      throw invalid();
    total = info.total_count;
    for (const provider of result) {
      if (
        !validId(provider?.id) ||
        seen.has(provider.id) ||
        typeof provider.type !== "string" ||
        !provider.type
      )
        throw invalid();
      seen.add(provider.id);
      (provider.type === "google" || provider.type === "google-apps" ? google : allowed_idps).push(
        provider.id,
      );
    }
    if (seen.size === total) break;
  }
  const chosen = allowed_idps.length ? allowed_idps : google;
  if (!chosen.length) throw invalid();
  return { allowed_idps: chosen };
}
