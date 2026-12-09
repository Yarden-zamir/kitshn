import type { CardId, Graph, JobId } from "@kitshn/core";
import { describe, expect, it, vi } from "vitest";
import { SESSION_EXPOSURE_PLUGIN, type Exposure } from "../../../../daemon/src/v3/protocol.ts";
import { ConnectBridge, acceptExposures, fitAttachment, type ConnectConfig } from "./connect.ts";
import { parseExtraZones, zoneIdForHost } from "./hosts.ts";
import { card } from "../db/testkit.ts";

const id = (text: string) => text as CardId;
/** `acceptExposures` reads only the id, capabilities and place of each card. */
const graph = {
  cards: new Map([
    ["app", card("app", { placeId: "vps", capabilities: { workload: { driver: "compose" } } })],
    ["web", card("web", { placeId: "vps", capabilities: { workload: { driver: "compose" } } })],
    ["vps", card("vps", { capabilities: { place: {} } })],
    ["far", card("far", { capabilities: { place: {} } })],
  ]),
} as unknown as Graph;
const tunnel = (cardId: string, hostname: string): Exposure => ({
  kind: "tunnel",
  cardId: id(cardId),
  hostname,
  service: { kind: "port", port: 3000 },
});
const rules = {
  zone: "Example.com",
  reserved: new Set(["KIT.example.com"]),
  claimed: new Map([["taken.example.com", id("other")]]),
};

describe("acceptExposures", () => {
  it("drops a hostname that the zone rule refuses, with its reason", () => {
    const { accepted, dropped } = acceptExposures(
      graph,
      id("vps"),
      [tunnel("app", "app.example.com"), tunnel("web", "web.example.com")],
      {
        ...rules,
        zoneRefusal: (cardId) => (cardId === "web" ? "a new hostname needs use on the zone card" : null),
      },
    );
    expect(accepted.map((each) => each.hostname)).toEqual(["app.example.com"]);
    expect(dropped).toEqual([
      { cardId: "web", hostname: "web.example.com", reason: "a new hostname needs use on the zone card" },
    ]);
  });

  it("compares hostnames in lowercase and takes each hostname once, also on the same card", () => {
    const { accepted, dropped } = acceptExposures(
      graph,
      id("vps"),
      [
        tunnel("web", "Web.example.com"),
        tunnel("app", "app.example.com"),
        tunnel("app", "APP.example.com"),
        tunnel("app", "Taken.Example.com"),
        tunnel("app", "kit.example.com"),
      ],
      rules,
    );
    expect(accepted.map((each) => `${each.cardId} ${each.hostname}`)).toEqual([
      "app app.example.com",
      "web web.example.com",
    ]);
    expect(dropped).toEqual([
      { cardId: "app", hostname: "app.example.com", reason: "app.example.com is in the report twice" },
      {
        cardId: "app",
        hostname: "taken.example.com",
        reason: "taken.example.com belongs to the card other",
      },
      { cardId: "app", hostname: "kit.example.com", reason: "kit.example.com is a host of kitshn itself" },
    ]);
  });

  it("takes the Session host of the machine's own place card from its exec bucket only", () => {
    const sessions = acceptExposures(
      graph,
      id("vps"),
      [
        tunnel("vps", "kitshn-s-vps.example.com"),
        tunnel("far", "kitshn-s-far.example.com"),
        tunnel("vps", "kitshn-s-far.example.com"),
      ],
      // A card body that names the Session host does not hold it.
      { ...rules, claimed: new Map([["kitshn-s-vps.example.com", id("app")]]) },
      SESSION_EXPOSURE_PLUGIN,
    );
    expect(sessions.accepted.map((each) => `${each.cardId} ${each.hostname}`)).toEqual([
      "vps kitshn-s-vps.example.com",
    ]);
    expect(sessions.dropped.map((each) => each.reason)).toEqual([
      "the card far does not run on vps",
      "kitshn-s-far.example.com is a session host of a machine (kitshn-s-*)",
    ]);
    // No other plugin and no app card claims a name with the Session prefix.
    const other = acceptExposures(
      graph,
      id("vps"),
      [tunnel("vps", "kitshn-s-vps.example.com"), tunnel("app", "kitshn-s-app.example.com")],
      rules,
      "compose",
    );
    expect(other.accepted).toEqual([]);
    expect(other.dropped.map((each) => each.reason)).toEqual([
      "kitshn-s-vps.example.com is a session host of a machine (kitshn-s-*)",
      "kitshn-s-app.example.com is a session host of a machine (kitshn-s-*)",
    ]);
  });

  it("allows apex and subdomains of extra zones from KITSHN_ZONES while rejecting bare primary zone", () => {
    const { accepted, dropped } = acceptExposures(
      graph,
      id("vps"),
      [
        tunnel("app", "onion-climbers.com"),
        tunnel("web", "sub.onion-climbers.com"),
        tunnel("app", "example.com"),
        tunnel("app", "evil.org"),
      ],
      { ...rules, extraZones: ["onion-climbers.com"] },
    );
    expect(accepted.map((each) => `${each.cardId} ${each.hostname}`)).toEqual([
      "app onion-climbers.com",
      "web sub.onion-climbers.com",
    ]);
    expect(dropped.map((each) => each.reason)).toEqual([
      "example.com is not inside example.com",
      "evil.org is not inside example.com",
    ]);
  });
});

