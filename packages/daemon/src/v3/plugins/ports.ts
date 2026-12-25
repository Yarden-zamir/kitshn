// The `ports` machine plugin: game servers and other TCP/UDP ports (`port` cards). It declares DNS `A`/`AAAA`/`SRV`
// records as a `dns` exposure, and keeps per-person nftables doors (K-2005): a public card needs no door; otherwise a
// person with reach opens a door for their address, which the kernel's nftables set times out on its own.
import type { CardId } from "@kitshn/core/client";
import { isIP } from "node:net";
import { join } from "node:path";
import type { BackupHook } from "../backup.ts";
import type { GrantTable } from "../grants.ts";
import type { MachinePlugin } from "../plugin.ts";
import { doorOp, type DnsRecord, type Exposure } from "../protocol.ts";
import { type Argv, type Runner, must } from "../run.ts";
import { cardOf, decode, readJson, writeJson } from "./common.ts";
import { DOOR_SECONDS, SetInput, DoorInput } from "../driver-contracts.ts";

/** The nftables table of the doors. kitshn changes no other table. */
export const DOORS_TABLE = "kitshn_doors";

type PortCard = typeof SetInput.Type & {
  readonly cardId: CardId;
  readonly addresses: { readonly v4: string | null; readonly v6: string | null };
};

export interface PublicAddresses {
  readonly v4: string | null;
  readonly v6: string | null;
}

export interface PortsOptions {
  readonly data: string;
  readonly runner: Runner;
  readonly grants: GrantTable;
  readonly publicAddresses: () => Promise<PublicAddresses>;
  /**
   * The command that reads an nft script on stdin. Known limit: `sudo -n nft -f -` needs a sudoers line for nft; the
   * K-2005 root helper of kitshn 2, which may change only its own table, replaces it at cutover.
   */
  readonly doorsCommand?: Argv;
  readonly log: (text: string) => void;
}

export interface Door {
  readonly cardId: CardId;
  readonly ip: string;
  readonly externalId: string;
  readonly expiresAt: number;
}

const asCommand = (command: readonly string[] | null) => (command ? (command as unknown as Argv) : undefined);

/** The DNS records of a port card. */
export function dnsRecords(card: PortCard): DnsRecord[] {
  const records: DnsRecord[] = [];
  if (card.addresses.v4) records.push({ type: "A", name: card.hostname, content: card.addresses.v4 });
  if (card.addresses.v6) records.push({ type: "AAAA", name: card.hostname, content: card.addresses.v6 });
  if (card.srv)
    records.push({
      type: "SRV",
      name: `_${card.srv}._${card.protocol}.${card.hostname}`,
      target: card.hostname,
      port: card.port,
    });
  return records;
}

/**
 * The whole doors table as one nft script: it replaces the table in one transaction. A gated port accepts only the
 * addresses in its sets and drops the rest; a public port has a timed allow rule. Each door times out in the kernel.
 */
export function doorsScript(
  cards: readonly PortCard[],
  doors: readonly Door[],
  isPublic: (cardId: CardId) => boolean,
  until: number,
  now: number,
) {
  const sets: string[] = [];
  const rules: string[] = [];
  cards.forEach((card, index) => {
    if (isPublic(card.cardId) && until > now) {
      sets.push(
        `  set public${index} { type inet_service; flags timeout; elements = { ${card.port} timeout ${until - now}ms }; }`,
      );
      rules.push(
        `    ${card.protocol} dport @public${index} accept`,
        `    ${card.protocol} dport ${card.port} drop`,
      );
      return;
    }
    const mine = doors.filter((door) => door.cardId === card.cardId);
    for (const family of ["v4", "v6"] as const) {
      // Each address once, with the last end of the people behind it.
      const ends = new Map<string, number>();
      for (const { ip, expiresAt } of mine) {
        if (isIP(ip) !== (family === "v4" ? 4 : 6)) continue;
        // One IPv6 address has many spellings.
        const same = family === "v6" && URL.parse(`http://[${ip}]`)?.hostname.slice(1, -1);
        ends.set(same || ip, Math.max(ends.get(same || ip) ?? 0, expiresAt));
      }
      const ips = [...ends].map(([ip, end]) => `${ip} timeout ${Math.min(end, until) - now}ms`);
      const elements = ips.length > 0 ? ` elements = { ${ips.join(", ")} };` : "";
      sets.push(
        `  set door${index}_${family} { type ${family === "v4" ? "ipv4_addr" : "ipv6_addr"}; flags timeout;${elements} }`,
      );
    }
    rules.push(
      `    ${card.protocol} dport ${card.port} ip saddr @door${index}_v4 accept`,
      `    ${card.protocol} dport ${card.port} ip6 saddr @door${index}_v6 accept`,
      `    ${card.protocol} dport ${card.port} drop`,
    );
  });
  return [
    `table inet ${DOORS_TABLE}`,
    `delete table inet ${DOORS_TABLE}`,
    `table inet ${DOORS_TABLE} {`,
    ...sets,
    "  chain input {",
    "    type filter hook input priority -10; policy accept;",
    ...rules,
    "  }",
    "}",
    "",
  ].join("\n");
}

