// The real `CfApiClient` on the Cloudflare REST API, and the `cf_objects` store on the Durable Object SQLite.
import { isRecord } from "@kitshn/core";
import { cfObjectsOfKind, deleteCfObject, getCfObject, putCfObject, type Json } from "../db/store.ts";
import { cloudflare, cloudflarePage, CloudflareError } from "../plugins/cloudflare.ts";
import { CfApiError, type CfApiClient, type CfObjectStore, type CfRequest } from "./engine.ts";
import { loginMethods } from "./login-methods.ts";
import type { AccessPolicyListing } from "./plan.ts";
import type { AccessAppListing, CfKind } from "./plan.ts";

export type Api = <T>(
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  body?: unknown,
  page?: boolean,
) => Promise<T>;

/** The Cloudflare API with an API token. A `CloudflareError` becomes a `CfApiError` with its status. */
export const tokenApi =
  (token: string): Api =>
  async <T>(method: Parameters<Api>[0], path: string, body?: unknown, page?: boolean) => {
    try {
      if (page) return (await cloudflarePage(token, path)) as T;
      return await cloudflare<T>(token, method, path, body);
    } catch (error) {
      if (error instanceof CloudflareError && path.includes("/identity_providers"))
        throw new CfApiError(error.status, "Cannot read Access identity providers. Check token permissions.");
      if (error instanceof CloudflareError) throw new CfApiError(error.status, error.message);
      throw error;
    }
  };

// Provider errors include the request path, which can expose account and object IDs to card viewers.
function dnsFailure(
  error: unknown,
  message: string,
  soon = false,
  holder?: ConstructorParameters<typeof CfApiError>[3],
): never {
  if (!(error instanceof CfApiError)) throw error;
  const reason = error.message.replace(/^(?:GET|DELETE|PUT|POST) \/\S+?(?: failed \(\d+\))?: /, "");
  throw new CfApiError(error.status, message + " " + reason, soon ? "soon" : "normal", holder);
}

/** For a person who looks at the account. `tagOf` says which kitshn made the Worker. */
const PAGE_TAG = "kitshn-page";
export const NAME_TAKEN =
  "Another Worker of your Cloudflare account has this name. Give the page another address.";
export const NO_ROOM =
  "Your Cloudflare account has no room for another Worker, and each page without a domain needs one. Delete a page or a Worker that you do not need, or give this page an address on a domain of yours.";
/** All that runs at the address of a page. kitshn answers, so a new version of the page changes nothing here. */
const PAGE_CODE = "export default { fetch: (request, env) => env.KITSHN.fetch(request) };";

const CATCH_ALL = { service: "http_status:404" } as const;

const text = (body: Json | null, name: string): string => {
  const value = isRecord(body) ? body[name] : undefined;
  if (typeof value !== "string") throw new Error(`The applied body has no ${name}`);
  return value;
};

