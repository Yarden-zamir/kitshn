import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { caPublicLine, newSshCa, parsePublicKey, signUserCertificate } from "./ssh.ts";

// OpenSSH itself reads the certificate: `ssh-keygen -L` parses it and checks the CA signature.
const dir = mkdtempSync(join(tmpdir(), "kitshn-ssh-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Public keys that `ssh-keygen` made. A new RSA key takes seconds on a busy machine, and no test needs one. */
const userKeys = {
  ed25519: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAICbMGcfRa5p2+X9gV2IwTd6UNpnqEtWr6FLCkdZ8BPxE me@laptop",
  ecdsa:
    "ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBCbtuyXQfWYaW4ef39JhI8Ces6S1GPXkuBVbdjprEM22yvFc0nqcIGBYhcEpfmkrKADJIuuWwW3LSfOTFNARkAs= me@laptop",
  rsa: "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABgQC55AWL1CxTFfGd4B8XoD0TV1aw5h3VIFms4+Vy9o8hIfNKWHg0bSsRxFe72kmFUnCDUpSgXCl1Ruyj9eIKmZ5EGstTzfFIcVO60KY8KeZliNV9DCgm1GryIoNikQewqWHa5PQ2a0Qo88hQtrvcN9rNxsWnfw8i/R9uxd46QEKpbWKGEx0NWJO+SU31qvZqRdhHL1taKsbEhpYfykDaTxAb3XA5Pe0n2oYwS9uOlKxd8B7Fy6j0meL7PWsE60EBWTzIDCpWF0y2M2S8q1nEj2isHdXXStfhCZHx3bNVv7tE+xLMPf2ju2qvPRn3tfdlVRWxRq87Fu115TS5ksLcp1p3tDhgE2yBr37g2H2Q0g53l95HuLtcpkUnFSJBQJrO8COKij1gYWVg9LglqUrzzwS/FGEgIVLHWGH3YoPzQecgQckjzcaRgPRzzbxG3Sts6g5HSermn89QSiJJWNrqh2UdOXv6klo2NidL6kBVwwgi7ulemGBD6ZqMJCD9ZJ0ESic= me@laptop",
};

const listed = (cert: string) => {
  const path = join(dir, "check-cert.pub");
  writeFileSync(path, `${cert}\n`);
  return execFileSync("ssh-keygen", ["-L", "-f", path], { encoding: "utf8" });
};

describe("the SSH user CA of exec.ssh", () => {
  it("signs a user certificate that OpenSSH reads, for one principal and the loopback addresses, with pty and port forwarding only", async () => {
    const ca = await newSshCa();
    const now = Date.UTC(2026, 11, 6, 12, 0, 0);
    for (const type of ["ed25519", "ecdsa"] as const) {
      const cert = await signUserCertificate(ca, {
        publicKey: userKeys[type],
        principal: "deploy",
        keyId: "kitshn job-1",
        validAfter: now - 60_000,
        validBefore: now + 5 * 60_000,
      });
      const text = listed(cert);
      expect(text).toContain("user certificate");
      expect(text).toContain('Key ID: "kitshn job-1"');
      expect(text).toMatch(/Principals:\s+deploy\s/);
      expect(text).toMatch(/Critical Options:\s+source-address 127\.0\.0\.1\/32,::1\/128\s+Extensions:/);
      expect(text).toMatch(/Extensions:\s+permit-port-forwarding\s+permit-pty\s*$/);
      expect(text).toContain("2026-12-06T");
      // The CA that signed it is the one that sshd trusts.
      const blob = Buffer.from(caPublicLine(ca).split(" ")[1]!, "base64");
      const fingerprint = createHash("sha256").update(blob).digest("base64").replace(/=+$/, "");
      expect(text).toContain(`Signing CA: ED25519 SHA256:${fingerprint}`);
    }
  });

  it("makes a certificate that OpenSSH refuses once a byte of its signature changes", async () => {
    const ca = await newSshCa();
    const cert = await signUserCertificate(ca, {
      publicKey: userKeys.ed25519,
      principal: "deploy",
      keyId: "kitshn job-2",
      validAfter: Date.now(),
      validBefore: Date.now() + 60_000,
    });
    const [type, data, comment] = cert.split(" ");
    const bytes = Buffer.from(data!, "base64");
    bytes[bytes.length - 1]! ^= 1;
    expect(() => listed(`${type} ${bytes.toString("base64")} ${comment}`)).toThrow();
  });

  it("refuses a public key of a type that it does not sign", async () => {
    const ca = await newSshCa();
    await expect(
      signUserCertificate(ca, {
        publicKey: "ssh-dss AAAAB3NzaC1kc3M= old",
        principal: "deploy",
        keyId: "kitshn job-3",
        validAfter: 0,
        validBefore: 1,
      }),
    ).rejects.toThrow("no type that kitshn signs");
  });

  it("parses the key types that it signs, and refuses a blob whose lengths or fields do not fit", () => {
    for (const line of Object.values(userKeys)) expect(() => parsePublicKey(line)).not.toThrow();
    const wire = (...parts: (string | Uint8Array)[]) =>
      Buffer.concat(
        parts.map((part) => {
          const body = typeof part === "string" ? Buffer.from(part) : Buffer.from(part);
          const length = Buffer.alloc(4);
          length.writeUInt32BE(body.byteLength);
          return Buffer.concat([length, body]);
        }),
      ).toString("base64");
    const lengthPastEnd = Buffer.concat([Buffer.from([0, 0, 3, 232]), Buffer.from("ssh-ed25519")]);
    for (const line of [
      // The type length runs past the end of the blob, which once read as the whole type.
      `ssh-ed25519 ${lengthPastEnd.toString("base64")}`,
      // No key after the type.
      `ssh-ed25519 ${wire("ssh-ed25519")}`,
      `ssh-ed25519 ${wire("ssh-ed25519", new Uint8Array(31))}`,
      `ssh-ed25519 ${wire("ssh-ed25519", new Uint8Array(32), new Uint8Array(1))}`,
      `ecdsa-sha2-nistp256 ${wire("ecdsa-sha2-nistp256", "nistp256")}`,
      `ssh-ed25519 ${wire("ssh-rsa", new Uint8Array(32))}`,
      "ssh-ed25519 AAAA=A",
    ])
      expect(() => parsePublicKey(line), line).toThrow();
    expect(parsePublicKey(`ssh-ed25519 ${wire("ssh-ed25519", new Uint8Array(32))} me`).type).toBe(
      "ssh-ed25519",
    );
  });
});
