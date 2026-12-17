import {
  type CardId,
  type GatewayClaim,
  type GatewayConfig,
  validateGatewayClaims,
  validateGatewayRoute,
} from "@kitshn/core/client";
import { Schema } from "effect";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import { APP_SOCKET, appSocketFolder, connectSafeUnixSocket } from "./apphost.ts";
import { siteSocketOf } from "./plugins/site.ts";
import type { PolicyView, Service } from "./protocol.ts";
import { renderGatedGateway } from "./routing.ts";

const command = Schema.Array(Schema.String.check(Schema.isMinLength(1))).check(Schema.isMinLength(1));
const decode = Schema.decodeUnknownSync(
  Schema.Struct({
    scope: Schema.JsonObject,
    directory: Schema.String,
    validate: command,
    reload: command,
    targets: Schema.Array(
      Schema.Struct({
        cardId: Schema.String,
        placeId: Schema.String,
        endpoint: Schema.Union([Schema.Literal("http"), Schema.Int]),
        target: Schema.Union([
          Schema.Literal("local"),
          Schema.Struct({ host: Schema.String, port: Schema.Int }),
        ]),
        offline: Schema.optionalKey(Schema.Boolean),
      }),
    ),
  }),
  { onExcessProperty: "error" },
);

function gatewayConfig(file: string) {
  if (!file.startsWith("/") || statSync(file).mode & 0o022)
    throw new Error("Expected a private absolute gateway config path");
  const config = decode(JSON.parse(readFileSync(file, "utf8")));
  const scope = config.scope as unknown as GatewayConfig;
  validateGatewayClaims(scope, []);
  const dir = statSync(config.directory);
  if (
    !/^[/][a-zA-Z0-9_./-]+$/.test(config.directory) ||
    !dir.isDirectory() ||
    dir.mode & 0o022 ||
    !config.validate[0]!.startsWith("/") ||
    !config.reload[0]!.startsWith("/")
  )
    throw new Error("Expected a private gateway directory and absolute command paths");
  return { ...config, scope };
}

type Config = ReturnType<typeof gatewayConfig>;
type Route = {
  claim: GatewayClaim;
  cardId: CardId;
  placeId: CardId;
  local: boolean;
  blocked: boolean;
  until: number;
};
type Local = (id: CardId) => Service | null;

function resolveRoutes(config: Config, machine: CardId, view: PolicyView | null, lease: number): Route[] {
  if (!view || view.revoked === null) return [];
  const rows = view.tables.find((table) => table.cardId === machine)?.gatewayRoutes ?? [];
  const routes = rows.flatMap(({ cardId, placeId, routes, offlineUntil }) =>
    routes.map((route) => {
      validateGatewayRoute(route);
      const endpoint = route.kind === "http" ? "http" : route.port;
      const matches = config.targets.filter(
        (t) => t.cardId === cardId && t.placeId === placeId && t.endpoint === endpoint,
      );
      const mapping = matches.length === 1 ? matches[0] : undefined;
      const local = mapping?.target === "local";
      const blocked = !mapping || (local && (placeId !== machine || route.kind !== "http"));
      // The gated renderer substitutes a Unix socket. A blocked claim reserves its exact
      // host or path without a listener, so a broader rule cannot receive those requests.
      const target = mapping && mapping.target !== "local" ? mapping.target : { host: "localhost", port: 1 };
      const deadline = offlineUntil === null ? Infinity : (offlineUntil ?? lease);
      return {
        claim: { ...route, target },
        cardId,
        placeId,
        local,
        blocked,
        until: mapping?.offline === true ? deadline : Math.min(lease, deadline),
      };
    }),
  );
  validateGatewayClaims(
    config.scope,
    routes.map((r) => r.claim),
  );
  return routes;
}

function relay(path: string, route: Route, now: () => number, local: Local) {
  if (route.blocked)
    return { path, expired: false, close() {}, renew(_until: number) {}, enable() {}, async listen() {} };
  let enabled = false,
    closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const sockets = new Set<Socket>();
  function allowed() {
    const time = now();
    return enabled && !closed && time < route.until;
  }
  function track(socket: Socket) {
    sockets.add(socket);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => sockets.delete(socket));
  }
  const server = createServer((client) => {
    if (!allowed()) return client.destroy();
    track(client);
    async function bridge() {
      const service = route.local ? local(route.cardId) : null;
      if (route.local && service?.kind !== "unix") throw new Error("Local app socket unavailable");
      const upstream =
        service?.kind === "unix" ? await connectSafeUnixSocket(service.path) : connect(route.claim.target);
      track(upstream);
      if (client.destroyed || !allowed()) {
        client.destroy();
        upstream.destroy();
        return;
      }
      for (const [from, to] of [
        [client, upstream],
        [upstream, client],
      ] as const) {
        from.once("close", () => to.destroy());
        from.on("data", (chunk) => {
          if (!allowed()) return from.destroy();
          if (!to.write(chunk)) from.pause();
        });
        to.on("drain", () => from.resume());
        from.on("end", () => to.end());
      }
    }
    void bridge().catch(() => client.destroy());
  });
  function close() {
    closed = true;
    clearTimeout(timer);
    if (server.listening) server.close();
    for (const socket of sockets) socket.destroy();
  }
  function renew(until: number) {
    clearTimeout(timer);
    route.until = until;
    if (closed || until === Infinity) return;
    const remaining = until - now();
    if (remaining <= 0) close();
    else if (!closed && until === route.until)
      timer = setTimeout(() => renew(route.until), Math.min(remaining, 2_147_483_647));
  }
  return {
    path,
    close,
    renew,
    get expired() {
      return closed || now() >= route.until;
    },
    enable() {
      enabled = true;
    },
    listen: () =>
      new Promise<void>((resolve, reject) => {
        server.on("error", (error) => {
          close();
          reject(error);
        });
        server.listen(path, () => {
          if (closed) close();
          else
            try {
              chmodSync(path, 0o660);
            } catch (error) {
              close();
              reject(error);
              return;
            }
          resolve();
        });
      }),
  };
}

