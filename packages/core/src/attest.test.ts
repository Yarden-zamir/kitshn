import { describe, expect, it } from "vitest";
import {
  ATTEST_MAX_TTL_MS,
  attestTtl,
  signAttestation,
  signCardCall,
  signPluginCall,
  subjectProblem,
  verifyAttestation,
  verifyCardCall,
  verifyPluginCall,
} from "./attest.ts";
import { newMachineKey } from "./machine.ts";
import { audienceToken } from "./testkit.ts";

describe("plugin attestations", () => {
  it("takes subjects of 1 to 128 characters with no whitespace, control character or slash", () => {
    expect(subjectProblem("thread-abc")).toBeNull();
    expect(subjectProblem("x".repeat(128))).toBeNull();
    for (const bad of ["", "x".repeat(129), "a b", "a b", "a\u0007b", "a/b"])
      expect(subjectProblem(bad)).not.toBeNull();
  });

  it("defaults the TTL to an hour and clamps it to a day", () => {
    expect(attestTtl(undefined)).toBe(60 * 60 * 1000);
    expect(attestTtl(10 ** 12)).toBe(ATTEST_MAX_TTL_MS);
    expect(() => attestTtl(0)).toThrow();
  });

  it("verifies until the expiry, and refuses another key, a bad plugin and a too distant expiry", async () => {
    const key = await newMachineKey();
    const claim = { placeId: "p1", plugin: "t3", subject: "agents" };
    const { token, exp } = await signAttestation(key, claim, 1000, 5000);
    expect(await verifyAttestation(token, () => key.x, 5999)).toMatchObject({ ok: true, payload: { exp } });
    expect(await verifyAttestation(token, () => key.x, 6000)).toEqual({
      ok: false,
      reason: "the token expired",
    });
    expect(await verifyAttestation(token, () => null, 2000)).toMatchObject({ ok: false });
    const other = await newMachineKey();
    expect(await verifyAttestation(token, () => other.x, 2000)).toMatchObject({ ok: false });
    expect(await verifyAttestation("no-dot", () => key.x, 2000)).toMatchObject({ ok: false });
    await expect(signAttestation(key, { ...claim, plugin: "T3" }, 1000)).rejects.toThrow();
    // A machine that signs an expiry beyond the longest TTL gets no token through.
    const far = await signAttestation(key, claim, 10 ** 9);
    expect(await verifyAttestation(far.token, () => key.x, 1000)).toMatchObject({ ok: false });
  });

  it("signs a group into the token, and refuses a group that is no plugin name", async () => {
    const key = await newMachineKey();
    const claim = { placeId: "p1", plugin: "t3", subject: "thread-1", group: "agents" };
    const { token } = await signAttestation(key, claim, 1000);
    expect(await verifyAttestation(token, () => key.x, 2000)).toMatchObject({
      ok: true,
      payload: { subject: "thread-1", group: "agents" },
    });
    await expect(signAttestation(key, { ...claim, group: "Agents" }, 1000)).rejects.toThrow(/group/);
    await expect(signAttestation(key, { ...claim, group: "a:b" }, 1000)).rejects.toThrow(/group/);
    const plain = await signAttestation(key, { placeId: "p1", plugin: "t3", subject: "s" }, 1000);
    const checked = await verifyAttestation(plain.token, () => key.x, 2000);
    expect(checked.ok && "group" in checked.payload).toBe(false);
  });

  it("keeps a plugin-call token and an attestation apart, though one machine key signs both", async () => {
    const key = await newMachineKey();
    const call = await signPluginCall(key, { placeId: "p1", plugin: "t3" }, 1000);
    expect(await verifyPluginCall(call, () => key.x, 1001)).toEqual({
      ok: true,
      payload: { v: 1, placeId: "p1", plugin: "t3", exp: 61_000 },
    });
    const { token } = await signAttestation(key, { placeId: "p1", plugin: "t3", subject: "agents" }, 1000);
    expect(await verifyPluginCall(token, () => key.x, 1001)).toMatchObject({
      ok: false,
      reason: expect.stringContaining("signature"),
    });
    expect(await verifyAttestation(call, () => key.x, 1001)).toMatchObject({ ok: false });
  });

  it("refuses an attestation for an audience, and separates card-call tokens from attestations", async () => {
    const key = await newMachineKey();
    const claim = { placeId: "p1", plugin: "t3", subject: "thread-1", group: "agents" };
    // The helper signs as a machine does: without an audience the same token is good.
    const plain = await audienceToken(key, { ...claim, aud: undefined }, 1000);
    expect(await verifyAttestation(plain, () => key.x, 2000)).toMatchObject({ ok: true, payload: claim });
    for (const aud of ["accounts:c1", "", null, 1])
      expect(
        await verifyAttestation(await audienceToken(key, { ...claim, aud }, 1000), () => key.x, 2000),
      ).toEqual({ ok: false, reason: expect.stringContaining("bound to an audience") });
    const { token } = await signAttestation(key, claim, 1000);
    const cardCall = await signCardCall(key, { placeId: "p1", cardId: "app1", proxyId: "px1" }, 1000);
    expect(await verifyCardCall(cardCall, () => key.x, 1001)).toEqual({
      ok: true,
      payload: { v: 1, placeId: "p1", cardId: "app1", proxyId: "px1", exp: 61_000 },
    });
    expect(await verifyCardCall(cardCall, () => key.x, 61_000)).toMatchObject({ ok: false });
    expect(await verifyAttestation(cardCall, () => key.x, 1001)).toMatchObject({ ok: false });
    expect(await verifyCardCall(token, () => key.x, 1001)).toMatchObject({ ok: false });
  });
});
