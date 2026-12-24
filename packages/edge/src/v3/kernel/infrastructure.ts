import {
  checkK105,
  isIncluded,
  isZoneCard,
  PRIVATE_ROOM_ID,
  workloadDriver,
  machinePlace,
  zoneCardId,
  type MemberId,
} from "@kitshn/core";
import type { Infrastructure, StorageState } from "../shared/reads.ts";
import * as store from "../db/store.ts";
import { claimedHostnames, type Zone } from "./hosts.ts";
import { loadGraph } from "./graph.ts";
import { syncZoneCards } from "./zones.ts";
import { pauseModeOf } from "./op.ts";
import { provider, Problem, reason, validZone, type Installation } from "./infra-provider.ts";
import { topRoomGrants } from "./state.ts";

const ZONES = "publishing_zones";
const CHANGE = "infrastructure_change";
const VERIFIED = "storage_check";
const PROBE = "storage_probe";
type Storage = Pick<DurableObjectStorage, "sql" | "transactionSync">;
export function runtimeZones(sql: SqlStorage): Zone[] {
  return JSON.parse(store.getMeta(sql, ZONES) ?? "[]");
}

const within = (host: string, name: string) => host === name || host.endsWith("." + name);

function dependents(
  sql: SqlStorage,
  name: string,
  graph = loadGraph(sql),
  claimed = claimedHostnames(sql, graph),
) {
  const used = [...claimed].filter(([host]) => within(host, name)).map(([host]) => host);
  const id = zoneCardId(name);
  if (!id) return ["Invalid domain"];
  const card = graph.cards.get(id);
  if (
    card &&
    (!isZoneCard(card) ||
      card.name !== name ||
      card.roomId !== PRIVATE_ROOM_ID ||
      card.icon ||
      card.notes ||
      card.placeId ||
      card.links.length ||
      card.tags.length ||
      Object.keys(card.capabilities).length !== 1 ||
      store.wireCount(sql, "card", id) > 0)
  )
    used.push("Zone Card edits or Wires");
  if (
    card &&
    sql
      .exec(
        'SELECT 1 FROM "values" WHERE card_id=? UNION ALL SELECT 1 FROM card_links WHERE to_card_id=? LIMIT 1',
        id,
        id,
      )
      .toArray().length
  )
    used.push("Stored values or incoming links");
  // A removed address can still be in the reconciler or an unfinished release.
  if (
    sql
      .exec(
        "SELECT 1 FROM cf_objects WHERE instr(lower(key),?) OR instr(lower(desired),?) OR instr(lower(applied),?) LIMIT 1",
        name,
        name,
        name,
      )
      .toArray().length
  )
    used.push("Cloudflare records");
  if (
    sql
      .exec(
        "SELECT 1 FROM site_releases WHERE (current=1 OR state IN ('staging','activating','routing','cleanup')) AND (NOT json_valid(plan) OR json_extract(plan,'$.cancelled') IS NULL) AND instr(lower(plan),?) LIMIT 1",
        name,
      )
      .toArray().length
  )
    used.push("Site release");
  return used;
}

interface Change {
  operation: string;
  action: "attach" | "detach" | "prepare" | "test";
  revision: string;
  create?: boolean;
  name?: string;
  id?: string;
}
function parse(input: unknown): Change {
  const c = input as Change;
  if (
    !c ||
    !["attach", "detach", "prepare", "test"].includes(c.action) ||
    typeof c.operation !== "string" ||
    !/^[\da-f-]{36}$/.test(c.operation) ||
    typeof c.revision !== "string" ||
    c.revision.length > 36
  )
    throw new Problem("conflict");
  if (
    (c.action === "attach" || c.action === "detach") &&
    (typeof c.name !== "string" ||
      !validZone(c.name) ||
      (c.action === "attach" && (typeof c.id !== "string" || !/^[a-f0-9]{32}$/.test(c.id))))
  )
    throw new Problem("conflict");
  return {
    operation: c.operation,
    action: c.action,
    revision: c.revision,
    ...(c.action === "prepare" ? { create: c.create === true } : {}),
    ...(c.action === "attach" || c.action === "detach" ? { name: c.name! } : {}),
    ...(c.action === "attach" ? { id: c.id! } : {}),
  };
}

interface Receipt {
  intent: Change;
  actor: MemberId;

