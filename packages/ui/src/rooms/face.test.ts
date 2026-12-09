import { kindCard } from "./kind-card.ts";
import type { Card, CardId, RoomId } from "@kitshn/core/client";
import { describe, expect, it } from "vitest";
import { endpointLine } from "../viewers/endpoint.ts";
import { cardFace, kindLabel } from "./face.ts";

describe("card kind labels", () => {
  it("names a known kind, and reads an unknown plugin kind as its own words", () => {
    expect(kindLabel("cf-worker")).toBe("Cloudflare Worker");
    expect(kindLabel("site.static")).toBe("Static site");
    expect(kindLabel("my-plugin.thing_kind")).toBe("My plugin thing kind");
  });
});

describe("endpoint cards", () => {
  const endpoint = (body: unknown): Card =>
    kindCard({
      id: "ep" as CardId,
      kind: "endpoint",
      roomId: "r" as RoomId,
      placeId: null,
      body,
    });

  it("draw a plug, take their name as title, and have no web address to preview", () => {
    const face = cardFace(
      endpoint({ name: "Anthropic API", endpoint: { baseUrl: "https://api.anthropic.com" } }),
    );
    expect(kindLabel("proxy")).toBe("API proxy");
    expect(face.icon).toEqual({ kind: "glyph", name: "plug" });
    expect(face.title).toBe("Anthropic API");
    expect(face.address).toBeNull();
  });

  it("show their upstream host and key header in place of an address, or that they are not configured", () => {
    const auth = { storeId: "s", key: "K", header: "X-Api-Key" };
    expect(endpointLine(endpoint({ endpoint: { baseUrl: "https://api.anthropic.com/v1", auth } }))).toBe(
      "api.anthropic.com · x-api-key",
    );
    expect(endpointLine(endpoint({ endpoint: { baseUrl: "https://api.example.com" } }))).toBe(
      "api.example.com · no key",
    );
    expect(endpointLine(endpoint({ name: "new" }))).toBe("Not configured");
    expect(endpointLine(endpoint({ endpoint: { baseUrl: "not a url" } }))).toBe("Not configured");
    expect(endpointLine(kindCard({ id: "ep", kind: "site", roomId: "r", body: {} }))).toBeNull();
  });
});

describe("card address", () => {
  const card = (body: unknown): Card =>
    kindCard({
      id: "c" as CardId,
      kind: "site",
      roomId: "r" as RoomId,
      placeId: null,
      body,
    });
  const address = (body: unknown) => cardFace(card(body)).address;

  it("reads the fields of native v3 cards in the order of the Worker's site meta", () => {
    expect(address({ hostname: "a.example.com" })).toBe("a.example.com");
    expect(address({ hostnames: [" b.example.com ", "c.example.com"] })).toBe("b.example.com");
    expect(address({ url: "https://d.example.com/x", hostname: "a.example.com" })).toBe(
      "https://d.example.com/x",
    );
    expect(address({ address: "e.example.com", url: "https://d.example.com" })).toBe("e.example.com");
    expect(address({ v2: { addresses: ["f.example.com"] } })).toBe("f.example.com");
    expect(address({ hostname: "", hostnames: [], title: "none" })).toBeNull();
  });
});
