// What stands between a visitor and a server of these tests in place of Cloudflare: it passes each request on.
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type Server,
} from "node:http";
import { createServer as createSecureServer } from "node:https";
import { connect, type AddressInfo, type Server as NetServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function listen(server: NetServer) {
  await once(server.listen(0), "listening");
  return (server.address() as AddressInfo).port;
}

/** `passed`: the headers that the server behind `port` gets. `cut` breaks every WebSocket. */
export function door(
  port: (request: IncomingMessage) => Promise<number>,
  passed: (request: IncomingMessage) => Promise<OutgoingHttpHeaders>,
  server: Server = createServer(),
) {
  const open = new Set<Socket>();
  server.on("request", async (request: IncomingMessage, response) => {
    const { method, url } = request;
    const headers = await passed(request);
    const to = { host: "127.0.0.1", port: await port(request), method, path: url, headers };
    const upstream = httpRequest(to, (answer) =>
      answer.pipe(response.writeHead(answer.statusCode!, answer.headers)),
    );
    request.pipe(upstream.on("error", () => response.writeHead(502).end()));
  });
  server.on("upgrade", async (request: IncomingMessage, client: Socket, head: Buffer) => {
    const headers = Object.entries(await passed(request)).map(([name, value]) => `${name}: ${String(value)}`);
    const upstream = connect(await port(request), "127.0.0.1");
    upstream.write([`GET ${request.url} HTTP/1.1`, ...headers, "", ""].join("\r\n"));
    upstream.write(head);
    upstream.pipe(client).pipe(upstream);
    open.add(client);
    client.on("error", () => {}).on("close", () => (open.delete(client), upstream.destroy()));
    upstream.on("error", () => {}).on("close", () => client.destroy());
  });
  return { server, cut: () => open.forEach((client) => client.destroy()) };
}

/** A server for `https://*.localhost`. Its certificate is of nobody, so a browser needs `ignoreHTTPSErrors`. */
export function secureServer(): Server {
  const dir = mkdtempSync(join(tmpdir(), "kitshn-certificate-"));
  const [key, cert] = [join(dir, "key"), join(dir, "cert")];
  const names = ["-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:*.localhost"];
  const args = ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", ...names];
  execFileSync("openssl", [...args, "-keyout", key, "-out", cert], { stdio: "ignore" });
  const server = createSecureServer({ key: readFileSync(key), cert: readFileSync(cert) });
  rmSync(dir, { recursive: true, force: true });
  return server;
}
