// The publishing domains and the Site storage of kitshn, as ordinary operations: a share allows them, and a caller whom
// no share serves asks an owner (`OpBase.asksOwner`). What kitshn cannot do itself is a `NextStep` with its link.
import {
  BY_CALL,
  EVERYONE_MEMBER_ID,
  HOSTNAME,
  NextStepSchema,
  KITSHN_ROOM_ID,
  PRIVATE_ROOM_ID,
  READS,
  always,
  cardTarget,
  checkK105,
  decides,
  evaluateRule,
  isGuest,
  isIncluded,
  isZoneCard,
  leftOut,
  line,
  machinePlace,
  roomTarget,
  said,
  workloadDriver,
  zoneCardId,
  type AskLine,
  type CardId,
  type Graph,
  type MemberId,
  type Requirement,
} from "@kitshn/core";
import { Schema } from "effect";
import {
  callOp,
  PluginError,
  stillAllowed,
  UnconfirmedCall,
  type Need,
  type OpContext,
  type OperationGroup,
} from "../plugins/contract.ts";
import { DomainList, StorageCheck, type StorageState } from "../shared/reads.ts";
import * as store from "../db/store.ts";
import { Writer } from "./changes.ts";
import { claimedHostnames, type Zone } from "./hosts.ts";
import { loadGraph } from "./graph.ts";
import { limitedShare } from "./limited-share.ts";
import {
  ADD_DOMAIN,
  CONNECT_BUCKET,
  nextStep,
  OWNER_LOOKS,
  Problem,
  provider,
  reason,
  validZone,
  type Installation,
} from "./infra-provider.ts";
import { commit } from "./op.ts";
import { onTopRoom, holdsTopRoom, READ_MAP, topRoomGrants } from "./top-room.ts";
import { syncZoneCards } from "./zones.ts";

const ZONES = "publishing_zones";
const VERIFIED = "storage_check";
const PROBE = "storage_probe";
const VERIFIED_MS = 5 * 60_000;
/**
 * One answer of Cloudflare serves every caller for this long. The list names every domain of the account, so another name
 * costs no call, and nobody can use up the 1,200 calls in five minutes that Cloudflare allows. A call that changes
 * something looks anew.
 */
const KEEPS_MS = 60_000;
/** How long whoever asked for a domain alone may use it. */
export const DOMAIN_USE_MS = 24 * 60 * 60_000;
export const ADD_OP = "domains.add";

export function runtimeZones(sql: SqlStorage): Zone[] {
  return JSON.parse(store.getMeta(sql, ZONES) ?? "[]");
}
export const within = (host: string, name: string) => host === name || host.endsWith("." + name);
export const domainNeed: Requirement = onTopRoom(ADD_OP);

/** What still uses a domain. Only somebody who reads the whole map may see it. */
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
    used.push("Shares or changes of its Zone Card");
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

async function checkBucket(bucket: R2Bucket | undefined): Promise<StorageState> {
  if (!bucket) return "pending";
  try {
    await bucket.head("kitshn-check/read");
    return "readable";
  } catch {
    return "unavailable";
  }
}

const Hostname = Schema.String.check(Schema.isPattern(HOSTNAME));
/** `name`: the domain. `hostname`: the address that the caller needs, and kitshn finds its domain. */
const Wanted = Schema.Struct({
  name: Schema.optionalKey(Hostname),
  hostname: Schema.optionalKey(Hostname),
}).check(
  Schema.makeFilter(({ name, hostname }) =>
    name === undefined && hostname === undefined
      ? "Give the name of the domain, or the hostname that you need."
      : name !== undefined && hostname !== undefined && !within(hostname.toLowerCase(), name.toLowerCase())
        ? "The hostname is not in this domain."
        : undefined,
  ),
);
type Wanted = typeof Wanted.Type;
const Step = Schema.NullOr(NextStepSchema);

/** Whoever may do it on all of kitshn. Anybody else asks an owner. */
const TOP = {
  level: "control" as const,
  requires: (): readonly Need[] => [{ ...roomTarget(KITSHN_ROOM_ID), level: "control" }],
  asksOwner: true as const,
};

const COSTS =
  "Cloudflare R2 can cost money. Free each month: 10 GB of storage, 1 million writes and 10 million reads. Prices: https://developers.cloudflare.com/r2/pricing/";