  done: boolean;
}
const last = (sql: SqlStorage): Receipt | null => JSON.parse(store.getMeta(sql, CHANGE) ?? "null");
const revision = (sql: SqlStorage) => last(sql)?.intent.operation ?? "initial";

async function checkBucket(bucket: R2Bucket | undefined): Promise<StorageState> {
  if (!bucket) return "pending";
  try {
    await bucket.head("kitshn-check/read");
    return "readable";
  } catch {
    return "unavailable";
  }
}

async function inventory(
  sql: SqlStorage,
  installation: Installation,
  check: string | null,
): Promise<Infrastructure> {
  const cf = provider(installation);
  const [binding, bucket, zones] = await Promise.all([
    cf.worker().catch(reason),
    cf.bucketState().catch(reason),
    cf.available().catch((e) => ({ available: [], zoneProblem: reason(e) })),
  ]);

  const storage =
    typeof binding !== "boolean"
      ? binding
      : bucket !== "present"
        ? bucket
        : binding
          ? await checkBucket(installation.bucket)
          : installation.bucket
            ? "pending"
            : "unbound";
  const bindingVersion = storage === "unbound" ? await cf.bindingVersion().catch(() => null) : null;
  const candidate = zones.available.find((z) => z.id === check);
  const zoneCheck = candidate
    ? { id: candidate.id, problem: await cf.validate(candidate).then(() => null, reason) }
    : undefined;
  const graph = loadGraph(sql);
  const claimed = claimedHostnames(sql, graph);
  const installed = installation.installed;
  const domains = [...new Set([...installed, ...runtimeZones(sql).map((z) => z.name)])];
  const verified = store.getMeta(sql, VERIFIED);
  const verifiedAt = verified ? Number(verified) : null;
  return {
    bindingVersion,
    ...(zoneCheck ? { zoneCheck } : {}),
    account: installation.account,
    checked: Date.now(),
    paused: pauseModeOf(sql) !== "off",
    revision: revision(sql),
    storage:
      storage === "readable" && verifiedAt !== null && Date.now() - verifiedAt < 300000
        ? "verified"
        : storage,
    verifiedAt,
    bucket,
    worker: typeof binding === "boolean" ? "readable" : binding,
    zones: domains.map((name) => ({
      name,
      installed: installed.includes(name),
      dependents: dependents(sql, name, graph, claimed),
      observed:
        isIncluded(name) || zones.available.some((z) => z.name === name)
          ? true
          : zones.zoneProblem
            ? null
            : false,
    })),
    zoneProblem: installation.enabled ? zones.zoneProblem : "unsupported",
    available: !installation.enabled
      ? []
      : zones.available.filter(
          (z) => !domains.some((domain) => within(z.name, domain) || within(domain, z.name)),
        ),
    affected: [...graph.cards.values()]
      .filter((card) => workloadDriver(card) === "site" && machinePlace(card) === null)
      .map((card) => card.name),
  };
}

