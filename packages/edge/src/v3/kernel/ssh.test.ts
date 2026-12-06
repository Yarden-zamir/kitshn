import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { caPublicLine, newSshCa, signUserCertificate } from "./ssh.ts";

// OpenSSH itself reads the certificate: `ssh-keygen -L` parses it and checks the CA signature.
const dir = mkdtempSync(join(tmpdir(), "kitshn-ssh-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let keys = 0;
const userKey = (type: "ed25519" | "ecdsa") => {
  const path = join(dir, `id_${type}_${++keys}`);
  execFileSync("ssh-keygen", ["-q", "-t", type, "-N", "", "-C", "me@laptop", "-f", path]);
  return readFileSync(`${path}.pub`, "utf8").trim();
};

const listed = (cert: string) => {
  const path = join(dir, "check-cert.pub");
  writeFileSync(path, `${cert}\n`);
  return execFileSync("ssh-keygen", ["-L", "-f", path], { encoding: "utf8" });
};

describe("the SSH user CA of exec.ssh", () => {
  it("signs a user certificate that OpenSSH reads, for one principal, with pty and port forwarding only", async () => {
    const ca = await newSshCa();
    const now = Date.UTC(2026, 11, 6, 12, 0, 0);
    for (const type of ["ed25519", "ecdsa"] as const) {
      const cert = await signUserCertificate(ca, {
        publicKey: userKey(type),
        principal: "deploy",
        keyId: "kitshn job-1",
        validAfter: now - 60_000,
        validBefore: now + 5 * 60_000,
      });
      const text = listed(cert);
      expect(text).toContain("user certificate");
      expect(text).toContain('Key ID: "kitshn job-1"');
      expect(text).toMatch(/Principals:\s+deploy\s/);
      expect(text).toMatch(/Critical Options: \(none\)/);
      expect(text).toMatch(/Extensions:\s+permit-port-forwarding\s+permit-pty\s*$/);
      expect(text).toContain("2026-12-06T");
      // The CA that signed it is the one that sshd trusts.
      const fingerprint = (line: string) => {
        const path = join(dir, "fp.pub");
        writeFileSync(path, `${line}\n`);
        return execFileSync("ssh-keygen", ["-l", "-f", path], { encoding: "utf8" }).split(" ")[1];
      };
      expect(text).toContain(`Signing CA: ED25519 ${fingerprint(caPublicLine(ca))}`);
    }
  });

  it("makes a certificate that OpenSSH refuses once a byte of its signature changes", async () => {
    const ca = await newSshCa();
    const cert = await signUserCertificate(ca, {
      publicKey: userKey("ed25519"),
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
});
