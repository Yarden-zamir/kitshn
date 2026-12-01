// The `compose` machine plugin: Docker Compose apps (`compose-app` cards). By default the app listens on a Unix socket
// in `$KITSHN_SOCKET_DIR`, so no host port is taken (K-607); a recipe may name a free loopback port instead.
import type { CardId } from "@kitshn/core/client";
import { Schema } from "effect";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BackupHook, BackupPath } from "../backup.ts";
import type { MachinePlugin } from "../plugin.ts";
import type { Exposure, Service } from "../protocol.ts";
import { type Runner, must } from "../run.ts";
import { Command, Hostname, Port, Text, cardOf, decode, readJson, writeJson } from "./common.ts";

/** The socket file that a Compose app serves in `$KITSHN_SOCKET_DIR`. */
export const APP_SOCKET = "app.sock";
const MAX_COMPOSE_BYTES = 1024 * 1024;

const DeployInput = Schema.Struct({
  compose: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_COMPOSE_BYTES)),
  /** Values for `${VAR}` in the Compose file. They go to `docker compose` in its environment, never to disk. */
  env: Schema.Record(Schema.String, Schema.String),
  hostname: Hostname,
  /** null: the app serves `$KITSHN_SOCKET_DIR/app.sock`. A port: the app listens on this loopback port. */
  port: Schema.NullOr(Port),
  /** Capability 7: a zero-downtime dump, such as `sqlite3 /data/app.db ".backup /data/dump.db"`. */
  dump: Schema.NullOr(Schema.Struct({ service: Text, command: Command })),
});
const LogsInput = Schema.Struct({ tail: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5000 })) });
const RemoveInput = Schema.Struct({ volumes: Schema.Boolean });

interface AppRecord {
  readonly cardId: CardId;
  readonly hostname: string;
  readonly service: Service;
  readonly dump: { readonly service: string; readonly command: readonly string[] } | null;
}

/** A Compose project name: Docker takes only lowercase, so a card id with uppercase is refused, never folded. */
export function projectOf(cardId: CardId): string {
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(cardId))
    throw new Error(
      `the card id ${cardId} is not a valid Compose project name (lowercase letters, digits, - and _)`,
    );
  return cardId;
}

export interface ComposeOptions {
  readonly data: string;
  readonly runner: Runner;
}

export function composePlugin({ data, runner }: ComposeOptions): MachinePlugin {
  const appsFolder = join(data, "apps");
  const appFolder = (cardId: CardId) => join(appsFolder, cardId);
  const recordFile = (cardId: CardId) => join(appFolder(cardId), "kitshn.json");
  /** K-607: short and fixed in length, so the socket path fits the 104-byte limit of macOS. */
  const socketFolder = (cardId: CardId) =>
    join(data, "s", createHash("sha256").update(cardId).digest("hex").slice(0, 16));
  const record = (cardId: CardId) => readJson<AppRecord | null>(recordFile(cardId), null);
  const records = (): AppRecord[] =>
    existsSync(appsFolder)
      ? readdirSync(appsFolder)
          .map((cardId) => record(cardId as CardId))
          .filter((app) => app !== null)
      : [];
  const compose = (cardId: CardId, ...args: string[]) =>
    ["docker", "compose", "-p", projectOf(cardId), ...args] as const;

  return {
    name: "compose",
    version: "3.0.0",
    exposures: (): Exposure[] =>
      records().map((app) => ({
        kind: "tunnel",
        cardId: app.cardId,
        hostname: app.hostname,
        service: app.service,
      })),
    ops: {
      "compose.deploy": {
        mode: "call",
        level: "control",
        async run(context) {
          const cardId = cardOf(context, "compose.deploy");
          const input = decode(DeployInput, context.input);
          projectOf(cardId);
          const folder = appFolder(cardId);
          const sockets = socketFolder(cardId);
          mkdirSync(folder, { recursive: true });
          mkdirSync(sockets, { recursive: true });
          writeFileSync(join(folder, "compose.yaml"), input.compose);
          const service: Service =
            input.port === null
              ? { kind: "unix", path: join(sockets, APP_SOCKET) }
              : { kind: "port", port: input.port };
          await must(
            runner,
            "docker compose up",
            [...compose(cardId, "-f", "compose.yaml", "up", "-d", "--remove-orphans")],
            {
              cwd: folder,
              env: { ...input.env, KITSHN_SOCKET_DIR: sockets },
            },
          );
          // The record goes last, so a failed `up` leaves no exposure to an app that never came up.
          writeJson(recordFile(cardId), {
            cardId,
            hostname: input.hostname,
            service,
            dump: input.dump,
          } satisfies AppRecord);
          return { service };
        },
      },
      "compose.logs": {
        mode: "call",
        level: "use",
        async run(context) {
          const cardId = cardOf(context, "compose.logs");
          const { tail } = decode(LogsInput, context.input);
          return {
            text: await must(runner, "docker compose logs", [
              ...compose(cardId, "logs", "--no-color", "--tail", String(tail)),
            ]),
          };
        },
      },
      "compose.logs_live": {
        mode: "stream",
        level: "use",
        async run(context, sink) {
          const cardId = cardOf(context, "compose.logs_live");
          await runner.stream(
            [...compose(cardId, "logs", "--no-color", "--follow", "--tail", "100")],
            sink.write,
            sink.signal,
          );
        },
      },
      "compose.remove": {
        mode: "call",
        level: "control",
        async run(context) {
          const cardId = cardOf(context, "compose.remove");
          const { volumes } = decode(RemoveInput, context.input);
          await must(runner, "docker compose down", [
            ...compose(cardId, "down", "--remove-orphans", ...(volumes ? ["--volumes"] : [])),
          ]);
          rmSync(socketFolder(cardId), { recursive: true, force: true });
          // The data folder stays unless the volumes go too.
          if (volumes) rmSync(appFolder(cardId), { recursive: true, force: true });
          else {
            rmSync(recordFile(cardId), { force: true });
            rmSync(join(appFolder(cardId), "compose.yaml"), { force: true });
          }
          return null;
        },
      },
    },
    /** K-1811: the named volumes of the project and its data folder; K-1816: pause only a running app. */
    async backup(cardId): Promise<BackupHook | null> {
      const app = record(cardId);
      if (app === null) return null;
      const listed = await must(runner, "docker volume ls", [
        "docker",
        "volume",
        "ls",
        "-q",
        "--filter",
        `label=com.docker.compose.project=${projectOf(cardId)}`,
      ]);
      const paths: BackupPath[] = listed
        .split("\n")
        .map((name) => name.trim())
        .filter(Boolean)
        .map((volume) => ({ name: `volume-${volume}`, volume }));
      const dataFolder = join(appFolder(cardId), "data");
      if (existsSync(dataFolder)) paths.push({ name: "data", folder: dataFolder });
      const running =
        (
          await must(runner, "docker compose ps", [...compose(cardId, "ps", "-q", "--status", "running")])
        ).trim() !== "";
      return {
        paths,
        stop: [...compose(cardId, "stop")],
        start: [...compose(cardId, "start")],
        ...(app.dump
          ? { dump: [...compose(cardId, "exec", "-T", app.dump.service, ...app.dump.command)] }
          : {}),
        // An app with no running container writes nothing, so it needs no pause.
        ...(running
          ? { quiesce: [...compose(cardId, "pause")], resume: [...compose(cardId, "unpause")] }
          : {}),
      };
    },
  };
}
