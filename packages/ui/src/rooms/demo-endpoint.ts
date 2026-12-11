// The `proxy` plugin of the demo: one configured proxy card (`Anthropic API` with the key of the vault `secrets`) and
// `proxy.configure`, which writes the `proxy` capability and its `uses` link as the Worker does.
import type { CardId, GraphInput } from "@kitshn/core/client";
import { PluginOpRefused } from "../lib/plugin-op.ts";
import type { EndpointsSource, ProxyConfig } from "../viewers/endpoint.ts";
import { maybeLook } from "./face.ts";

/** The `proxy` capability of the demo proxy card. Its key lives in the vault of its `uses` link (`secrets`). */
export const DEMO_PROXY = {
  baseUrl: "https://api.anthropic.com",
  auth: { key: "ANTHROPIC_API_KEY", header: "x-api-key" },
  headers: { "anthropic-version": "2023-06-01" },
  methods: ["GET", "POST"],
} as const;

export interface DemoEndpointsOptions {
  readonly wait: () => Promise<unknown>;
  readonly graph: () => GraphInput;
  readonly paused: () => boolean;
  /** Writes the `proxy` capability and its `uses` link as a recorded change, as the Worker does. */
  readonly configure: (cardId: CardId, endpoint: ProxyConfig) => void;
}

export function demoEndpoints({ wait, graph, paused, configure }: DemoEndpointsOptions): EndpointsSource {
  return {
    async configure(cardId, endpoint) {
      await wait();
      if (paused()) throw new PluginOpRefused("kitshn is paused. Resume to change a proxy.");
      const kindOf = (id: string) => maybeLook(graph().cards.find((each) => each.id === id));
      if (kindOf(cardId) === undefined) throw new PluginOpRefused(`No card ${cardId}.`);
      if (endpoint.auth !== undefined && kindOf(endpoint.auth.storeId) === undefined)
        throw new PluginOpRefused(`The proxy reads ${endpoint.auth.storeId}, which is no card.`);
      // `normalizeBaseUrl` stores the URL with no trailing slash.
      let baseUrl = endpoint.baseUrl;
      while (baseUrl.endsWith("/")) baseUrl = baseUrl.slice(0, -1);
      configure(cardId, { ...endpoint, baseUrl, grantedBy: "you" });
    },
  };
}
