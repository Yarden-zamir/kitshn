import { expect, it } from "vitest";
import { browserVerifier } from "../src/v3/identity/webauthn.ts";
import { assertion, ceremony, common, registration } from "./passkey.ts";

it("checks the registered key, relying party, origin, challenge and user verification", async () => {
  const { material, credentialId } = await browserVerifier.register(ceremony, registration());
  expect(credentialId).toBe(common.id);
  const response = assertion();
  expect(await browserVerifier.assert(ceremony, material, response)).toBe(1);
  for (const c of [
    { ...ceremony, challenge: "other" },
    { ...ceremony, origin: "https://other.example", rpId: "other.example" },
    { ...ceremony, rpId: "example.com" },
  ]) {
    await expect(browserVerifier.assert(c, material, response)).rejects.toThrow();
  }
  for (const input of [
    assertion(1),
    assertion(4),
    assertion(5, true),
    { ...response, id: "other", rawId: "other" },
    { ...response, response: { ...response.response, signature: "AAAA" } },
  ]) {
    await expect(browserVerifier.assert(ceremony, material, input)).rejects.toThrow();
  }
  await expect(browserVerifier.register(ceremony, registration(0x41))).rejects.toThrow();
  await expect(
    browserVerifier.register(ceremony, { ...registration(), id: "other", rawId: "other" }),
  ).rejects.toThrow();
});
