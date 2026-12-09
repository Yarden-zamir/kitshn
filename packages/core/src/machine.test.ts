import { describe, expect, it } from "vitest";
import {
  connectText,
  fingerprintOf,
  newChallenge,
  newMachineKey,
  parsePrivateKey,
  parsePublicKey,
  signText,
  signedHost,
  verifyForHosts,
  verifyText,
} from "./machine.ts";
describe("machine keys (K-1701 to K-1705)", () => {
  const host = "kit.example.com";

  it("verifies the answer to its own challenge with the public half", async () => {
    const key = await newMachineKey();
    const challenge = newChallenge();
    const signature = await signText(key, connectText(host, "m1", challenge));
    expect(await verifyText(key.x, connectText(host, "m1", challenge), signature)).toBe(true);
  });

  it("refuses a replay on another connection, for another host, machine or key", async () => {
    const key = await newMachineKey();
    const challenge = newChallenge();
    const signature = await signText(key, connectText(host, "m1", challenge));
    expect(await verifyText(key.x, connectText(host, "m1", newChallenge()), signature)).toBe(false);
    expect(await verifyText(key.x, connectText("kit.other.com", "m1", challenge), signature)).toBe(false);
    expect(await verifyText(key.x, connectText(host, "m2", challenge), signature)).toBe(false);
    expect(await verifyText((await newMachineKey()).x, connectText(host, "m1", challenge), signature)).toBe(
      false,
    );
  });
  it("takes a signature for the old host only while that host is listed (K-1209)", async () => {
    const key = await newMachineKey();
    const challenge = newChallenge();
    const signature = await signText(key, connectText("kit.example.com", "m1", challenge));
    const textFor = (signedFor: string) => connectText(signedFor, "m1", challenge);
    expect(await verifyForHosts(key.x, ["kitshn.example.com", "kit.example.com"], textFor, signature)).toBe(
      true,
    );
    expect(await verifyForHosts(key.x, ["kitshn.example.com"], textFor, signature)).toBe(false);
  });

  it("signs the hostname without its port, from an address or a host", async () => {
    expect(signedHost("localhost:8787")).toBe("localhost");
    expect(signedHost("http://localhost:8787")).toBe("localhost");
    expect(signedHost("https://kit.example.com")).toBe("kit.example.com");
    const key = await newMachineKey();
    const challenge = newChallenge();
    // The daemon signs with its server address; kitshn checks with its KITSHN_HOST.
    const signature = await signText(key, connectText("http://localhost:8787", "m1", challenge));
    expect(await verifyText(key.x, connectText("localhost:8787", "m1", challenge), signature)).toBe(true);
  });

  it("returns false for a broken key or signature instead of throwing", async () => {
    const key = await newMachineKey();
    expect(await verifyText("not a key", "text", "sig")).toBe(false);
    expect(await verifyText(key.x, "text", "!!!")).toBe(false);
    expect(await verifyText(key.x, "text", 42)).toBe(false);
  });

  it("reads keys back and gives each key its own fingerprint", async () => {
    const key = await newMachineKey();
    expect(parsePrivateKey(JSON.parse(JSON.stringify(key)))).toEqual(key);
    expect(parsePrivateKey({ ...key, crv: "P-256" })).toBeNull();
    expect(parsePublicKey(key.x)).toBe(key.x);
    expect(parsePublicKey(key.x.slice(1))).toBeNull();
    const fingerprint = await fingerprintOf(key.x);
    expect(fingerprint.startsWith("SHA256:") && fingerprint.length === "SHA256:".length + 43).toBe(true);
    expect(await fingerprintOf(key.x)).not.toBe(await fingerprintOf((await newMachineKey()).x));
  });
});