/** What the page of a request says about a new domain. `app`: the addresses of the new app that brings it. */
export const newDomainLines = (name: string, app?: readonly string[]): AskLine[] => [
  app
    ? line.power(
        said`Adds the new domain ${name} to this kitshn, for ${app}. Until now, nothing here publishes at it.`
          .text,
      )
    : line.change(said`Until now, nothing here publishes at ${name}.`.text),
  line.change(
    said`Adding the domain changes nothing at Cloudflare. Later, kitshn makes records there only for the addresses in ${name} that apps get. A record that kitshn did not make stays as it is.`
      .text,
  ),
];

export interface InfrastructureSource {
  readonly storage: DurableObjectStorage;
  /** null: this kitshn does not run at Cloudflare, or knows no account. */
  installation(): Installation | null;
  /** The zones are other ones now. */
  changed(): void;
}

/** Whoever reads an answer about the account, and the op that they call. */
interface Reader {
  readonly memberId: MemberId;
  readonly op: string;
}

export class InfrastructureManager {
  private busy = false;
  private listed: {
    readonly at: number;
    readonly answer: ReturnType<ReturnType<typeof provider>["zones"]>;
  } | null = null;
  private readonly kept = new Map<string, { readonly at: number; readonly answer: Promise<unknown> }>();
  /** The domain of each call that looked, for its page and its run, or why kitshn cannot add it. */
  private readonly found = new Map<string, Zone | PluginError>();
  private zoneFor(wanted: Wanted): Zone | undefined {
    const found = this.found.get(this.key(wanted));
    return found instanceof PluginError ? undefined : found;
  }
  constructor(private readonly source: InfrastructureSource) {}

  private get sql() {
    return this.source.storage.sql;
  }
  private installation(): Installation {
    const installation = this.source.installation();
    if (!installation) throw this.stopped(new Problem("unsupported"));
    return installation;
  }
  /** The names that kitshn publishes at, with the installed ones. */
  private names(installed: readonly string[]) {
    return [...new Set([...installed, ...runtimeZones(this.sql).map(({ name }) => name)])];
  }

  private zones(installation: Installation) {
    const at = Date.now();
    if (this.listed && at - this.listed.at < KEEPS_MS) return this.listed.answer;
    const answer = provider(installation).zones();
    this.listed = { at, answer };
    // A failure is no answer for anybody else.
    answer.catch(() => {
      if (this.listed?.answer === answer) this.listed = null;
    });
    return answer;
  }
  /** The same answer for everybody, also a refusal. `fresh`: it asks Cloudflare in any case. */
  private keep<T>(key: string, ask: () => Promise<T>, fresh = false): Promise<T> {
    const now = Date.now();
    for (const [each, { at }] of this.kept) if (now - at >= KEEPS_MS) this.kept.delete(each);
    const last = fresh ? undefined : this.kept.get(key);
    if (last) return last.answer as Promise<T>;
    const answer = ask();
    this.kept.set(key, { at: now, answer });
    // Whoever asked hears why. No answer at all is none for anybody else.
    answer.catch((error: unknown) => {
      if (reason(error) === "unavailable" && this.kept.get(key)?.answer === answer) this.kept.delete(key);
    });
    return answer;
  }
  private validate(installation: Installation, zone: Zone, fresh?: boolean) {
    const cf = provider(installation);
    return this.keep(
      zone.id,
      async () => {
        const before = await cf.deployed();
        await cf.worker();
        await cf.validate(zone);
        if ((await cf.deployed()) !== before) throw new Problem("conflict");
      },
      fresh,
    );
  }

  private mayDo = ({ memberId, op }: Reader) => holdsTopRoom(loadGraph(this.sql), memberId, op, Date.now());

  /** `reader`: who reads it. Missing: somebody whom a share lets read about the account. */
  private stopped(error: unknown, name?: string, reader?: Reader): PluginError {
    if (error instanceof PluginError) return error;
    const why = reason(error);
    const hides = why === "permission" && reader !== undefined && !this.mayDo(reader);
    const step = hides ? OWNER_LOOKS(this.source.installation()!.host) : nextStep(why, name);
    return new PluginError(why === "unavailable" ? "offline" : "refused", step.what, undefined, step);
  }

