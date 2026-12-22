// @vitest-environment node
// The map's copy of the `proxy` plugin (endpoint.ts) against the plugin itself: the method list, the mesh slug rule,
// and that what the editor sends decodes as a `proxy.configure` input.
import { describe, expect, it } from "vitest";
import {
  PROXY_METHODS as EDGE_METHODS,
  PROXY_CALL_OP as EDGE_PROXY_OP,
  MAX_FIXED_HEADERS as EDGE_MAX_HEADERS,
  MAX_AUTH_HEADERS as EDGE_MAX_AUTH,
  MAX_PROXY_RULES as EDGE_MAX_RULES,
  MAX_EXPOSE_HEADERS as EDGE_MAX_EXPOSE,
  PROXY_TOKEN_DEFAULT_DAYS as EDGE_DEFAULT_DAYS,
  proxyConfigOf,
  proxyPath as edgeEndpointPath,
  proxyRulePathProblem as edgeRulePathProblem,
  proxySlug as edgeSlug,
} from "../../../edge/src/v3/plugins/proxy.ts";
import { proxyRulePathProblem } from "@kitshn/core/client";
import { MESH_PORT as DAEMON_MESH_PORT } from "../../../daemon/src/v3/mesh.ts";
import { DEMO_PROXY } from "../rooms/demo-endpoint.ts";
import {
  DEFAULT_TOKEN_LIFETIME,
  MAX_AUTH_HEADERS,
  MAX_EXPOSE_HEADERS,
  MAX_PROXY_RULES,
  PROXY_METHODS,
  PROXY_CALL_OP,
  MAX_FIXED_HEADERS,
  MESH_PORT,
  endpointOf,
  lifetimeDays,
  proxyPath,
  proxySlug,
  configureInput,
  formOf,
  inputOf,
} from "./endpoint.ts";
import { capabilityCard } from "../rooms/capability-card.ts";

/** The config as the plugin decodes it from the `proxy` capability of a card, or null when it refuses it. */
const decode = (config: object) =>
  proxyConfigOf(capabilityCard({ id: "p", roomId: "r", capabilities: { proxy: config as never } }));

describe("the map's copy of the endpoint plugin", () => {
  it("has the plugin's methods, caps, proxy op, route and the daemon's mesh port", () => {
    expect(PROXY_METHODS).toEqual(EDGE_METHODS);
    expect(MAX_FIXED_HEADERS).toBe(EDGE_MAX_HEADERS);
    expect(MAX_AUTH_HEADERS).toBe(EDGE_MAX_AUTH);
    expect(MAX_PROXY_RULES).toBe(EDGE_MAX_RULES);
    expect(MAX_EXPOSE_HEADERS).toBe(EDGE_MAX_EXPOSE);
    expect(lifetimeDays(DEFAULT_TOKEN_LIFETIME)).toBe(EDGE_DEFAULT_DAYS);
    expect(PROXY_CALL_OP).toBe(EDGE_PROXY_OP);
    expect(proxyPath("card-1")).toBe(edgeEndpointPath("card-1"));
    expect(MESH_PORT).toBe(DAEMON_MESH_PORT);
  });

  // Until the plugin takes the rule from the core (#692 edits its file now).
  it("judges a rule path as the plugin does", () => {
    const paths = [
      "",
      "/",
      "/*",
      "v1",
      "/v1/*",
      "/v1*",
      "/v1//x",
      "/v1/a%2eb",
      "/v1/%2e%2e/a",
      "/v1/%2f",
      "/a b",
    ];
    for (const path of paths) expect(proxyRulePathProblem(path), path).toBe(edgeRulePathProblem(path));
  });

  it("gives every mesh slug that the plugin gives", () => {
    const cases: readonly [string, string][] = [
      ["card-7f3a1b", "Anthropic API"],
      ["ep1", "  ¡Open--AI!  "],
      ["ep1", "!!!"],
      ["card-7f3a1b", "x".repeat(80)],
      ["card-7f3a1b", "Thing 7f3a1b"],
      ["7f3a1b", "7F3A1B"],
      ["---", "Plain"],
      ["card-1", ""],
    ];
    for (const [cardId, name] of cases) expect(proxySlug(cardId, name)).toBe(edgeSlug(cardId, name));
  });

  it("sends a config that the plugin decodes, and reads back the config that it stores", () => {
    // A proxy card whose key lives in the vault of its uses link.
    const card = capabilityCard({
      id: "anthropic",
      roomId: "r",
      name: "Anthropic API",
      capabilities: { proxy: DEMO_PROXY },
      links: [{ relation: "uses", toCardId: "secrets", config: {} }],
      grantedBy: { proxy: "you" },
    });
    const config = endpointOf(card);
    expect(config).toEqual({
      ...DEMO_PROXY,
      auth: { storeId: "secrets", ...DEMO_PROXY.auth },
      grantedBy: "you",
    });
    const sent = configureInput(card.id, inputOf(formOf(config)));
    expect(sent).toEqual({ cardId: "anthropic", proxy: DEMO_PROXY, vaultId: "secrets" });
    expect(decode(sent.proxy)).toEqual(sent.proxy);

    const plain = inputOf({ ...formOf(null), baseUrl: "https://api.example.com/v1", useKey: false });
    expect(decode(configureInput(card.id, plain).proxy)).toEqual({ baseUrl: "https://api.example.com/v1" });
  });
});
