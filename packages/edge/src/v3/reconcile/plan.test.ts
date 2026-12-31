import { describe, expect, it } from "vitest";
import { EVERYONE_MEMBER_ID, KERNEL_SETS, type CardId, type Graph } from "@kitshn/core/client";
import {
  ACCESS_NAME_PREFIX,
  PUBLIC_OP_KEY,
  SESSIONS_APP_KEY,
  SESSION_STEP_MS,
  foreignPaths,
  lanCardsOf,
  planDesired,
  routesSite,
  type AccessAppListing,
  type DesiredCfObject,
  type Exposure,
  type PlacedTunnel,
} from "./plan.ts";
import { EDGE_SCRIPT, HOUR, T0, ZONE, exposure, plan, wire, world } from "./testkit.ts";
import type { PauseMode } from "@kitshn/core/client";

const ofKind = <K extends DesiredCfObject["kind"]>(objects: readonly DesiredCfObject[], kind: K) =>
  objects.filter((object): object is Extract<DesiredCfObject, { kind: K }> => object.kind === kind);

describe("planDesired", () => {
  it("verifies each Site route against its Access app, script or exact unheld socket", () => {
    const graph = world([wire("a", { card: "site" }, "alice")]);
    const site = exposure({ kind: "r2" });
    const edge = plan(graph, [site]);
    const verify = (p: typeof edge, socket: string | null = null) =>
      routesSite(p, site.cardId, [site.hostname], EDGE_SCRIPT, socket);
    expect(verify(edge)).toBe(true);
    expect(verify({ ...edge, objects: edge.objects.filter((item) => item.kind !== "access_app") })).toBe(
      false,
    );
    expect(verify({ ...edge, keptHostnames: [site.hostname] })).toBe(false);
    expect(verify(plan(graph, [exposure({ kind: "worker", script: "old" })]))).toBe(false);
    const machine = plan(graph, [
      exposure({ kind: "tunnel", tunnelId: "tun-1", service: "unix:/site", offline: false }),
    ]);
    expect(verify(machine, "unix:/site")).toBe(true);
    expect(verify(machine, "unix:/compose")).toBe(false);
    expect(
      verify({ ...machine, heldTunnels: [{ tunnelId: "tun-1", reason: "offline" }] }, "unix:/site"),
    ).toBe(false);
  });

  it("guards every session host with the one kitshn sessions app, which admits each member, and no card app", () => {
    const session = exposure(
      { kind: "tunnel", tunnelId: "tun-1", service: "unix:/run/kitshn/session.sock", offline: false },
      "kitshn-s-site.example.com",
    );
    const { objects } = plan(world([wire("w", { room: "work" }, "alice")]), [session], T0, "off", {
      sessions: {
        hostnames: ["kitshn-s-site.example.com", "KITSHN-S-mac.example.com"],
        people: ["Alice@example.com", "bob@example.com"],
        tokenIds: ["token-ci", "token-relay"],
      },
    });
    expect(ofKind(objects, "access_app")).toEqual([
      {
        kind: "access_app",
        key: SESSIONS_APP_KEY,
        body: {
          name: "kitshn sessions",
          type: "self_hosted",
          domain: "kitshn-s-mac.example.com",
          destinations: [
            { type: "public", uri: "kitshn-s-mac.example.com" },
            { type: "public", uri: "kitshn-s-site.example.com" },
          ],
          session_duration: "720h",
          same_site_cookie_attribute: "lax",
          eager_redirect_cookie_setting: false,
          policyKeys: [`${SESSIONS_APP_KEY}:people`, `${SESSIONS_APP_KEY}:tokens`],
        },
      },
    ]);
    expect(ofKind(objects, "access_policy").map((policy) => [policy.body.name, policy.body.include])).toEqual(
      [
        [
          "kitshn sessions people",
          [{ email: { email: "alice@example.com" } }, { email: { email: "bob@example.com" } }],
        ],
        [
          "kitshn sessions tokens",
          [{ service_token: { token_id: "token-ci" } }, { service_token: { token_id: "token-relay" } }],
        ],
      ],
    );
    expect(ofKind(objects, "tunnel_ingress")[0]?.body.ingress).toEqual([
      {
        hostname: "kitshn-s-site.example.com",
        service: "unix:/run/kitshn/session.sock",
        check: { app: SESSIONS_APP_KEY },
      },
    ]);
    // With no session host, there is no app.
    expect(
      ofKind(
        plan(world([]), [], T0, "off", { sessions: { hostnames: [], people: ["a@b.c"], tokenIds: [] } })
          .objects,
        "access_app",
      ),
    ).toEqual([]);
  });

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
    expect([...unknown.heldCards.keys()]).toEqual(["site"]);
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

  it("keeps a hostname with its first claim, and plans every other hostname around a second claim (H6)", () => {
    const graph = world([wire("a", { room: "work" }, "alice")], {
      cards: [{ id: "thief", capabilities: { "external:t3": { type: "t3-app" } } }],
    });
    const result = plan(graph, [
      exposure(),
      { ...exposure({ kind: "r2" }, "SITE.example.com"), cardId: "thief" as CardId },
      exposure({ kind: "r2" }, "other.example.com"),
    ]);
    expect(result.conflicts).toEqual([
      { hostname: "SITE.example.com", cardId: "thief", reason: "another exposure claims it first" },
    ]);
    expect(ofKind(result.objects, "dns").map((dns) => dns.key)).toEqual([
      "other.example.com",
      "site.example.com",
    ]);
    expect(ofKind(result.objects, "access_app").map((app) => app.key)).toEqual([
      "site:other.example.com",
      "site:site.example.com",
    ]);
  });
});