  /** The domain that a call means, checked at Cloudflare. It throws why kitshn cannot add it, with the next step. */
  private async look(wanted: Wanted, reader?: Reader, fresh?: boolean): Promise<Zone> {
    const installation = this.installation();
    const name = (wanted.name ?? wanted.hostname!).toLowerCase();
    let domain = name;
    try {
      if (!installation.enabled) throw new Problem("unsupported");
      const { zones, partial } = await this.zones(installation);
      const fits = (each: { readonly name: string }) =>
        wanted.name === undefined ? within(name, each.name) : each.name === name;
      const longest = (all: typeof zones) =>
        all.filter(fits).toSorted((a, b) => b.name.length - a.name.length)[0];
      const zone =
        longest(zones) ??
        (partial ? longest(await this.keep("all", () => provider(installation).allZones())) : undefined);
      if (!zone || !validZone(zone.name)) {
        const step = ADD_DOMAIN(name, false);
        throw new PluginError("not-found", step.what, undefined, step);
      }
      domain = zone.name;
      if (!zone.active) {
        const step = ADD_DOMAIN(zone.name, true);
        throw new PluginError("refused", step.what, undefined, step);
      }
      if (this.names(installation.installed).some((own) => within(own, zone.name)))
        throw new PluginError(
          "refused",
          `kitshn already publishes at a domain inside ${zone.name}, and the two would overlap.`,
        );
      await this.validate(installation, zone, fresh);
      return { name: zone.name, id: zone.id };
    } catch (error) {
      throw this.stopped(error, domain, reader);
    }
  }

  /** The domains that a new app needs and kitshn does not have. It throws why one of them cannot be added. */
  async missing(hostnames: readonly string[], asker: MemberId): Promise<Zone[]> {
    const installation = this.source.installation();
    // Whoever cannot ask reads only that kitshn does not have the domain (`unknownDomain`).
    if (!installation?.enabled || !this.looksFor({ memberId: asker }, ADD_OP)) return [];
    const names = this.names(installation.installed);
    const found = new Map<string, Zone>();
    for (const host of hostnames.map((each) => each.toLowerCase()))
      if (!isIncluded(host) && ![...names, ...found.keys()].some((name) => within(host, name))) {
        const reader = { memberId: asker, op: ADD_OP };
        const zone = await this.look({ hostname: host }, reader);
        found.set(zone.name, zone);
      }
    return [...found.values()];
  }

  /** Writes a checked domain with its card, inside the transaction of the call. */
  attach(zone: Zone): void {
    const { sql } = this;
    const id = zoneCardId(zone.name)!;
    const zones = runtimeZones(sql);
    if (zones.some(({ name }) => name === zone.name)) return;
    if (
      zones.some(
        (each) => within(zone.name, each.name) || within(each.name, zone.name) || each.id === zone.id,
      ) ||
      store.getCard(sql, id) !== null ||
      dependents(sql, zone.name).length > 0
    )
      throw new PluginError(
        "refused",
        `Something here uses ${zone.name} already. An owner can look at it on the map.`,
      );
    syncZoneCards(sql, [zone.name]);
    store.putMeta(sql, ZONES, JSON.stringify([...zones, zone]));
  }
  /** After the transaction of `attach`. */
  attached(): void {
    this.source.changed();
  }

  private async alone<T>(work: () => Promise<T>, reader?: Reader): Promise<T> {
    if (this.busy) throw new PluginError("refused", "Another change goes on. Try again in a minute.");
    this.busy = true;
    try {
      return await work();
    } catch (error) {
      throw this.stopped(error, undefined, reader);
    } finally {
      this.busy = false;
    }
  }

  private usable(graph: Graph, id: CardId, { memberId, passkey = false }: OpContext["caller"], now: number) {
    const need = { ...cardTarget(id), level: "use", op: null } as const;
    return evaluateRule(graph, { caller: memberId, passkey, requirements: [need] }, now).verdict === "run";
  }

  /** A share that ends lends the domain no longer than itself. Whoever needs a yes gets the day that its page names. */
  private lentUntil({ memberId, passkey = false }: OpContext["caller"], now: number): number {
    const ends = topRoomGrants(loadGraph(this.sql), memberId, ADD_OP, now).flatMap(
      ({ needsPasskey, endsAt }) => (needsPasskey && !passkey ? [] : [endsAt ?? Infinity]),
    );
    return Math.min(now + DOMAIN_USE_MS, ends.length > 0 ? Math.max(...ends) : Infinity);
  }

