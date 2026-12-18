import { HOSTNAME, zoneCardId } from "@kitshn/core";
import type { Infrastructure, ProviderProblem } from "../shared/reads.ts";
import type { Zone } from "./hosts.ts";

export interface Installation {
  account: string;
  host: string;
  version: string;
  token: string;
  bucket: R2Bucket | undefined;
  installed: readonly string[];
  enabled: boolean;
}

export class Problem extends Error {
  constructor(readonly reason: ProviderProblem) {
    super(reason);
  }
}

export function reason(e: unknown): ProviderProblem {
  return e instanceof Problem ? e.reason : "unavailable";
}

const validId = /^[a-f0-9]{32}$/;
export const validZone = (name: string) =>
  HOSTNAME.test(name) && zoneCardId(name) !== null && !/(^|\.)workers\.dev$/.test(name);

export function provider(installation: Installation) {
  const { account, host, token, version } = installation;
  const root = "/accounts/" + account;
  const script = root + "/workers/scripts/kitshn";
  const bucket = root + "/r2/buckets/kitshn";
  async function request<T>(path: string, body?: unknown, method = "POST") {
    if (!validId.test(account)) throw new Problem("unsupported");
    if (!token) throw new Problem("permission");
    const response = await fetch("https://api.cloudflare.com/client/v4" + path, {
      method: body === undefined ? "GET" : method,
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(7000),
      // Workers without fetch_redirect_error reject "error" before sending the request.
      // Never forward the account token or a mutation to a redirect target.
      redirect: "manual",
    });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      throw new Problem("unavailable");
    }
    const value = await response.json<{
      success: boolean;
      result: T;
      errors?: { code: number; message: string }[];
      result_info?: { total_pages: number };
    }>();
    if (!response.ok || value.success !== true) {
      if (
        path.startsWith(root + "/r2/") &&
        response.status < 500 &&
        value.errors?.some((e) => /enable R2\b/i.test(e.message))
      )
        throw new Problem("opt-in");
      if (response.status === 401 || response.status === 403) throw new Problem("permission");
      if (response.status === 409) throw new Problem("conflict");
      if (
        response.status === 404 &&
        path === bucket &&
        value.errors?.some((e) => e.code === 10006 || /bucket.*(does not exist|not found)/i.test(e.message))
      )
        return null;
      if (
        response.status === 400 &&
        value.errors?.some((e) => /not supported for this account/i.test(e.message))
      )
        throw new Problem("unsupported");
      throw new Problem("unavailable");
    }
    return value;
  }
  const worker = async () => {
    const settings = await request<{
      bindings: { name: string; type: string; text?: string; bucket_name?: string; class_name?: string }[];
    }>(script + "/settings");
    const bindings = settings?.result.bindings ?? [];
    const find = (name: string) => bindings.find((b) => b.name === name);
    if (
      !version ||
      !host ||
      find("KITSHN_HOST")?.text !== host ||
      find("KITSHN_VERSION")?.text !== version ||
      find("CLOUDFLARE_ACCOUNT_ID")?.text !== account ||
      find("KITSHN")?.class_name !== "Kitshn" ||
      find("SITE_DO")?.class_name !== "SiteDO" ||
      find("ASSETS")?.type !== "assets"
    )
      throw new Problem("conflict");
    const binding = find("BUCKET");
    if (binding && (binding.type !== "r2_bucket" || binding.bucket_name !== "kitshn"))
      throw new Problem("conflict");
    return Boolean(binding);
  };
  const deployed = async () => {
    const result = await request<{
      deployments: { versions: { percentage: number; version_id: string }[] }[];
    }>(script + "/deployments");
    const versions = result?.result.deployments[0]?.versions;
    const entry = versions?.[0];
    if (
      versions?.length !== 1 ||
      !entry ||
      entry.percentage !== 100 ||
      !/^[a-f0-9-]{32,36}$/.test(entry.version_id)
    )
      throw new Problem("conflict");
    return entry.version_id;
  };
  const bindingVersion = async () => {
    const active = await deployed();
    const latest = await request<{ items: { id: string }[] }>(script + "/versions");
    if (latest?.result.items[0]?.id !== active) throw new Problem("conflict");
    return active;
  };
  const bucketState = async () => {
    const info = await request<{ name: string }>(bucket);
    if (info === null) return "missing";
    if (info.result.name !== "kitshn") throw new Problem("conflict");
    return "present";
  };
  const available = async (): Promise<Pick<Infrastructure, "available" | "zoneProblem">> => {
    const response = await request<{ id: string; name: string; status: string; account: { id: string } }[]>(
      "/zones?account.id=" + account + "&status=active&per_page=50",
    );
    if (!response) throw new Problem("unavailable");
    return {
      available: response.result
        .filter(
          (z) => z.account.id === account && z.status === "active" && validZone(z.name) && validId.test(z.id),
        )
        .map(({ name, id }) => ({ name, id })),
      zoneProblem: (response.result_info?.total_pages ?? 1) > 1 ? "partial" : null,
    };
  };
  const validate = async (zone: Zone) => {
    if (!validId.test(zone.id) || !validZone(zone.name) || !installation.enabled)
      throw new Problem("unsupported");
    const path = "/zones/" + zone.id;
    const z = (await request<{ name: string; status: string; id: string; account: { id: string } }>(path))
      ?.result;
    if (z?.account.id !== account || z.id !== zone.id || z.name !== zone.name || z.status !== "active")
      throw new Problem("conflict");
    const routes = await request<unknown[]>(path + "/workers/routes");
    const domains = await request<unknown[]>(root + "/workers/domains?zone_id=" + zone.id);
    if (routes?.result.length !== 0 || domains?.result.length !== 0) throw new Problem("conflict");
    await request(path + "/dns_records?per_page=1");
  };
  const createBucket = () => request(root + "/r2/buckets", { name: "kitshn" });
  return { worker, deployed, bindingVersion, available, validate, bucketState, createBucket };
}