/** Machine `mac` on `tun-1`: two Compose apps (one public), a T3 app, and the dev server of card `site`. */
describe("planDesired tunnel ingress (K-603, K-1105, K-1623, #348)", () => {
  const graph = world([wire("a", { room: "work" }, "alice")], {
    cards: [
      { id: "money", capabilities: { workload: { driver: "compose" } } },
      { id: "tick3d", public: true, capabilities: { workload: { driver: "compose" } } },
      { id: "t3", capabilities: { "external:t3": { type: "t3-app" } } },
    ],
  });
  const at = (cardId: string, hostname: string, service: string) => ({
    cardId: cardId as CardId,
    hostname,
    zoneId: ZONE,
    target: { kind: "tunnel", tunnelId: "tun-1", service, offline: false } as const,
  });
  const exposures = [
    at("tick3d", "tick3d.example.com", "unix:/s/tick3d/app.sock"),
    at("t3", "t3-vps.example.com", "http://localhost:3773"),
    at("money", "money.example.com", "unix:/s/money/app.sock"),
    at("site", "dev.example.com", "http://localhost:5173"),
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
  /** The tunnel of `mac` with each hostname of a placed card, mapped to its card. */
  const placed = (applied: PlacedTunnel["applied"], hosts: Record<string, string> = {}) =>
    new Map<string, PlacedTunnel>([
      ["tun-1", { placed: new Map(Object.entries(hosts) as Array<[string, CardId]>), applied }],
    ]);

  it("orders a literal before an equally long public wildcard regardless of listing order", () => {
    const files = accessApps[0]!;
    const guest = { ...accessApps[1]!, domain: "t3-vps.example.com/assets/x" };
    for (const apps of [
      [files, guest],
      [guest, files],
    ])
      expect(foreignPaths(apps, "t3-vps.example.com")).toEqual([
        { path: "/assets/x", aud: "aud-guest" },
        { path: "/assets/*", aud: null },
      ]);
  });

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

  /** `graph` with the workload of `id` asking for LAN ingress on the shared machine `mac` (tunnel ingress). */
  const withLan = (id: string): Graph => ({
    ...graph,
    cards: new Map(
      [...graph.cards].map(([key, card]) => {
        const workload = card.capabilities.workload;
        return [
          key,
          key !== id || workload === undefined
            ? card
            : {
                ...card,
                capabilities: {
                  ...card.capabilities,
                  workload: { ...workload, config: { ...workload.config, ingress: "lan" } },
                },
              },
        ];
      }),
    ),
  });
  const hostsOf = (objects: readonly DesiredCfObject[]) => [
    ...ofKind(objects, "dns").map((item) => item.key),
    ...ofKind(objects, "access_app").map((item) => item.body.domain),
    ...ingressOf(objects).flatMap((item) => item.body.ingress.map((rule) => rule.hostname)),
  ];

  it("makes no Cloudflare object for a LAN workload of a shared machine, and keeps its neighbours", () => {
    const lan = withLan("money");
    expect([...lanCardsOf(lan)]).toEqual(["money"]);
    expect([...lanCardsOf(graph)]).toEqual([]);
    const result = plan(lan, exposures, T0, "off", { accessApps });
    expect(hostsOf(result.objects)).not.toContain("money.example.com");
    for (const host of ["tick3d.example.com", "t3-vps.example.com", "dev.example.com"])
      expect(hostsOf(result.objects)).toContain(host);
    expect(result.heldCards.has("money" as CardId)).toBe(false);
    expect(result.keptHostnames).toEqual([]);
  });

  it("never keeps or holds a LAN workload when its shared tunnel holds or withdraws", () => {
    const lan = withLan("money");
    const applied = [
      { hostname: "money.example.com", service: "unix:/s/money/app.sock" },
      { hostname: "gone.example.com", service: "http://localhost:1" },
    ];
    // The Access list is unknown, so the tunnel holds: its other records stay, the LAN host goes.
    const held = plan(lan, exposures, T0, "off", {
      accessApps: null,
      tunnels: placed(applied, { "money.example.com": "money", "t3-mac.example.com": "t3" }),
    });
    expect(held.heldTunnels.map((each) => each.tunnelId)).toEqual(["tun-1"]);
    expect(held.keptHostnames).toEqual(["gone.example.com", "t3-mac.example.com"]);
    expect(held.heldCards.has("money" as CardId)).toBe(false);
    expect(held.heldCards.has("tick3d" as CardId)).toBe(true);
    expect(hostsOf(held.objects)).not.toContain("money.example.com");
    // A settled tunnel drops the old rule of the LAN host and serves the rest.
    const settled = plan(lan, exposures, T0, "off", {
      accessApps,
      tunnels: placed(applied, { "money.example.com": "money" }),
    });
    expect(settled.heldTunnels).toEqual([]);
    expect(hostsOf(settled.objects)).not.toContain("money.example.com");
    expect(ingressOf(settled.objects)[0]?.body.ingress.map((rule) => rule.hostname)).toContain(
      "tick3d.example.com",
    );
    // A Site route on a LAN host is never proved through Cloudflare.
    expect(routesSite(settled, "money" as CardId, ["money.example.com"], EDGE_SCRIPT, null)).toBe(false);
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
      tunnels: placed(applied, { "money.example.com": "money", "groceries.example.com": "money" }),
    });
    expect(result.heldTunnels).toEqual([]);
    expect(result.keptHostnames).toEqual(["groceries.example.com"]);
    const rules = ingressOf(result.objects)[0]?.body.ingress ?? [];
    // The path rule keeps the AUD of its own application; the host rule takes the check of its card.
    expect(rules.map((rule) => [rule.hostname, rule.path ?? null, rule.check])).toEqual([
      ["dev.example.com", null, { app: "site:dev.example.com" }],
      ["groceries.example.com", "^/api(/|$)", { aud: "aud-api" }],
      ["groceries.example.com", null, { app: "money:groceries.example.com" }],
      ["money.example.com", null, { app: "money:money.example.com" }],
      ["t3-vps.example.com", null, { app: "t3:t3-vps.example.com" }],
      ["tick3d.example.com", null, null],
    ]);
  });

  it("holds a tunnel whose rules are unknown while a placed card goes unreported, or without the Access list", () => {
    const unknown = plan(graph, [exposures[1]!], T0, "off", {
      tunnels: placed(null, { "money.example.com": "money" }),
    });
    expect(ingressOf(unknown.objects)).toEqual([]);
    expect(unknown.heldTunnels.map((held) => held.tunnelId)).toEqual(["tun-1"]);
    expect(unknown.heldTunnels[0]?.reason).toContain("money.example.com");
    expect(unknown.heldCards.get("money" as CardId)).toBe(unknown.heldTunnels[0]?.reason);
    expect(unknown.heldCards.has(exposures[1]!.cardId)).toBe(true);

    // A placed card that is reported needs nothing from the tunnel.
    const reported = plan(graph, exposures, T0, "off", {
      tunnels: placed(null, { "money.example.com": "money" }),
    });
    expect(reported.heldTunnels).toEqual([]);
    expect(ingressOf(reported.objects)).toHaveLength(1);

    const noList = plan(graph, exposures, T0, "off", { accessApps: null });
    expect(ingressOf(noList.objects)).toEqual([]);
    expect(noList.heldTunnels.map((held) => held.tunnelId)).toEqual(["tun-1"]);
  });

  it("guards a kept hostname with its Access application and the policies of its card, and with no DNS record", () => {
    const result = plan(graph, [], T0, "off", {
      tunnels: placed([], { "t3-mac.example.com": "t3" }),
    });
    expect(result.keptHostnames).toEqual(["t3-mac.example.com"]);
    expect(ofKind(result.objects, "access_app").map((app) => [app.key, app.body.policyKeys])).toEqual([
      ["t3:t3-mac.example.com", ["t3:people"]],
    ]);
    expect(ofKind(result.objects, "dns")).toEqual([]);
  });

  it("holds a tunnel that would lose every route while its place holds cards, and keeps its DNS records", () => {
    const applied = [{ hostname: "t3-mac.example.com", service: "http://localhost:3773" }];
    const held = plan(graph, [], T0, "off", { tunnels: placed(applied) });
    expect(held.heldTunnels.map((each) => each.tunnelId)).toEqual(["tun-1"]);
    expect(ingressOf(held.objects)).toEqual([]);
    expect(held.keptHostnames).toEqual(["t3-mac.example.com"]);

    // A known ingress with no route may be older than the tunnel, so it holds too.
    expect(plan(graph, [], T0, "off", { tunnels: placed([]) }).heldTunnels).toHaveLength(1);
    expect(plan(graph, [], T0, "off", { tunnels: placed(null) }).heldTunnels).toHaveLength(1);
    // An empty place lets its routes go.
    expect(plan(graph, []).heldTunnels).toEqual([]);
  });

  it("holds a tunnel whose known ingress lacks a rule of an unreported placed hostname, and keeps every record", () => {
    const applied = [
      { hostname: "groceries.example.com", service: "unix:/g.sock" },
      { hostname: "gone.example.com", service: "http://localhost:1" },
    ];
    const result = plan(graph, exposures, T0, "off", {
      tunnels: placed(applied, { "groceries.example.com": "money", "never.example.com": "money" }),
    });
    expect(ingressOf(result.objects)).toEqual([]);
    expect(result.heldTunnels.map((held) => held.tunnelId)).toEqual(["tun-1"]);
    expect(result.heldTunnels[0]?.reason).toContain("never.example.com");
    // Reported hostnames keep their planned DNS; the engine must not hold those.
    expect(result.keptHostnames).toEqual(["gone.example.com", "groceries.example.com", "never.example.com"]);
  });

  it("holds no tunnel that it read: each unreported address keeps its live rule, and no other rule stays", () => {
    const originRequest = { noTLSVerify: true };
    const applied = [
      { hostname: "groceries.example.com", path: "^/api", service: "https://api" },
      { hostname: "groceries.example.com", service: "https://g", originRequest },
      { hostname: "gone.example.com", service: "http://localhost:1" },
    ];
    const read = (rules: typeof applied, hosts: Record<string, string>, reported: Exposure[]) =>
      plan(graph, reported, T0, "off", {
        tunnels: new Map([["tun-1", { ...placed(rules, hosts).get("tun-1")!, live: true }]]),
      });
    const hosts = { "groceries.example.com": "site", "never.example.com": "t3" };
    const result = read(applied, hosts, [exposures[2]!]);
    expect(result.heldTunnels).toEqual([]);
    expect(
      ingressOf(result.objects)[0]?.body.ingress.map((rule) => [
        rule.hostname,
        rule.path,
        rule.service,
        rule.origin,
      ]),
    ).toEqual([
      ["groceries.example.com", "^/api", "https://api", undefined],
      ["groceries.example.com", undefined, "https://g", originRequest],
      ["money.example.com", undefined, "unix:/s/money/app.sock", undefined],
    ]);
    expect([...result.heldCards.keys()].sort()).toEqual(["site", "t3"]);
    expect(result.keptHostnames).toEqual(["groceries.example.com", "never.example.com"]);
    // With no rule left, the tunnel gets the empty list.
    const empty = read([applied[2]!], { "never.example.com": "t3" }, []);
    expect(empty.heldTunnels).toEqual([]);
    expect(ingressOf(empty.objects).map((object) => object.body.ingress)).toEqual([[]]);
  });

  it("gives a kept host rule the check of its card: none while public, its app while private", () => {
    const applied = [
      {
        hostname: "t3-mac.example.com",
        service: "http://localhost:3773",
        originRequest: { access: { required: true as const, teamName: "team", audTag: ["aud-stale"] } },
      },
    ];
    const checkOf = (isPublic: boolean) =>
      ingressOf(
        plan(
          world([wire("a", { room: "work" }, "alice")], {
            cards: [{ id: "t3", public: isPublic, capabilities: { "external:t3": { type: "t3-app" } } }],
          }),
          [],
          T0,
          "off",
          {
            tunnels: placed(applied, { "t3-mac.example.com": "t3" }),
          },
        ).objects,
      )[0]?.body.ingress.map((rule) => rule.check);
    expect(checkOf(false)).toEqual([{ app: "t3:t3-mac.example.com" }]);
    expect(checkOf(true)).toEqual([null]);
  });

  it("keeps no hostname that an exposure claims, also on another tunnel or a Worker", () => {
    const result = plan(graph, [exposure({ kind: "r2" }, "money.example.com")], T0, "off", {
      tunnels: placed([], { "money.example.com": "money" }),
    });
    expect(result.keptHostnames).toEqual([]);
  });
});