  private add(context: OpContext, zone: Zone, hostname: string | undefined): number | null {
    const { sql } = this;
    const { caller } = context;
    const now = Date.now();
    const until = this.source.storage.transactionSync(() => {
      stillAllowed(context);
      this.attach(zone);
      const writer = new Writer(sql);
      const id = zoneCardId(zone.name)! as CardId;
      const lends = hostname !== undefined && !this.usable(loadGraph(sql), id, caller, now);
      const endsAt = this.lentUntil(caller, now);
      if (lends) {
        const wire = crypto.randomUUID();
        writer.wire(wire, {
          id: wire,
          ...cardTarget(id),
          who: caller.memberId,
          level: "use",
          ops: null,
          needsPasskey: false,
          asks: null,
          endsAt,
        });
      }
      commit(
        sql,
        writer,
        { memberId: caller.memberId, gives: "domains.add" },
        `${ADD_OP} ${zone.name}`,
        now,
        null,
        "Remove the domain with domains.remove instead.",
      );
      return lends ? endsAt : null;
    });
    this.attached();
    return until;
  }

  private key = ({ name, hostname }: Wanted) => `${name ?? ""} ${hostname ?? ""}`.toLowerCase();
  /** Whoever has a share for it, or can ask. Anybody else learns nothing of the account, and costs no call. */
  private looksFor(
    {
      memberId,
      passkey = false,
      preview = false,
    }: Pick<OpContext["caller"], "memberId" | "passkey"> & {
      readonly preview?: boolean;
    },
    op: string,
  ) {
    if (preview) return false;
    const [graph, now, need] = [loadGraph(this.sql), Date.now(), onTopRoom(op)];
    const rule = evaluateRule(graph, { caller: memberId, passkey, requirements: [need] }, now);
    // A visitor without a login asks nobody.
    if (memberId === EVERYONE_MEMBER_ID) return rule.verdict === "run";
    return (
      rule.verdict !== "refuse" ||
      (rule.reason === "missing" && rule.passkeyHelps) ||
      limitedShare(this.sql, graph, memberId, [need], now, op) !== null ||
      !isGuest(graph.members.get(memberId))
    );
  }
  private own(wanted: Wanted): string | undefined {
    const name = (wanted.name ?? wanted.hostname!).toLowerCase();
    return this.names(this.source.installation()?.installed ?? []).find((own) => within(name, own));
  }

