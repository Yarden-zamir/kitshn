// The managed tunnel points here. The service behind it can keep its loopback listener across a loss of authority.
import { createServer, request, type IncomingMessage, type ServerResponse } from "node:http";
import { connect, createServer as createListener, type Socket } from "node:net";
import { jwtVerify } from "jose";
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
  readonly visitor: Visitor | null;
  readonly rules: AccessRules;
}

/**
 * The server on a port of this machine. Only a shared dev server (`httpHostHeader`) may be on the other loopback address,
 * and no connection to it stays open for the next request: an app of the machine could come back on 127.0.0.1 meanwhile.
 */
const serverOf = ({ httpHostHeader }: Route, port: number) =>
  httpHostHeader ? { ...loopback(port), agent: false as const } : { host: "127.0.0.1", port };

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
) {
  /** Each request and stream that is open now, and whether its visitor may still have it. */
  const active = new Set<{ readonly cardId: CardId; readonly allowed: () => boolean; close(): void }>();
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
  const track = (cardId: CardId, allowed: () => boolean, client: Socket, done: ServerResponse | Socket) => {
    const open = { cardId, allowed, close: () => void (goes(client) || client.destroy()) };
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
    let visitor: Visitor | null = null;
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
        if (team !== access.teamDomain) return null;
      }
    } else {
      visitor =
        typeof token === "string"
          ? await verifyVisitor(access, cardId, { [ACCESS_TOKEN_HEADER]: token }, keys)
          : null;
      admitted = () => admits({ hostname, url, route, visitor });
    }
    const allowed = () => admitted() && leadsTo(hostname, route);
    if (!allowed() || req.socket.destroyed) return null;
    track(cardId, allowed, req.socket, done);
    if (route.httpHostHeader) {
      // The server needs the public name for its links, and to compare it with the origin of a request.
      req.headers["x-forwarded-host"] = hostname;
      req.headers.host = route.httpHostHeader;
    }
    return { hostname, url, route, visitor, rules } satisfies GateStream;
  };
  /** A stream of the version before goes on if its visitor still has it. A login can end before its stream does. */
  const resume = async (passed: GateStream, client: Socket, upstream: Socket) => {
    const { hostname, route, rules } = passed;
    const allowed = () => admits(passed) && leadsTo(hostname, route);
    const ready = () => access.keeps(route.cardId, rules) && allowed();
    await until?.(() => client.destroyed || ready());
    if (!ready()) return client.destroy();
    track(route.cardId, allowed, client, client);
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
      // Without a word from kitshn nobody can be let in, but that is no refusal of this visitor.
      if (grants.authority()) res.writeHead(403);
      else res.writeHead(503, { "retry-after": "10" });
      res.end();
      return;
    }
    const { route } = passed;
    const { service } = route;
    let unixSocket: Socket | null = null;
    if (service.kind === "unix") {
      try {
        unixSocket = await connectSafeUnixSocket(service.path);
      } catch {
        res.writeHead(502);
        res.end();
        return;
      }
    }
    const upstream = request(
      {
        ...(unixSocket !== null
          ? { agent: safeUnixAgent(unixSocket) }
          : serverOf(route, (service as { port: number }).port)),
        method: req.method,
        path: req.url,
        headers: req.headers,
      },
      (answer) => {
        res.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.on("error", () => res.destroy());
        answer.pipe(res);
      },
    );
    upstream.on("error", () => {
      unixSocket?.destroy();
      if (res.headersSent) res.destroy();
      else {
        res.writeHead(502);
        res.end();
      }
    });
    res.once("close", () => {
      upstream.destroy();
      unixSocket?.destroy();
    });
    req.pipe(upstream);
  };
  const server = createServer((req, res) => void forward(req, res).catch(() => res.destroy()));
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
        if (!passed || client.destroyed) {
          client.destroy();
          return;
        }
        const { route } = passed;
        const { service } = route;
        let upstream: Socket;
        if (service.kind === "unix") {
          try {
            upstream = await connectSafeUnixSocket(service.path);
          } catch {
            client.destroy();
            return;
          }
          if (client.destroyed) {
            upstream.destroy();
            return;
          }
        } else {
          upstream = connect(serverOf(route, service.port));
        }
        upstream.on("error", () => client.destroy());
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
  // A change here can take back the token itself, so the visitor has to prove it again.
  const offAccess = access.onChange((changed) => {
    for (const open of active) if (changed.includes(open.cardId)) open.close();
  });
  // The same card can change in something else, and then its streams go on.
  const off = grants.onChange((changed) => {
    for (const open of active) if (changed.includes(open.cardId) && !open.allowed()) open.close();
  });
  return {
    port: address.port,
    stop() {
      offAccess();
      off();
      for (const open of active) open.close();
      listener.close();
      if (isLeaving()) return;
      server.close();
      server.closeAllConnections();
    },
  };
}
