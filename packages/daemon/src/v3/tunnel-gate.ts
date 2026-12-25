// The managed tunnel points here. The service behind it can keep its loopback listener across a loss of authority.
import { STATUS_CODES, createServer, request, type IncomingMessage, type ServerResponse } from "node:http";
import { connect, createServer as createListener, type Socket } from "node:net";
import { type JWTPayload, decodeJwt, jwtVerify } from "jose";
import type { CardId } from "@kitshn/core/client";
import { Requests, goes, isLeaving, stream, listen } from "../kept.ts";
import { connectSafeUnixSocket, loopback, safeUnixAgent } from "./apphost.ts";
import {
  type AccessRules,
  type AccessTable,
  type GrantTable,
  type Visitor,
  accessKeys,
  verifyVisitor,
  visitorAgain,
  ACCESS_TOKEN_HEADER,
} from "./grants.ts";
import { withoutAccessCookie } from "./link.ts";
import type { Until } from "./opening.ts";
import { T3_MCP_POST_PATHS, type Exposure } from "./protocol.ts";

type Route = Extract<Exposure, { kind: "tunnel" }> & { readonly plugin: string };
type Routes = () => readonly Route[];

/** Who got a stream, and through which address. The next version of the daemon checks it again (kept.ts). */
interface GateStream {
  readonly hostname: string;
  readonly url: string;
  readonly route: Route;
  visitor: Visitor | null;
  /** The verified token of the visitor, to ask again when the logins of the card change. */
  readonly login?: JWTPayload | null;
  rules: AccessRules;
}

/** This many failures a minute get a line in the log, so an app that is down does not fill it. */
const LOGGED_A_MINUTE = 5;
const codeOf = (error: unknown) => (error as { code?: string } | null)?.code ?? "no code";

/**
 * The server on a port of this machine. Only a shared dev server (`httpHostHeader`) may be on the other loopback address.
 * No connection stays open for the next request: the app could close it just then, and nobody can send a `POST` again.
 */
const serverOf = ({ httpHostHeader }: Route, port: number) => ({
  ...(httpHostHeader ? loopback(port) : { host: "127.0.0.1", port }),
  agent: false as const,
});

// T3 publishes the site and its optional MCP host together on one port.
// The first-route fallback for extra card addresses cannot prove this pair.
function pairedT3Host(routes: readonly Route[], route: Route, hostname: string, site: string) {
  const { service } = route;
  return (
    route.plugin === "t3" &&
    route.hostname === hostname &&
    hostname !== site &&
    !route.httpHostHeader &&
    service.kind === "port" &&
    routes.some(
      (other) =>
        other.plugin === "t3" &&
        other.cardId === route.cardId &&
        other.hostname === site &&
        !other.httpHostHeader &&
        other.service.kind === "port" &&
        other.service.port === service.port,
    )
  );
}

// Match only canonical origin paths. The proxy forwards the original URL, so no
// decoding or normalization can turn a public path into a different upstream route.
function pathRule(access: AccessTable, cardId: CardId, hostname: string, url: string) {
  const path = url.split("?", 1)[0]!;
  if (
    !/^\/[A-Za-z0-9._~/-]+$/.test(path) ||
    path.includes("//") ||
    path.split("/").some((part) => part === "." || part === "..")
  )
    return;
  return access
    .paths(cardId)
    .find(
      (rule) =>
        rule.hostname === hostname &&
        (rule.path.endsWith("/*")
          ? path.startsWith(rule.path.slice(0, -1))
          : path === rule.path || (rule.aud !== null && path.startsWith(rule.path + "/"))),
    );
}