export function portsPlugin(options: PortsOptions): MachinePlugin & { syncDoors: () => Promise<void> } {
  const { data, runner, grants } = options;
  const cardsFile = join(data, "ports.json");
  const doorsFile = join(data, "doors.json");
  const cards = () => readJson<PortCard[]>(cardsFile, []);
  const doors = () => readJson<Door[]>(doorsFile, []);
  const doorsCommand: Argv = options.doorsCommand ?? ["sudo", "-n", "nft", "-f", "-"];
  const isPublic = (cardId: CardId) => grants.get(cardId)?.public ?? false;
  /**
   * The end of what lets this person open a door here, or null: a share has none of its own. Approvals have one, and
   * they are for the port that their page named. `of`: the ports as the machine opens them now.
   */
  const endOf = ({ cardId, externalId, ip }: Omit<Door, "expiresAt">, of: readonly PortCard[]) => {
    if (grants.check(cardId, { verifier: "person", externalId, passkey: false }, "use").allowed)
      return Infinity;
    const card = of.find((each) => each.cardId === cardId);
    return card ? grants.approvedUntil(cardId, externalId, doorOp(card, ip)) : null;
  };
  const live = (entries: readonly Door[], of: readonly PortCard[], now: number) =>
    entries.filter((door) => door.expiresAt > now && grants.validUntil > now && endOf(door, of) !== null);
  const apply = async (nextCards: readonly PortCard[], nextDoors: readonly Door[]) => {
    const now = grants.policyTime();
    const until = Math.min(grants.validUntil, now + DOOR_SECONDS * 1000);
    await must(runner, "nft", doorsCommand, {
      stdin: doorsScript(nextCards, live(nextDoors, nextCards, now), isPublic, until, now),
    });
  };
  let tail = Promise.resolve();
  function serialize<T>(task: () => Promise<T>) {
    const run = tail.then(task);
    tail = run.then(
      () => {},
      () => {},
    );
    return run;
  }
  function syncDoors() {
    return serialize(async () => {
      const all = cards();
      if (all.length === 0) return;
      const before = doors();
      const next = live(before, all, grants.policyTime());
      await apply(all, next);
      if (next.length !== before.length) writeJson(doorsFile, next);
    });
  }
  const find = (cardId: CardId) => {
    const card = cards().find((candidate) => candidate.cardId === cardId);
    if (card === undefined) throw new Error(`${cardId} is not a port card of this machine`);
    return card;
  };

  return {
    name: "ports",
    syncDoors,
    capability: { workload: ["port"] },
    version: "3.0.0",
    exposures: (): Exposure[] =>
      cards().map((card) => ({ kind: "dns", cardId: card.cardId, records: dnsRecords(card) })),
    ops: {
      "ports.set": {
        mode: "call",
        level: "control",
        async run(context) {
          const cardId = cardOf(context, "ports.set");
          const input = decode(SetInput, context.input);
          const addresses = await options.publicAddresses();
          return serialize(async () => {
            const next = [
              ...cards().filter((card) => card.cardId !== cardId),
              { ...input, cardId, addresses },
            ];
            await apply(next, doors());
            writeJson(cardsFile, next);
            return { records: dnsRecords(next.at(-1)!) };
          });
        },
      },
      /** K-2005: the Worker ran the rule; a door is for a person, at the address that their browser came from. */
      "ports.open_door": {
        mode: "call",
        level: "use",
        async run(context) {
          const cardId = cardOf(context, "ports.open_door");
          const { ip } = decode(DoorInput, context.input);
          if (isIP(ip) === 0) throw new Error(`${ip} is not an IP address`);
          if (context.caller.verifier !== "person") throw new Error("only a person opens a door (K-2005)");
          find(cardId);
          if (isPublic(cardId)) return { open: true, door: false };
          const who = { cardId, ip, externalId: context.caller.externalId };
          const now = grants.policyTime();
          const door = {
            ...who,
            expiresAt: Math.min(now + DOOR_SECONDS * 1000, endOf(who, cards()) ?? Infinity),
          };
          await serialize(async () => {
            find(cardId);
            if (endOf(door, cards()) === null) throw new Error("This door needs a current use grant.");
            // Somebody else behind the same address has a door of their own.
            const others = doors().filter(
              (each) => each.cardId !== cardId || each.ip !== ip || each.externalId !== who.externalId,
            );
            const next = [...others, door];
            await apply(cards(), next);
            writeJson(doorsFile, next);
          });
          return { open: true, door: true, seconds: Math.round((door.expiresAt - now) / 1000) };
        },
      },
      "ports.remove": {
        mode: "call",
        level: "control",
        lowersAccess: true,
        async run(context) {
          const cardId = cardOf(context, "ports.remove");
          find(cardId);
          await serialize(async () => {
            const nextCards = cards().filter((card) => card.cardId !== cardId);
            const nextDoors = doors().filter((door) => door.cardId !== cardId);
            await apply(nextCards, nextDoors);
            writeJson(cardsFile, nextCards);
            writeJson(doorsFile, nextDoors);
          });
          return null;
        },
      },
    },
    async backup(cardId): Promise<BackupHook | null> {
      const card = cards().find((candidate) => candidate.cardId === cardId);
      if (card?.backup == null) return null;
      const { folder, ...commands } = card.backup;
      const hook: { -readonly [K in keyof BackupHook]: BackupHook[K] } = {
        paths: [{ name: "world", folder }],
      };
      for (const key of ["dump", "quiesce", "resume", "stop", "start"] as const) {
        const command = asCommand(commands[key]);
        if (command) hook[key] = command;
      }
      return hook;
    },
  };
}
