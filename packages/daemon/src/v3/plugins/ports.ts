// The `ports` machine plugin: game servers and other TCP/UDP ports (`port` cards). It declares DNS `A`/`AAAA`/`SRV`
// records as a `dns` exposure, and keeps per-person nftables doors (K-2005): a public card needs no door; otherwise a
// person with reach opens a door for their address, which the kernel's nftables set times out on its own.
import type { CardId } from "@kitshn/core/client";
import { Schema } from "effect";
import { isIP } from "node:net";
import { join } from "node:path";
import type { BackupHook } from "../backup.ts";
import type { GrantTable } from "../grants.ts";
import type { MachinePlugin } from "../plugin.ts";
import type { DnsRecord, Exposure } from "../protocol.ts";
import { type Argv, type Runner, must } from "../run.ts";
import { Command, Hostname, Port, Text, cardOf, decode, readJson, writeJson } from "./common.ts";

/** The nftables table of the doors. kitshn changes no other table. */
export const DOORS_TABLE = "kitshn_doors";
/** A door stays open this long after a person opened it. */
export const DOOR_SECONDS = 12 * 3600;

const SetInput = Schema.Struct({
  hostname: Hostname,
  port: Port,
  protocol: Schema.Literals(["tcp", "udp"]),
  /** The SRV service name, such as `minecraft`; null for no SRV record. */
  srv: Schema.NullOr(Schema.String.check(Schema.isPattern(/^[a-z0-9-]{1,32}$/))),
  /** Capability 7: a world folder and optional commands, such as `rcon save-off` and `save-on`. */
  backup: Schema.NullOr(
    Schema.Struct({
      folder: Text,
      dump: Schema.NullOr(Command),
      quiesce: Schema.NullOr(Command),
      resume: Schema.NullOr(Command),
      stop: Schema.NullOr(Command),
      start: Schema.NullOr(Command),
    }),
  ),
});
type PortCard = typeof SetInput.Type & {
  readonly cardId: CardId;
  readonly addresses: { readonly v4: string | null; readonly v6: string | null };
};

const DoorInput = Schema.Struct({ ip: Text });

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
 * addresses in its sets and drops the rest; a public port gets no rule. Each door times out in the kernel.
 */
export function doorsScript(
  cards: readonly PortCard[],
  doors: readonly Door[],
  isPublic: (cardId: CardId) => boolean,
) {
  const sets: string[] = [];
  const rules: string[] = [];
  cards.forEach((card, index) => {
    if (isPublic(card.cardId)) return;
    const mine = doors.filter((door) => door.cardId === card.cardId);
    for (const family of ["v4", "v6"] as const) {
      const ips = mine.filter((door) => isIP(door.ip) === (family === "v4" ? 4 : 6)).map((door) => door.ip);
      const elements =
        ips.length > 0
          ? ` elements = { ${ips.map((ip) => `${ip} timeout ${DOOR_SECONDS}s`).join(", ")} };`
          : "";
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

export function portsPlugin(options: PortsOptions): MachinePlugin {
  const { data, runner, grants } = options;
  const cardsFile = join(data, "ports.json");
  const doorsFile = join(data, "doors.json");
  const cards = () => readJson<PortCard[]>(cardsFile, []);
  const doors = () => readJson<Door[]>(doorsFile, []);
  const doorsCommand: Argv = options.doorsCommand ?? ["sudo", "-n", "nft", "-f", "-"];
  const isPublic = (cardId: CardId) => grants.get(cardId)?.public ?? false;
  const apply = (nextCards: readonly PortCard[], nextDoors: readonly Door[]) =>
    must(runner, "nft", doorsCommand, { stdin: doorsScript(nextCards, nextDoors, isPublic) });
  // A card that turns public or private changes its rule at once (K-2005).
  grants.onChange((changed) => {
    const all = cards();
    if (all.some((card) => changed.includes(card.cardId)))
      apply(all, doors()).catch((error: unknown) =>
        options.log(`the doors of port cards did not change: ${String(error)}`),
      );
  });
  const find = (cardId: CardId) => {
    const card = cards().find((candidate) => candidate.cardId === cardId);
    if (card === undefined) throw new Error(`${cardId} is not a port card of this machine`);
    return card;
  };

  return {
    name: "ports",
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
          const next = [
            ...cards().filter((card) => card.cardId !== cardId),
            { ...input, cardId, addresses: await options.publicAddresses() },
          ];
          // The firewall changes before the record, so a failed nft run leaves the old state everywhere.
          await apply(next, doors());
          writeJson(cardsFile, next);
          return { records: dnsRecords(next.at(-1)!) };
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
          const next = [
            ...doors().filter((door) => !(door.cardId === cardId && door.ip === ip)),
            { cardId, ip },
          ];
          await apply(cards(), next);
          writeJson(doorsFile, next);
          return { open: true, door: true, seconds: DOOR_SECONDS };
        },
      },
      "ports.remove": {
        mode: "call",
        level: "control",
        lowersAccess: true,
        async run(context) {
          const cardId = cardOf(context, "ports.remove");
          find(cardId);
          const nextCards = cards().filter((card) => card.cardId !== cardId);
          const nextDoors = doors().filter((door) => door.cardId !== cardId);
          await apply(nextCards, nextDoors);
          writeJson(cardsFile, nextCards);
          writeJson(doorsFile, nextDoors);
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