export async function tunnelGate(
  grants: GrantTable,
  access: AccessTable,
  routes: Routes,
  port: number,
  keys = accessKeys,
  until?: Until,
  log: (line: string) => void = () => {},
) {
  /** Each request and stream that is open now, and whether its visitor may still have it. */
  const active = new Set<{
    readonly passed: GateStream;
    readonly allowed: () => boolean;
    readonly client: Socket;
    readonly close: (why: string) => void;
  }>();
  let logged = { since: -Infinity, lines: 0 };
  /** Says why a request got no answer of its app, or only a part. No address and no visitor. */
  const failed = (method: string | undefined, route: Route, why: string) => {
    if (performance.now() - logged.since > 60_000) logged = { since: performance.now(), lines: 0 };
    logged.lines += 1;
    if (logged.lines > LOGGED_A_MINUTE) return;
    const last = logged.lines === LOGGED_A_MINUTE ? " (no more lines in this minute)" : "";
    log(`tunnel gate: ${method ?? "GET"} to an app of ${route.plugin}: ${why}${last}`);
  };
  /** Without a word from kitshn nobody can be let in, but that is no refusal of this visitor. */
  const refusal = () => (grants.authority() ? 403 : 503);
  const answer = (res: ServerResponse, status: number) => {
    res.writeHead(status, status === 503 ? { "retry-after": "10" } : {});
    res.end();
  };
  /** The answer to an upgrade that did not become a stream. */
  const decline = (client: Socket, status: number) =>
    client.end(
      `HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`,
    );
  const routeOf = (req: IncomingMessage) => {
    const hostname = req.headers.host?.split(":")[0]?.toLowerCase();
    if (!hostname || !grants.authority()) return null;
    // Extra addresses on the card share its first accepted service. The Worker owns the hostname map.
    const accepted = routes();
    const available = accepted.filter((item) => grants.get(item.cardId)?.tunnelHosts?.includes(hostname));
    const route = available.find((item) => item.hostname.toLowerCase() === hostname) ?? available[0];
    return route ? { hostname, accepted, route } : null;
  };
  /**
   * After a start, a request waits for the policy, and for the app or the plugin behind it to name its address again.
   * False: the caller left meanwhile.
   */
  const opened = async (req: IncomingMessage) => {
    await until?.(() => req.socket.destroyed || routeOf(req) !== null);
    return !req.socket.destroyed;
  };
  /**
   * K-1116: the HTTPS address of a Site that a visitor opened over plain HTTP, which Cloudflare names in
   * `X-Forwarded-Proto`; else null. An app may take HTTP from a device, and a home network does not pass this gate.
   */
  const secureAddress = (req: IncomingMessage) => {
    if (req.headers["x-forwarded-proto"] !== "http") return null;
    const found = routeOf(req);
    return found?.route.plugin === "site" ? `https://${found.hostname}${req.url ?? "/"}` : null;
  };
  const leadsTo = (hostname: string, route: Route) =>
    grants.get(route.cardId)?.tunnelHosts?.includes(hostname) === true &&
    routes().some((item) => JSON.stringify(item) === JSON.stringify(route));
  const admits = ({ hostname, url, route: { cardId }, visitor }: Omit<GateStream, "rules">) =>
    !pathRule(access, cardId, hostname, url) && grants.check(cardId, grants.resolve(visitor), "view").allowed;
  const track = (
    passed: GateStream,
    allowed: () => boolean,
    client: Socket,
    done: ServerResponse | Socket,
    method?: string,
  ) => {
    const close = (why: string) => {
      if (goes(client) || client.destroyed) return;
      // One policy can change both tables, and the first one ended it.
      if ("headersSent" in done && done.writableEnded) return;
      // The connection has more requests than this one, and its visitor can still get an answer.
      if ("headersSent" in done && !done.headersSent) answer(done, refusal());
      else client.destroy();
      failed(method, passed.route, why);
    };
    const open = { passed, allowed, client, close };
    active.add(open);
    done.once("close", () => active.delete(open));
  };
  /** `done` is what closes when the request ends. */
  const authorize = async (req: IncomingMessage, done: ServerResponse | Socket) => {
    const found = routeOf(req);
    if (!found) return null;
    const { hostname, accepted, route } = found;
    const { cardId } = route;
    const token = req.headers[ACCESS_TOKEN_HEADER];
    const url = req.url ?? "";
    const rules = access.rulesOf(cardId);
    const passed: GateStream = { hostname, url, route, visitor: null, rules };
    const ruleNow = () => pathRule(access, cardId, hostname, url);
    const rule = ruleNow();
    let admitted = () => JSON.stringify(ruleNow()) === JSON.stringify(rule);
    if (rule) {
      // No path application grants a general tunnel or WebSocket session.
      if (req.headers.upgrade || req.method === "CONNECT") return null;
      const cookie = withoutAccessCookie(req.headers.cookie ?? "");
      if (cookie) req.headers.cookie = cookie;
      else delete req.headers.cookie;
      for (const key of Object.keys(req.headers)) if (key.startsWith("cf-access-")) delete req.headers[key];
      if (rule.aud === null) {
        if (req.method !== "GET" && req.method !== "HEAD") {
          const protocolMethod =
            (req.method === "POST" && T3_MCP_POST_PATHS.includes(rule.path)) ||
            (req.method === "DELETE" && rule.path === "/mcp");
          const { t3McpSite } = rule;
          if (!protocolMethod || !t3McpSite || !pairedT3Host(accepted, route, hostname, t3McpSite))
            return null;
          const same = admitted;
          admitted = () => {
            const grant = grants.get(cardId);
            return (
              same() &&
              grant?.capabilities?.includes("external:t3") === true &&
              grant.tunnelHosts?.includes(t3McpSite) === true
            );
          };
        }
      } else {
        const team = access.teamDomain;
        if (!team || typeof token !== "string") return null;
        const verified = await jwtVerify(token, keys(team), {
          issuer: "https://" + team,
          audience: rule.aud,
          requiredClaims: ["exp"],
        }).catch(() => null);
        if (!verified || (Array.isArray(verified.payload.aud) && verified.payload.aud.length !== 1))
          return null;
        req.headers[ACCESS_TOKEN_HEADER] = token;
        const same = admitted;
        const { exp } = verified.payload;
        admitted = () => same() && team === access.teamDomain && exp! > Date.now() / 1000;
      }
    } else {
      if (typeof token === "string") {
        const visitor = await verifyVisitor(access, cardId, { [ACCESS_TOKEN_HEADER]: token }, keys);
        Object.assign(passed, { visitor, login: visitor && decodeJwt(token), rules: access.rulesOf(cardId) });
      }
      admitted = () => admits(passed);
    }
    const allowed = () => admitted() && leadsTo(hostname, route);
    if (!allowed() || req.socket.destroyed) return null;
    track(passed, allowed, req.socket, done, req.method);
    if (route.httpHostHeader) {
      // The server needs the public name for its links, and to compare it with the origin of a request.
      req.headers["x-forwarded-host"] = hostname;
      req.headers.host = route.httpHostHeader;
    }
    return passed;
  };
  /** A stream of the version before goes on if its visitor still has it. A login can end before its stream does. */
  const resume = async (passed: GateStream, client: Socket, upstream: Socket) => {
    const { hostname, route, rules } = passed;
    const allowed = () => admits(passed) && leadsTo(hostname, route);
    const ready = () => access.keeps(route.cardId, rules) && allowed();
    await until?.(() => client.destroyed || ready());
    if (!ready()) return client.destroy();
    track(passed, allowed, client, client);
    stream(listener, passed, client, upstream);
  };
  const forward = async (req: IncomingMessage, res: ServerResponse) => {
    if (!(await opened(req))) return;
    const location = secureAddress(req);
    if (location) {
      res.writeHead(308, { location });
      res.end();
      return;
    }
    const passed = await authorize(req, res);
    if (!passed) {
      answer(res, refusal());
      return;
    }
    const { route } = passed;
    const { service } = route;
    let unixSocket: Socket | null = null;
    if (service.kind === "unix") {
      try {
        unixSocket = await connectSafeUnixSocket(service.path);
      } catch (error) {
        answer(res, 502);
        failed(req.method, route, `it does not take a connection (${codeOf(error)})`);
        return;
      }
      // The access can end while it connects.
      if (res.writableEnded || res.destroyed) return void unixSocket.destroy();
    }
    let reply: IncomingMessage | undefined;
    const broken = (error: unknown) => {
      unixSocket?.destroy();
      // Whoever has the whole answer needs nothing more, whatever the app does then.
      if (reply?.complete || res.writableEnded || res.destroyed) return;
      failed(
        req.method,
        route,
        `it closed ${reply ? "in the middle of its answer" : "without an answer"} (${codeOf(error)})`,
      );
      if (res.headersSent) res.destroy();
      else answer(res, 502);
    };
    const upstream = request(
      {
        ...(unixSocket !== null
          ? { agent: safeUnixAgent(unixSocket) }
          : serverOf(route, (service as { port: number }).port)),
        method: req.method,
        path: req.url,
        headers: req.headers,
      },
      (came) => {
        // The gate may have ended this request meanwhile.
        if (res.headersSent) return void came.destroy();
        reply = came;
        // These two are about the connection to the app, and not about the one of the visitor.
        const { connection: _connection, "keep-alive": _keepAlive, ...headers } = came.headers;
        res.writeHead(came.statusCode ?? 502, headers);
        // Else the head waits for the first byte of the body.
        res.flushHeaders();
        came.on("error", broken);
        came.pipe(res);
      },
    );
    upstream.on("error", broken);
    res.once("close", () => {
      upstream.destroy();
      unixSocket?.destroy();
      // The rest of the body has to go before the next request on this connection can come.
      req.unpipe(upstream);
      req.resume();
    });
    req.pipe(upstream);
  };
  const server = createServer(
    (req, res) =>
      void forward(req, res).catch((error: unknown) => {
        log(`tunnel gate: a request failed in the gate (${codeOf(error)})`);
        if (res.headersSent) res.destroy();
        else answer(res, 502);
      }),
  );
  // `cloudflared` uses an idle connection again for up to 90 s. With the default of 5 s, a request that
  // arrives while this end closes fails with 502.
  server.keepAliveTimeout = 120_000;
  server.on("upgrade", async (req: IncomingMessage, client: Socket, head: Buffer) => {
    client.on("error", () => client.destroy());
    if (!(await opened(req))) return;
    const location = secureAddress(req);
    if (location) {
      client.end(`HTTP/1.1 308 Permanent Redirect\r\nLocation: ${location}\r\nConnection: close\r\n\r\n`);
      return;
    }
    void authorize(req, client)
      .then(async (passed) => {
        if (client.destroyed) return;
        if (!passed) return void decline(client, refusal());
        const { route } = passed;
        const { service } = route;
        let upstream: Socket;
        if (service.kind === "unix") {
          try {
            upstream = await connectSafeUnixSocket(service.path);
          } catch (error) {
            decline(client, 502);
            failed(req.method, route, `it does not take a connection (${codeOf(error)})`);
            return;
          }
          if (client.destroyed) {
            upstream.destroy();
            return;
          }
        } else {
          upstream = connect(serverOf(route, service.port));
        }
        upstream.on("error", (error) => {
          if (upstream.bytesRead > 0 || client.destroyed || goes(client)) return client.destroy();
          decline(client, 502);
          failed(req.method, route, `it closed without an answer (${codeOf(error)})`);
        });
        upstream.on("close", () => client.destroy());
        client.once("close", () => upstream.destroy());
        const lines = [`GET ${req.url} HTTP/1.1`];
        for (const [key, value] of Object.entries(req.headers))
          for (const item of [value].flat()) lines.push(`${key}: ${item}`);
        upstream.write(lines.join("\r\n") + "\r\n\r\n");
        if (head.length) upstream.write(head);
        stream(listener, passed, client, upstream);
      })
      .catch(() => client.destroy());
  });
  // The HTTP server never listens itself, so an update can keep the socket (kept.ts).
  const requests = new Requests(server);
  const listener = createListener((socket) => {
    socket.on("error", () => socket.destroy());
    server.emit("connection", socket);
  });
  await listen(listener, { host: "127.0.0.1", port }, { requests, resume });
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("No port for tunnel access checks.");
  // A change here can take back the login itself, so it has to count under the new rules too. Not each change is one:
  // after a start, kitshn first sends the logins without the proof of passkeys, and a moment later with it.
  const offAccess = access.onChange((changed) => {
    for (const { passed, allowed, close } of active) {
      const { cardId } = passed.route;
      if (!changed.includes(cardId)) continue;
      passed.visitor = passed.login ? visitorAgain(access, cardId, passed.login) : null;
      passed.rules = access.rulesOf(cardId);
      if (!allowed()) close("the logins of the card changed");
    }
  });
  // The same card can change in something else, and then its streams go on.
  const off = grants.onChange((changed) => {
    for (const { passed, allowed, close } of active)
      if (changed.includes(passed.route.cardId) && !allowed()) close("the access to the card changed");
  });
  return {
    port: address.port,
    stop() {
      offAccess();
      off();
      for (const { client } of active) if (!goes(client)) client.destroy();
      listener.close();
      if (isLeaving()) return;
      server.close();
      server.closeAllConnections();
    },
  };
}
