import type { Card, CardId, RoomId } from "@kitshn/core/client";
import { describe, expect, it } from "vitest";
import { cardFace, kindLabel } from "./face.ts";

describe("card kind labels", () => {
  it("names a known kind, and reads an unknown plugin kind as its own words", () => {
    expect(kindLabel("cf-app")).toBe("Cloudflare Worker");
    expect(kindLabel("site.static")).toBe("Static site");
    expect(kindLabel("my-plugin.thing_kind")).toBe("My plugin thing kind");
  });
});

describe("card address", () => {
  const card = (body: unknown): Card => ({
    id: "c" as CardId,
    kind: "site",
    roomId: "r" as RoomId,
    placeId: null,
    public: false,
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
