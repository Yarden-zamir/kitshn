// The certificate check of a direct dial against real TLS on loopback, in processes with each variable that could switch
// it off. It throws when a byte goes to a machine with another certificate. local-tls.test.ts runs it.
import "reflect-metadata";
import { SubjectAlternativeNameExtension, X509CertificateGenerator } from "@peculiar/x509";
import { createServer } from "node:tls";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { webSocket } from "../../../kitshn/src/v3/session.ts";
const name = "demo.local.invalid";
if (process.argv[2]) {
  const calls: string[] = [];
  const real = WebSocket;
  globalThis.WebSocket = new Proxy(real, {
    construct(target, [url, options]) {
      const check = options.tls.checkServerIdentity;
      options.tls.checkServerIdentity = (...args: any[]) => {
        const result = check(...args);
        calls.push(result ? "reject" : "accept");
        return process.argv[4] === "veto" ? new Error("test veto") : result;
      };
      return new target(url, options);
    },
  });
  const certificate = await Bun.file(process.argv[3]!).text();
  await new Promise<void>((done) => {
    const ws = webSocket(
      "wss://127.0.0.1:" + process.argv[2] + "/session?pass=fixture",
      {},
      {
        text() {},
        binary() {},
        failed() {},
        closed() {
          done();
        },
      },
      { name, certificate },
    );
    setTimeout(() => {
      ws.close();
      done();
    }, 1500).unref();
  });
  console.log(JSON.stringify(calls));
} else {
  const dir = mkdtempSync(join(tmpdir(), "local-tls-"));
  const algorithm = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };
  const pair = () => crypto.subtle.generateKey(algorithm, true, ["sign", "verify"]) as Promise<CryptoKeyPair>;
  async function make(keys: CryptoKeyPair, serialNumber: string) {
    const made = await X509CertificateGenerator.createSelfSigned({
      keys,
      serialNumber,
      name: "CN=local",
      signingAlgorithm: algorithm,
      notBefore: new Date(Date.now() - 86400000),
      notAfter: new Date(Date.now() + 86400000),
      extensions: [new SubjectAlternativeNameExtension([{ type: "dns", value: "*.local.invalid" }])],
    });
    const raw = Buffer.from(await crypto.subtle.exportKey("pkcs8", keys.privateKey)).toString("base64");
    return {
      cert: made.toString("pem"),
      key: "-----BEGIN PRIVATE KEY-----\n" + raw + "\n-----END PRIVATE KEY-----\n",
    };
  }
  try {
    const keys = await pair(),
      expected = await make(keys, "01");
    const ca = join(dir, "expected.pem"),
      extra = join(dir, "server.pem");
    writeFileSync(ca, expected.cert);
    for (const [label, id] of [
      ["exact", expected],
      ["veto", expected],
      ["different", await make(await pair(), "01")],
      ["reissued", await make(keys, "02")],
    ] as const) {
      writeFileSync(extra, id.cert);
      const received: Buffer[] = [];
      const server = createServer({ ...id, minVersion: "TLSv1.3" }, (socket) => {
        socket.on("error", () => {});
        socket.on("data", (data) => {
          received.push(data);
          socket.end();
        });
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const port = (server.address() as { port: number }).port;
      try {
        for (const env of [
          {},
          { NODE_TLS_REJECT_UNAUTHORIZED: "0" },
          { NODE_EXTRA_CA_CERTS: extra },
          { NODE_TLS_REJECT_UNAUTHORIZED: "0", NODE_EXTRA_CA_CERTS: extra },
        ]) {
          received.length = 0;
          const proc = Bun.spawn([process.execPath, import.meta.path, String(port), ca, label], {
            env: { PATH: process.env.PATH, ...env },
            stdout: "pipe",
            stderr: "pipe",
          });
          const calls = await proc.stdout.text();
          if ((await proc.exited) !== 0) throw Error(await proc.stderr.text());
          const data = Buffer.concat(received);
          if (label === "exact" || label === "veto") {
            if (calls.trim() !== JSON.stringify(["accept"])) throw Error("Expected one identity check");
          }
          if (
            label === "exact" ? !data.toString().startsWith("GET /session?pass=fixture ") : data.length !== 0
          )
            throw Error("Unexpected TLS result for " + label);
        }
      } finally {
        server.close();
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
