// Offline presentation for supported socket integrations and imported Card types.
// Only the registered manifest declares operations. A display alias grants no scope.
const t3 = { icon: "bot", label: "T3 Code" } as const;
const app = { icon: "bot", label: "T3 Code app" } as const;
const proxy = { icon: "plug", label: "Claude proxy" } as const;

export const SOCKET_INTEGRATIONS = {
  t3: {
    presentation: t3,
    aliases: {
      "external:t3code": t3,
      "t3.app": app,
      "t3-app": app,
      "t3.agents": { icon: "bot", label: "T3 Code agents" },
    },
  },
  "claude-proxy": {
    presentation: proxy,
    aliases: { "claude-proxy.endpoint": proxy, "claude-proxy-endpoint": proxy },
  },
} as const;

export const integrationLooks = Object.fromEntries(
  Object.entries(SOCKET_INTEGRATIONS).flatMap(([name, { presentation, aliases }]) => [
    [`external:${name}`, presentation] as const,
    ...Object.entries(aliases),
  ]),
);