  readonly domains = (): OperationGroup => {
    return {
      kind: "domains",
      ops: {
        list: callOp({
          description:
            "List the domains that this kitshn publishes at, what uses each one, and the other domains of its Cloudflare account that it could add. needs says what a person has to do at Cloudflare, or null.",
          input: Schema.Struct({}),
          output: DomainList,
          ...TOP,
          read: "rule",
          ask: {
            text: "list the domains of this kitshn and of its Cloudflare account, with every address in them",
          },
          shows: {},
          after: READS,
          run: async () => this.list(),
        }),
        check: callOp({
          description:
            "Check whether kitshn can add a domain. Give its name, or the hostname that you need. It changes nothing. needs says what a person has to do first, or null.",
          input: Wanted,
          output: Schema.Struct({
            name: Schema.String,
            state: Schema.Literals(["ready", "added", "blocked"]),
            needs: Step,
          }),
          ...TOP,
          read: "rule",
          ask: { text: "check whether kitshn can add a domain" },
          shows: { name: decides("The domain"), hostname: decides("The address that it needs") },
          after: READS,
          run: async (_context, input) => {
            const own = this.own(input);
            if (own) return { name: own, state: "added" as const, needs: null };
            const name = (input.name ?? input.hostname!).toLowerCase();
            try {
              return { name: (await this.look(input)).name, state: "ready" as const, needs: null };
            } catch (error) {
              if (!(error instanceof PluginError)) throw error;
              const needs = error.needs ?? {
                what: error.message,
                where: "https://github.com/Yarden-zamir/kitshn/blob/main/docs/user/infrastructure.md",
                next: "Choose another domain.",
              };
              return { name, state: "blocked" as const, needs };
            }
          },
        }),
        add: callOp({
          description:
            "Add a domain of the Cloudflare account of this kitshn, so that apps and pages can have addresses in it. Give its name, or the hostname that you need: then you may use the domain for a day. It changes nothing at Cloudflare. If kitshn cannot do it, needs of the error says what a person has to do and where.",
          input: Wanted,
          output: Schema.Struct({
            name: Schema.String,
            state: Schema.Literals(["added", "already"]),
            until: Schema.NullOr(Schema.Number),
          }),
          ...TOP,
          already: (input, memberId) => {
            const own = memberId === EVERYONE_MEMBER_ID ? undefined : this.own(input);
            return own ? { name: own, state: "already" as const, until: null } : null;
          },
          ready: async (input, caller) => {
            if (!this.looksFor(caller, ADD_OP) || this.own(input)) return;
            this.found.delete(this.key(input));
            const reader = { memberId: caller.memberId, op: ADD_OP };
            const zone = await this.look(input, reader).catch((error: PluginError) => error);
            if (this.found.size > 50) this.found.clear();
            this.found.set(this.key(input), zone);
            if (zone instanceof PluginError) throw zone;
          },
          headline: (input) =>
            `Add the domain ${this.zoneFor(input)?.name ?? input.name ?? `of ${input.hostname}`}`,
          ask: { text: "add a domain to this kitshn" },
          shows: {
            name: leftOut("A line of its own names the domain that kitshn found."),
            hostname: decides("The address that it is for"),
          },
          after: ({ hostname }) => ({ undo: "call", access: hostname ? { ms: DOMAIN_USE_MS } : "none" }),
          oneTimeReview: (input) => {
            const zone = this.found.get(this.key(input));
            // The gate writes this page also for whoever needs no approval.
            if (!zone || zone instanceof PluginError) throw zone ?? this.stopped(new Problem("unavailable"));
            return [
              ...newDomainLines(zone.name),
              ...(input.hostname === undefined
                ? []
                : [
                    line.power(
                      said`Whoever asks for this can then take any address in ${zone.name}, not only this one. That ends one day after the domain is added. An address that they took stays.`
                        .text,
                    ),
                  ]),
            ];
          },
          run: (context, input) =>
            this.alone(async () => {
              const zone = await this.look(input, { memberId: context.caller.memberId, op: ADD_OP }, true);
              // Another domain than the page named asks anew.
              const seen = this.zoneFor(input);
              if (seen && seen.id !== zone.id) throw new Problem("conflict");
              return {
                name: zone.name,
                state: "added" as const,
                until: this.add(context, zone, input.hostname),
              };
            }),
        }),
        remove: callOp({
          description:
            "Stop publishing at a domain that somebody added. It works only while nothing uses the domain, so no app loses an address. The domain stays at Cloudflare. A domain of the installer stays too.",
          input: Schema.Struct({ name: Hostname }),
          output: Schema.Struct({ name: Schema.String }),
          ...TOP,
          ready: async ({ name }, { memberId }) => this.removable(name.toLowerCase(), memberId),
          ask: { text: "stop publishing at the domain {name}" },
          shows: {
            name: always(
              decides.line(
                (name: string) =>
                  said`Nothing here uses ${name}, so no app loses an address. It stays at Cloudflare as it is.`,
              ),
            ),
          },
          after: BY_CALL,
          run: (context, input) =>
            this.alone(async () => {
              const { sql } = this;
              const name = input.name.toLowerCase();
              this.source.storage.transactionSync(() => {
                stillAllowed(context);
                this.removable(name, context.caller.memberId);
                const id = zoneCardId(name)!;
                const holders = store.holdersOfCard(sql, id);
                store.deleteCard(sql, id);
                store.dropGuestsWithoutShare(sql, holders);
                store.putMeta(
                  sql,
                  ZONES,
                  JSON.stringify(runtimeZones(sql).filter((zone) => zone.name !== name)),
                );
                if (!checkK105(loadGraph(sql), Date.now()).ok) throw new Problem("conflict");
                commit(
                  sql,
                  new Writer(sql),
                  context.caller.memberId,
                  `domains.remove ${name}`,
                  Date.now(),
                  null,
                  "Add the domain again with domains.add instead.",
                );
              });
              this.source.changed();
              return { name };
            }),
        }),
      },
    };
  };

