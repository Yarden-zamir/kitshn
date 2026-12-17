import { describe, expect, it } from "vitest";
import { workerMetadata } from "./cf-worker.ts";

const app = { main: "worker.js", compatibilityDate: "2026-01-01" } as const;
const base = { kv: new Map<string, string>(), secrets: {}, assets: null };

const plain = (metadata: Record<string, unknown>) =>
  Object.fromEntries(
    (metadata.bindings as Array<{ type: string; name: string; text?: string }>)
      .filter((binding) => binding.type === "plain_text")
      .map((binding) => [binding.name, binding.text]),
  );

describe("workerMetadata (K-822, K-414)", () => {
  it("binds the hook token client id of a card that a Site hook calls", () => {
    const built = workerMetadata(app, {
      ...base,
      access: { teamDomain: "team.example.com", audiences: ["aud-1"], hookClientId: "calc.hooks.access" },
    });
    if ("error" in built) throw new Error(built.error);
    expect(plain(built.metadata)).toEqual({
      KITSHN_ACCESS_TEAM_DOMAIN: "team.example.com",
      KITSHN_ACCESS_AUDIENCES: "aud-1",
      KITSHN_HOOK_CLIENT_ID: "calc.hooks.access",
    });
  });

  it("binds no client id for a card that no hook calls, and lets the app's own var win", () => {
    const none = workerMetadata(app, { ...base, access: { teamDomain: "team.example.com", audiences: [] } });
    if ("error" in none) throw new Error(none.error);
    expect(plain(none.metadata)).not.toHaveProperty("KITSHN_HOOK_CLIENT_ID");

    const own = workerMetadata(
      { ...app, vars: { KITSHN_HOOK_CLIENT_ID: "pinned" } },
      { ...base, access: { teamDomain: "team.example.com", audiences: [], hookClientId: "managed" } },
    );
    if ("error" in own) throw new Error(own.error);
    expect(plain(own.metadata).KITSHN_HOOK_CLIENT_ID).toBe("pinned");
  });
});
