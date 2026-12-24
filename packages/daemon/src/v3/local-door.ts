// The direct route of a Session on the local network (#930). A caller that shares the public address of this machine
// gets, with its Pass, the local addresses, a port, a server name that works once, and the certificate of this daemon.
// The port is open only until the announced caller is in, or its Pass ended. Behind the TLS, the bytes go to the
// session endpoint that the tunnel uses too, so the Pass, the key proof and the lease decide there as always.
import { type Server, type Socket, connect, createServer } from "node:net";
import { networkInterfaces } from "node:os";
import { type SecureContext, createSecureContext, createServer as createTlsServer } from "node:tls";
import { PASS_TTL_MS } from "@kitshn/core/client";
import type { LocalDoorAt, Service } from "./protocol.ts";

/** Connections that have not named their caller yet: this many together, this many of one address, for this long. */
const UNNAMED = 16;
const UNNAMED_OF_ONE = 4;
const UNNAMED_MS = 2000;
/** Names that wait for their caller. */
const NAMES = 64;

/** Interfaces of a VPN, a container or a virtual machine: a caller on the same Wi-Fi reaches none of them. */
const VIRTUAL =
  /^(utun|tun|tap|ppp|ipsec|gpd|wg|tailscale|zt|docker|br-|bridge|veth|virbr|vmnet|vmenet|vboxnet|cni|flannel|awdl|llw|ap\d)|vEthernet|VPN|WSL|VMware|VirtualBox/i;
const PRIVATE = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;

/** The addresses of this machine on its Wi-Fi and Ethernet. */
export const localAddresses = (interfaces = networkInterfaces()): string[] =>
  Object.entries(interfaces)
    .filter(([name]) => !VIRTUAL.test(name))
    .flatMap(([, entries]) => entries ?? [])
    .filter(({ family, internal, address }) => family === "IPv4" && !internal && PRIVATE.test(address))
    .map(({ address }) => address)
    .slice(0, 3);

/** A new key and its certificate. Both last as long as this process, and nothing writes them anywhere. */
async function newIdentity(): Promise<{ readonly certificate: string; readonly context: SecureContext }> {
  // Loaded here, as only a machine with a direct route needs them. The second one needs what the first adds to Reflect.
  await import("reflect-metadata");
  const { SubjectAlternativeNameExtension, X509CertificateGenerator } = await import("@peculiar/x509");
  const algorithm = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };
  const keys = (await crypto.subtle.generateKey(algorithm, true, ["sign", "verify"])) as CryptoKeyPair;
  const made = await X509CertificateGenerator.createSelfSigned({
    serialNumber: "01",
    // It names nothing of this machine.
    name: "CN=local",
    // The clocks of two computers differ, and a daemon can run for months.
    notBefore: new Date(Date.now() - 86_400_000),
    notAfter: new Date(Date.now() + 10 * 365 * 86_400_000),
    signingAlgorithm: algorithm,
    keys,
    extensions: [new SubjectAlternativeNameExtension([{ type: "dns", value: "*.local.invalid" }])],
  });
  const secret = Buffer.from(await crypto.subtle.exportKey("pkcs8", keys.privateKey)).toString("base64");
  const certificate = made.toString("pem");
  const key = `-----BEGIN PRIVATE KEY-----\n${secret}\n-----END PRIVATE KEY-----\n`;
  return { certificate, context: createSecureContext({ key, cert: certificate, minVersion: "TLSv1.3" }) };
}

export interface LocalDoorOptions {
  /** The session endpoint. */
  readonly service: Service;
  readonly port: number;
  /** Whether the map and this machine want direct Sessions, and the lease holds. */
  readonly wanted: () => boolean;
  readonly log: (text: string) => void;
  readonly addresses?: () => string[];
}

export class LocalDoor {
  readonly #options: LocalDoorOptions;
  #identity: ReturnType<typeof newIdentity> | undefined;
  #context: SecureContext | undefined;
  /** The names that still wait for their caller, each with its end. */
  readonly #names = new Map<string, ReturnType<typeof setTimeout>>();
  #servers: Server[] = [];
  /** The connections that have not named their caller, each with its address. */
  readonly #unnamed = new Map<Socket, string>();
  /** What kitshn knows on its present connection. */
  #told: { readonly by: object; readonly at: string } | null = null;
  readonly #tls = createTlsServer({
    minVersion: "TLSv1.3",
    // Before the certificate goes out. A wrong or used name ends the connection, so a stranger sees no more than a port.
    SNICallback: (name, done) => {
      const waits = this.#names.get(name);
      if (waits === undefined || this.#context === undefined) return done(new Error("unknown name"));
      clearTimeout(waits);
      this.#names.delete(name);
      // Here and not after the handshake, which the caller can still break off.
      this.#rest();
      done(null, this.#context);
    },
  });

