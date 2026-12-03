import { describe, expect, it } from "vitest";
import { ACCESS_NAME_PREFIX, SESSION_STEP_MS, planDesired, type DesiredCfObject } from "./plan.ts";
import { EDGE_SCRIPT, HOUR, T0, exposure, plan, wire, world } from "./testkit.ts";

const ofKind = <K extends DesiredCfObject["kind"]>(objects: readonly DesiredCfObject[], kind: K) =>
  objects.filter((object): object is Extract<DesiredCfObject, { kind: K }> => object.kind === kind);

describe("planDesired", () => {
  it("compiles only full-level, no-ask Wires into Access policies", () => {
    const { objects } = plan(
      world([
        wire("scoped", { card: "site" }, "alice", { ops: ["compose.logs"] }),
        wire("asks", { room: "work" }, "bob", { asks: "alice" }),
      ]),
      [exposure()],
    );
    expect(ofKind(objects, "access_policy")).toEqual([]);
    // The hostname still gets an application with no policy, so it fails closed.
    expect(ofKind(objects, "access_app").map((app) => app.body.policyKeys)).toEqual([[]]);
  });

  it("gives a public card one Bypass policy and nothing else", () => {
    const { objects } = plan(world([wire("w", { room: "work" }, "alice")], { publicSite: true }), [
      exposure(),
    ]);
    expect(
      ofKind(objects, "access_policy").map((policy) => [policy.body.decision, policy.body.include]),
    ).toEqual([["bypass", [{ everyone: {} }]]]);
  });

  it("closes a public card behind its Wires in lockdown (K-1504)", () => {
    const { objects } = plan(
      world([wire("w", { room: "work" }, "alice")], { publicSite: true }),
      [exposure()],
      T0,
      "lockdown",
    );
    expect(ofKind(objects, "access_policy").map((policy) => policy.body.decision)).toEqual(["allow"]);
  });

  it("splits people, passkey people and tokens, and leaves out a token with no service token id", () => {
    const graph = world([
      wire("a", { room: "work" }, "alice"),
      wire("b", { card: "site" }, "bob", { needsPasskey: true }),
      wire("c", { card: "site" }, "ci", { level: "use" }),
    ]);
    const { objects, missingTokens } = plan(graph, [exposure()]);
    expect(
      ofKind(objects, "access_policy").map((policy) => ({
        key: policy.key,
        decision: policy.body.decision,
        include: policy.body.include,
        mfa: policy.body.mfa_config !== undefined,
      })),
    ).toEqual([
      {
        key: "site:people",
        decision: "allow",
        include: [{ email: { email: "alice@example.com" } }],
        mfa: false,
      },
      {
        key: "site:people-passkey",
        decision: "allow",
        include: [{ email: { email: "bob@example.com" } }],
        mfa: true,
      },
      {
        key: "site:tokens",
        decision: "non_identity",
        include: [{ service_token: { token_id: "token-ci" } }],
        mfa: false,
      },
    ]);
    expect(missingTokens).toEqual([]);

    const unknown = planDesired({
      graph,
      exposures: [exposure()],
      now: T0,
      edgeScript: EDGE_SCRIPT,
      serviceTokenId: () => null,
      pauseMode: "off",
    });
    expect(unknown.missingTokens).toEqual(["token:client-ci"]);
    expect(ofKind(unknown.objects, "access_policy").map((policy) => policy.key)).not.toContain("site:tokens");
  });

  it("names a machine's service token like a token's, and leaves out its attested sub-identities (K-107)", () => {
    const graph = world([
      wire("c", { card: "site" }, "ci"),
      wire("m", { card: "site" }, "mac", { level: "use" }),
      wire("w", { card: "site" }, "mac-web"),
    ]);
    const tokens = (serviceTokenId: Parameters<typeof planDesired>[0]["serviceTokenId"] | null) => {
      const result =
        serviceTokenId === null
          ? plan(graph, [exposure()])
          : planDesired({
              graph,
              exposures: [exposure()],
              now: T0,
              edgeScript: EDGE_SCRIPT,
              serviceTokenId,
              pauseMode: "off",
            });
      return {
        include: ofKind(result.objects, "access_policy").flatMap((policy) => policy.body.include),
        missing: result.missingTokens,
      };
    };
    expect(tokens(null)).toEqual({
      include: [{ service_token: { token_id: "token-ci" } }, { service_token: { token_id: "token-mac" } }],
      missing: [],
    });
    // A machine without a service token id fails closed, like a token.
    expect(tokens(() => null)).toEqual({ include: [], missing: ["place:mac", "token:client-ci"] });
  });

  it("caps session_duration to the shortest timed Wire, rounded up to the step", () => {
    const sessionAt = (endsAt: number | null) =>
      ofKind(
        plan(world([wire("a", { room: "work" }, "alice"), wire("t", { card: "site" }, "bob", { endsAt })]), [
          exposure(),
        ]).objects,
        "access_app",
      )[0]?.body.session_duration;
    expect(sessionAt(null)).toBe("720h");
    expect(sessionAt(T0 + 2 * HOUR)).toBe("2h");
    expect(sessionAt(T0 + 10 * 60_000)).toBe(`${SESSION_STEP_MS / 60_000}m`);
    expect(sessionAt(T0 + HOUR + 20 * 60_000)).toBe("90m");
  });

  it("puts the offline route in front of a tunnel and keeps its DNS record and ingress (K-1108)", () => {
    const graph = world([wire("a", { room: "work" }, "alice")]);
    const target = { kind: "tunnel", tunnelId: "tun-1", service: "http://localhost:8080" } as const;
    const online = plan(graph, [exposure({ ...target, offline: false })]).objects;
    const offline = plan(graph, [exposure({ ...target, offline: true })]).objects;
    expect(offline.filter((object) => object.kind !== "worker_route")).toEqual(online);
    expect(ofKind(offline, "worker_route").map((route) => route.body)).toEqual([
      { zoneId: "zone-1", pattern: "site.example.com/*", script: EDGE_SCRIPT },
    ]);
  });

  it("is deterministic and names every Access object with the kitshn prefix", () => {
    const graph = world([wire("a", { room: "work" }, "alice"), wire("c", { card: "site" }, "ci")]);
    const exposures = [
      exposure(),
      exposure({ kind: "worker", script: "site-app" }, "app.example.com"),
      exposure({ kind: "r2" }, "files.example.com"),
      exposure(
        { kind: "tunnel", tunnelId: "tun-1", service: "http://localhost:9090", offline: false },
        "b.example.com",
      ),
    ];
    const forward = plan(graph, exposures).objects;
    expect(plan(graph, [...exposures].reverse()).objects).toEqual(forward);
    for (const object of forward)
      if (object.kind === "access_app" || object.kind === "access_policy")
        expect(object.body.name.startsWith(ACCESS_NAME_PREFIX)).toBe(true);
    expect(
      ofKind(forward, "tunnel_ingress").map((ingress) => ingress.body.ingress.map((rule) => rule.hostname)),
    ).toEqual([["b.example.com", "site.example.com"]]);
  });

  it("refuses two exposures of one hostname", () => {
    expect(() => plan(world([]), [exposure(), exposure({ kind: "r2" })])).toThrow(/site\.example\.com/);
  });
});