describe("planDesired on a machine that was only on its local network", () => {
  const onMac = (lanCards: string[] = []) =>
    world([], {
      lanCards,
      cards: [
        {
          id: "app",
          public: true,
          capabilities: { workload: { driver: "compose", hostnames: ["app.example.com"] } },
        },
      ],
    });
  const appExposure: Exposure = {
    cardId: "app" as CardId,
    hostname: "app.example.com",
    zoneId: ZONE,
    target: { kind: "tunnel", tunnelId: "tun-1", service: "http://localhost:8080", offline: false },
  };
  const placedApp: ReadonlyMap<string, PlacedTunnel> = new Map([
    ["tun-1", { placed: new Map([["app.example.com", "app" as CardId]]), applied: [] }],
  ]);

  it("makes no DNS record, Tunnel route or Access app for a card from then, even with an everyone Wire", () => {
    const tunnel = plan(onMac(), [appExposure]);
    expect(tunnel.objects.map((object) => object.kind)).toEqual(
      expect.arrayContaining(["dns", "tunnel_ingress", "access_app"]),
    );
    // `placedTunnels` (cloudflare.ts) names no tunnel of a lan card, so nothing there holds or keeps a route.
    const lan = plan(onMac(["app"]), [appExposure]);
    expect(lan.objects).toEqual([]);
    expect(lan.keptHostnames).toEqual([]);
    // A lan card that a tunnel of the place still names keeps no Access app and no DNS record either.
    const placed = plan(onMac(["app"]), [], T0, "off", { tunnels: placedApp });
    expect(ofKind(placed.objects, "access_app")).toEqual([]);
    expect(ofKind(placed.objects, "dns")).toEqual([]);
  });

  it("keeps the session host of a lan machine behind the kitshn sessions app", () => {
    const session: Exposure = {
      ...appExposure,
      cardId: "mac" as CardId,
      hostname: "kitshn-s-mac.example.com",
    };
    const lan = plan(onMac(["app", "mac"]), [session], T0, "off", {
      sessions: { hostnames: ["kitshn-s-mac.example.com"], people: ["alice@example.com"], tokenIds: [] },
    });
    expect(ofKind(lan.objects, "dns").map((record) => record.key)).toEqual(["kitshn-s-mac.example.com"]);
  });
});

