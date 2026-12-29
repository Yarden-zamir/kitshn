// The LAN door of a `lan` place (docs/v3/architecture.md section 2.2): a card that `everyone` views and that names a
// `lanPort` listens on that port of every address of the machine, and each connection goes on as raw TCP to the card's
// loopback port or Unix socket. The Worker decides which cards get a door (`lanPort` of the grant table), so a deleted
// `everyone` Wire closes the door at the next grant push. No Cloudflare object and no Access login sit in front: on a
// lan place, `everyone` means everyone who reaches the LAN.
import { type Server, type Socket, connect, createServer } from "node:net";
import type { CardId } from "@kitshn/core/client";
import { cut, onceOver } from "../ends.ts";
import { goes, stream, listen } from "../kept.ts";
import { connectSafeUnixSocket } from "./apphost.ts";
import type { Until } from "./opening.ts";
import type { Service } from "./protocol.ts";
import { errorText } from "./run.ts";

/** One open (or failed) door, as `kitshn status` shows it. */
export interface LanDoor {
  readonly cardId: CardId;
  readonly port: number;
  /** Why the door is closed; null while it listens. */
  readonly problem: string | null;
  /** Another card has the port, so the door stays closed until one of the two changes. */
  readonly held?: true;
}

export interface LanDoorOptions {
  /** Where the card listens on this machine now (`PluginHost.localService`). Read for each connection. */
  readonly localService: (cardId: CardId) => Service | null;
  /** Another card whose program has this port of the machine, or null (K-824). */
  readonly holder?: (port: number, cardId: CardId) => CardId | null;
  readonly log: (text: string) => void;
  /** The address that a door binds; every address of the machine by default. */
  readonly host?: string;
  readonly allows?: (cardId: CardId, port: number) => boolean;
  /** Lets a stream of the version before wait for its card after a start (opening.ts). */
  readonly until?: Until;
}

/** What the next version needs to know of a stream (kept.ts). */
interface DoorStream {
  readonly cardId: CardId;
  readonly service: Service;
}

interface Open {
  readonly port: number;
  readonly server: Server;
  /** The connections of the door, so a closed door ends them and frees its port at once. */
  readonly clients: Set<Socket>;
  problem: string | null;
}

/** Closes the listener and every connection of a door, and resolves once the port is free. */
function closeDoor(door: Open): Promise<void> {
  for (const client of door.clients) if (!goes(client)) cut(client);
  // The callback also comes for a server that never listened (its bind failed), with an error that changes nothing.
  return new Promise((resolve) => door.server.close(() => resolve()));
}

export class LanDoors {
  readonly #open = new Map<CardId, Open>();
  /** The doors that stay closed, because another card has their port. */
  #held: readonly LanDoor[] = [];
  readonly #options: LanDoorOptions;
  /** The sync that runs now: each one waits for the one before, so two never bind the same port. */
  #syncing: Promise<void> = Promise.resolve();
  #stopped = false;

  constructor(options: LanDoorOptions) {
    this.#options = options;
  }

  /**
   * Opens the doors of `wanted` (card and port) and closes every other one. A port that changes reopens its door, and
   * a door that could not bind tries again. Every door that goes closes before a new one binds, so two cards that swap
   * ports in one grant push never meet `EADDRINUSE`.
   */
  sync(wanted: ReadonlyMap<CardId, number>): Promise<void> {
    const run = this.#syncing.then(() => this.#sync(wanted));
    this.#syncing = run.catch(() => {});
    return run;
  }

  async #sync(wanted: ReadonlyMap<CardId, number>): Promise<void> {
    if (this.#stopped) return;
    const closing: Promise<void>[] = [];
    for (const [cardId, door] of this.#open)
      if (wanted.get(cardId) !== door.port || door.problem !== null) {
        this.#open.delete(cardId);
        closing.push(closeDoor(door));
        if (door.problem === null)
          this.#options.log(`the LAN door of ${cardId} on port ${door.port} is closed`);
      }
    await Promise.all(closing);
    if (this.#stopped) return;
    const missing = [...wanted].filter(([cardId]) => !this.#open.has(cardId));
    const before = this.#held;
    this.#held = missing.flatMap(([cardId, port]) => {
      const holder = this.#options.holder?.(port, cardId) ?? null;
      if (holder === null) return [];
      const problem = `the port ${port} of the machine belongs to ${holder}. Choose another lanPort`;
      if (!before.some((each) => each.cardId === cardId && each.problem === problem))
        this.#options.log(`the LAN door of ${cardId} stays closed: ${problem}`);
      return [{ cardId, port, problem, held: true as const }];
    });
    await Promise.all(
      missing
        .filter(([cardId]) => !this.#held.some((each) => each.cardId === cardId))
        .map(([cardId, port]) => this.#listen(cardId, port)),
    );
  }

  list(): readonly LanDoor[] {
    return [
      ...[...this.#open].map(([cardId, door]) => ({ cardId, port: door.port, problem: door.problem })),
      ...this.#held,
    ];
  }

  stop(): void {
    this.#stopped = true;
    for (const door of this.#open.values()) void closeDoor(door);
    this.#open.clear();
  }

  #listen(cardId: CardId, port: number): Promise<void> {
    const clients = new Set<Socket>();
    const server = createServer((client) => {
      if (this.#options.allows?.(cardId, port) === false) {
        client.destroy();
        return;
      }
      clients.add(client);
      onceOver(client, () => clients.delete(client));
      this.#pipe(cardId, client, server);
    });
    const resume = async (info: DoorStream, client: Socket, upstream: Socket) => {
      clients.add(client);
      onceOver(client, () => clients.delete(client));
      const same = () =>
        info.cardId === cardId &&
        this.#options.allows?.(cardId, port) !== false &&
        JSON.stringify(this.#options.localService(cardId)) === JSON.stringify(info.service);
      await this.#options.until?.(() => client.destroyed || same());
      if (same()) stream(server, info, client, upstream);
      else client.destroy();
    };
    const door: Open = { port, server, clients, problem: null };
    this.#open.set(cardId, door);
    return listen(server, { port, host: this.#options.host ?? "0.0.0.0" }, { resume }).then(
      () => this.#options.log(`the LAN door of ${cardId} listens on port ${port}`),
      (error: NodeJS.ErrnoException) => {
        door.problem =
          error.code === "EADDRINUSE" ? `the port ${port} is in use on this machine` : errorText(error);
        this.#options.log(`the LAN door of ${cardId} is closed: ${door.problem}`);
      },
    );
  }

  #pipe(cardId: CardId, client: Socket, server: Server): void {
    const service = this.#options.localService(cardId);
    if (service === null) {
      client.end();
      return;
    }
    const wire = (upstream: Socket) => {
      if (client.destroyed) {
        upstream.destroy();
        return;
      }
      stream(server, { cardId, service } satisfies DoorStream, client, upstream);
      client.resume();
    };
    if (service.kind === "unix") {
      client.pause();
      client.on("error", () => client.destroy());
      void connectSafeUnixSocket(service.path).then(wire, () => client.end());
      return;
    }
    wire(connect({ host: "127.0.0.1", port: service.port }));
  }
}

/** The doors that a grant table asks for: each card with a `lanPort`. */
export function wantedDoors(
  tables: Iterable<{ readonly cardId: CardId; readonly lanPort?: number }>,
): ReadonlyMap<CardId, number> {
  const wanted = new Map<CardId, number>();
  for (const table of tables) if (table.lanPort !== undefined) wanted.set(table.cardId, table.lanPort);
  return wanted;
}