export class InfrastructureManager {
  private busy = false;
  async serve(
    storage: Storage,
    installation: Installation,
    actor: MemberId,
    passkey: boolean,
    input: unknown,
    signedIn: () => boolean,
    changed: () => void,
    check: string | null,
  ) {
    const { sql } = storage;
    const authorize = () => {
      const graph = loadGraph(sql);
      const owners = checkK105(graph, Date.now());
      return (
        signedIn() &&
        owners.ok &&
        owners.owners.includes(actor) &&
        topRoomGrants(graph, actor, "infrastructure.manage", Date.now()).some(
          (grant) => passkey || !grant.needsPasskey,
        )
      );
    };
    const reply = (data: unknown, status = 200) =>
      Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
    const refusal = () => {
      const owners = checkK105(loadGraph(sql), Date.now());
      if (owners.ok && owners.owners.includes(actor)) return reply({ problem: "passkey" }, 403);
      // This is the same prerequisite shown in /api/state, not a recent upload claim.
      return reply({ problem: "owner", bound: Boolean(installation.bucket) }, 403);
    };
    if (!authorize()) return refusal();
    const read = async () => {
      const state = await inventory(sql, installation, check);
      return authorize() ? reply(state) : refusal();
    };
    if (input === undefined) return read();
    if (!passkey) return reply({ problem: "passkey" }, 403);
    if (pauseModeOf(sql) !== "off") return reply({ problem: "paused" }, 403);
    if (this.busy) return reply({ problem: "busy" }, 409);
    this.busy = true;
    try {
      const intent = parse(input);
      const prior = last(sql);
      if (prior?.intent.operation === intent.operation) {
        if (prior.actor !== actor || JSON.stringify(prior.intent) !== JSON.stringify(intent))
          throw new Problem("conflict");
        if (prior.done) return await read();
      } else if (intent.revision !== revision(sql)) throw new Problem("conflict");
      const expected = revision(sql);
      const record = (done: boolean) => store.putMeta(sql, CHANGE, JSON.stringify({ intent, actor, done }));
      let started = false;
      const guard = () => {
        if (!authorize()) throw new Problem("conflict");
        if (pauseModeOf(sql) !== "off" || revision(sql) !== (started ? intent.operation : expected))
          throw new Problem("conflict");
      };
      // Reserve the revision only after validation, just before the first external write.
      const begin = () => {
        guard();
        record(false);
        started = true;
        store.deleteMeta(sql, VERIFIED);
      };
      const cf = provider(installation);

      if (intent.action === "attach" || intent.action === "detach") {
        const name = intent.name!;
        const id = zoneCardId(name)!;
        const zones = runtimeZones(sql);
        const zone = { name, id: intent.id ?? "" };
        if (installation.installed.some((d) => within(name, d) || within(d, name)))
          throw new Problem("conflict");
        if (intent.action === "attach") {
          if (zones.some((z) => within(name, z.name) || within(z.name, name) || z.id === zone.id))
            throw new Problem("conflict");
          const before = await cf.deployed();
          await cf.worker();
          await cf.validate(zone);
          if ((await cf.deployed()) !== before) throw new Problem("conflict");
        } else if (!zones.some((z) => z.name === name)) throw new Problem("conflict");
        storage.transactionSync(() => {
          guard();
          if (dependents(sql, name).length) throw new Problem("conflict");
          if (intent.action === "attach") {
            if (store.getCard(sql, id) !== null) throw new Problem("conflict");
            syncZoneCards(sql, [name]);
            store.putMeta(sql, ZONES, JSON.stringify([...zones, zone]));
          } else {
            const holders = store.holdersOfCard(sql, id);
            store.deleteCard(sql, id);
            store.dropGuestsWithoutShare(sql, holders);
            store.putMeta(sql, ZONES, JSON.stringify(zones.filter((z) => z.name !== name)));
          }
          if (!checkK105(loadGraph(sql), Date.now()).ok) throw new Problem("conflict");
          record(true);
        });
        changed();
      } else if (intent.action === "prepare") {
        const previous = await cf.deployed();
        const bound = await cf.worker();
        if (bound !== Boolean(installation.bucket)) throw new Problem("conflict");
        if ((await cf.bucketState()) === "missing") {
          if (!intent.create || (await cf.deployed()) !== previous) throw new Problem("conflict");
          begin();
          await cf.createBucket();
        }
        if (
          (await cf.bucketState()) !== "present" ||
          (await cf.worker()) !== bound ||
          (await cf.deployed()) !== previous
        )
          throw new Problem("conflict");
        guard();
        record(true);
      } else {
        const bucket = installation.bucket;
        if (!bucket || !(await cf.worker()) || (await cf.bucketState()) !== "present")
          throw new Problem("conflict");
        // An interruption after put must leave a recoverable, server-chosen key.
        begin();
        const probe = store.getMeta(sql, PROBE) ?? crypto.randomUUID();
        store.putMeta(sql, PROBE, probe);
        const key = "kitshn-check/" + probe;
        const existing = await bucket.get(key);
        guard();
        if (existing === null) await bucket.put(key, probe, { onlyIf: { etagDoesNotMatch: "*" } });
        const object = existing ?? (await bucket.get(key));
        if (!object || object.size !== probe.length || (await object.text()) !== probe)
          throw new Problem("conflict");
        guard();
        await bucket.delete(key);
        if ((await bucket.head(key)) !== null) throw new Problem("unavailable");
        guard();
        store.deleteMeta(sql, PROBE);
        store.putMeta(sql, VERIFIED, String(Date.now()));
        record(true);
      }
      return await read();
    } catch (e) {
      if (!authorize()) return refusal();
      if (pauseModeOf(sql) !== "off") return reply({ problem: "paused" }, 403);
      return reply({ problem: reason(e) }, 409);
    } finally {
      this.busy = false;
    }
  }
}
