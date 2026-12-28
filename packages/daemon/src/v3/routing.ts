import {
  routingCapabilities,
  validateGatewayClaims,
  type GatewayClaim,
  type GatewayConfig,
  type GatewayFragments,
  type GatewayProvider,
  type RoutingAdapter,
} from "@kitshn/core/client";

type Web = Extract<GatewayClaim, { kind: "http" }>;
type Listener = { hostname: string; port: number; tls: GatewayConfig["https"]; routes: Web[] };

/**
 * Where a Site reads the address of a visitor, for its limits (`visitorLimits`). Cloudflare sets it on the way through the
 * tunnel. In the local network the gateway does, in place of whatever the visitor sent. The door of a
 * `lanPort` passes the bytes on as they come, so there a visitor can write this header themselves. Both values are the address of the connection, unless the owner of the proxy says which other
 * proxy in front of it to believe (nginx `set_real_ip_from`, Caddy `trusted_proxies`).
 */
const VISITOR_ADDRESS = "CF-Connecting-IP";

const targetAddress = ({ target }: GatewayClaim) => target.host + ":" + target.port;
const prefix = (route: Web) => route.pathPrefix ?? "/";
const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function listeners(config: GatewayConfig, claims: readonly GatewayClaim[]) {
  const groups = new Map<string, Listener>();
  for (const route of claims) {
    if (route.kind === "tcp") continue;
    for (const protocol of route.protocols) {
      const tls = protocol === "https" ? config.https : undefined;
      const port = tls?.port ?? config.httpPort!;
      const key = route.hostname + ":" + port;
      const group = groups.get(key) ?? { hostname: route.hostname, port, tls, routes: [] as Web[] };
      group.routes.push(route);
      groups.set(key, group);
    }
  }
  const sorted = [...groups.values()].sort(
    (a, b) =>
      Number(a.hostname.startsWith("*.")) - Number(b.hostname.startsWith("*.")) ||
      byName(a.hostname, b.hostname) ||
      a.port - b.port,
  );
  for (const group of sorted)
    group.routes.sort((a, b) => prefix(b).length - prefix(a).length || byName(prefix(a), prefix(b)));
  return sorted;
}

function nginxLocations(route: Web, address: typeof targetAddress) {
  const path = prefix(route);
  const matches = path === "/" ? ["/"] : ["= " + path, "^~ " + path + "/"];
  return matches.map((match) =>
    [
      "  location " + match + " {",
      "    proxy_http_version 1.1;",
      "    proxy_set_header Host $http_host;",
      "    proxy_set_header X-Forwarded-Proto $scheme;",
      "    proxy_set_header X-Forwarded-For $remote_addr;",
      "    proxy_set_header " + VISITOR_ADDRESS + " $remote_addr;",
      ...(route.streaming
        ? [
            "    proxy_set_header Upgrade $http_upgrade;",
            "    proxy_set_header Connection $kitshn_connection_upgrade;",
          ]
        : ['    proxy_set_header Connection "";']),
      ...(route.streaming
        ? [
            "    proxy_buffering off;",
            "    proxy_request_buffering off;",
            "    proxy_read_timeout 24h;",
            "    proxy_send_timeout 24h;",
            "    send_timeout 24h;",
          ]
        : []),
      "    proxy_pass http://" + address(route) + (route.stripPrefix ? "/" : "") + ";",
      "  }",
    ].join("\n"),
  );
}

function nginxServer(bind: string, { hostname, port, tls, routes }: Listener, address: typeof targetAddress) {
  // nginx's native *.example.com also accepts a.b.example.com. Match one label like Caddy and TLS.
  const pattern = hostname.replaceAll(".", "[.]").replace(/^\*/, "[a-z0-9-]+");
  const name = hostname.startsWith("*.") ? "~^" + pattern + "$" : hostname;
  return [
    "server {",
    "  listen " + bind + ":" + port + (tls ? " ssl" : "") + ";",
    "  server_name " + name + ";",
    // The first server on a listener can also receive requests for unknown hosts.
    "  if ($http_host !~* ^" + pattern + "(:[0-9]+)?$) { return 404; }",
    ...(tls ? ["  ssl_certificate " + tls.certificate + ";", "  ssl_certificate_key " + tls.key + ";"] : []),
    ...routes.flatMap((route) => nginxLocations(route, address)),
    ...(routes.some((route) => prefix(route) === "/") ? [] : ["  location / { return 404; }"]),
    "}",
  ].join("\n");
}

