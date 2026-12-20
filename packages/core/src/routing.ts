export const routingCapabilities = {
  cloudflare: {
    dns: "managed",
    tls: "managed",
    wildcard: false,
    rewrite: false,
    tcp: false,
    streaming: false,
  },
  nginx: { dns: "external", tls: "external", wildcard: true, rewrite: true, tcp: true, streaming: true },
  caddy: { dns: "external", tls: "external", wildcard: true, rewrite: true, tcp: false, streaming: true },
} as const;
export type RoutingProvider = keyof typeof routingCapabilities;
export type GatewayProvider = Exclude<RoutingProvider, "cloudflare">;

export interface HostClaim {
  readonly hostname: string;
}
export interface HttpRoute extends HostClaim {
  readonly kind: "http";
  readonly protocols: readonly ("http" | "https")[];
  readonly pathPrefix?: string;
  readonly stripPrefix?: boolean;
  readonly streaming?: boolean;
}
export interface TcpRoute {
  readonly kind: "tcp";
  readonly port: number;
}
export type GatewayRoute = HttpRoute | TcpRoute;
export interface RouteTarget {
  readonly host: string;
  readonly port: number;
}
export type GatewayClaim = GatewayRoute & { readonly target: RouteTarget };

/** Local operator input. Recipes cannot choose listeners, certificate files or upstream addresses. */
export interface GatewayConfig {
  readonly provider: GatewayProvider;
  readonly bind: string;
  readonly hostnames: readonly string[];
  readonly dns: "external";
  readonly httpPort?: number;
  readonly https?: { readonly port: number; readonly certificate: string; readonly key: string };
  readonly tcpPorts?: readonly number[];
}
export interface GatewayFragments {
  readonly http: string;
  readonly stream: string;
}
export interface RoutingAdapter<P extends RoutingProvider, Config, Claim, Output> {
  readonly provider: P;
  readonly capabilities: (typeof routingCapabilities)[P];
  plan(config: Config, claims: readonly Claim[]): Output;
}

function requireFields(value: object, allowed: string[]) {
  if (!value || typeof value !== "object" || Object.keys(value).some((key) => !allowed.includes(key)))
    throw new Error("Unsupported routing configuration field");
}

function checkPort(port: number) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid routing port");
}

function checkHost(host: string, wildcard = false) {
  if (typeof host !== "string" || host.length > 253) throw new Error("Invalid routing hostname");
  const domain = wildcard && host.startsWith("*.") ? host.slice(2) : host;
  if (!domain.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)))
    throw new Error("Expected a lowercase DNS name");
}

function checkPath(path: string) {
  if (
    typeof path !== "string" ||
    !/^([/][a-zA-Z0-9_.~-]+)+$/.test(path) ||
    path.split("/").some((segment) => segment === "." || segment === "..")
  )
    throw new Error("Invalid routing path");
}

function checkRoute(route: GatewayRoute, extra: string[]) {
  if (route.kind === "tcp") {
    requireFields(route, ["kind", "port", ...extra]);
    checkPort(route.port);
    return;
  }
  if (route.kind !== "http") throw new Error("Unsupported route kind");
  requireFields(route, ["kind", "hostname", "protocols", "pathPrefix", "stripPrefix", "streaming", ...extra]);
  checkHost(route.hostname, true);
  const { protocols, pathPrefix, stripPrefix, streaming } = route;
  if (
    !Array.isArray(protocols) ||
    !protocols.length ||
    protocols.length !== new Set(protocols).size ||
    !protocols.every((protocol) => protocol === "http" || protocol === "https")
  )
    throw new Error("Expected unique HTTP or HTTPS protocols");
  if (pathPrefix !== undefined && pathPrefix !== "/") checkPath(pathPrefix);
  if (
    (stripPrefix !== undefined && typeof stripPrefix !== "boolean") ||
    (streaming !== undefined && typeof streaming !== "boolean")
  )
    throw new Error("Invalid route flag");
  if (stripPrefix && (!pathPrefix || pathPrefix === "/")) throw new Error("Expected a prefix to strip");
}

export function validateGatewayRoute(route: GatewayRoute): void {
  checkRoute(route, []);
}

function covers(pattern: string, hostname: string) {
  return (
    pattern === hostname ||
    (pattern.startsWith("*.") && hostname.slice(hostname.indexOf(".")) === pattern.slice(1))
  );
}

/** Paths default to root. Separate protocols on the same host can have different owners. */
export function gatewayRouteKeys(route: GatewayRoute): string[] {
  return route.kind === "tcp"
    ? ["tcp:" + route.port]
    : route.protocols.map((protocol) => protocol + ":" + route.hostname + (route.pathPrefix ?? "/"));
}

export function validateGatewayClaims(config: GatewayConfig, claims: readonly GatewayClaim[]): void {
  requireFields(config, ["provider", "bind", "hostnames", "dns", "httpPort", "https", "tcpPorts"]);
  const { provider, bind, hostnames, dns, httpPort, https, tcpPorts = [] } = config;
  if ((provider !== "nginx" && provider !== "caddy") || dns !== "external")
    throw new Error("Expected a local gateway with external DNS");
  if (
    typeof bind !== "string" ||
    bind.split(".").length !== 4 ||
    !bind.split(".").every((part) => /^(0|[1-9][0-9]{0,2})$/.test(part) && Number(part) <= 255)
  )
    throw new Error("Expected an explicit IPv4 bind address");
  if (!Array.isArray(hostnames) || !Array.isArray(tcpPorts) || !Array.isArray(claims))
    throw new Error("Expected routing lists");
  for (const host of hostnames) checkHost(host, true);
  if (https !== undefined) {
    requireFields(https, ["port", "certificate", "key"]);
    checkPath(https.certificate);
    checkPath(https.key);
    checkPort(https.port);
  }
  if (httpPort !== undefined) checkPort(httpPort);
  const ports = [httpPort, https?.port, ...tcpPorts].filter((port) => port !== undefined);
  for (const port of ports) checkPort(port);
  if (new Set(ports).size !== ports.length) throw new Error("Conflicting listener ports");
  if (tcpPorts.length && !routingCapabilities[provider].tcp) throw new Error("Gateway does not support TCP");
  const seen = new Set<string>();
  function claim(key: string) {
    if (seen.has(key)) throw new Error("Conflicting route claims");
    seen.add(key);
  }
  for (const route of claims) {
    checkRoute(route, ["target"]);
    requireFields(route.target, ["host", "port"]);
    checkHost(route.target.host);
    checkPort(route.target.port);
    for (const key of gatewayRouteKeys(route)) claim(key);
    if (route.kind === "tcp") {
      if (!tcpPorts.includes(route.port)) throw new Error("TCP port outside gateway scope");
      continue;
    }
    if (!hostnames.some((pattern) => covers(pattern, route.hostname)))
      throw new Error("Hostname outside gateway scope");
    for (const protocol of route.protocols) {
      if (!(protocol === "https" ? https : httpPort)) throw new Error("Missing gateway listener");
    }
  }
}
