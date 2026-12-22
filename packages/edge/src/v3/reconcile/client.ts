// The real `CfApiClient` on the Cloudflare REST API, and the `cf_objects` store on the Durable Object SQLite.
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

const CATCH_ALL = { service: "http_status:404" } as const;

const text = (body: Json | null, name: string): string => {
  const value =
    typeof body === "object" && body !== null && !Array.isArray(body)
      ? (body as Readonly<Record<string, Json>>)[name]
      : undefined;
  if (typeof value !== "string") throw new Error(`The applied body has no ${name}`);
  return value;
};

export function cloudflareClient(api: Api, accountId: string): CfApiClient {
  const account = `/accounts/${accountId}`;
  const upsert = async (path: string, id: string | null, body: unknown) => {
    const result = await api<{ id: string; aud?: string }>(
      id === null ? "POST" : "PUT",
      id === null ? path : `${path}/${id}`,
      body,
    );
    return { id: result.id, aud: result.aud ?? "" };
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
              const { reservedHosts, served } = recovery;
              const domains = `${account}/workers/domains`;
              const hostname = record.name;
              const matches = await call(
                () =>
                  api<
                    { id: string; hostname: string; zone_id: string; service: string; environment: string }[]
                  >("GET", `${domains}?hostname=${encodeURIComponent(hostname)}`),
                true,
              );
              const domain = matches[0];
              if (
                matches.length !== 1 ||
                !domain ||
                domain.hostname !== hostname ||
                domain.zone_id !== zoneId ||
                typeof domain.id !== "string" ||
                !domain.id ||
                typeof domain.service !== "string" ||
                typeof domain.environment !== "string" ||
                !domain.environment
              )
                throw error;
              const { service, environment } = domain;
              if (!service.startsWith("kitshn-") || reservedHosts.has(hostname.toLowerCase()))
                throw new CfApiError(409, `Worker ${service} holds ${hostname}.`);
              if (!served()) throw new CfApiError(409, `Waiting for kitshn to serve ${hostname}.`, true);
              // Leave room for both the replacement and recovery before removing the old domain.
              await call(() => api("DELETE", `${domains}/${encodeURIComponent(domain.id)}`), false, 3);
              try {
                return await call(() => upsert(path, null, record));
              } catch (create) {
                const failure = `Could not confirm DNS for ${hostname}. ${create instanceof Error ? create.message : String(create)}`;
                try {
                  await call(() => api("PUT", domains, { hostname, zone_id: zoneId, service, environment }));
                } catch (restore) {
                  throw new CfApiError(
                    0,
                    `${failure} Could not confirm restoration of ${service}. ${restore instanceof Error ? restore.message : String(restore)}`,
                    true,
                  );
                }
                throw new CfApiError(0, `${failure} Cloudflare restored the domain on ${service}.`, true);
              }
            }
            // Adopt an existing kitshn-commented DNS record on Cloudflare 81053 (CNAME conflict), 81057 (identical
            // A/AAAA record already exists) or 81058 (an identical record already exists) instead of retrying a
            // failing POST every hour.
            const exists =
              error instanceof CfApiError &&
              error.status === 400 &&
              ["81053", "81057", "81058"].some((code) => error.message.includes(code));
            if (id !== null || !exists) throw error;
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
        case "tunnel_ingress":
          return void (await tunnelConfig(id, []));
      }
    },
    async revokeSessions(appId: string) {
      await api("POST", `${account}/access/apps/${appId}/revoke_tokens`);
    },
    // Known limit: one page of 1000 applications, as kitshn 2 read them. Revisit if the account holds more.
    listAccessApps: () => api<readonly AccessAppListing[]>("GET", `${account}/access/apps?per_page=1000`),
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