  /** Throws why a domain stays. */
  private removable(name: string, viewer: MemberId): void {
    const { sql } = this;
    const installed = this.source.installation()?.installed ?? [];
    if (installed.includes(name))
      throw new PluginError(
        "refused",
        `${name} came with the installer, so it stays. Run the installer to change it.`,
      );
    if (!runtimeZones(sql).some((zone) => zone.name === name))
      throw new PluginError("not-found", `kitshn does not publish at ${name}.`);
    const used = dependents(sql, name);
    if (used.length === 0) return;
    const graph = loadGraph(sql);
    const all = holdsTopRoom(graph, viewer, READ_MAP, Date.now());
    const some = used.slice(0, 5).join(", ") + (used.length > 5 ? ` and ${used.length - 5} more` : "");
    throw new PluginError(
      "refused",
      `Something still uses ${name}, so it stays${all ? `: ${some}` : ""}. Give those apps another address first, and take shares of its card away.`,
    );
  }

  private async list(): Promise<typeof DomainList.Type> {
    const { sql } = this;
    const installation = this.installation();
    const answer = await this.zones(installation).catch(reason);
    const { zones, partial } = typeof answer === "string" ? { zones: [], partial: false } : answer;
    const problem = !installation.enabled
      ? "unsupported"
      : typeof answer === "string"
        ? answer
        : partial
          ? "partial"
          : null;
    const graph = loadGraph(sql);
    const claimed = claimedHostnames(sql, graph);
    const names = this.names(installation.installed);
    return {
      domains: names.map((name) => ({
        name,
        installed: installation.installed.includes(name),
        dependents: dependents(sql, name, graph, claimed),
        observed:
          isIncluded(name) || zones.some((zone) => zone.name === name && zone.active)
            ? true
            : problem
              ? null
              : false,
      })),
      available: !installation.enabled
        ? []
        : zones
            .filter(
              ({ name }) => validZone(name) && !names.some((own) => within(name, own) || within(own, name)),
            )
            .map(({ name, active }) => ({ name, active })),
      problem,
      needs: problem === null || problem === "partial" ? null : nextStep(problem),
    };
  }

  readonly siteStorage = (): OperationGroup => {
    return {
      kind: "storage",
      ops: {
        check: callOp({
          description:
            "Check the storage of the Sites: the R2 bucket, its connection to the Worker and the last test upload. It changes nothing. needs says what a person has to do at Cloudflare, or null.",
          input: Schema.Struct({}),
          output: StorageCheck,
          ...TOP,
          read: "rule",
          ask: { text: "check the storage of the Sites, with the names of the apps that use it" },
          shows: {},
          after: READS,
          run: async () => this.storageCheck(),
        }),
        create_bucket: callOp({
          description:
            "Create the empty R2 bucket kitshn for Sites, files and backups. R2 can cost money, and the answer says what is free. If the bucket is there, nothing changes. needs says what a person has to do next, or null.",
          input: Schema.Struct({}),
          output: Schema.Struct({
            state: Schema.Literals(["created", "already"]),
            costs: Schema.String,
            needs: Step,
          }),
          ...TOP,
          ready: async (_input, caller) => {
            if (!this.looksFor(caller, "storage.create_bucket")) return;
            const reader = { memberId: caller.memberId, op: "storage.create_bucket" };
            const cf = provider(this.installation());
            await this.keep("bucket", () => Promise.all([cf.worker(), cf.bucketState()])).catch(
              (error: unknown) => {
                throw this.stopped(error, undefined, reader);
              },
            );
          },
          ask: { text: "create the storage bucket of this kitshn at Cloudflare" },
          oneTimeReview: () => [
            line.power(COSTS),
            line.change("The bucket is empty and gets the name kitshn. It brings no lost files back."),
            line.change("Sites, files and the backups of kitshn use it once the Worker is connected to it."),
          ],
          shows: {},
          after: { undo: { lost: "Only a person can delete the bucket, at Cloudflare." }, access: "none" },
          run: (context) =>
            this.alone(
              async () => {
                const installation = this.installation();
                const cf = provider(installation);
                const before = await cf.deployed();
                const bound = await cf.worker();
                if (bound !== Boolean(installation.bucket)) throw new Problem("conflict");
                const missing = (await cf.bucketState()) === "missing";
                if (missing) {
                  if ((await cf.deployed()) !== before) throw new Problem("conflict");
                  stillAllowed(context);
                  store.deleteMeta(this.sql, VERIFIED);
                  const state = await cf
                    .createBucket()
                    .then(() => cf.bucketState())
                    .catch(() => "unknown");
                  if (state !== "present")
                    throw new UnconfirmedCall(
                      "Cloudflare did not confirm the new bucket. Check again with storage.check before another try.",
                    );
                }
                return {
                  state: missing ? ("created" as const) : ("already" as const),
                  costs: COSTS,
                  needs: bound ? null : CONNECT_BUCKET,
                };
              },
              { memberId: context.caller.memberId, op: "storage.create_bucket" },
            ),
        }),
        test: callOp({
          description:
            "Test the storage of the Sites: write, read and delete one small object. needs of the error says what is missing.",
          input: Schema.Struct({}),
          output: Schema.Struct({ verifiedAt: Schema.Number }),
          ...TOP,
          ask: { text: "test the storage of the Sites" },
          oneTimeReview: () => [
            line.change("It writes, reads and deletes one small object of its own. Normal R2 rates apply."),
          ],
          shows: {},
          after: BY_CALL,
          run: (context) =>
            this.alone(() => this.test(context), { memberId: context.caller.memberId, op: "storage.test" }),
        }),
      },
    };
  };