describe("planDesired kept hostnames", () => {
  it("keeps a hostname that two placed cards claim with the first one, and records the second (H6)", () => {
    const tunnel = (cardId: string) => ({
      placed: new Map([["x.example.com", cardId as CardId]]),
      applied: [],
    });
    const result = plan(
      world([], { cards: [{ id: "a", capabilities: { "external:t3": { type: "t3-app" } } }] }),
      [],
      T0,
      "off",
      {
        tunnels: new Map([
          ["tun-1", tunnel("a")],
          ["tun-2", tunnel("site")],
        ]),
      },
    );
    expect(result.conflicts).toEqual([
      { hostname: "x.example.com", cardId: "site", reason: "another placed card claims it first" },
    ]);
    expect(ofKind(result.objects, "access_app").map((app) => app.key)).toEqual(["a:x.example.com"]);
  });
});

describe("the /public/op path of the admin host", () => {
  const HOST = "kit.example.com";
  /** The objects of the /public/op path, as `<key> <decision or domain>`. */
  const admin = (wires: Parameters<typeof world>[0], pauseMode: PauseMode = "off", now = T0) =>
    plan(world(wires), [], now, pauseMode, { adminHost: HOST }).objects.flatMap((object) =>
      object.kind === "access_app"
        ? [`${object.key} ${object.body.domain}`]
        : object.kind === "access_policy"
          ? [`${object.key} ${object.body.decision}`]
          : [],
    );
  const opened = [`${PUBLIC_OP_KEY}:bypass bypass`, `${PUBLIC_OP_KEY} ${HOST}/public/op`];

  it("opens nothing on a private kitshn, for a view of everyone, for asks: everyone, or for a passkey Wire", () => {
    expect(admin([wire("a", { room: "work" }, "alice", { level: "control", asks: "bob" })])).toEqual([]);
    expect(admin([wire("e", { card: "site" }, "everyone")])).toEqual([]);
    expect(admin([wire("a", { card: "site" }, "ci", { level: "use", asks: "everyone" })])).toEqual([]);
    // Whoever asks has to sign in, so this share needs no open address.
    expect(admin([wire("e", { card: "site" }, "everyone", { level: "use", asks: "bob" })])).toEqual([]);
    expect(admin([wire("e", { card: "site" }, "everyone", { level: "use", needsPasskey: true })])).toEqual(
      [],
    );
  });

  it("opens /public/op, and never /op or /ask, for an everyone Wire above view or with an ops list", () => {
    expect(admin([wire("e", { card: "site" }, "everyone", { level: "use" })])).toEqual(opened);
    expect(admin([wire("e", { room: "work" }, "everyone", { ops: ["files.read"] })])).toEqual(opened);
  });

  it("closes it at the end of a timed Wire and in lockdown, but not in a plain pause", () => {
    const wires = [wire("e", { card: "site" }, "everyone", { level: "use", endsAt: T0 + HOUR })];
    expect(admin(wires, "pause")).toEqual(opened);
    expect(admin(wires, "lockdown")).toEqual([]);
    expect(admin(wires, "off", T0 + HOUR)).toEqual([]);
  });
});