export function cloudflareClient(
  api: Api,
  accountId: string,
  /** The ID of this kitshn. Another one in the same account has its own pages. */
  installation: () => string = () => "",
): CfApiClient {
  /** kitshn changes and deletes a Worker for an address only with this tag. */
  const tagOf = () => `kitshn-${installation()}`;
  const account = `/accounts/${accountId}`;
  const upsert = async (path: string, id: string | null, body: unknown) => {
    const result = await api<{ id: string; aud?: string }>(
      id === null ? "POST" : "PUT",
      id === null ? path : `${path}/${id}`,
      body,
    );
    return { id: result.id, aud: result.aud ?? "" };
  };
  const workers = `${account}/workers/workers`;
  const pageWorker = async (script: string) => {
    try {
      const { id, tags } = await api<{ id: string; tags?: readonly string[] }>("GET", `${workers}/${script}`);
      return { id, ours: tags?.includes(tagOf()) === true };
    } catch (error) {
      if (error instanceof CfApiError && error.status === 404) return null;
      throw error;
    }
  };
  /** Makes the Worker of a page. Cloudflare refuses a name that exists, so this never replaces another Worker. */
  const createPageWorker = async (script: string) => {
    const subdomain = { enabled: true, previews_enabled: false };
    try {
      return (
        await api<{ id: string }>("POST", workers, { name: script, tags: [PAGE_TAG, tagOf()], subdomain })
      ).id;
    } catch (error) {
      if (!(error instanceof CfApiError)) throw error;
      // The API description also names a 403 for a limit, without a code.
      if (/\b10037:/.test(error.message) || (error.status === 403 && /limit/i.test(error.message)))
        throw new CfApiError(403, NO_ROOM);
      if (error.status !== 409) throw error;
      return null;
    }
  };
  const tunnelConfig = (tunnelId: string, ingress: readonly unknown[]) =>
    api("PUT", `${account}/cfd_tunnel/${tunnelId}/configurations`, {
      config: { ingress: [...ingress, CATCH_ALL] },
    });

  return {
    prepareLogin: (id, read) => loginMethods(api, account, id, read),
    async put(request: CfRequest, id: string | null, login, recovery) {
      const call = recovery?.call ?? (<T>(run: () => Promise<T>) => run());
      switch (request.kind) {
        case "access_policy":
          return upsert(`${account}/access/policies`, id, request.body);
        case "access_app": {
          const methods = login ?? (await loginMethods(api, account, id, (run) => run()));
          const body = { ...request.body } as Record<string, unknown>;
          for (const field of ["allowed_idps", "auto_redirect_to_identity", "allow_authenticate_via_warp"])
            delete body[field];
          return upsert(`${account}/access/apps`, id, { ...body, ...methods });
        }
        case "dns": {
          const { zoneId, ...record } = request.body;
          const path = `/zones/${zoneId}/dns_records`;
          try {
            return await upsert(path, id, record);
          } catch (error) {
            if (
              id === null &&
              recovery &&
              error instanceof CfApiError &&
              error.status === 400 &&
              /\b81062:/.test(error.message)
            ) {
              const { reservedHosts, served, unclaimed, paused, takeovers } = recovery;
              const domains = `${account}/workers/domains`;
              const hostname = record.name;
              const matches = await call(
                () =>
                  api<{ id: string; hostname: string; zone_id: string; service: string }[]>(
                    "GET",
                    `${domains}?hostname=${encodeURIComponent(hostname)}`,
                  ),
                true,
              ).catch((error) => dnsFailure(error, `Could not look up the Worker for ${hostname}.`));
              const domain = matches[0];
              if (
                matches.length !== 1 ||
                !domain ||
                domain.hostname !== hostname ||
                domain.zone_id !== zoneId ||
                typeof domain.id !== "string" ||
                !domain.id ||
                typeof domain.service !== "string"
              )
                dnsFailure(error, `Could not identify the Worker for ${hostname}.`);
              const { service } = domain;
              const holder = `Worker ${service} holds ${hostname}.`;
              const free = !reservedHosts.has(hostname.toLowerCase()) && unclaimed(service);
              const takeover = free && service.startsWith("kitshn-folder-");
              const ready = free && served();
              const held = {
                worker: service,
                takeover,
                ...(ready && !takeover ? { offer: true as const } : {}),
              };
              if (!ready || !(takeover || takeovers.approved(hostname, service)))
                throw new CfApiError(409, holder, "normal", held);
              if (paused()) throw new CfApiError(409, holder, "resume", held);
              // Reserve the replacement before detaching. A lost DELETE response can mean DNS is already gone.
              try {
                const detach = () => {
                  takeovers.spend(hostname);
                  return api("DELETE", `${domains}/${encodeURIComponent(domain.id)}`);
                };
                await call(detach, false, 2);
              } catch (failure) {
                const unknown =
                  failure instanceof CfApiError &&
                  (failure.status === 0 || failure.status === 408 || failure.status >= 500);
                dnsFailure(
                  failure,
                  `Could not confirm removal of ${hostname} from Worker ${service}.`,
                  unknown,
                  // Cloudflare refused, so the Worker still has the address.
                  unknown ? undefined : held,
                );
              }
              return call(() => upsert(path, null, record)).catch((failure) =>
                dnsFailure(
                  failure,
                  `Removed ${hostname} from Worker ${service}. Could not confirm the new DNS record.`,
                  true,
                ),
              );
            }
            // Adopt an existing kitshn-commented DNS record on Cloudflare 81053 (CNAME conflict), 81057 (identical
            // A/AAAA record already exists) or 81058 (an identical record already exists) instead of retrying a
            // failing POST every hour.
            const exists =
              error instanceof CfApiError &&
              error.status === 400 &&
              ["81053", "81057", "81058"].some((code) => error.message.includes(code));
            if (id !== null || !exists) dnsFailure(error, `Could not save DNS for ${record.name}.`);
            const existing = await call(
              () =>
                api<readonly { id: string; type: string; comment?: string | null }[]>(
                  "GET",
                  `${path}?name=${encodeURIComponent(record.name)}`,
                ),
              true,
            );
            const match = existing.find(
              (item) =>
                (item.type === "CNAME" || item.type === "A" || item.type === "AAAA") &&
                typeof item.comment === "string" &&
                (item.comment === "kitshn" || item.comment.startsWith("kitshn ")),
            );
            if (match === undefined) throw error;
            return call(() => upsert(path, match.id, record));
          }
        }
        case "worker_route": {
          const { zoneId, ...route } = request.body;
          const path = `/zones/${zoneId}/workers/routes`;
          try {
            return await upsert(path, id, route);
          } catch (error) {
            // Adopt an existing kitshn Worker route on Cloudflare 10020 (route with same pattern already exists).
            const exists =
              error instanceof CfApiError &&
              (error.status === 400 || error.status === 409) &&
              (error.message.includes("10020") || error.message.toLowerCase().includes("already exists"));
            if (id !== null || !exists) throw error;
            const existing = await call(
              () => api<readonly { id: string; pattern: string; script?: string }[]>("GET", path),
              true,
            );
            const match = existing.find(
              (item) =>
                item.pattern === route.pattern &&
                (item.script === route.script ||
                  (typeof item.script === "string" && item.script.startsWith("kitshn-"))),
            );
            if (match === undefined) throw error;
            return call(() => upsert(path, match.id, route));
          }
        }
        case "page_worker": {
          const { script, service } = request.body;
          // Both calls or none, so the budget of a run never ends between them.
          let worker = id ?? (await call(() => createPageWorker(script), false, 2));
          if (worker === null) {
            const found = await call(() => pageWorker(script), true);
            if (!found?.ours) throw new CfApiError(409, NAME_TAKEN);
            worker = found.id;
          }
          const version = {
            main_module: "page.js",
            compatibility_date: "2026-10-20",
            bindings: [{ type: "service", name: "KITSHN", service }],
            modules: [
              {
                name: "page.js",
                content_type: "application/javascript+module",
                content_base64: btoa(PAGE_CODE),
              },
            ],
          };
          await call(() => api("POST", `${workers}/${worker}/versions?deploy=true`, version)).catch(
            (error) => {
              // The Worker is there by now, whatever this answer says, so its removal must look for it.
              if (error instanceof CfApiError && (id === null || error.status !== 404))
                throw new CfApiError(0, error.message);
              throw error;
            },
          );
          return { id: worker, aud: "" };
        }
        case "tunnel_ingress":
          // A remotely managed tunnel has one configuration; its id is the tunnel id.
          await tunnelConfig(request.body.tunnelId, request.body.ingress);
          return { id: request.body.tunnelId, aud: "" };
      }
    },
    async remove(kind: CfKind, id: string, applied: Json | null) {
      switch (kind) {
        case "access_policy":
          return void (await api("DELETE", `${account}/access/policies/${id}`));
        case "access_app":
          return void (await api("DELETE", `${account}/access/apps/${id}`));
        case "dns":
          return void (await api("DELETE", `/zones/${text(applied, "zoneId")}/dns_records/${id}`));
        case "worker_route":
          return void (await api("DELETE", `/zones/${text(applied, "zoneId")}/workers/routes/${id}`));
        case "page_worker":
          return void (await api("DELETE", `${workers}/${id}`));
        case "tunnel_ingress":
          return void (await tunnelConfig(id, []));
      }
    },
    pageWorker,
    readTunnel: (tunnelId) => api("GET", `${account}/cfd_tunnel/${tunnelId}/configurations`),
    async revokeSessions(appId: string) {
      await api("POST", `${account}/access/apps/${appId}/revoke_tokens`);
    },
    // Known limit: one page of 1000 applications, as kitshn 2 read them. Revisit if the account holds more.
    // An application for all Workers of the account has no domain.
    listAccessApps: async () =>
      (await api<readonly AccessAppListing[]>("GET", `${account}/access/apps?per_page=1000`)).map((app) => ({
        ...app,
        domain: app.domain ?? "",
      })),
    // Known limit: one page of 1000 policies, as the bootstrap script reads them. Revisit if the account holds more.
    listAccessPolicies: () =>
      api<readonly AccessPolicyListing[]>("GET", `${account}/access/policies?per_page=1000`),
  };
}

export const sqlCfObjectStore = (sql: SqlStorage): CfObjectStore => ({
  get: (kind, key) => getCfObject(sql, kind, key),
  list: (kind) => cfObjectsOfKind(sql, kind),
  put: (object) => putCfObject(sql, object),
  remove: (kind, key) => deleteCfObject(sql, kind, key),
});