  private async test(context: OpContext) {
    const { sql } = this;
    const installation = this.installation();
    const { bucket } = installation;
    const cf = provider(installation);
    if ((await cf.bucketState()) !== "present") throw this.stopped(new Problem("missing"));
    if (!bucket || !(await cf.worker()))
      throw new PluginError("refused", CONNECT_BUCKET.what, undefined, CONNECT_BUCKET);
    stillAllowed(context);
    store.deleteMeta(sql, VERIFIED);
    // An interruption after put must leave a recoverable, server-chosen key.
    const probe = store.getMeta(sql, PROBE) ?? crypto.randomUUID();
    store.putMeta(sql, PROBE, probe);
    const key = "kitshn-check/" + probe;
    const existing = await bucket.get(key);
    stillAllowed(context);
    if (existing === null) await bucket.put(key, probe, { onlyIf: { etagDoesNotMatch: "*" } });
    const object = existing ?? (await bucket.get(key));
    if (!object || object.size !== probe.length || (await object.text()) !== probe)
      throw new Problem("conflict");
    stillAllowed(context);
    await bucket.delete(key);
    if ((await bucket.head(key)) !== null) throw new Problem("unavailable");
    store.deleteMeta(sql, PROBE);
    const verifiedAt = Date.now();
    store.putMeta(sql, VERIFIED, String(verifiedAt));
    return { verifiedAt };
  }

  private async storageCheck(): Promise<typeof StorageCheck.Type> {
    const { sql } = this;
    const installation = this.installation();
    const cf = provider(installation);
    const [binding, bucket] = await Promise.all([cf.worker().catch(reason), cf.bucketState().catch(reason)]);
    const state: StorageState =
      typeof binding !== "boolean"
        ? binding
        : bucket !== "present"
          ? bucket
          : binding
            ? await checkBucket(installation.bucket)
            : installation.bucket
              ? "pending"
              : "unbound";
    const bindingVersion = state === "unbound" ? await cf.bindingVersion().catch(() => null) : null;
    const verified = store.getMeta(sql, VERIFIED);
    const verifiedAt = verified ? Number(verified) : null;
    const storage =
      state === "readable" && verifiedAt !== null && Date.now() - verifiedAt < VERIFIED_MS
        ? "verified"
        : state;
    return {
      storage,
      bucket,
      worker: typeof binding === "boolean" ? "readable" : binding,
      verifiedAt,
      bindingVersion,
      affected: [...loadGraph(sql).cards.values()]
        .filter((card) => workloadDriver(card) === "site" && machinePlace(card) === null)
        .map((card) => card.name),
      needs: storage === "readable" || storage === "verified" ? null : nextStep(storage),
    };
  }
}