describe("Active Site split login", () => {
  const r2 = exposure({ kind: "r2" });
  const activeSite = { workload: { driver: "site", hostname: "site.example.com" }, data: { state: true } };
  const apps = (objects: readonly DesiredCfObject[]) =>
    ofKind(objects, "access_app").map((app) => ({
      key: app.key,
      domain: app.body.domain,
      pathCookie: app.body.path_cookie_attribute,
      policies: app.body.policyKeys,
    }));
  const policyOf = (objects: readonly DesiredCfObject[], key: string) =>
    ofKind(objects, "access_policy").find((policy) => policy.key === key)?.body;

  it("adds a login app on /_kitshn/login that admits only use Members to a public-read Active Site", () => {
    const { objects } = plan(
      world(
        [
          wire("writer", { card: "site" }, "alice", { level: "use" }),
          wire("owner", { room: "work" }, "bob", { level: "control" }),
          wire("reader", { card: "site" }, "carol"),
        ],
        { publicSite: true, site: activeSite },
      ),
      [r2],
    );
    expect(apps(objects)).toEqual([
      {
        key: "site:site.example.com",
        domain: "site.example.com",
        pathCookie: undefined,
        policies: ["site:bypass"],
      },
      {
        key: "site:site.example.com/_kitshn/login",
        domain: "site.example.com/_kitshn/login",
        pathCookie: false,
        policies: ["site:login-people"],
      },
    ]);
    expect(policyOf(objects, "site:login-people")).toMatchObject({
      name: "kitshn site login-people",
      decision: "allow",
      include: [{ email: { email: "alice@example.com" } }, { email: { email: "bob@example.com" } }],
    });
  });

  const owner = wire("owner", { room: "work" }, "bob", { level: "control", needsPasskey: true });
  const sessionOf = (objects: readonly DesiredCfObject[], key: string) =>
    ofKind(objects, "access_app").find((app) => app.key === key)?.body.session_duration;

  it("adds only a passkey login app, with only a passkey policy, when every writer of a public site needs a passkey", () => {
    const passkeyReader = wire("reader", { card: "site" }, "carol", { needsPasskey: true });
    const { objects } = plan(world([owner, passkeyReader], { publicSite: true, site: activeSite }), [r2]);
    expect(apps(objects)).toEqual([
      {
        key: "site:site.example.com",
        domain: "site.example.com",
        pathCookie: undefined,
        policies: ["site:bypass"],
      },
      {
        key: "site:site.example.com/_kitshn/login/passkey",
        domain: "site.example.com/_kitshn/login/passkey",
        pathCookie: true,
        policies: ["site:login-passkey-people-passkey"],
      },
    ]);
    // Everyone views already, so a passkey view Wire opens no login.
    expect(policyOf(objects, "site:login-passkey-people-passkey")).toMatchObject({
      decision: "allow",
      include: [{ email: { email: "bob@example.com" } }],
      mfa_config: { allowed_authenticators: ["biometrics", "security_key"] },
    });
    expect(sessionOf(objects, "site:site.example.com/_kitshn/login/passkey")).toBe("24h");
  });

  it("keeps plain and passkey writers of a public site on two apps that share no policy", () => {
    const writer = wire("writer", { card: "site" }, "alice", { level: "use" });
    const { objects } = plan(world([writer, owner], { publicSite: true, site: activeSite }), [r2]);
    expect(apps(objects).map(({ domain, policies }) => [domain, policies])).toEqual([
      ["site.example.com", ["site:bypass"]],
      ["site.example.com/_kitshn/login", ["site:login-people"]],
      ["site.example.com/_kitshn/login/passkey", ["site:login-passkey-people-passkey"]],
    ]);
    // The plain app also lets the passkey writer in with a plain login, so `/_kitshn/login` can send them on.
    expect(policyOf(objects, "site:login-people")).toEqual({
      name: "kitshn site login-people",
      decision: "allow",
      include: [{ email: { email: "alice@example.com" } }, { email: { email: "bob@example.com" } }],
      require: [],
      exclude: [],
    });
    expect(policyOf(objects, "site:login-passkey-people-passkey")?.include).toEqual([
      { email: { email: "bob@example.com" } },
    ]);
  });

  it("lets every login into the site that a Wire to Anyone who signs in names, while seats are free", () => {
    const anyone = wire("anyone", { card: "site" }, KERNEL_SETS.signedIn.id, { level: "use" });
    const everyone = { decision: "allow", include: [{ everyone: {} }] };
    const open = { signedInOpen: true };
    const domains = (objects: readonly DesiredCfObject[]) => apps(objects).map((app) => app.domain);
    const admitsAll = (objects: readonly DesiredCfObject[]) =>
      objects.filter(
        (object): object is Extract<DesiredCfObject, { kind: "access_policy" }> =>
          object.kind === "access_policy" && JSON.stringify(object.body).includes('"everyone"'),
      );
    const refusal = { ...everyone, decision: "deny" };
    const onPublic = world([owner, anyone], { publicSite: true, site: activeSite });
    const { objects } = plan(onPublic, [r2], T0, "off", open);
    expect(policyOf(objects, "site:login-anyone")).toMatchObject(everyone);
    // The named people keep a rule of their own, so opening and closing takes none away.
    expect(policyOf(objects, "site:login-people")).toMatchObject({
      include: [{ email: { email: "bob@example.com" } }],
    });
    expect(policyOf(objects, "site:login-passkey-people-passkey")).toMatchObject({
      include: [{ email: { email: "bob@example.com" } }],
      mfa_config: { allowed_authenticators: ["biometrics", "security_key"] },
    });

    // A private site opens at its own application. That is a login, never a Bypass.
    const onPrivate = world([anyone], { site: activeSite });
    const own = plan(onPrivate, [r2], T0, "off", open).objects;
    expect(domains(own)).toContain("site.example.com");
    expect(admitsAll(own).map(({ key, body }) => [key, body.decision])).toEqual([["site:anyone", "allow"]]);

    // Seats that are full or not counted refuse strangers, after the named people had their turn.
    for (const [graph, key] of [
      [onPublic, "site:login-anyone"],
      [onPrivate, "site:anyone"],
    ] as const) {
      for (const each of [
        plan(graph, [r2], T0, "off", { signedInOpen: false }).objects,
        plan(graph, [r2]).objects,
      ]) {
        expect(admitsAll(each).filter(({ body }) => body.decision === "allow")).toEqual([]);
        expect(policyOf(each, key)).toMatchObject(refusal);
        const app = apps(each).find((body) => body.policies.includes(key));
        expect(app?.policies.at(-1)).toBe(key);
      }
      const locked = plan(graph, [r2], T0, "lockdown", open).objects;
      expect(admitsAll(locked).map(({ body }) => body.decision)).toEqual([]);
    }
  });

  it("says why sign-in is closed at the login that refuses strangers, and nowhere else", () => {
    const anyone = wire("anyone", { card: "site" }, KERNEL_SETS.signedIn.id, { level: "use" });
    const passkey = wire("reader", { card: "site" }, "carol", { needsPasskey: true });
    const site = (active: object) => ({
      workload: { driver: "site", hostname: "site.example.com" },
      data: { state: true, ...active },
    });
    const words = (
      graph: ReturnType<typeof world>,
      signedInOpen: boolean,
      mode: "off" | "lockdown" = "off",
    ) =>
      Object.fromEntries(
        ofKind(plan(graph, [r2], T0, mode, { signedInOpen }).objects, "access_app").map(({ body }) => [
          body.domain,
          body.custom_deny_message,
        ]),
      );
    const text = "This Site takes no new people at the moment. If you were here before, try again later.";
    const [host, login, byPasskey] = ["", "/_kitshn/login", "/_kitshn/login/passkey"].map(
      (path) => `site.example.com${path}`,
    ) as [string, string, string];
    // The login of a public Site, and the application of a private one. A person who needs a passkey has a login of their
    // own, which refuses for another reason.
    const onPublic = world([owner, passkey, anyone], { publicSite: true, site: site({}) });
    const onPrivate = world([owner, passkey, anyone], { site: site({}) });
    expect(words(onPublic, false)).toEqual({ [host]: undefined, [login]: text, [byPasskey]: undefined });
    expect(words(onPrivate, false)).toEqual({ [host]: text, [byPasskey]: undefined });
    // Seats are free, no such Wire, or Lockdown: whoever is refused then is refused for another reason.
    for (const each of [
      words(onPublic, true),
      words(onPrivate, true),
      words(world([owner, passkey], { site: site({ contact: "ask@example.com" }) }), false),
      words(world([owner, passkey], { publicSite: true, site: site({}) }), false),
      words(onPrivate, false, "lockdown"),
      words(onPublic, false, "lockdown"),
    ])
      expect(Object.values(each).filter((said) => said !== undefined)).toEqual([]);

    // Only what the owner typed comes after it, also on a Site with no feature on.
    const contact = "ask@example.com";
    const plain = { workload: { driver: "site", hostname: "site.example.com" }, data: { contact } };
    expect(words(world([anyone], { site: plain }), false)).toEqual({ [host]: `${text} Contact: ${contact}` });
  });

  it("adds a passkey login app to a private Active Site and in lockdown, but none to an open one", () => {
    const passkeyReader = wire("reader", { card: "site" }, "carol", { needsPasskey: true });
    const domains = (objects: readonly DesiredCfObject[]) => apps(objects).map((app) => app.domain);
    const passkeyApp = ["site.example.com", "site.example.com/_kitshn/login/passkey"];
    const own = plan(world([owner, passkeyReader], { site: activeSite }), [r2]).objects;
    expect(domains(own)).toEqual(passkeyApp);
    // On a private site the host login proves no passkey, so a passkey view Wire needs the passkey app too.
    expect(policyOf(own, "site:login-passkey-people-passkey")?.include).toEqual([
      { email: { email: "bob@example.com" } },
      { email: { email: "carol@example.com" } },
    ]);
    const locked = plan(world([owner], { publicSite: true, site: activeSite }), [r2], T0, "lockdown");
    expect(domains(locked.objects)).toEqual(passkeyApp);
    const open = wire("open", { card: "site" }, EVERYONE_MEMBER_ID, { level: "use" });
    const opened = plan(world([owner, open], { publicSite: true, site: activeSite }), [r2]);
    expect(domains(opened.objects)).toEqual(["site.example.com"]);
  });

  it("adds a passkey login app to a private Site without a feature only for people who need a passkey to read it", () => {
    const site = { workload: { driver: "site", hostname: "site.example.com" } };
    const made = (...wires: Parameters<typeof world>[0]) => plan(world(wires, { site }), [r2]).objects;
    const domains = (objects: readonly DesiredCfObject[]) => apps(objects).map((app) => app.domain);
    const reader = wire("reader", { card: "site" }, "carol");
    const objects = made(owner, reader);
    expect(domains(objects)).toEqual(["site.example.com", "site.example.com/_kitshn/login/passkey"]);
    expect(policyOf(objects, "site:login-passkey-people-passkey")).toMatchObject({
      include: [{ email: { email: "bob@example.com" } }],
      mfa_config: { allowed_authenticators: ["biometrics", "security_key"] },
    });
    expect(sessionOf(objects, "site:site.example.com/_kitshn/login/passkey")).toBe("24h");
    expect(domains(made(reader))).toEqual(["site.example.com"]);
    expect(domains(made(owner, wire("too", { card: "site" }, "bob")))).toEqual(["site.example.com"]);
    // A public one has no login at all, also while Lockdown closes it.
    const open = world([owner], { publicSite: true, site });
    for (const mode of ["off", "lockdown"] as const)
      expect(domains(plan(open, [r2], T0, mode).objects)).toEqual(["site.example.com"]);
  });

  it("refuses an exposure whose hostname holds a path, so it cannot name another card's login app", () => {
    const forged = { ...r2, hostname: "app.example.com/_kitshn/login/passkey" };
    const result = plan(world([owner], { site: activeSite }), [forged]);
    expect(result.conflicts).toEqual([
      { hostname: forged.hostname, cardId: "site", reason: "it is no hostname" },
    ]);
    expect(result.objects.some((object) => object.key.includes("app.example.com"))).toBe(false);
  });

  it("keeps one app for a private Active Site, an open one, one with no writer, a plain static site and lockdown", () => {
    const writer = wire("writer", { card: "site" }, "alice", { level: "use" });
    const cases = [
      plan(world([writer], { site: activeSite }), [r2]),
      plan(
        world([writer, wire("open", { card: "site" }, EVERYONE_MEMBER_ID, { level: "use" })], {
          publicSite: true,
          site: activeSite,
        }),
        [r2],
      ),
      plan(world([wire("reader", { card: "site" }, "carol")], { publicSite: true, site: activeSite }), [r2]),
      plan(
        world([writer], {
          publicSite: true,
          site: { workload: { driver: "site", hostname: "site.example.com" } },
        }),
        [r2],
      ),
      plan(world([writer], { publicSite: true, site: activeSite }), [r2], T0, "lockdown"),
    ];
    for (const { objects } of cases)
      expect(apps(objects).map((app) => app.domain)).toEqual(["site.example.com"]);
  });
});

