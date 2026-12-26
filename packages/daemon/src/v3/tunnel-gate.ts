// The managed tunnel points here. The service behind it can keep its loopback listener across a loss of authority.
import {
  STATUS_CODES,
  createServer,
  request,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { connect, createServer as createListener, type Socket } from "node:net";
import { type JWTPayload, decodeJwt, jwtVerify } from "jose";
import type { CardId } from "@kitshn/core/client";
import { pages, visitorHeaders, visitorHtml, wantsPage } from "@kitshn/edge/visitor-page";
import { cut, endTogether, onceOver } from "../ends.ts";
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

/** How the visitor of a request or a stream hears that it ends. */
interface Ending {
  /** Whether a part of the answer is out already. */
  readonly begun: () => boolean;
  readonly refuse: () => void;
  /** The person behind a verified login. */
  person?: Visitor;
}

/** Headers of one connection. Node reads and writes `Transfer-Encoding` itself, so a body keeps its frame. */
const HOP = ["connection", "keep-alive", "proxy-connection", "te", "trailer", "upgrade"];
/** `Connection` can name more of them. But a visitor writes it too, and must not take away what an app trusts. */
const STAYS =
  /^(host|content-length|transfer-encoding|forwarded|x-real-ip|true-client-ip|(cf|x-forwarded|x-kitshn)-.*)$/;
function endToEnd(headers: IncomingHttpHeaders) {
  const named = (headers.connection ?? "").toLowerCase().split(",");
  const gone = new Set([...HOP, ...named.map((name) => name.trim()).filter((name) => !STAYS.test(name))]);
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !gone.has(name)));
}

