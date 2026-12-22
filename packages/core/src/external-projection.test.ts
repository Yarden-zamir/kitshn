import { describe, expect, it } from "vitest";
import { siteLogins } from "./active-site.ts";
import { buildGraph } from "./build.ts";
import { CONTENT_MFA_MS as day, externalProjection } from "./compile.ts";
import { C, M, W, card, onCard, onRoom, set, wire, world } from "./testkit.ts";
import type { PolicyWire } from "./wire-policy.ts";
import { ACCESS_WINDOW_MS, type WireRequirement } from "./wire-requirements.ts";

const id = C("site");
const site = card(id, "work", {
  placeId: "box",
  capabilities: {
    workload: { version: 1, config: { driver: "site" }, grantedBy: null },
    data: { version: 1, config: {}, grantedBy: null },
  },
});
const input = world([], { cards: [site], members: [set("mixed", "everyone", "alice", "ci")] });
const project = (wires: PolicyWire[], age = ACCESS_WINDOW_MS) => externalProjection({ ...input, wires }, age);
const verify = (maxAgeMs: number | null, method = "access-passkey") =>
  ({ kind: "verification", methods: [method], maxAgeMs }) as const;
function grant(key: string, who: string, ...requirements: WireRequirement[]): PolicyWire {
  const { asks: _, needsPasskey: __, ...scope } = wire(key, onRoom("work"), who, { level: "control" });
  return { ...scope, requirements };
}
describe("external Wire projection", () => {
  it.each([
    { kind: "approval", memberId: M("bob") } as const,
    {
      kind: "signed-check",
      predicate: "ci",
      subject: "commit",
      parameters: {},
      issuers: ["provider"],
    } as const,
    verify(day, "trusted-device"),
    verify(day - 1),
    verify(0),
    verify(null),
  ])("omits the whole conditional path on every route for %j", (row) => {
    const p = project([grant("a", "mixed", verify(day), row)]);
    expect(p.omitted.has(W("a"))).toBe(true);
    expect(p.access(id, 0, "off")).toMatchObject({ bypass: false, allow: [] });
    expect(p.siteLevel(id, M("alice"), true, 0, "off")).toBeNull();
    expect(p.siteLogins(id, 0, "off")).toEqual({ plain: null, passkey: null });
    expect(p.daemon(id, 0, "off")).toMatchObject({
      public: false,
      rows: [],
      activeSite: { everyoneLevel: null },
    });
    expect(p.doors(id, 0, "off")).toMatchObject({ openToAll: false, people: [] });
  });
  it("distinguishes legacy flags, explicit overrides and live inheritance", () => {
    const wires = [
      wire("old", onCard(id), "alice", { needsPasskey: true }),
      grant("live", "mixed", verify(null)),
      grant("fixed", "bob", verify(day)),
    ];
    expect(ACCESS_WINDOW_MS).toBe(600000);
    expect(
      project(wires, 0)
        .daemon(id, 0, "off")
        .rows.map((r) => [r.leafId, r.level, r.needsPasskey]),
    ).toEqual([
      ["alice", "view", true],
      ["bob", "control", true],
    ]);
    const p = project(wires, day);
    expect(p.siteLevel(id, M("alice"), false, 0, "off")).toBeNull();
    expect(p.siteLevel(id, M("alice"), true, 0, "off")).toBe("control");
    expect(p.access(id, 0, "off").allow.map((e) => e.leafId)).toEqual(["alice", "bob"]);
    expect(p.siteLogins(id, 0, "off").passkey?.allow).toHaveLength(2);
    expect(p.doors(id, 0, "off")).toMatchObject({ openToAll: false, people: [] });
  });
  it("preserves independent levels through expiry and cannot extend a timed plain grant", () => {
    const p = project([
      grant("blocked", "mixed", verify(0)),
      grant("protected", "alice", verify(day)),
      wire("low", onCard(id), "alice"),
      wire("high", onCard(id), "alice", { level: "use", endsAt: 15 }),
      { ...grant("op", "mixed"), ops: ["files.read"] },
    ]);
    const policy = p.schedule(1, 20, (at) =>
      [...p.tables(C("box"), at, "off").values()].find((t) => t.cardId === id),
    );
    expect(policy.current?.rows.map((r) => r.level)).toEqual(["use", "control"]);
    expect(policy.transitions[0]?.value?.rows.map((r) => r.level)).toEqual(["view", "control"]);
    expect(p.siteLevel(id, M("alice"), false, 15, "off")).toBe("view");
    expect(p.doors(id, 14, "off")).toMatchObject({ people: [{ leafId: "alice" }] });
    expect(p.doors(id, 15, "off")).toMatchObject({ people: [] });
    expect(p.unconditional(W("blocked"))).toBe(false);
    expect(p.unconditional(W("op"))).toBe(true);
  });
  it("projects everyone independently of protected writers and closes bypass in lockdown", () => {
    const p = project([
      wire("read", onCard(id), "everyone"),
      grant("write", "alice", verify(day)),
      grant("invalid", "everyone", verify(day)),
    ]);
    expect(p.siteLevel(id, null, true, 0, "off")).toBe("view");
    expect(p.siteLogins(id, 0, "off").passkey?.allow.map((row) => row.leafId)).toEqual(["alice"]);
    expect(p.siteLevel(id, M("alice"), true, 0, "lockdown")).toBeNull();
    expect(p.daemon(id, 0, "lockdown").activeSite?.everyoneLevel).toBeNull();
    expect(p.doors(id, 0, "lockdown")).toMatchObject({ openToAll: false, people: [] });
    expect(p.access(id, 0, "lockdown").bypass).toBe(false);
  });
  it("admits any login to the plain app only while everyone views a site that asks for it", () => {
    const open = card(id, "work", {
      placeId: "box",
      capabilities: {
        workload: { version: 1, config: { driver: "site" }, grantedBy: null },
        data: { version: 1, config: { state: true, anyLogin: true }, grantedBy: null },
      },
    });
    const at = (wires: PolicyWire[], mode: "off" | "pause" | "lockdown" = "off") => {
      const p = externalProjection(
        { ...input, cards: input.cards.map((c) => (c.id === id ? open : c)), wires },
        day,
      );
      const graph = world(wires as never, {
        cards: [open],
        members: [set("mixed", "everyone", "alice", "ci")],
      });
      const direct = siteLogins(buildGraph(graph), id, p.access(id, 0, mode), 0);
      const projected = p.siteLogins(id, 0, mode);
      // The Worker and the reconciler read either one, so they must never disagree.
      expect(projected.plain?.anyLogin).toBe(direct.plain?.anyLogin);
      expect(projected.passkey?.anyLogin).toBeUndefined();
      expect(direct.passkey?.anyLogin).toBeUndefined();
      return projected.plain?.anyLogin === true;
    };
    const view = wire("read", onCard(id), "everyone");
    const owner = wire("write", onCard(id), "alice", { level: "control", needsPasskey: true });
    expect(at([view])).toBe(true);
    expect(at([view, owner])).toBe(true);
    expect(at([view], "pause")).toBe(true);
    expect(at([view], "lockdown")).toBe(false);
    expect(at([owner])).toBe(false);
    expect(at([])).toBe(false);
    expect(at([wire("write", onCard(id), "everyone", { level: "use" })])).toBe(false);
  });
});
