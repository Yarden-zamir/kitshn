import { HOSTNAME, zoneCardId, type NextStep } from "@kitshn/core";
import { isProviderProblem, type ProviderProblem, type StorageState } from "../shared/reads.ts";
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
  constructor(readonly reason: StorageState) {
    super(reason);
  }
}

export function reason(e: unknown): ProviderProblem {
  return e instanceof Problem && isProviderProblem(e.reason) ? e.reason : "unavailable";
}

/** A page of the Cloudflare dashboard. Cloudflare fills in the account of whoever opens it. */
const dashboard = (path: string) => "https://dash.cloudflare.com/?to=/:account/" + path;
/** The answers of Cloudflare stay for a minute (`KEEPS_MS`). */
const AGAIN = "Then try again. kitshn asks Cloudflare again after a minute.";

/** `there`: Cloudflare knows the domain, and waits for its name servers. */
export const ADD_DOMAIN = (name: string, there: boolean): NextStep => ({
  what: there
    ? `Cloudflare waits for the name servers of ${name}. Set the two that it names where the domain was bought. That can take some hours.`
    : `The Cloudflare account of this kitshn has no domain for ${name}. Buy one, or add one that you have, and set the name servers that Cloudflare names.`,
  where: dashboard(there ? encodeURIComponent(name) : "domains"),
  next: "Wait until Cloudflare shows the domain as active. " + AGAIN,
});
/** For a caller who may not do it alone: what is wrong with the token is for an owner. */
export const OWNER_LOOKS = (host: string): NextStep => ({
  what: "kitshn cannot do this at Cloudflare now. An owner has to look at the Cloudflare connection of this kitshn.",
  where: `https://${host}/`,
  next: "Ask an owner to open Settings → Infrastructure. " + AGAIN,
});
export const CONNECT_BUCKET: NextStep = {
  what: "The Worker kitshn is not connected to the bucket. Add an R2 bucket binding with the variable name BUCKET and the bucket kitshn, and deploy only that change.",
  where: dashboard("workers/services/view/kitshn/production/bindings"),
  next: "Test it with storage.test.",
};

/** What a person has to do at Cloudflare, or elsewhere, before kitshn can go on. */
export function nextStep(why: StorageState | "partial", name = "the domain"): NextStep {
  switch (why) {
    case "permission":
      return {
        what: "The Cloudflare token of this kitshn lacks a permission, or it ended. It needs Workers Scripts Read, Workers R2 Storage Edit, Zone Read, DNS Edit and Workers Routes Edit. Edit the token that is there.",
        where: dashboard("api-tokens"),
        next: AGAIN,
      };
    case "opt-in":
      return {
        what: "R2 is off in this Cloudflare account. Read its prices and turn it on.",
        where: dashboard("r2/overview"),
        next: AGAIN,
      };
    case "conflict":
      return {
        what: `Something at Cloudflare does not fit: a Worker already has a route or an address in ${name}, or a deploy of kitshn goes on. kitshn takes nothing away from another Worker.`,
        where: dashboard("workers-and-pages"),
        next: "Remove that route or address if nobody needs it, or wait for the deploy. " + AGAIN,
      };
    case "unsupported":
      return {
        what: "This kitshn does not manage Cloudflare, so it cannot do this.",
        where: "https://kitshn.com/install/",
        next: "Run the installer again with a token that may do it. " + AGAIN,
      };
    case "missing":
      return {
        what: "The bucket kitshn is missing. storage.create_bucket creates an empty one. If you expected files, look for a backup first.",
        where: dashboard("r2/overview"),
        next: "Check again with storage.check.",
      };
    case "unbound":
      return CONNECT_BUCKET;
    case "pending":
      return {
        what: "The running Worker and Cloudflare disagree about the bucket. A deploy may still go on.",
        where: dashboard("workers/services/view/kitshn/production/deployments"),
        next: "Wait a minute and check again with storage.check.",
      };
    default:
      return {
        what: "Cloudflare gave no clear answer.",
        where: "https://www.cloudflarestatus.com/",
        next: "Wait a minute. " + AGAIN,
      };
  }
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
  /** Zones of the account, also those that wait for their name servers. `partial`: the account has more. */
  const page = async (number: number) => {
    const response = await request<{ id: string; name: string; status: string; account: { id: string } }[]>(
      "/zones?account.id=" + account + "&per_page=50&page=" + number,
    );
    if (!response) throw new Problem("unavailable");
    return {
      zones: response.result
        .filter((z) => z.account.id === account && validId.test(z.id))
        .map(({ name, id, status }) => ({ name, id, active: status === "active" })),
      pages: response.result_info?.total_pages ?? 1,
    };
  };
  const zones = async () => {
    const first = await page(1);
    return { zones: first.zones, partial: first.pages > 1 };
  };
  /** Every zone of the account, also where one page does not hold them. */
  const allZones = async () => {
    const first = await page(1);
    const all = [...first.zones];
    // One after the other, so that an account with many domains gets no burst of calls.
    for (let number = 2; number <= first.pages; number++) all.push(...(await page(number)).zones);
    return all;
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
  return { worker, deployed, bindingVersion, zones, allZones, validate, bucketState, createBucket };
}
