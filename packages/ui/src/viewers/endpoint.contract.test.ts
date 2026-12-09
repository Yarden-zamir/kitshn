// @vitest-environment node
// The map's copy of the `proxy` plugin (endpoint.ts) against the plugin itself: the method list, the mesh slug rule,
// and that what the editor sends decodes as a `proxy.configure` input.
import { describe, expect, it } from "vitest";
import {
  PROXY_METHODS as EDGE_METHODS,
  PROXY_CALL_OP as EDGE_PROXY_OP,
  MAX_FIXED_HEADERS as EDGE_MAX_HEADERS,
  proxyConfigOf,
  proxyPath as edgeEndpointPath,
  proxySlug as edgeSlug,
} from "../../../edge/src/v3/plugins/proxy.ts";
import { MESH_PORT as DAEMON_MESH_PORT } from "../../../daemon/src/v3/mesh.ts";
import { DEMO_ENDPOINT } from "../rooms/demo-endpoint.ts";
import {
  PROXY_METHODS,
  PROXY_CALL_OP,
  MAX_FIXED_HEADERS,
  MESH_PORT,
  endpointOf,
  proxyPath,
  proxySlug,
  configureInput,
  formOf,
  inputOf,
} from "./endpoint.ts";
import { kindCard } from "../rooms/kind-card.ts";

/** The config as the plugin decodes it from the `proxy` capability of a card, or null when it refuses it. */
const decode = (config: object) =>
  proxyConfigOf({
    ...kindCard({ id: "p", kind: "endpoint", roomId: "r", body: {} }),
    capabilities: { proxy: { version: 1, config: config as never, grantedBy: null } },
  });

describe("the map's copy of the endpoint plugin", () => {
  it("has the plugin's methods, header cap, proxy op, route and the daemon's mesh port", () => {
    expect(PROXY_METHODS).toEqual(EDGE_METHODS);
    expect(MAX_FIXED_HEADERS).toBe(EDGE_MAX_HEADERS);
    expect(PROXY_CALL_OP).toBe(EDGE_PROXY_OP);
    expect(proxyPath("card-1")).toBe(edgeEndpointPath("card-1"));
    expect(MESH_PORT).toBe(DAEMON_MESH_PORT);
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
    // An endpoint card of schema 8, as the migration makes it: a proxy with a uses link to the vault.
    const card = kindCard({
      id: "anthropic",
      kind: "endpoint",
      roomId: "r",
      body: { name: "Anthropic API", endpoint: DEMO_ENDPOINT },
    });
    const config = endpointOf(card);
    expect(config).toEqual(DEMO_ENDPOINT);
    const sent = configureInput(card.id, inputOf(formOf(config)));
    const { grantedBy: _granted, auth, ...rest } = DEMO_ENDPOINT;
    expect(sent).toEqual({
      cardId: "anthropic",
      proxy: { ...rest, auth: { key: auth!.key, header: auth!.header } },
      vaultId: auth!.storeId,
    });
    expect(decode(sent.proxy)).toEqual(sent.proxy);

    const plain = inputOf({ ...formOf(null), baseUrl: "https://api.example.com/v1", useKey: false });
    expect(decode(configureInput(card.id, plain).proxy)).toEqual({ baseUrl: "https://api.example.com/v1" });
  });
});