async function run(argv: readonly string[]) {
  await promisify(execFile)(argv[0]!, argv.slice(1), { timeout: 15000, killSignal: "SIGKILL" });
}

class Gateway {
  #gates: ReturnType<typeof relay>[] = [];
  #key: string | null = null;
  #pending = Promise.resolve();
  #stopped = false;
  constructor(
    private readonly config: Config,
    private readonly machine: CardId,
    private readonly now: () => number,
    private readonly local: Local,
    private readonly log: (message: string) => void,
  ) {}

  #close() {
    for (const gate of this.#gates) gate.close();
    this.#gates = [];
    this.#key = null;
  }
  expire() {
    for (const gate of this.#gates) if (gate.expired) gate.close();
  }
  stop() {
    this.#stopped = true;
    this.#close();
  }

  // Revoke synchronously, even while a previous validation or reload is still outstanding.
  async apply(view: PolicyView | null, lease: number) {
    if (this.#stopped) return;
    let routes: Route[];
    try {
      routes = resolveRoutes(this.config, this.machine, view, lease);
    } catch (error) {
      this.#close();
      throw error;
    }
    const key = JSON.stringify(
      routes.map(({ claim, cardId, placeId, local, blocked }) => [claim, cardId, placeId, local, blocked]),
    );
    if (this.#key === key && !this.#gates.some((g) => g.expired)) {
      this.#gates.forEach((gate, i) => gate.renew(routes[i]!.until));
      return this.#pending;
    }
    this.#close();
    for (const route of routes)
      if (route.blocked)
        this.log(
          `Gateway route closed for ${route.cardId} on ${route.placeId}. Configure one valid mapping for ${route.claim.kind === "http" ? "HTTP" : "TCP " + route.claim.port}.`,
        );
    const { directory, scope, validate, reload } = this.config;
    const gates = routes.map((route) =>
      relay(join(directory, randomUUID().replaceAll("-", "") + ".sock"), route, this.now, this.local),
    );
    this.#gates = gates;
    this.#key = key;
    const current = () => this.#gates === gates;
    this.#pending = this.#pending
      .catch(() => {})
      .then(async () => {
        if (!current()) return;
        const fragments = renderGatedGateway(
          scope,
          routes.map((r) => r.claim),
          new Map(routes.map((r, i) => [r.claim, gates[i]!.path])),
        );
        await Promise.all(gates.map((g) => g.listen()));
        if (!current()) return;
        function publish(empty: boolean) {
          for (const name of ["http", "stream"] as const) {
            if (name === "stream" && scope.provider === "caddy") continue;
            const file = join(directory, name + ".conf");
            const temp = file + "." + randomUUID();
            writeFileSync(temp, (empty ? "" : fragments[name]) + "\n", { flag: "wx", mode: 0o640 });
            renameSync(temp, file);
          }
        }
        publish(false);
        try {
          await run(validate);
        } catch (error) {
          // Leave a valid empty include for independent proxy restarts. All predecessor sockets are closed.
          publish(true);
          throw error;
        }
        if (!current()) return;
        await run(reload);
        if (current())
          gates.forEach((gate, i) => {
            gate.renew(routes[i]!.until);
            gate.enable();
          });
      })
      .catch((error) => {
        if (current()) this.#close();
        throw error;
      });
    return this.#pending;
  }
}

export function configuredGateway(
  file: string | undefined,
  machine: CardId,
  data: string,
  now: () => number,
  service: Local,
  log: (message: string) => void = () => {},
) {
  if (!file) return;
  return new Gateway(
    gatewayConfig(file),
    machine,
    now,
    (id) => {
      const app = service(id);
      if (app?.kind !== "unix") return null;
      return app.path === join(appSocketFolder(data, id), APP_SOCKET) || app.path === siteSocketOf(data, id)
        ? app
        : null;
    },
    log,
  );
}
