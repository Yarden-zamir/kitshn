import type { Card, JsonObject } from "@kitshn/core/client";
import { capabilityCard } from "./capability-card.ts";
import { describe, expect, it } from "vitest";
import { endpointLine } from "../viewers/endpoint.ts";
import { cardFace, cardWebsite, lookName } from "./face.ts";

describe("card look names", () => {
  it("names a known look, and reads an unknown plugin type as its own words", () => {
    expect(lookName("cf-worker")).toBe("Cloudflare Worker");
    expect(lookName("site.static")).toBe("Static site");
    expect(lookName("external:t3")).toBe("T3 Code");
    // An allowed plugin that kitshn has no entry for shows under its own name.
    expect(lookName("external:model-gateway")).toBe("Model gateway");
    expect(lookName("my-plugin.thing_kind")).toBe("My plugin thing kind");
  });

  it("gives external:t3 cards the T3 Code bot glyph", () => {
    const t3 = capabilityCard({
      id: "t3-mac",
      roomId: "r",
      name: "T3 on Mac",
      capabilities: { "external:t3": { address: "t3-mac.example.com", status: "running" } },
    });
    expect(cardFace(t3).icon).toEqual({ kind: "glyph", name: "bot" });
  });
});

describe("proxy cards", () => {
  const endpoint = (proxy: JsonObject, name = "ep"): Card =>
    capabilityCard({ id: "ep", roomId: "r", name, capabilities: { proxy } });

  it("draw a plug, take their name as title, and have no web address to preview", () => {
    const face = cardFace(endpoint({ baseUrl: "https://api.anthropic.com" }, "Anthropic API"));
    expect(lookName("proxy")).toBe("API proxy");
    expect(face.icon).toEqual({ kind: "glyph", name: "plug" });
    expect(face.title).toBe("Anthropic API");
    expect(face.address).toBeNull();
  });

  it("show their upstream host and key header in place of an address, or that they are not configured", () => {
    const auth = { key: "K", header: "X-Api-Key" };
    expect(endpointLine(endpoint({ baseUrl: "https://api.anthropic.com/v1", auth }))).toBe(
      "api.anthropic.com · x-api-key",
    );
    expect(endpointLine(endpoint({ baseUrl: "https://api.example.com" }))).toBe("api.example.com · no key");
    expect(endpointLine(endpoint({}))).toBe("Not configured");
    expect(endpointLine(endpoint({ baseUrl: "not a url" }))).toBe("Not configured");
    expect(
      endpointLine(capabilityCard({ id: "ep", roomId: "r", capabilities: { workload: { driver: "site" } } })),
    ).toBeNull();
  });
});

describe("card address", () => {
  const card = (config: object): Card =>
    capabilityCard({
      id: "c",
      roomId: "r",
      capabilities: { workload: { driver: "site", ...config } as JsonObject },
    });
  const address = (config: object) => cardFace(card(config)).address;

  it("reads the fields of native v3 cards in the order of the Worker's site meta", () => {
    const mixed = capabilityCard({
      id: "app",
      roomId: "r",
      capabilities: { workload: { driver: "site" }, "external:t3": { hostname: "plugin.example.com" } },
    });
    expect(cardWebsite(mixed)).toEqual({ address: "plugin.example.com", provider: "T3 Code" });
    expect(cardWebsite(card({ file: "index.json", hostname: "data.example.com" }))?.provider).toBe("File");
    expect(cardFace(mixed).icon).toEqual({ kind: "glyph", name: "globe" });
    expect(address({ hostname: "a.example.com" })).toBe("a.example.com");
    expect(address({ hostnames: [" b.example.com ", "c.example.com"] })).toBe("b.example.com");
    expect(address({ url: "https://d.example.com/x", hostname: "a.example.com" })).toBe(
      "https://d.example.com/x",
    );
    expect(address({ address: "e.example.com", url: "https://d.example.com" })).toBe("e.example.com");
    expect(address({ hostname: "", hostnames: [], title: "none" })).toBeNull();
  });
});
