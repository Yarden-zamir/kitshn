// The managed tunnel points here. The service behind it can keep its loopback listener across a loss of authority.
import { createServer, request, type IncomingMessage, type ServerResponse } from "node:http";
import { connect, type Socket } from "node:net";
import { jwtVerify } from "jose";
import type { CardId } from "@kitshn/core/client";
import { connectSafeUnixSocket, loopback, safeUnixAgent } from "./apphost.ts";
import {
  type AccessTable,
  type GrantTable,
  accessKeys,
  verifyVisitor,
  ACCESS_TOKEN_HEADER,
} from "./grants.ts";
import { withoutAccessCookie } from "./link.ts";
import { T3_MCP_POST_PATHS, type Exposure } from "./protocol.ts";

type Route = Extract<Exposure, { kind: "tunnel" }> & { readonly plugin: string };
type Routes = () => readonly Route[];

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
) {
  const active = new Map<Socket, Set<CardId>>();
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
   * K-1116: the HTTPS address of a Site that a visitor opened over plain HTTP, which Cloudflare names in
   * `X-Forwarded-Proto`; else null. An app may take HTTP from a device, and a home network does not pass this gate.
   */
  const secureAddress = (req: IncomingMessage) => {
    if (req.headers["x-forwarded-proto"] !== "http") return null;
    const found = routeOf(req);
    return found?.route.plugin === "site" ? `https://${found.hostname}${req.url ?? "/"}` : null;
  };
  const authorize = async (req: IncomingMessage) => {
    const found = routeOf(req);
    if (!found) return null;
    const { hostname, accepted, route } = found;
    const { cardId } = route;
    const token = req.headers[ACCESS_TOKEN_HEADER];
    const rule = pathRule(access, cardId, hostname, req.url ?? "");
    if (rule) {
      // No path application grants a general tunnel or WebSocket session.
      if (req.headers.upgrade || req.method === "CONNECT") return null;
      const cookie = withoutAccessCookie(req.headers.cookie ?? "");
      if (cookie) req.headers.cookie = cookie;
      else delete req.headers.cookie;
      for (const key of Object.keys(req.headers)) if (key.startsWith("cf-access-")) delete req.headers[key];
      if (rule.aud === null) {
        if (req.method !== "GET" && req.method !== "HEAD") {
          const grant = grants.get(cardId);
          const protocolMethod =
            (req.method === "POST" && T3_MCP_POST_PATHS.includes(rule.path)) ||
            (req.method === "DELETE" && rule.path === "/mcp");
          if (
            !protocolMethod ||
            !rule.t3McpSite ||
            !grant?.capabilities?.includes("external:t3") ||
            !grant.tunnelHosts?.includes(rule.t3McpSite) ||
            !pairedT3Host(accepted, route, hostname, rule.t3McpSite)
          )
            return null;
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
        if (team !== access.teamDomain || pathRule(access, cardId, hostname, req.url ?? "")?.aud !== rule.aud)
          return null;
      }
    } else {
      const visitor =
        typeof token === "string"
          ? await verifyVisitor(access, cardId, { [ACCESS_TOKEN_HEADER]: token }, keys)
          : null;
      if (
        !grants.check(cardId, grants.resolve(visitor), "view").allowed ||
        pathRule(access, cardId, hostname, req.url ?? "")
      )
        return null;
    }
    if (!grants.get(cardId)?.tunnelHosts?.includes(hostname)) return null;
    if (!routes().some((item) => JSON.stringify(item) === JSON.stringify(route))) return null;
    const socket = req.socket;
    if (!active.has(socket)) {
      active.set(socket, new Set());
      socket.once("close", () => active.delete(socket));
    }
    active.get(socket)!.add(cardId);
    if (route.httpHostHeader) {
      // The server needs the public name for its links, and to compare it with the origin of a request.
      req.headers["x-forwarded-host"] = hostname;
      req.headers.host = route.httpHostHeader;
    }
    return route;
  };
  const forward = async (req: IncomingMessage, res: ServerResponse) => {
    const location = secureAddress(req);
    if (location) {
      res.writeHead(308, { location });
      res.end();
      return;
    }
    const route = await authorize(req);
    if (!route) {
      // Without a word from kitshn nobody can be let in, but that is no refusal of this visitor.
      if (grants.authority()) res.writeHead(403);
      else res.writeHead(503, { "retry-after": "10" });
      res.end();
      return;
    }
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
  server.on("upgrade", (req: IncomingMessage, client: Socket, head: Buffer) => {
    client.on("error", () => client.destroy());
    const location = secureAddress(req);
    if (location) {
      client.end(`HTTP/1.1 308 Permanent Redirect\r\nLocation: ${location}\r\nConnection: close\r\n\r\n`);
      return;
    }
    void authorize(req)
      .then(async (route) => {
        if (!route || client.destroyed) {
          client.destroy();
          return;
        }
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
        client.pipe(upstream).pipe(client);
      })
      .catch(() => client.destroy());
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No port for tunnel access checks.");
  const closeChanged = (changed: readonly CardId[]) => {
    for (const [socket, cards] of active) if (changed.some((id) => cards.has(id))) socket.destroy();
  };
  const offAccess = access.onChange(closeChanged);
  const off = grants.onChange(closeChanged);
  return {
    port: address.port,
    stop() {
      offAccess();
      off();
      for (const socket of active.keys()) socket.destroy();
      server.close();
    },
  };
}