describe("Active Site hook targets (K-414)", () => {
  const hook = (cardId: string, grantedBy: string | null = "alice") => ({
    target: { kind: "card", cardId, path: "/in" },
    ...(grantedBy === null ? {} : { grantedBy }),
  });
  const board = (hooks: Record<string, unknown>) => ({
    id: "board",
    capabilities: { workload: { driver: "site", hostname: "board.example.com" }, data: { hooks } },
  });
  const other = {
    id: "other",
    capabilities: { workload: { driver: "compose", hostname: "other.example.com" } },
  };
  const tokensOf = (objects: readonly DesiredCfObject[], key: string) =>
    ofKind(objects, "access_policy").find((policy) => policy.key === key)?.body.include;
  const exposures = [
    exposure(),
    { ...exposure({ kind: "r2" }, "board.example.com"), cardId: "board" as CardId },
    { ...exposure({ kind: "r2" }, "other.example.com"), cardId: "other" as CardId },
  ];
  const ids = new Map([
    ["site", "token-site"],
    ["other", "token-other"],
  ]);
  const uses = [wire("w", { card: "site" }, "alice", { level: "use" })];
  const tokens = (graph: ReturnType<typeof world>, pauseMode: PauseMode = "off") => {
    const { objects } = plan(graph, exposures, T0, pauseMode, { hookTokenIds: ids });
    return { site: tokensOf(objects, "site:tokens"), other: tokensOf(objects, "other:tokens") };
  };

  it("admits only each target card's own token, never another card's", () => {
    expect(tokens(world(uses, { cards: [board({ submit: hook("site") }), other] }))).toEqual({
      site: [{ service_token: { token_id: "token-site" } }],
      other: undefined,
    });
  });

  it("admits the token of a hook on approvals only while they stand", () => {
    const rests = { ...hook("site"), approval: "request" };
    const graph = world([], { cards: [board({ submit: rests }), other] });
    const of = (approvedHooks: ReadonlySet<string>) =>
      tokensOf(
        plan(graph, exposures, T0, "off", { hookTokenIds: ids, approvedHooks }).objects,
        "site:tokens",
      );
    expect(of(new Set(["board submit"]))).toEqual([{ service_token: { token_id: "token-site" } }]);
    expect(of(new Set(["board other"]))).toBeUndefined();
  });

  it("drops the token when the grant is gone, the hook is gone, kitshn is paused, or the card is public", () => {
    const cases = [
      tokens(world([], { cards: [board({ submit: hook("site") }), other] })),
      tokens(world(uses, { cards: [board({ submit: hook("site", null) }), other] })),
      tokens(world(uses, { cards: [board({}), other] })),
      tokens(world(uses, { cards: [board({ submit: hook("site") }), other] }), "pause"),
      tokens(world(uses, { cards: [board({ submit: hook("site") }), other] }), "lockdown"),
      tokens(world(uses, { publicSite: true, cards: [board({ submit: hook("site") }), other] })),
    ];
    for (const each of cases) expect(each).toEqual({ site: undefined, other: undefined });
  });
});
