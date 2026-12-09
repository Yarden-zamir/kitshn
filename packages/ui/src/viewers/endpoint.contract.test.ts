// @vitest-environment node
// The map's copy of the `endpoint` plugin (endpoint.ts) against the plugin itself: the method list, the mesh slug rule,
// and that what the editor sends decodes as an `endpoint.configure` config.
import type { CardId, RoomId } from "@kitshn/core/client";
import { describe, expect, it } from "vitest";
import {
  ENDPOINT_METHODS as EDGE_METHODS,
  ENDPOINT_PROXY_OP as EDGE_PROXY_OP,
  MAX_FIXED_HEADERS as EDGE_MAX_HEADERS,
  endpointConfigOf,
  endpointPath as edgeEndpointPath,
  endpointSlug as edgeSlug,
} from "../../../edge/src/v3/plugins/endpoint.ts";
import { MESH_PORT as DAEMON_MESH_PORT } from "../../../daemon/src/v3/mesh.ts";
import { DEMO_ENDPOINT } from "../rooms/demo-endpoint.ts";
import {
  ENDPOINT_METHODS,
  ENDPOINT_PROXY_OP,
  MAX_FIXED_HEADERS,
  MESH_PORT,
  endpointOf,
  endpointPath,
  endpointSlug,
  formOf,
  inputOf,
} from "./endpoint.ts";

/** The config as the plugin decodes it from a card body, or null when it refuses it. */
const decode = (config: unknown) => endpointConfigOf({ endpoint: config });

describe("the map's copy of the endpoint plugin", () => {
  it("has the plugin's methods, header cap, proxy op, route and the daemon's mesh port", () => {
    expect(ENDPOINT_METHODS).toEqual(EDGE_METHODS);
    expect(MAX_FIXED_HEADERS).toBe(EDGE_MAX_HEADERS);
    expect(ENDPOINT_PROXY_OP).toBe(EDGE_PROXY_OP);
    expect(endpointPath("card-1")).toBe(edgeEndpointPath("card-1"));
    expect(MESH_PORT).toBe(DAEMON_MESH_PORT);
  });

  it("gives every mesh slug that the plugin gives", () => {
    const cases: readonly [string, unknown][] = [
      ["card-7f3a1b", { name: "Anthropic API" }],
      ["ep1", { title: "  ¡Open--AI!  " }],
      ["ep1", { name: "!!!" }],
      ["card-7f3a1b", { name: "x".repeat(80) }],
      ["card-7f3a1b", { name: "Thing 7f3a1b" }],
      ["7f3a1b", { name: "7F3A1B" }],
      ["---", { name: "Plain" }],
      ["card-1", { name: "", title: "From title" }],
      ["card-1", { name: 3 }],
      ["card-1", null],
      ["card-1", ["Anthropic"]],
    ];
    for (const [cardId, body] of cases) expect(endpointSlug(cardId, body)).toBe(edgeSlug(cardId, body));
  });

  it("sends a config that the plugin decodes, and reads back the config that it stores", () => {
    const card = {
      id: "anthropic" as CardId,
      kind: "endpoint",
      roomId: "r" as RoomId,
      placeId: null,
      body: { name: "Anthropic API", endpoint: decode(DEMO_ENDPOINT) },
    };
    const config = endpointOf(card);
    expect(config).toEqual(DEMO_ENDPOINT);
    const { grantedBy: _granted, ...input } = DEMO_ENDPOINT;
    expect(decode(inputOf(formOf(config)))).toEqual(input);

    const plain = inputOf({ ...formOf(null), baseUrl: "https://api.example.com/v1", useKey: false });
    expect(decode(plain)).toEqual({ baseUrl: "https://api.example.com/v1" });
  });
});