function caddySite(bind: string, { hostname, port, tls, routes }: Listener, address: typeof targetAddress) {
  return [
    (tls ? "https://" : "http://") + hostname + ":" + port + " {",
    "  bind " + bind,
    ...(tls ? ["  tls " + tls.certificate + " " + tls.key] : []),
    // Caddy's plain path matcher folds case. Keep nginx's case-sensitive segment boundaries.
    ...routes.flatMap((route, i) => {
      const path = prefix(route);
      return path === "/" ? [] : ["  @path" + i + " path_regexp ^" + path.replaceAll(".", "[.]") + "(/|$)"];
    }),
    "  route {",
    ...routes.flatMap((route, i) => {
      const path = prefix(route);
      const matcher = "@path" + i;
      return [
        "    handle " + (path === "/" ? "" : matcher + " ") + "{",
        ...(route.stripPrefix ? ["      uri strip_prefix " + path] : []),
        "      reverse_proxy " + address(route) + " {",
        "        header_up " + VISITOR_ADDRESS + " {client_ip}",
        ...(route.streaming ? ["        flush_interval -1"] : []),
        "      }",
        "    }",
      ];
    }),
    ...(routes.some((route) => prefix(route) === "/") ? [] : ["    respond 404"]),
    "  }",
    "}",
  ].join("\n");
}

type LocalAdapter<P extends GatewayProvider> = RoutingAdapter<
  P,
  GatewayConfig,
  GatewayClaim,
  GatewayFragments
> & {
  plan(
    config: GatewayConfig,
    claims: readonly GatewayClaim[],
    address?: typeof targetAddress,
  ): GatewayFragments;
};

export const nginxRouting: LocalAdapter<"nginx"> = {
  provider: "nginx",
  capabilities: routingCapabilities.nginx,
  plan(config, claims, address: typeof targetAddress = targetAddress) {
    if (config.provider !== "nginx") throw new Error("Expected nginx scope");
    validateGatewayClaims(config, claims);
    return {
      http:
        (claims.some((route) => route.kind === "http" && route.streaming)
          ? `map $http_upgrade $kitshn_connection_upgrade { default upgrade; "" ""; }\n`
          : "") +
        listeners(config, claims)
          .map((group) => nginxServer(config.bind, group, address))
          .join("\n"),
      stream: claims
        .filter((route) => route.kind === "tcp")
        .sort((a, b) => a.port - b.port)
        .map((route) =>
          [
            "server {",
            "  listen " + config.bind + ":" + route.port + ";",
            "  proxy_pass " + address(route) + ";",
            "  proxy_timeout 24h;",
            "}",
          ].join("\n"),
        )
        .join("\n"),
    };
  },
};

export const caddyRouting: LocalAdapter<"caddy"> = {
  provider: "caddy",
  capabilities: routingCapabilities.caddy,
  plan(config, claims, address: typeof targetAddress = targetAddress) {
    if (config.provider !== "caddy") throw new Error("Expected Caddy scope");
    validateGatewayClaims(config, claims);
    return {
      http: listeners(config, claims)
        .map((group) => caddySite(config.bind, group, address))
        .join("\n"),
      stream: "",
    };
  },
};

export function renderGateway(config: GatewayConfig, claims: readonly GatewayClaim[]): GatewayFragments {
  return (config.provider === "nginx" ? nginxRouting : caddyRouting).plan(config, claims);
}

/** Only daemon-owned, generation-specific sockets may appear in the proxy configuration. */
export function renderGatedGateway(
  config: GatewayConfig,
  claims: readonly GatewayClaim[],
  sockets: ReadonlyMap<GatewayClaim, string>,
) {
  const adapter = config.provider === "nginx" ? nginxRouting : caddyRouting;
  return adapter.plan(config, claims, (route) => {
    const path = sockets.get(route);
    if (!path || !/^[/][a-zA-Z0-9_./-]+$/.test(path) || path.length > 103)
      throw new Error("Invalid gateway socket path");
    if (config.provider === "caddy") return "unix/" + path;
    return "unix:" + path + (route.kind === "http" ? ":" : "");
  });
}