  constructor(options: LocalDoorOptions) {
    this.#options = options;
    this.#tls.on("tlsClientError", (_error, socket) => socket.destroy());
    this.#tls.on("secureConnection", (caller) => {
      for (const [socket] of this.#unnamed)
        if (socket.remotePort === caller.remotePort && socket.remoteAddress === caller.remoteAddress)
          this.#unnamed.delete(socket);
      const { service } = this.#options;
      const session =
        service.kind === "unix" ? connect(service.path) : connect({ host: "127.0.0.1", port: service.port });
      for (const [from, to] of [
        [caller, session],
        [session, caller],
      ] as const) {
        from.pipe(to);
        from.on("error", () => to.destroy());
        from.on("close", () => to.destroy());
      }
    });
  }

  /**
   * Tells kitshn where callers come, when that is new for it. A machine that does not want them says nothing, and takes
   * back what it said on this connection. True: the first words on a connection.
   */
  async tell(by: { localNetwork(at: LocalDoorAt | null): boolean } | null): Promise<boolean> {
    // Also while kitshn is away: an invitation from before must not outlive the switch.
    if (!this.#options.wanted()) this.close();
    if (by === null) return false;
    const identity = this.#options.wanted() ? await (this.#identity ??= newIdentity()) : null;
    // The switch can change during the wait.
    const addresses = this.#options.wanted() ? this.#addresses() : [];
    const at =
      identity && addresses.length > 0
        ? { addresses, port: this.#options.port, certificate: identity.certificate }
        : null;
    if (identity) this.#context = identity.context;
    if (at === null) this.close();
    const text = JSON.stringify(at);
    const first = this.#told?.by !== by;
    if (first ? at === null : this.#told?.at === text) return false;
    if (this.#told !== null && this.#told.at !== text) this.close();
    if (!by.localNetwork(at)) return false;
    this.#told = { by, at: text };
    return first;
  }

  #addresses = () => (this.#options.addresses ?? localAddresses)();

  /** Lets one caller in that names itself `name`, and opens the port for it. */
  expect(name: string) {
    if (!this.#options.wanted() || this.#names.size >= NAMES) return;
    const end = setTimeout(() => {
      this.#names.delete(name);
      this.#rest();
    }, PASS_TTL_MS);
    end.unref?.();
    this.#names.set(name, end);
    if (this.#servers.length === 0) this.#servers = this.#addresses().map((host) => this.#listen(host));
  }

  /**
   * Takes nobody new: the lease ended, the network changed, or the switch is off. An open connection ends with its
   * Session, which says why.
   */
  close() {
    for (const end of this.#names.values()) clearTimeout(end);
    this.#names.clear();
    for (const socket of this.#unnamed.keys()) socket.destroy();
    this.#rest();
  }

  #listen(host: string): Server {
    const server = createServer((socket) => {
      const from = socket.remoteAddress ?? "";
      const same = [...this.#unnamed.values()].filter((address) => address === from);
      if (this.#unnamed.size >= UNNAMED || same.length >= UNNAMED_OF_ONE) return void socket.destroy();
      this.#unnamed.set(socket, from);
      const late = setTimeout(() => {
        if (this.#unnamed.has(socket)) socket.destroy();
      }, UNNAMED_MS);
      socket.on("error", () => socket.destroy());
      socket.on("close", () => {
        clearTimeout(late);
        this.#unnamed.delete(socket);
      });
      this.#tls.emit("connection", socket);
    });
    // Only the code: the message of the system names the address.
    server.on("error", ({ code }: NodeJS.ErrnoException) =>
      this.#options.log(`the port for the local network did not open (${code})`),
    );
    return server.listen({ host, port: this.#options.port });
  }

  /** Closes the port once nobody is expected. Who is in already stays. */
  #rest() {
    if (this.#names.size > 0) return;
    for (const server of this.#servers) server.close();
    this.#servers = [];
  }
}
