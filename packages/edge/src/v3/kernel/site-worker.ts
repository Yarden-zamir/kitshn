import { AUTOMATIC_SITE_HOST as managedHost } from "@kitshn/core/client";
import { CloudflareError } from "../plugins/cloudflare.ts";
import type { ReleaseAccount } from "../plugins/cf-app.ts";
import { PluginError } from "../plugins/contract.ts";

export interface Assignment {
  account: string;
  host: string;
  tag: string;
  worker?: string;
  version?: string;
  desired: string;
  observed?: string;
  state: "reserved" | "serving" | "retiring";
}

const closed = { enabled: false, previews_enabled: false };
const conflict = () =>
  new PluginError("refused", "The Site Worker changed. Check its ownership before continuing.");
const root = (api: ReleaseAccount) => "/accounts/" + api.accountId + "/workers";
export async function siteDomain(api: ReleaseAccount) {
  const { subdomain } = await api.call<{ subdomain: string }>("GET", root(api) + "/subdomain");
  if (typeof subdomain !== "string" || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(subdomain))
    throw conflict();
  return subdomain + ".workers.dev";
}

// Never copy headers, credentials or upgrades from a sibling origin. The named entrypoint
// accepts only this assignment's proof, and independently resolves anonymous access.
export function siteModule(host: string, proof: string) {
  return `export default {fetch(request, env) {
    if(new URL(request.url).origin !== ${JSON.stringify("https://" + host)} ||
       !["GET","HEAD"].includes(request.method) || request.headers.has("upgrade") ||
       request.headers.get("sec-fetch-dest")==="serviceworker")
      return new Response(null,{status:404});
    return env.SITE.fetch(request.url,{method:request.method,redirect:"manual",
      headers:{"x-kitshn-assignment":${JSON.stringify(proof)},accept:request.headers.get("accept")||"*/*"}});
  }};`;
}

interface WorkerInfo {
  name: string;
  id: string;
  tags: string[];
  subdomain: { enabled: boolean; previews_enabled: boolean; url?: string };
}
const validId = (id: string) => typeof id === "string" && /^[0-9a-f-]{32,36}$/i.test(id);
async function lookup(api: ReleaseAccount, a: Assignment) {
  const name = managedHost.exec(a.host)?.[1];
  if (!name || api.accountId !== a.account || (a.worker && !validId(a.worker))) throw conflict();
  const found = await api
    .call<WorkerInfo>("GET", root(api) + "/workers/" + (a.worker ?? name))
    .catch((e: unknown) => {
      if (e instanceof CloudflareError && e.status === 404) return null;
      throw e;
    });
  if (
    found &&
    (!validId(found.id) ||
      found.name !== name ||
      typeof found.subdomain?.enabled !== "boolean" ||
      found.subdomain.previews_enabled !== false ||
      (found.subdomain.url !== undefined && found.subdomain.url !== "https://" + a.host) ||
      (a.worker && found.id !== a.worker) ||
      found.tags?.length !== 1 ||
      found.tags[0] !== a.tag)
  )
    throw conflict();
  return found;
}

function generatedVersion(a: Assignment, proof: string) {
  const module = {
    name: "site.js",
    content_type: "application/javascript+module",
    content_base64: btoa(siteModule(a.host, proof)),
  };
  const binding = { type: "service", name: "SITE", service: "kitshn", entrypoint: "StaticSite" };
  return { module, binding };
}

async function verifyVersion(
  api: ReleaseAccount,
  versions: string,
  a: Assignment,
  proof: string,
  items: { id: string }[],
) {
  const { module, binding } = generatedVersion(a, proof);
  const id = items[0]?.id;
  if (items.length !== 1 || !id || !validId(id) || (a.version && a.version !== id)) throw conflict();
  const actual = await api.call<{
    main_module: string;
    modules: (typeof module)[];
    bindings: (typeof binding & { environment?: string })[];
  }>("GET", versions + "/" + id + "?include=modules");
  const bound = actual.bindings?.[0];
  if (
    actual.main_module !== module.name ||
    actual.modules?.length !== 1 ||
    actual.modules[0]?.name !== module.name ||
    actual.modules[0].content_base64 !== module.content_base64 ||
    actual.modules[0].content_type !== module.content_type ||
    actual.bindings?.length !== 1 ||
    !bound ||
    bound.type !== binding.type ||
    bound.name !== binding.name ||
    bound.service !== binding.service ||
    bound.entrypoint !== binding.entrypoint ||
    (bound.environment && bound.environment !== "production")
  )
    throw conflict();
  return id;
}

