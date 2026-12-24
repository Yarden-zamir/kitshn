// Whether a daemon shows itself to kitshn over IPv4 and IPv6. It throws when one is missing. local-tls.test.ts runs it.
import "reflect-metadata";
import { SubjectAlternativeNameExtension, X509CertificateGenerator } from "@peculiar/x509";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { showPublicAddresses } from "./connect.ts";
if (process.argv[2]) {
  showPublicAddresses({
    server: "https://localhost:" + process.argv[2],
    clientId: "fixture",
    clientSecret: "fixture",
    machineId: "test",
    signingKey: async () => null,
    attestKey: () => null,
  });
  await Bun.sleep(800);
} else {
  const dir = mkdtempSync(join(tmpdir(), "family-"));
  const algorithm = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };
  const keys = (await crypto.subtle.generateKey(algorithm, true, ["sign", "verify"])) as CryptoKeyPair;
  const made = await X509CertificateGenerator.createSelfSigned({
    keys,
    serialNumber: "01",
    name: "CN=localhost",
    signingAlgorithm: algorithm,
    notBefore: new Date(Date.now() - 86400000),
    notAfter: new Date(Date.now() + 86400000),
    extensions: [new SubjectAlternativeNameExtension([{ type: "dns", value: "localhost" }])],
  });
  const raw = Buffer.from(await crypto.subtle.exportKey("pkcs8", keys.privateKey)).toString("base64");
  const tls = {
    cert: made.toString("pem"),
    key: "-----BEGIN PRIVATE KEY-----\n" + raw + "\n-----END PRIVATE KEY-----\n",
  };
  const ca = join(dir, "cert.pem");
  writeFileSync(ca, tls.cert);
  const received: string[] = [];
  const listen = (hostname: string, port: number) =>
    Bun.serve({
      hostname,
      port,
      tls,
      fetch(req) {
        received.push(hostname + " " + new URL(req.url).pathname);
        return new Response(null, { status: 426 });
      },
    });
  const v4 = listen("127.0.0.1", 0),
    v6 = listen("::1", v4.port!);
  try {
    const proc = Bun.spawn([process.execPath, import.meta.path, String(v4.port)], {
      env: { NODE_EXTRA_CA_CERTS: ca, PATH: process.env.PATH },
      stdout: "inherit",
      stderr: "inherit",
    });
    await proc.exited;
    if (new Set(received).size !== 2) throw Error("Did not reach both families");
  } finally {
    await v4.stop(true);
    await v6.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
}