/** What the app gets. The request keeps its own host, which a page for the visitor names. */
const toApp = (headers: IncomingHttpHeaders, { hostname, route }: GateStream) =>
  endToEnd(
    route.httpHostHeader
      ? // The server needs the public name for its links, and to compare it with the origin of a request.
        { ...headers, "x-forwarded-host": hostname, host: route.httpHostHeader }
      : headers,
  );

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
  /** The cards that changed in this turn, and whether their logins did. */
  const changes = new Map<CardId, boolean>();
  let logged = { since: -Infinity, lines: 0 };
  const say = (line: string) => {
    if (performance.now() - logged.since > 60_000) logged = { since: performance.now(), lines: 0 };
    logged.lines += 1;
    if (logged.lines > LOGGED_A_MINUTE) return;
    const last = logged.lines === LOGGED_A_MINUTE ? " (no more lines in this minute)" : "";
    log(`tunnel gate: ${line}${last}`);
  };
  /** Says why a request got no answer of its app, or only a part. No address and no visitor. */
  const failed = (method: string | undefined, route: Route, why: string) =>
    say(`${method ?? "GET"} to an app of ${route.plugin}: ${why}`);
  /** Without a word from kitshn nobody can be let in, but that is no refusal of this visitor. */
  const refusal = () => (grants.authority() ? 403 : 503);
  /** The page of a refused person. A login that is too old for the passkey rules opens the app again once it is new. */
  const refusedPage = (req: IncomingMessage, url: URL, person: Visitor | undefined, stale: boolean) => {
    const cardId = routeOf(req)?.route.cardId;
    const old =
      cardId !== undefined &&
      person?.passkey === false &&
      grants.check(cardId, { ...person, passkey: true }, "view").allowed;
    return old
      ? pages.oldLogin(url, person.externalId, "access")
      : pages.private(url, person?.externalId ?? null, { how: "access", stale });
  };
  /** Only a browser gets a page. A program gets the bare status. `stale`: the request came with a login. */
  const answer = (
    req: IncomingMessage,
    res: ServerResponse,
    status: number,
    person?: Visitor,
    stale = false,
  ) => {
    const headers = status === 503 ? { "retry-after": "10" } : {};
    // Not relative to the host: a path that starts with `//` would name another one.
    const address = `https://${req.headers.host}${req.url}`;
    const header = (name: string) => [req.headers[name]].flat()[0] ?? null;
    const parses = req.url?.startsWith("/") && URL.canParse(address);
    if (!parses || !wantsPage(req.method, header)) {
      res.writeHead(status, headers);
      res.end();
      return;
    }
    const url = new URL(address);
    const shown =
      status === 403
        ? refusedPage(req, url, person, stale)
        : status === 503
          ? pages.broken("kitshn cannot check now who may open this.")
          : pages.offline("The app at this address does not answer.");
    const body = visitorHtml(url.hostname, shown);
    res.writeHead(status, {
      ...headers,
      ...visitorHeaders(shown),
      "cache-control": "private, no-store",
      vary: "Accept, Sec-Fetch-Mode, Sec-Fetch-Dest",
      "content-length": Buffer.byteLength(body),
    });
    res.end(req.method === "HEAD" ? undefined : body);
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
    { begun, refuse }: Ending,
    method?: string,
  ) => {
    let over = false;
    const close = (why: string) => {
      // A stream can still carry the last bytes of a visitor who left.
      if (over || goes(client) || (client.destroyed && done !== client)) return;
      over = true;
      // The connection has more requests than this one, and its visitor can still get an answer.
      if (begun() || client.destroyed) cut(client);
      else refuse();
      failed(method, passed.route, why);
    };
    const open = { passed, allowed, client, close };
    active.add(open);
    const gone = () => active.delete(open);
    if (done === client) onceOver(client, gone);
    else done.once("close", gone);
  };
  /** Takes the login of the visitor under the rules of now. False: it had one, and that does not count any more. */
  const again = (passed: GateStream) => {
    const { cardId } = passed.route;
    const visitor = passed.login ? visitorAgain(access, cardId, passed.login) : null;
    // Also on a public card: the app got the request with this login.
    if (visitor === null && passed.visitor !== null) return false;
    passed.visitor = visitor;
    passed.rules = access.rulesOf(cardId);
    return true;
  };
  /** `done` is what closes when the request ends. */
  const authorize = async (req: IncomingMessage, done: ServerResponse | Socket, ending: Ending) => {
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
        if (visitor?.verifier === "person") ending.person = visitor;
      }
      admitted = () => admits(passed);
    }
    const allowed = () => admitted() && leadsTo(hostname, route);
    if (!allowed() || req.socket.destroyed) return null;
    track(passed, allowed, req.socket, done, ending, req.method);
    return passed;
  };
  /**
   * A stream of the version before goes on if its visitor still has it. A version from before the saved login wrote none,
   * so there the logins of the card have to be the same.
   */
  const resume = async (passed: GateStream, client: Socket, upstream: Socket) => {
    const { hostname, route, rules } = passed;
    const allowed = () => admits(passed) && leadsTo(hostname, route);
    const ready = () => (passed.login ? again(passed) : access.keeps(route.cardId, rules)) && allowed();
    await until?.(() => client.destroyed || ready());
    if (!ready()) return client.destroy();
    track(passed, allowed, client, client, { begun: () => true, refuse: () => {} });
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
    // The login of a path leaves the request before anybody is refused there.
    const stale = req.headers[ACCESS_TOKEN_HEADER] !== undefined;
    const ending: Ending = {
      begun: () => res.headersSent,
      refuse: () => answer(req, res, refusal(), ending.person, stale),
    };
    const passed = await authorize(req, res, ending);
    if (!passed) {
      ending.refuse();
      return;
    }
    const { route } = passed;
    const { service } = route;
    let unixSocket: Socket | null = null;
    if (service.kind === "unix") {
      try {
        unixSocket = await connectSafeUnixSocket(service.path);
      } catch (error) {
        // The access can end while it connects.
        if (res.headersSent || res.destroyed) return;
        answer(req, res, 502);
        failed(req.method, route, `it does not take a connection (${codeOf(error)})`);
        return;
      }
      if (res.headersSent || res.destroyed) return void unixSocket.destroy();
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
      else answer(req, res, 502);
    };
    const upstream = request(
      {
        ...(unixSocket !== null
          ? { agent: safeUnixAgent(unixSocket) }
          : serverOf(route, (service as { port: number }).port)),
        method: req.method,
        path: req.url,
        headers: toApp(req.headers, passed),
      },
      (came) => {
        // The gate may have ended this request meanwhile.
        if (res.headersSent) return void came.destroy();
        reply = came;
        res.writeHead(came.statusCode ?? 502, endToEnd(came.headers));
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
        say(`a request failed in the gate (${codeOf(error)})`);
        if (res.headersSent) res.destroy();
        else answer(req, res, 502);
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
    let upstream: Socket | undefined;
    const begun = () => (upstream?.bytesRead ?? 0) > 0;
    void authorize(req, client, {
      begun,
      refuse: () => {
        if (!client.writableEnded) decline(client, refusal());
        upstream?.destroy();
      },
    })
      .then(async (passed) => {
        if (client.destroyed) return;
        if (!passed) return void decline(client, refusal());
        const { route } = passed;
        const { service } = route;
        let far: Socket;
        if (service.kind === "unix") {
          try {
            far = await connectSafeUnixSocket(service.path);
          } catch (error) {
            // The access can end while it connects.
            if (client.writableEnded) return;
            decline(client, 502);
            failed(req.method, route, `it does not take a connection (${codeOf(error)})`);
            return;
          }
          if (client.writableEnded || client.destroyed) return void far.destroy();
        } else {
          far = connect(serverOf(route, service.port));
        }
        upstream = far;
        const ended = (error?: unknown) => {
          if (begun() || client.writableEnded || client.destroyed || goes(client)) return;
          decline(client, 502);
          failed(req.method, route, `it closed without an answer (${codeOf(error)})`);
        };
        far.on("error", ended);
        // Before the pipe of the stream ends the client.
        far.on("end", () => ended());
        endTogether(client, far);
        const lines = [`GET ${req.url} HTTP/1.1`];
        const headers = {
          ...toApp(req.headers, passed),
          connection: "Upgrade",
          upgrade: req.headers.upgrade ?? "",
        };
        for (const [key, value] of Object.entries(headers))
          for (const item of [value].flat()) lines.push(`${key}: ${item}`);
        far.write(lines.join("\r\n") + "\r\n\r\n");
        if (head.length) far.write(head);
        stream(listener, passed, client, far);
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
  // One policy changes the logins and then the grants. Whoever may stay under both does, so this looks once, at the end
  // of the same turn. Not each change takes something away: after a start, kitshn first sends the logins without the
  // proof of passkeys, and a moment later with it.
  const check = () => {
    const changed = new Map(changes);
    changes.clear();
    for (const { passed, allowed, close } of active) {
      const logins = changed.get(passed.route.cardId);
      if (logins === undefined) continue;
      if (logins && !again(passed)) close("the login does not count any more");
      else if (!allowed()) close("the access to the card changed");
    }
  };
  const note = (logins: boolean) => (cards: readonly CardId[]) => {
    if (changes.size === 0) queueMicrotask(check);
    for (const card of cards) changes.set(card, logins || changes.get(card) === true);
  };
  const offAccess = access.onChange(note(true));
  const off = grants.onChange(note(false));
  return {
    port: address.port,
    stop() {
      offAccess();
      off();
      for (const { client } of active) if (!goes(client)) cut(client);
      listener.close();
      if (isLeaving()) return;
      server.close();
      server.closeAllConnections();
    },
  };
}
