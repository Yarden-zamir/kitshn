// The publishing domains and the Site storage of kitshn, as ordinary operations: a share allows them, and a caller whom
// no share serves is refused. What kitshn cannot do itself is a `NextStep` with its link.
import {
  BY_CALL,
  EVERYONE_MEMBER_ID,
  HOSTNAME,
  NextStepSchema,
  PLACE_EDGE_ID,
  PRIVATE_ROOM_ID,
  READS,
  always,
  cardTarget,
  checkK105,
  coversScope,
  decides,
  effectiveWires,
  isActive,
  isIncluded,
  isZoneCard,
  leavesOf,
  leftOut,
  line,
  lost,
  machinePlace,
  normalizeWireRequirements,
  said,
  utcTime,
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
import { combinedRequirements, loadGraph, reviewGraph } from "./graph.ts";
import { limitedShare } from "./limited-share.ts";
import { endOf } from "./looks.ts";
import {
  ADD_DOMAIN,
  CONNECT_BUCKET,
  nextStep,
  Problem,
  provider,
  reason,
  validZone,
  type Installation,
} from "./infra-provider.ts";
import { commit } from "./op.ts";
import { evaluateRule } from "./acting.ts";
import { holdsTopRoom, READ_MAP } from "./top-room.ts";
import { seesTarget } from "./state.ts";
import { syncZoneCards } from "./zones.ts";
import { domainNeed } from "./domain-needs.ts";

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
/** The domains and the storage are those of its Cloudflare account, so the built-in card of the edge stands for them. */
const onEdge = (op: string): Requirement => ({ ...cardTarget(PLACE_EDGE_ID), level: "control", op });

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

const EDGE = {
  level: "control" as const,
  requires: (): readonly Need[] => [{ ...cardTarget(PLACE_EDGE_ID), level: "control" }],
};

const COSTS =
  "Cloudflare R2 can cost money. Free each month: 10 GB of storage, 1 million writes and 10 million reads. Prices: https://developers.cloudflare.com/r2/pricing/";

const BUCKET_THERE = line.change(
  "The bucket is there already, so nothing changes. If somebody deletes it before this runs, kitshn makes a new empty one, which can cost money.",
);
const NEW_BUCKET: readonly AskLine[] = [
  line.power(COSTS),
  line.change("The bucket is empty and gets the name kitshn. It brings no lost files back."),
  line.change("Sites, files and the backups of kitshn use it once the Worker is connected to it."),
];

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

/** What the page of `domains.add` says that can change until the yes. Only whoever decides reads it. */
function factLines(facts: Facts | undefined, { name, hostname }: Wanted): AskLine[] {
  if (!facts) return [];
  if ("has" in facts) return [line.change(said`kitshn has this domain already: ${facts.has}.`.text)];
  if ("zone" in facts) return newDomainLines(facts.zone.name);
  return cannotAdd(name ?? hostname!, facts.problem);
}
const whereToRepair = ({ needs }: PluginError): AskLine[] =>
  needs ? [line.change(`Do it here, and approve after that: ${needs.where}`)] : [];
export const cannotAdd = (host: string, why: PluginError): AskLine[] => [
  // The reason is a sentence of kitshn, so it stands without quotation marks.
  line.power(`${said`kitshn cannot add the domain of ${host} yet.`.text} ${why.message}`),
  ...whereToRepair(why),
];

export interface InfrastructureSource {
  readonly storage: DurableObjectStorage;
  /** null: this kitshn does not run at Cloudflare, or knows no account. */
  installation(): Installation | null;
  /** The zones are other ones now. */
  changed(): void;
}

type Asker = Pick<OpContext["caller"], "memberId" | "passkey">;
/** What kitshn found about the domain of a call: it has it, it can add it, or why it cannot. */
type Facts = { readonly has: string } | { readonly zone: Zone } | { readonly problem: PluginError };
/** The domains that a new app brings. `problem`: the first one that kitshn cannot add yet, for its page. */
export interface NewDomains {
  readonly zones: readonly Zone[];
  readonly problem: { readonly host: string; readonly why: PluginError } | null;
  /** Each address whose domain kitshn cannot add yet. */
  readonly without: readonly string[];
}

export class InfrastructureManager {
  private busy = false;
  private listed: {
    readonly at: number;
    readonly answer: ReturnType<ReturnType<typeof provider>["zones"]>;
  } | null = null;
  private readonly kept = new Map<string, { readonly at: number; readonly answer: Promise<unknown> }>();
  /** What each call found, for its page. */
  private readonly found = new Map<string, Facts>();
  /** What kitshn found about the bucket, for the page of a request. */
  private bucket: { readonly there: boolean; readonly lines: readonly AskLine[] } = {
    there: false,
    lines: NEW_BUCKET,
  };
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

  /** Whether a share lets them do it without asking. Then they read what Cloudflare says. */
  private mayDo({ memberId, passkey = false }: Asker, op: string): boolean {
    const rule = { caller: memberId, passkey, requirements: [onEdge(op)] };
    return evaluateRule(loadGraph(this.sql), rule, Date.now()).verdict === "run";
  }

  private stopped(error: unknown, name?: string): PluginError {
    if (error instanceof PluginError) return error;
    const why = reason(error);
    const step = nextStep(why, name);
    return new PluginError(why === "unavailable" ? "offline" : "refused", step.what, undefined, step);
  }

  /** The domain that a call means, checked at Cloudflare. It throws why kitshn cannot add it, with the next step. */
  private async look(wanted: Wanted, fresh?: boolean): Promise<Zone> {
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
      throw this.stopped(error, domain);
    }
  }

  /**
   * The domains that a new app needs and kitshn does not have. Whoever may add them reads at once why one cannot be added.
   * For anybody else that stands on the page, because a refusal would tell a name that somebody guessed from another one.
   * `looks`: whether it may ask Cloudflare.
   */
  async missing(hostnames: readonly string[], caller: Asker, looks: boolean): Promise<NewDomains> {
    const installation = this.source.installation();
    if (!installation) return { zones: [], problem: null, without: [] };
    const names = this.names(installation.installed);
    const found = new Map<string, Zone>();
    const without: string[] = [];
    let problem: NewDomains["problem"] = null;
    for (const host of hostnames.map((each) => each.toLowerCase()))
      if (!isIncluded(host) && ![...names, ...found.keys()].some((name) => within(host, name))) {
        const zone = looks
          ? await this.look({ hostname: host }).catch((why: PluginError) => why)
          : new PluginError("refused", "kitshn did not look for it at Cloudflare.");
        if (!(zone instanceof PluginError)) found.set(zone.name, zone);
        else if (this.mayDo(caller, ADD_OP)) throw zone;
        else {
          problem ??= { host, why: zone };
          without.push(host);
        }
      }
    return { zones: [...found.values()], problem, without };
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

  private async alone<T>(work: () => Promise<T>): Promise<T> {
    if (this.busy) throw new PluginError("refused", "Another change goes on. Try again in a minute.");
    this.busy = true;
    try {
      return await work();
    } catch (error) {
      throw this.stopped(error);
    } finally {
      this.busy = false;
    }
  }

  private usable(graph: Graph, id: CardId, { memberId, passkey = false }: OpContext["caller"], now: number) {
    const need = { ...cardTarget(id), level: "use", op: null } as const;
    return evaluateRule(graph, { caller: memberId, passkey, requirements: [need] }, now).verdict === "run";
  }

  /** What the page says where a share of the caller, or the right of somebody who can approve it, ends within the day. */
  private earlierEnds(memberId: MemberId): AskLine[] {
    const [graph, now] = [loadGraph(this.sql), Date.now()];
    const asking = effectiveWires(reviewGraph(graph), cardTarget(PLACE_EDGE_ID)).filter(
      (wire) =>
        isActive(wire, now) &&
        leavesOf(graph, wire.who).has(memberId) &&
        coversScope(wire, domainNeed.level, domainNeed.op),
    );
    const people = asking.flatMap((wire) =>
      (combinedRequirements(graph, wire.id) ?? normalizeWireRequirements(wire)).flatMap((row) =>
        row.kind === "approval" ? [...leavesOf(graph, row.memberId)] : [],
      ),
    );
    const may = (id: MemberId, at: number) =>
      evaluateRule(graph, { caller: id, passkey: true, requirements: [domainNeed] }, at).verdict === "run";
    const day = now + DOMAIN_USE_MS;
    const ends = [...new Set(people)].flatMap((id) => {
      const end = may(id, now) ? endOf(graph, now, DOMAIN_USE_MS, (at) => may(id, at)) : day;
      return end < day ? [end] : [];
    });
    const lent = asking.length > 0 ? Math.max(...asking.map(({ endsAt }) => endsAt ?? Infinity)) : Infinity;
    return [
      ...(lent < day
        ? [line.change(`The share that lets them ask ends on ${utcTime(lent)}, and the use ends then too.`)]
        : []),
      ...[...new Set(ends)]
        .sort((a, b) => a - b)
        .map((end) =>
          line.change(
            `The right of somebody who can approve this ends on ${utcTime(end)}. With their yes, the use ends then too.`,
          ),
        ),
    ];
  }

  /** `zone`: a domain that kitshn does not have yet. Without it, `name` is one that it has. */
  private give(context: OpContext, name: string, hostname: string | undefined, zone?: Zone): number | null {
    const { sql } = this;
    const { caller } = context;
    const now = Date.now();
    const until = this.source.storage.transactionSync(() => {
      stillAllowed(context);
      if (zone) this.attach(zone);
      const writer = new Writer(sql);
      const id = zoneCardId(name)! as CardId;
      const lends = hostname !== undefined && !this.usable(loadGraph(sql), id, caller, now);
      const endsAt = endOf(loadGraph(sql), now, DOMAIN_USE_MS, (at) => context.authorized?.(at) !== false);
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
      if (zone || lends)
        commit(
          sql,
          writer,
          { memberId: caller.memberId, gives: "domains.add" },
          `${ADD_OP} ${name}`,
          now,
          null,
          ...(zone ? ["Remove the domain with domains.remove instead."] : []),
        );
      return lends ? endsAt : null;
    });
    this.attached();
    return until;
  }

  private key = ({ name, hostname }: Wanted) => `${name ?? ""} ${hostname ?? ""}`.toLowerCase();
  /** Whoever has a share for it, also one that asks. Anybody else costs no call to Cloudflare. */
  private looksFor({ memberId, passkey = false }: Asker, op: string) {
    const [graph, now, need] = [loadGraph(this.sql), Date.now(), onEdge(op)];
    const rule = evaluateRule(graph, { caller: memberId, passkey, requirements: [need] }, now);
    // A visitor without a login asks nobody.
    if (memberId === EVERYONE_MEMBER_ID) return rule.verdict === "run";
    return (
      rule.verdict !== "refuse" ||
      (rule.reason === "missing" && rule.passkeyHelps) ||
      limitedShare(this.sql, graph, memberId, [need], now, op) !== null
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
          ...EDGE,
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
          ...EDGE,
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
            "Get the use of a domain for a day: give the hostname that you need, and you may then use every free address of its domain. If this kitshn does not have the domain yet, it adds it from its Cloudflare account, and changes nothing there. Give only name to add a domain for others. A call that asks answers the same for every name. If kitshn cannot do it, needs of the error says what a person has to do and where.",
          input: Wanted,
          output: Schema.Struct({
            name: Schema.String,
            state: Schema.Literals(["added", "already"]),
            until: Schema.NullOr(Schema.Number),
          }),
          ...EDGE,
          // Only for whoever knows it already. Anybody else asks, as for any other name.
          already: (input, memberId) => {
            const own = memberId === EVERYONE_MEMBER_ID ? undefined : this.own(input);
            const id = own && zoneCardId(own);
            if (!own || !id) return null;
            const [graph, now] = [loadGraph(this.sql), Date.now()];
            const knows =
              input.hostname === undefined
                ? seesTarget(graph, memberId, cardTarget(id), now)
                : this.usable(graph, id, { memberId, preview: false }, now);
            return knows ? { name: own, state: "already" as const, until: null } : null;
          },
          ready: async (input, caller) => {
            if (!this.looksFor(caller, ADD_OP)) return;
            const has = this.own(input);
            const may = this.mayDo(caller, ADD_OP);
            if (has !== undefined && may) return;
            // Also for a domain that kitshn has, so that the answer takes no other way.
            const looked = await this.look(input).then(
              (zone): Facts => ({ zone }),
              (problem: PluginError): Facts => ({ problem }),
            );
            const facts = has === undefined ? looked : { has };
            if (this.found.size > 50) this.found.clear();
            this.found.set(this.key(input), facts);
            if ("problem" in facts && may) throw facts.problem;
          },
          headline: ({ name, hostname }) =>
            hostname === undefined
              ? said`Add the domain ${name!}`.text
              : said`Use of the domain of ${hostname} for a day`.text,
          ask: { text: "use a domain of this kitshn, or add it" },
          shows: {
            name: leftOut("A line of its own says what kitshn found about the domain."),
            hostname: leftOut("The title names it."),
          },
          after: ({ hostname }) => ({ undo: "call", access: hostname ? { ms: DOMAIN_USE_MS } : "none" }),
          oneTimeReview: (input, _binding, memberId) => [
            ...factLines(this.found.get(this.key(input)), input),
            ...(input.hostname === undefined
              ? []
              : [
                  line.power(
                    "They may use every free address of this domain, not only the one they named. An address that they take stays.",
                  ),
                  ...this.earlierEnds(memberId),
                  line.detail(
                    "This makes a share on the card of the domain. You can change or end it there on the map.",
                  ),
                ]),
          ],
          // The owner can repair at Cloudflare what the page says, and then say yes to the same request.
          several: {
            find: (input, _parts, memberId) =>
              Promise.resolve({
                now: [
                  ...factLines(this.found.get(this.key(input)), input),
                  ...(input.hostname === undefined ? [] : this.earlierEnds(memberId)),
                ],
              }),
          },
          run: (context, input) =>
            this.alone(async () => {
              const has = this.own(input);
              if (has !== undefined)
                return {
                  name: has,
                  state: "already" as const,
                  until: this.give(context, has, input.hostname),
                };
              const zone = await this.look(input, true);
              return {
                name: zone.name,
                state: "added" as const,
                until: this.give(context, zone.name, input.hostname, zone),
              };
            }),
        }),
        remove: callOp({
          description:
            "Stop publishing at a domain that somebody added. It works only while nothing uses the domain, so no app loses an address. The domain stays at Cloudflare. A domain of the installer stays too.",
          input: Schema.Struct({ name: Hostname }),
          output: Schema.Struct({ name: Schema.String }),
          ...EDGE,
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
          ...EDGE,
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
          ...EDGE,
          ready: async (_input, caller) => {
            if (!this.looksFor(caller, "storage.create_bucket")) return;
            try {
              const cf = provider(this.installation());
              const [, state] = await this.keep("bucket", () => Promise.all([cf.worker(), cf.bucketState()]));
              const there = state === "present";
              this.bucket = {
                there,
                lines: there ? [BUCKET_THERE] : NEW_BUCKET,
              };
            } catch (error) {
              const why = this.stopped(error);
              // Whoever has to ask reads nothing about the Cloudflare account. It stands on the page.
              if (this.mayDo(caller, "storage.create_bucket")) throw why;
              this.bucket = {
                there: false,
                lines: [
                  line.power(`kitshn cannot create the bucket yet. ${why.message}`),
                  ...whereToRepair(why),
                  ...NEW_BUCKET,
                ],
              };
            }
          },
          ask: { text: "create the storage bucket of this kitshn at Cloudflare" },
          oneTimeReview: () => this.bucket.lines,
          shows: {},
          after: () =>
            this.bucket.there ? READS : lost("Only a person can delete the bucket, at Cloudflare."),
          several: { find: () => Promise.resolve({ now: this.bucket.lines }) },
          run: (context) =>
            this.alone(async () => {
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
                    "Cloudflare did not confirm the new bucket. Check the storage again before another try.",
                  );
              }
              return {
                state: missing ? ("created" as const) : ("already" as const),
                costs: COSTS,
                needs: bound ? null : CONNECT_BUCKET,
              };
            }),
        }),
        test: callOp({
          description:
            "Test the storage of the Sites: write, read and delete one small object. needs of the error says what is missing.",
          input: Schema.Struct({}),
          output: Schema.Struct({ verifiedAt: Schema.Number }),
          ...EDGE,
          ask: { text: "test the storage of the Sites" },
          oneTimeReview: () => [
            line.change("It writes, reads and deletes one small object of its own. Normal R2 rates apply."),
          ],
          shows: {},
          after: BY_CALL,
          run: (context) => this.alone(() => this.test(context)),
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
