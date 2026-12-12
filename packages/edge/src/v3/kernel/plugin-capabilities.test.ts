import {
  CAPABILITY_RULES,
  type Card,
  type CardCapabilities,
  type CardId,
  type JsonObject,
  type RoomId,
} from "@kitshn/core";
import { describe, expect, it } from "vitest";
import { capabilityRulesFrom, pluginServesCard } from "./plugin-capabilities.ts";

const card = (
  id: string,
  more: Pick<Partial<Card>, "placeId"> & { capabilities: Record<string, JsonObject> },
): Card => ({
  id: id as CardId,
  roomId: "private" as RoomId,
  placeId: (more.placeId ?? null) as CardId | null,
  name: id,
  icon: null,
  notes: "",
  links: [],
  tags: [],
  capabilities: Object.fromEntries(
    Object.entries(more.capabilities).map(([key, config]) => [key, { version: 1, config, grantedBy: null }]),
  ) as CardCapabilities,
});

const compose = card("app", { placeId: "box" as CardId, capabilities: { workload: { driver: "compose" } } });
const worker = card("api", { capabilities: { workload: { driver: "cf-worker" } } });
const place = card("box", { capabilities: { place: {} } });
const thread = card("thread", { placeId: "box" as CardId, capabilities: { "external:t3": {} } });
const both = card("both", {
  placeId: "box" as CardId,
  capabilities: { workload: { driver: "compose" }, "external:t3": {} },
});

describe("pluginServesCard", () => {
  it("checks built-in scope, minimum level, transport and Pause exceptions against the contract", () => {
    const op = { name: "compose.logs", mode: "call", level: "use" } as const;
    const report = {
      plugin: "compose",
      external: false,
      capability: { workload: ["compose"] },
      ops: [op],
    } as const;
    expect(pluginServesCard(report, compose)).toBe(true);
    for (const forged of [
      { ...op, level: "view" as const },
      { ...op, mode: "session" as const },
      { ...op, lowersAccess: true },
      { ...op, name: "compose.fake" },
      { ...op, name: "site.remove" },
    ])
      expect(pluginServesCard({ ...report, ops: [forged] }, compose)).toBe(false);
    expect(pluginServesCard({ ...report, plugin: "t3", ops: [] }, compose)).toBe(false);
    expect(pluginServesCard({ ...report, plugin: "t3", external: true }, thread)).toBe(false);
    expect(pluginServesCard({ ...report, ops: [op, op] }, compose)).toBe(false);
    expect(pluginServesCard({ ...report, capability: { targets: ["place"] } }, place)).toBe(false);
  });
  it("lets a built-in plugin reach only the workload drivers and place cards that it declares", () => {
    const report = { plugin: "compose", external: false, capability: { workload: ["compose" as const] } };
    expect([compose, worker, place, thread].map((each) => pluginServesCard(report, each))).toEqual([
      true,
      false,
      false,
      false,
    ]);
    const exec = { plugin: "exec", external: false, capability: { targets: ["place" as const] } };
    expect([compose, place].map((each) => pluginServesCard(exec, each))).toEqual([false, true]);
    // A built-in plugin that declares nothing reaches no card.
    expect(pluginServesCard({ plugin: "compose", external: false }, compose)).toBe(false);
  });

  it("keeps an external plugin to its own external:<plugin> capability, whatever it declares", () => {
    // A workload or place claim of an external plugin counts for nothing.
    const t3 = {
      plugin: "t3",
      external: true,
      capability: { workload: ["compose" as const], targets: ["place" as const] },
    };
    expect([compose, place, thread, both].map((each) => pluginServesCard(t3, each))).toEqual([
      false,
      false,
      true,
      true,
    ]);
    expect(pluginServesCard({ plugin: "claude", external: true }, thread)).toBe(false);
    // An external plugin with the name of a built-in plugin or of a capability reaches nothing.
    for (const plugin of ["compose", "secrets", "workload"])
      expect(
        pluginServesCard(
          { plugin, external: true },
          card("x", { capabilities: { [`external:${plugin}`]: {} } }),
        ),
      ).toBe(false);
  });
});

describe("capabilityRulesFrom", () => {
  it("takes requires and conflictsWith of an external plugin for its own capability only", () => {
    const rulesFor = capabilityRulesFrom([
      {
        plugin: "t3",
        external: true,
        capability: { requires: ["workload", "not-a-capability"], conflictsWith: ["zone", "placeId"] },
      },
      // A built-in plugin never changes the rules of a capability.
      { plugin: "compose", external: false, capability: { workload: ["compose"] } },
    ]);
    expect(rulesFor("external:t3")).toMatchObject({
      requires: ["workload"],
      conflictsWith: ["zone", "placeId"],
    });
    expect(rulesFor("workload")).toBe(CAPABILITY_RULES.workload);
    // A plugin that no machine reports keeps the default rules.
    expect(rulesFor("external:claude")).toMatchObject({ requires: [], conflictsWith: [] });
  });
});