// Create only. Never PUT a script under a guessed name. Recover a lost create by its random
// tag and all subsequent effects by the immutable Worker id and exact generated module.
export async function reconcileAddress(
  api: ReleaseAccount,
  a: Assignment,
  proof: string,
  check: () => void,
  save: () => void,
) {
  const name = managedHost.exec(a.host)?.[1];
  if (!name || a.host !== name + "." + (await siteDomain(api))) throw conflict();
  const workers = root(api) + "/workers";
  let worker = await lookup(api, a);
  if (!worker) {
    if (a.worker) throw conflict();
    check();
    await api.call("POST", workers, { name, tags: [a.tag], subdomain: closed });
    worker = await lookup(api, a);
  }
  if (!worker) throw conflict();
  if (!a.worker) {
    check();
    a.worker = worker.id;
    save();
  }
  const versions = workers + "/" + worker.id + "/versions";
  const script = root(api) + "/scripts/" + name;
  const list = () => api.call<{ id: string }[]>("GET", versions);
  let items = await list();
  if (!items.length && !a.version && !worker.subdomain.enabled) {
    const { module, binding } = generatedVersion(a, proof);
    check();
    await api.call("POST", versions, {
      compatibility_date: "2026-10-20",
      main_module: module.name,
      modules: [module],
      bindings: [binding],
    });
    items = await list();
  }
  const id = await verifyVersion(api, versions, a, proof, items);
  if (!a.version) {
    check();
    a.version = id;
    save();
  }
  const deployed = async () =>
    (
      await api.call<{ deployments: { versions: { version_id: string; percentage: number }[] }[] }>(
        "GET",
        script + "/deployments",
      )
    ).deployments[0];
  // The deployment endpoint addresses Workers by mutable name. Re-read the id immediately
  // before each change, including after a lost deployment reply.
  const stillOwned = async () => {
    const actual = await lookup(api, a);
    if (!actual || actual.subdomain.enabled) throw conflict();
    check();
  };
  let live = await deployed();
  if (!live && !worker.subdomain.enabled) {
    await stillOwned();
    await api.call("POST", script + "/deployments", {
      strategy: "percentage",
      versions: [{ version_id: id, percentage: 100 }],
    });
    live = await deployed();
  }
  if (
    live?.versions.length !== 1 ||
    live.versions[0]?.version_id !== id ||
    live.versions[0].percentage !== 100
  )
    throw conflict();
  if (!worker.subdomain.enabled) {
    await stillOwned();
    await api.call("PATCH", workers + "/" + worker.id, {
      subdomain: { enabled: true, previews_enabled: false },
    });
    if (!(await lookup(api, a))?.subdomain.enabled) throw conflict();
  }
  check();
}

export async function retireAddress(api: ReleaseAccount, a: Assignment, proof: () => Promise<string>) {
  const worker = await lookup(api, a);
  if (!worker) return;
  const path = root(api) + "/workers/" + worker.id;
  const versions = await api.call<{ id: string }[]>("GET", path + "/versions");
  // A lost create reply can leave the only version without a local id.
  // Never adopt it from the list alone, even for cleanup.
  if (!Array.isArray(versions) || versions.length > 1) throw conflict();
  if (versions.length === 1) {
    if (!a.version) await verifyVersion(api, path + "/versions", a, await proof(), versions);
    else if (versions[0]?.id !== a.version) throw conflict();
  } else if (a.version || worker.subdomain.enabled) throw conflict();
  await api.call("DELETE", path);
  if (await lookup(api, { ...a, worker: worker.id })) throw conflict();
}
