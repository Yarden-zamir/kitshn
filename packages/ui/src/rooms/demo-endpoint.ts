// The `endpoint` plugin of the demo: one configured endpoint card (`Anthropic API` with the key of the store `secrets`)
// and `endpoint.configure`, which writes the config into the card body as the Worker does.
import type { CardId, GraphInput } from "@kitshn/core/client";
import { PluginOpRefused } from "../lib/op.ts";
import { ENDPOINT_KIND } from "@kitshn/edge/kinds";
import type { EndpointConfig, EndpointsSource } from "../viewers/endpoint.ts";
import { SECRET_STORE } from "../viewers/stores.ts";

export const DEMO_ENDPOINT: EndpointConfig = {
  baseUrl: "https://api.anthropic.com",
  auth: { storeId: "secrets", key: "ANTHROPIC_API_KEY", header: "x-api-key" },
  headers: { "anthropic-version": "2023-06-01" },
  methods: ["GET", "POST"],
  grantedBy: "you",
};

export interface DemoEndpointsOptions {
  readonly wait: () => Promise<unknown>;
  readonly graph: () => GraphInput;
  readonly paused: () => boolean;
  /** Writes `endpoint` into the card body as a recorded change, as the Worker does. */
  readonly configure: (cardId: CardId, endpoint: EndpointConfig) => void;
}

export function demoEndpoints({ wait, graph, paused, configure }: DemoEndpointsOptions): EndpointsSource {
  return {
    async configure(cardId, endpoint) {
      await wait();
      if (paused()) throw new PluginOpRefused("kitshn is paused. Resume to change an endpoint.");
      const kindOf = (id: string) => graph().cards.find((each) => each.id === id)?.kind;
      if (kindOf(cardId) !== ENDPOINT_KIND) throw new PluginOpRefused(`No endpoint card ${cardId}.`);
      if (endpoint.auth !== undefined && kindOf(endpoint.auth.storeId) !== SECRET_STORE)
        throw new PluginOpRefused(
          `The endpoint reads ${endpoint.auth.storeId}, which is no secret-store card.`,
        );
      // `normalizeBaseUrl` stores the URL with no trailing slash.
      let baseUrl = endpoint.baseUrl;
      while (baseUrl.endsWith("/")) baseUrl = baseUrl.slice(0, -1);
      configure(cardId, { ...endpoint, baseUrl, grantedBy: "you" });
    },
  };
}