describe("parseExtraZones and zoneIdForHost", () => {
  it("parses valid KITSHN_ZONES JSON, skips primary zone, and falls back to empty on invalid input", () => {
    expect(
      parseExtraZones(
        "Example.com",
        '{"example.com":"z-dup","onion-climbers.com":"z-oc","kitshn.com":"z-k"}',
      ),
    ).toEqual([
      { name: "onion-climbers.com", id: "z-oc" },
      { name: "kitshn.com", id: "z-k" },
    ]);
    expect(parseExtraZones("example.com", "not-json")).toEqual([]);
    expect(parseExtraZones("example.com", '["onion-climbers.com"]')).toEqual([]);
    expect(parseExtraZones("example.com", '{"onion-climbers.com":""}')).toEqual([]);
  });

  it("matches longest extra zone first and falls back to primary zone id", () => {
    const extra = [
      { name: "onion-climbers.com", id: "z-oc" },
      { name: "eu.onion-climbers.com", id: "z-oc-eu" },
    ];
    expect(zoneIdForHost("onion-climbers.com", "z-main", extra)).toBe("z-oc");
    expect(zoneIdForHost("sub.eu.onion-climbers.com", "z-main", extra)).toBe("z-oc-eu");
    expect(zoneIdForHost("app.example.com", "z-main", extra)).toBe("z-main");
  });
});

describe("ConnectBridge requests", () => {
  it("leaves no timer and no waiting call behind when the send to the daemon throws", async () => {
    vi.useFakeTimers();
    try {
      const socket = {
        readyState: WebSocket.OPEN,
        deserializeAttachment: () => ({ placeId: "vps", phase: "v3" }),
        send: () => {
          throw new Error("Can't call WebSocket send() after close().");
        },
      };
      const ctx = { getWebSockets: () => [socket] } as unknown as DurableObjectState;
      const bridge = new ConnectBridge(ctx, { hosts: [] } as unknown as ConnectConfig, () => {});
      await expect(bridge.stopJob(id("vps"), "job-1" as JobId)).rejects.toThrow("not connected");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("fitAttachment", () => {
  it("keeps drop accepts that fit the socket attachment, and drops them all when they do not", () => {
    const accept = { label: "Open", urlPatterns: ["u".repeat(128)], op: "t3.open" };
    const plugin = (name: string, count: number) => ({
      plugin: name,
      version: "1",
      external: true,
      ops: [{ name: `${name}.open`, mode: "call" as const, level: "use" as const }],
      accepts: Array.from({ length: count }, () => accept),
    });
    const small = [plugin("t3", 2)];
    expect(fitAttachment(small)).toBe(small);
    const many = Array.from({ length: 30 }, (_, index) => plugin(`p${index}`, 5));
    const fitted = fitAttachment(many);
    expect(fitted.every((each) => each.accepts === undefined)).toBe(true);
    expect(fitted.map((each) => each.plugin)).toEqual(many.map((each) => each.plugin));

    // Structured-clone stores non-Latin1 strings at 2 bytes per UTF-16 code unit, so a ~9 KB JSON payload with
    // non-Latin1 text still exceeds the 12 KiB budget and must have its accepts stripped.
    const wideAccept = {
      label: `—${"a".repeat(58)}`,
      description: `—${"b".repeat(158)}`,
      extensions: Array.from({ length: 10 }, (_, i) => `.—${"x".repeat(20)}${i}`),
      filenames: Array.from({ length: 10 }, (_, i) => `—${"f".repeat(61)}${i}`),
      urlPatterns: Array.from({ length: 5 }, (_, i) => `https://—${"u".repeat(117)}${i}`),
      op: "t3.open",
    };
    const wide = [
      {
        plugin: "t3",
        version: "1",
        external: true,
        ops: [{ name: "t3.open", mode: "call" as const, level: "use" as const }],
        accepts: Array.from({ length: 5 }, () => wideAccept),
      },
    ];
    expect(new TextEncoder().encode(JSON.stringify(wide)).length).toBeLessThan(12 * 1024);
    expect(fitAttachment(wide)[0]?.accepts).toBeUndefined();
  });
});
