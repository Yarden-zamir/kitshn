import { expect, it } from "vitest";
import { openToken, sealToken, tokenDigest } from "./tokens.ts";

const issuer = "https://kit.example.com";
const id = "0f8fad5b-d9cb-469f-a165-70867728950e";
const claim = { id, generation: 7, expiresAt: 2_000_000 };

it("opens what it sealed until the end, and nothing else", async () => {
  const token = await sealToken("access", claim, issuer, "key");
  expect(token).toMatch(/^koat_[\w-]{54}\.[\w-]{43}$/);
  expect(await openToken("access", token, issuer, "key", 1_999_999)).toEqual(claim);
  expect(await openToken("access", token, issuer, "key", 2_000_000)).toBeNull();
  // As another kind, for another kitshn, with another key, or with one letter changed.
  expect(await openToken("refresh", token.replace("koat", "kort"), issuer, "key", 0)).toBeNull();
  expect(await openToken("refresh", token, issuer, "key", 0)).toBeNull();
  expect(await openToken("access", token, "https://other.example", "key", 0)).toBeNull();
  expect(await openToken("access", token, issuer, "other", 0)).toBeNull();
  const at = 20;
  const changed = token.slice(0, at) + (token[at] === "A" ? "B" : "A") + token.slice(at + 1);
  expect(await openToken("access", changed, issuer, "key", 0)).toBeNull();
  for (const garbage of ["", "koat_", "Bearer", token + "x", token.slice(1)])
    expect(await openToken("access", garbage, issuer, "key", 0)).toBeNull();
});

it("never makes the same token twice", async () => {
  const [a, b] = await Promise.all([1, 2].map(() => sealToken("refresh", claim, issuer, "key")));
  expect(a).not.toBe(b);
  expect(await tokenDigest(a!)).toMatch(/^[0-9a-f]{64}$/);
});
