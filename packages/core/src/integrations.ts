// Offline presentation for supported socket integrations and imported Card types.
// Only the registered manifest declares operations. A display alias grants no scope.
const t3 = { icon: "bot", label: "T3 Code" } as const;
const app = { icon: "bot", label: "T3 Code app" } as const;

export const integrationLooks = {
  "external:t3": t3,
  "external:t3code": t3,
  "t3.app": app,
  "t3-app": app,
  "t3.agents": { icon: "bot", label: "T3 Code agents" },
} as const;
