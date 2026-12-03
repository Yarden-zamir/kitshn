import { describe, expect, it } from "vitest";
import type { CardId } from "@kitshn/core/client";
import {
  ACCESS_NAME_PREFIX,
  SESSION_STEP_MS,
  planDesired,
  type AccessAppListing,
  type DesiredCfObject,
  type TunnelSites,
} from "./plan.ts";
import { EDGE_SCRIPT, HOUR, T0, ZONE, exposure, plan, wire, world } from "./testkit.ts";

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
      teamName: "team",
      accessApps: [],
      tunnels: new Map(),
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
              teamName: "team",
              accessApps: [],
              tunnels: new Map(),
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

/** Machine `mac` on `tun-1`: two Compose apps (one public), a T3 app, and the dev server of card `site`. */
describe("planDesired tunnel ingress (K-603, K-1105, K-1623, #348)", () => {
  const graph = world([wire("a", { room: "work" }, "alice")], {
    cards: [
      { id: "money", kind: "compose-app" },
      { id: "tick3d", kind: "compose-app", public: true },
      { id: "t3", kind: "t3-app" },
    ],
  });
  const at = (
    cardId: string,
    hostname: string,
    service: string,
    more: { httpHostHeader?: "localhost" } = {},
  ) => ({
    cardId: cardId as CardId,
    hostname,
    zoneId: ZONE,
    target: { kind: "tunnel", tunnelId: "tun-1", service, offline: false, ...more } as const,
  });
  const exposures = [
    at("tick3d", "tick3d.example.com", "unix:/s/tick3d/app.sock"),
    at("t3", "t3-vps.example.com", "http://localhost:3773"),
    at("money", "money.example.com", "unix:/s/money/app.sock"),
    at("site", "dev.example.com", "http://localhost:5173", { httpHostHeader: "localhost" }),
  ];
  const accessApps: AccessAppListing[] = [
    {
      name: "T3 assets",
      // DNS names compare in lowercase, so the host of this path is t3-vps.example.com.
      domain: "T3-VPS.example.com/assets/*",
      aud: "aud-assets",
      policies: [{ decision: "bypass" }],
    },
    {
      name: "T3 guest",
      domain: "t3-vps.example.com/guest",
      aud: "aud-guest",
      policies: [{ decision: "allow" }],
    },
    {
      name: "T3 MCP",
      domain: "t3-vps.example.com/mcp",
      self_hosted_domains: ["t3-vps.example.com/mcp", "t3-vps.example.com/.well-known/*"],
      aud: "aud-mcp",
      policies: [{ decision: "non_identity" }],
    },
    // kitshn's own applications never make path rules.
    { name: `${ACCESS_NAME_PREFIX}t3-vps.example.com/x`, domain: "t3-vps.example.com/x", aud: "aud-own" },
    { name: "Other host", domain: "other.example.com/mcp", aud: "aud-other" },
  ];
  const ingressOf = (objects: readonly DesiredCfObject[]) => ofKind(objects, "tunnel_ingress");
  const placed = (applied: TunnelSites["applied"], ...hosts: string[]) =>
    new Map([["tun-1", { placed: new Set(hosts), applied }]]);

  it("puts the paths of other applications first, checks private hosts, and leaves public hosts unchecked", () => {
    const result = plan(graph, exposures, T0, "off", { accessApps });
    expect(result.heldTunnels).toEqual([]);
    expect(ingressOf(result.objects).map((object) => object.body)).toEqual([
      {
        tunnelId: "tun-1",
        teamName: "team",
        ingress: [
          {
            hostname: "dev.example.com",
            service: "http://localhost:5173",
            httpHostHeader: "localhost",
            check: { app: "site:dev.example.com" },
          },
          {
            hostname: "money.example.com",
            service: "unix:/s/money/app.sock",
            check: { app: "money:money.example.com" },
          },
          {
            hostname: "t3-vps.example.com",
            path: "^/\\.well-known/.*",
            service: "http://localhost:3773",
            check: { aud: "aud-mcp" },
          },
          {
            hostname: "t3-vps.example.com",
            path: "^/assets/.*",
            service: "http://localhost:3773",
            check: null,
          },
          {
            hostname: "t3-vps.example.com",
            path: "^/guest(/|$)",
            service: "http://localhost:3773",
            check: { aud: "aud-guest" },
          },
          {
            hostname: "t3-vps.example.com",
            path: "^/mcp(/|$)",
            service: "http://localhost:3773",
            check: { aud: "aud-mcp" },
          },
          {
            hostname: "t3-vps.example.com",
            service: "http://localhost:3773",
            check: { app: "t3:t3-vps.example.com" },
          },
          { hostname: "tick3d.example.com", service: "unix:/s/tick3d/app.sock", check: null },
        ],
      },
    ]);
    expect(plan(graph, [...exposures].reverse(), T0, "off", { accessApps }).objects).toEqual(result.objects);
  });

  it("keeps the applied rules of a placed card that no exposure reports", () => {
    const applied = [
      {
        hostname: "groceries.example.com",
        path: "^/api(/|$)",
        service: "unix:/s/groceries/app.sock",
        originRequest: { access: { required: true as const, teamName: "team", audTag: ["aud-api"] } },
      },
      {
        hostname: "groceries.example.com",
        service: "unix:/s/groceries/app.sock",
        originRequest: { access: { required: true as const, teamName: "team", audTag: ["aud-groceries"] } },
      },
      { hostname: "gone.example.com", service: "http://localhost:1" },
    ];
    const result = plan(graph, exposures, T0, "off", {
      tunnels: placed(applied, "money.example.com", "groceries.example.com", "never.example.com"),
    });
    expect(result.heldTunnels).toEqual([]);
    expect(result.keptHostnames).toEqual(["groceries.example.com", "never.example.com"]);
    const rules = ingressOf(result.objects)[0]?.body.ingress ?? [];
    expect(rules.map((rule) => [rule.hostname, rule.path ?? null, rule.check])).toEqual([
      ["dev.example.com", null, { app: "site:dev.example.com" }],
      ["groceries.example.com", "^/api(/|$)", { aud: "aud-api" }],
      ["groceries.example.com", null, { aud: "aud-groceries" }],
      ["money.example.com", null, { app: "money:money.example.com" }],
      ["t3-vps.example.com", null, { app: "t3:t3-vps.example.com" }],
      ["tick3d.example.com", null, null],
    ]);
  });

  it("holds a tunnel whose rules are unknown while a placed card goes unreported, or without the Access list", () => {
    const unknown = plan(graph, [exposures[1]!], T0, "off", { tunnels: placed(null, "money.example.com") });
    expect(ingressOf(unknown.objects)).toEqual([]);
    expect(unknown.heldTunnels.map((held) => held.tunnelId)).toEqual(["tun-1"]);
    expect(unknown.heldTunnels[0]?.reason).toContain("money.example.com");

    // A placed card that is reported needs nothing from the tunnel.
    const reported = plan(graph, exposures, T0, "off", { tunnels: placed(null, "money.example.com") });
    expect(reported.heldTunnels).toEqual([]);
    expect(ingressOf(reported.objects)).toHaveLength(1);

    const noList = plan(graph, exposures, T0, "off", { accessApps: null });
    expect(ingressOf(noList.objects)).toEqual([]);
    expect(noList.heldTunnels.map((held) => held.tunnelId)).toEqual(["tun-1"]);
  });
});
