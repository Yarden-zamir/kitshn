import { describe, expect, it } from "vitest";
import { type GatewayClaim, type GatewayConfig, validateGatewayRoute } from "@kitshn/core/client";
import { renderGateway } from "./routing.ts";

const config: GatewayConfig = {
  provider: "nginx",
  bind: "127.0.0.1",
  dns: "external",
  hostnames: ["*.example.test"],
  httpPort: 8080,
  https: { port: 8443, certificate: "/etc/tls/fullchain.pem", key: "/etc/tls/key.pem" },
};
const target = { host: "127.0.0.1", port: 9000 };
const pages = { kind: "http", hostname: "*.example.test", protocols: ["http", "https"], target } as const;
const api = { ...pages, hostname: "api.example.test", pathPrefix: "/v1", stripPrefix: true, streaming: true };
const nested = { ...api, pathPrefix: "/v1/events", target: { host: "events", port: 4000 } };
const tcp = { kind: "tcp", port: 2345, target } as const;

describe.each(["nginx", "caddy"] as const)("%s gateway", (provider) => {
  const scope = { ...config, provider };
  const render = (...claims: GatewayClaim[]) => renderGateway(scope, claims).http;
  it("selects exact hosts before wildcards and the longest segment prefix first on each listener", () => {
    const output = render(pages, api, nested);
    expect(output).toEqual(render(nested, pages, api));
    expect(output.indexOf("api.example.test")).toBeLessThan(
      output.indexOf(provider === "nginx" ? "server_name ~" : "*.example.test"),
    );
    expect(output.match(/events:4000/g)).toHaveLength(provider === "nginx" ? 4 : 2);
    expect(output.indexOf("/v1/events")).toBeLessThan(output.indexOf(provider === "nginx" ? "/v1 " : "/v1("));
    expect(output).toContain("8080");
    expect(output).toContain("8443");
    expect(output).toContain("/etc/tls/fullchain.pem");
    expect(output).toContain("/etc/tls/key.pem");
    expect(output).toContain("404");
    expect(render()).toBe("");
  });

  it("refuses collisions and out-of-scope or malformed claims before emitting any text", () => {
    for (const bad of [
      { ...pages, pathPrefix: "/", protocols: ["https"] },
      { ...pages, hostname: "example.test" },
      { ...pages, hostname: "deep.a.example.test" },
      { ...pages, hostname: "bad;example.test" },
      { ...api, pathPrefix: "/../admin" },
      { ...api, pathPrefix: "/v1\n}" },
      { ...api, protocols: [] },
      { ...api, protocols: ["ftp"] },
      { ...api, target: { ...target, host: "$other" } },
      { ...api, target: { ...target, port: 65536 } },
      { ...api, directives: "unsafe" },
      tcp,
    ])
      expect(() => render(pages, bad as GatewayClaim)).toThrow();
    expect(() => validateGatewayRoute(api)).toThrow();
    expect(() =>
      validateGatewayRoute({ kind: "http", hostname: "api.example.test", protocols: ["http"] }),
    ).not.toThrow();
    for (const bad of [
      { ...scope, https: undefined },
      { ...scope, https: { ...scope.https, key: "/tmp/key;include" } },
      { ...scope, httpPort: 8443 },
      { ...scope, bind: "0.0.0.0;other" },
      { ...scope, dns: "managed" },
    ])
      expect(() => renderGateway(bad as GatewayConfig, [pages])).toThrow();
  });
});

it("nginx preserves wildcard Host and strips only the matched prefix", () => {
  const { http } = renderGateway(config, [pages, api]);
  expect(http).toContain("server_name ~^[a-z0-9-]+[.]example[.]test$;");
  expect(http).toContain("if ($http_host !~* ^api[.]example[.]test(:[0-9]+)?$) { return 404; }");
  expect(http).toContain("proxy_set_header Host $http_host;");
  expect(http).toContain("map $http_upgrade $kitshn_connection_upgrade");
  expect(http).toContain("proxy_set_header Upgrade $http_upgrade;");
  expect(http).toContain("proxy_set_header Connection $kitshn_connection_upgrade;");
  expect(http).toContain("location = /v1 {");
  expect(http).toContain("location ^~ /v1/ {");
  expect(http).toContain("proxy_pass http://127.0.0.1:9000/;");
  expect(http).toContain("proxy_pass http://127.0.0.1:9000;");
  expect(http).toContain("proxy_buffering off;");
  expect(http).toContain("proxy_read_timeout 24h;");
});

it("Caddy keeps both site addresses and flushes streaming responses", () => {
  const { http } = renderGateway({ ...config, provider: "caddy" }, [api, pages]);
  expect(http).toContain("http://*.example.test:8080");
  expect(http).toContain("https://*.example.test:8443");
  expect(http).toContain("path_regexp ^/v1(/|$)");
  expect(http).toContain("uri strip_prefix /v1");
  expect(http).toContain("flush_interval -1");
  expect(http).not.toContain("header_up Host");
});

it("only nginx with an allocated TCP listener emits a stream fragment", () => {
  const scope = { ...config, tcpPorts: [2345] };
  expect(renderGateway(scope, [tcp])).toEqual({
    http: "",
    stream: "server {\n  listen 127.0.0.1:2345;\n  proxy_pass 127.0.0.1:9000;\n  proxy_timeout 24h;\n}",
  });
  expect(() => renderGateway(scope, [tcp, tcp])).toThrow(/Conflicting/);
  expect(() => renderGateway({ ...scope, provider: "caddy" }, [tcp])).toThrow(/TCP/);
  expect(() => renderGateway({ ...scope, httpPort: 2345 }, [tcp])).toThrow(/listener/);
});

it("names the address of the visitor itself, in place of what the visitor sent", () => {
  for (const [provider, line, seen] of [
    ["nginx", "proxy_set_header", "$remote_addr;"],
    ["caddy", "header_up", "{remote_host}"],
  ] as const) {
    const { http } = renderGateway({ ...config, provider }, [pages, api, nested]);
    const routes = http.match(/proxy_pass |reverse_proxy /g)!.length;
    for (const name of ["CF-Connecting-IP", "X-Forwarded-For"]) {
      const lines = http.split("\n").filter((each) => each.includes(name));
      expect(lines.map((each) => each.trim())).toEqual(
        Array.from({ length: routes }, () => `${line} ${name} ${seen}`),
      );
    }
    // No line hands on or adds to what came in.
    expect(http).not.toMatch(/proxy_add_x_forwarded_for|\$http_(x_|cf_)|header_up \+/);
  }
});
