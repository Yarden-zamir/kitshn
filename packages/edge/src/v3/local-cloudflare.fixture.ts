// A Cloudflare account on this computer for the tests of a whole installation: `public/install` runs as it is with the
// real curl, and the Worker that it uploads runs in workerd with its Durable Object and its bucket. Access is here only
// the keys that sign a login, so nothing shows that Cloudflare itself lets somebody through.
import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { stampRelease } from "../../scripts/release.ts";
import { CLOCK_PROGRAMS, HOST, ok } from "./install.fixture.ts";

const TEAM = "team.cloudflareaccess.com";
const PAGE = '<html><script src="/assets/map.js"></script></html>';
const TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".json": "application/json",
};
/** The files of the page of kitshn, from its build. Any other path gets the page itself, as at Cloudflare. */
function pageFile(folder: string, path: string): Response {
  const file = join(folder, path);
  const there = file.startsWith(folder) && extname(file) !== "" && existsSync(file);
  const name = there ? file : join(folder, "index.html");
  const type = TYPES[extname(name)] ?? "application/octet-stream";
  return new Response(readFileSync(name), { headers: { "content-type": type } });
}

interface Binding {
  readonly type: string;
  readonly name: string;
  readonly text?: string;
}
type Item = Record<string, unknown> & { id: string };

/** Sends the calls to Cloudflare and to the new address here, and leaves everything else to the real curl. */
const curl = (host: string) => `#!/bin/sh
for arg do
  shift
  case "$arg" in
  https://api.cloudflare.com/*) arg="$LOCAL_CLOUDFLARE/api/\${arg#https://api.cloudflare.com/client/v4/}" ;;
  https://${host}/*) arg="$LOCAL_CLOUDFLARE/site/\${arg#https://${host}/}" ;;
  esac
  set -- "$@" "$arg"
done
exec "$REAL_CURL" "$@"
`;

export class LocalCloudflare {
  /** What the account holds, by the last part of the path of its API. */
  readonly lists: Record<string, Item[]> = {
    apps: [],
    policies: [],
    dns_records: [],
    routes: [],
    domains: [],
    service_tokens: [],
    cfd_tunnel: [],
    identity_providers: [{ id: "pin", type: "onetimepin" }],
    custom_pages: [],
    namespaces: [],
    /** Who signed in through Access. `passkeys`: the IDs of theirs. */
    users: [],
    /** The other Workers of the account. */
    scripts: [],
  };
  /** Nobody used this account before: no bucket, no domain, a token that the account owns, and only Cloudflare's login method. */
  get isNew() {
    return this.newName !== null;
  }
  private newName: string | null = null;
  private hasBucket = true;
  becomeNew(name: string): this {
    this.newName = name;
    this.hasBucket = false;
    // As the real one answered on 1 January 2027: Cloudflare adds its own login method to a new team, without a name.
    this.lists["identity_providers"] = [{ id: "cf", name: "", type: "cloudflare" }];
    return this;
  }
  /** The address of its API. */
  get url(): string {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/api`;
  }
  /** Each write of the installer and of kitshn, as "METHOD path". */
  readonly writes: string[] = [];
  /** Each path of kitshn that the installer asked for. */
  readonly asked: string[] = [];
  /** The next answer to `PUT …/workers/domains` is an error, so a run stops after its upload. */
  refusesAddress = false;
  /** The address of the map does not answer the installer. */
  silent = false;
  /** Runs once, just before the next upload of the Worker. */
  beforeUpload: (() => Promise<unknown>) | null = null;
  /** The next upload of the Worker is refused, and the answer repeats this text, as JSON or as the page of a proxy. */
  repeats: string | null = null;
  repeatsPlain = false;
  /** What the log of the Worker holds. null: the account answers as without any log. */
  log: readonly object[] | null = null;
  /** No secret of the Worker can go. */
  keepsSecrets = false;
  /** What the rest of the internet answers to the Worker. */
  internet: (request: Request) => Response | Promise<Response> = () =>
    new Response("not found", { status: 404 });
  /** Somebody else uploads another version right after the next one. */
  overtaken = false;
  /** Only the waits of the installer take time on its clock, and none in truth. */
  waitsAtOnce = false;
  private bindings: Binding[] = [];
  private secrets = new Map<string, string>();
  /** How many versions there are, which one runs, and what each one is. */
  private versions = 0;
  private live = 0;
  private readonly uploaded = new Map<string, { worker: string; bindings: Binding[] }>();
  private made = 0;
  private running: Miniflare | null = null;
  private keys!: Awaited<ReturnType<typeof generateKeyPair>>;
  private server!: Server;
  private readonly dir = mkdtempSync(join(tmpdir(), "kitshn-account-"));
  /** What the installer told the terminal: `-echo` hides what somebody types. */
  readonly modes = join(this.dir, "modes");

  constructor(
    private readonly bundle: string,
    readonly account = "acc",
    private readonly host = HOST,
    /** The build of `packages/ui`, for a test that opens the page of kitshn itself. */
    private readonly pages: string | null = null,
  ) {
    this.ownAddress = `POST /accounts/${account}/workers/scripts/kitshn/subdomain`;
  }

  async start(): Promise<this> {
    this.keys = await generateKeyPair("RS256");
    this.server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const headers = Object.entries(request.headers).flatMap(([name, value]) =>
          typeof value === "string" && !["host", "connection", "content-length"].includes(name)
            ? [[name, value] as [string, string]]
            : [],
        );
        const method = request.method ?? "GET";
        const init = {
          method,
          headers,
          ...(method === "GET" ? {} : { body: Buffer.concat(chunks) }),
        };
        const url = request.url ?? "/";
        if (url.startsWith("/site/")) {
          this.asked.push(url.slice("/site".length));
          // Without an address, no request of the installer reaches kitshn.
          const free = this.host.endsWith(".workers.dev") && this.writes.includes(this.ownAddress);
          if (this.silent || !(free || this.lists["domains"]!.some((each) => each["hostname"] === this.host)))
            return void request.socket.destroy();
        }
        // Without real waits, the installer would be through with its questions before kitshn asked Cloudflare once.
        const slow = this.waitsAtOnce && url === "/site/deploy/passkeys";
        const answer = url.startsWith("/site/")
          ? new Promise((done) => setTimeout(done, slow ? 250 : 0)).then(() =>
              this.visit(url.slice("/site".length), init),
            )
          : this.api(new Request(`https://api.cloudflare.com/client/v4${url.slice("/api".length)}`, init));
        answer
          .then(async (result) => {
            response.writeHead(result.status, { "content-type": "application/json" });
            response.end(Buffer.from(await result.arrayBuffer()));
          })
          .catch((error: unknown) => {
            console.error(error);
            response.destroy();
          });
      });
    });
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    writeFileSync(join(this.dir, "curl"), curl(this.host));
    chmodSync(join(this.dir, "curl"), 0o755);
    return this;
  }

  async stop(): Promise<void> {
    await this.running?.dispose();
    this.server.close();
    rmSync(this.dir, { recursive: true, force: true });
  }

  /** Gives the Worker its address below workers.dev. */
  private readonly ownAddress: string;

  /** Runs the installer, without a terminal or with one on which somebody types `typed`. */
  async install(
    env: Record<string, string>,
    typed?: string,
    script = join(import.meta.dirname, "../../public/install"),
    ...args: string[]
  ) {
    const real = (process.env["PATH"] ?? "").split(":");
    rmSync(join(this.dir, "stty"), { force: true });
    if (typed !== undefined) {
      // As in install.test.ts: only the device is another one, and `stty` notes what it hides.
      const terminal = join(this.dir, "tty");
      writeFileSync(terminal, typed);
      writeFileSync(this.modes, "");
      writeFileSync(join(this.dir, "stty"), `#!/bin/sh\necho "$1" >>"${this.modes}"\necho saved\n`, {
        mode: 0o755,
      });
      const changed = readFileSync(script, "utf8").replaceAll("/dev/tty", `"${terminal}"`);
      script = join(this.dir, "install");
      writeFileSync(script, changed);
    }
    const clock = join(this.dir, "clock");
    if (this.waitsAtOnce) {
      writeFileSync(clock, String(Math.floor(Date.now() / 1000)));
      for (const [name, text] of Object.entries(CLOCK_PROGRAMS))
        writeFileSync(join(this.dir, name), text, { mode: 0o755 });
    }
    const child = spawn("sh", [script, ...args], {
      // A new session has no terminal, also when a person runs these tests in one.
      detached: true,
      env: {
        PATH: [this.dir, ...real].join(":"),
        REAL_CURL: "/usr/bin/curl",
        LOCAL_CLOUDFLARE: `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`,
        CLOUDFLARE_API_TOKEN: "token",
        KITSHN_HOST: this.host,
        KITSHN_OWNER_EMAILS: "ana@example.com",
        KITSHN_BUNDLE: this.bundle,
        CLOCK: clock,
        ...env,
      },
    });
    let text = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (text += String(chunk)));
    const status = await new Promise<number | null>((resolve) => child.on("close", resolve));
    return { status, text };
  }

  /** The files of the databases of one class of Durable Objects. */
  databases(name: "Kitshn" | "SiteDO"): string[] {
    const data = join(this.dir, "data");
    return readdirSync(data, { recursive: true, encoding: "utf8" })
      .filter((file) => file.includes(`kitshn-${name}/`) && /\/[0-9a-f]{64}\.sqlite$/.test(file))
      .map((file) => join(data, file));
  }

  /** A file of the bucket. */
  async bucket() {
    if (this.running === null) await this.run();
    return await this.running!.getR2Bucket("BUCKET");
  }

  variable(name: string): string | undefined {
    return this.secrets.get(name) ?? this.bindings.find((each) => each.name === name)?.text;
  }

  visit(path: string, init: object = {}): Promise<Response> {
    if (this.running === null) return Promise.resolve(new Response("no such host", { status: 502 }));
    return this.running.dispatchFetch(`https://${this.host}${path}`, init) as unknown as Promise<Response>;
  }

  /** What a visitor without a login gets at any address of this kitshn. */
  open(url: string): Promise<Response> {
    return this.running!.dispatchFetch(url, { redirect: "manual" }) as unknown as Promise<Response>;
  }

  /** What Access adds to a request that it lets through: the login of a person, or a service token. */
  login(who: { email: string } | { common_name: string }, audience: string): Promise<string> {
    return (
      new SignJWT(who)
        .setProtectedHeader({ alg: "RS256", kid: "local" })
        .setIssuer(`https://${TEAM}`)
        .setAudience(audience)
        // A whole second after the return, which ends every earlier login.
        .setIssuedAt(Math.floor(Date.now() / 1000) + 1)
        .setExpirationTime("5m")
        .sign(this.keys.privateKey)
    );
  }

  /** The keys of the logins, as Access gives them to everybody. */
  async certificates(): Promise<Response> {
    const key = { ...(await exportJWK(this.keys.publicKey)), kid: "local", alg: "RS256" };
    return Response.json({ keys: [key] });
  }

  /** Where the Worker listens on this computer. */
  async address(): Promise<URL> {
    return await this.running!.ready;
  }

  /** The map as its page reads it, which knows the approvals of 3.0. */
  async map(email: string) {
    const token = await this.login({ email }, this.variable("ACCESS_ADMIN_AUD")!);
    const headers = { "cf-access-jwt-assertion": token, "kitshn-identity": "1" };
    return await this.visit("/api/state", { headers });
  }

  /** A call of a person with the login that Access gives after their code, or after their passkey. */
  async as(
    email: string,
    path: string,
    input?: object,
    passkey = false,
    method = "POST",
    more: Record<string, string> = {},
  ) {
    const token = await this.login(
      { email },
      this.variable(passkey ? "ACCESS_PASSKEY_AUD" : "ACCESS_ADMIN_AUD")!,
    );
    return await this.visit(path, {
      headers: { "cf-access-jwt-assertion": token, "content-type": "application/json", ...more },
      ...(input === undefined ? {} : { method, body: JSON.stringify(input) }),
    });
  }

  /** One start at a time, as Cloudflare orders two uploads. */
  private run(): Promise<void> {
    this.starting = this.starting.then(() => this.startWorker());
    return this.starting;
  }
  private starting: Promise<void> = Promise.resolve();

  private async startWorker(): Promise<void> {
    const options = convertV4MiniflareOptions({
      workers: [
        {
          name: "kitshn",
          // workerd takes only handlers as exports of the main module, and Cloudflare ignores the others.
          modules: [
            {
              type: "ESModule",
              path: "entry.js",
              contents:
                'export { Kitshn, SiteDO } from "./worker.js"; import worker from "./worker.js"; export default worker;',
            },
            { type: "ESModule", path: "worker.js", contents: this.worker },
          ],
          compatibilityDate: "2026-10-20",
          compatibilityFlags: ["nodejs_compat"],
          durableObjects: {
            KITSHN: { className: "Kitshn", useSQLite: true },
            SITE_DO: { className: "SiteDO", useSQLite: true },
          },
          r2Buckets: ["BUCKET"],
          bindings: {
            ...Object.fromEntries(this.bindings.map(({ name, text }) => [name, text ?? ""])),
            ...Object.fromEntries(this.secrets),
            CF_VERSION_METADATA: { id: this.versionId(), tag: "", timestamp: "" },
          },
          serviceBindings: {
            ASSETS: (request: Request) =>
              this.pages !== null
                ? pageFile(this.pages, new URL(request.url).pathname)
                : new URL(request.url).pathname.startsWith("/assets/")
                  ? new Response("file", { headers: { "content-type": "text/javascript" } })
                  : new Response(PAGE, { headers: { "content-type": "text/html" } }),
          },
          outboundService: (request: Request) => this.outside(request),
        },
      ],
      resourcePersistencePath: join(this.dir, "data"),
    } as never);
    if (this.running === null) this.running = new Miniflare(options);
    else await this.running.setOptions(options);
    await this.running.ready;
  }
  private worker =
    "export class Kitshn {}; export class SiteDO {}; export default { fetch: () => new Response(null, { status: 404 }) };";

  /** The internet as the Worker sees it. */
  private async outside(request: Request): Promise<Response> {
    const { hostname, pathname } = new URL(request.url);
    if (hostname === "api.cloudflare.com")
      return this.api(
        new Request(request.url, {
          method: request.method,
          headers: [...request.headers] as [string, string][],
          ...(request.method === "GET" ? {} : { body: await request.arrayBuffer() }),
        }),
      );
    if (hostname === TEAM && pathname === "/cdn-cgi/access/certs") return this.certificates();
    return this.internet(request);
  }

  private readonly versionId = (version = this.live) =>
    `00000000-0000-4000-8000-${String(version).padStart(12, "0")}`;

  /** A new version of the Worker, which runs from now on. */
  private async release(): Promise<string> {
    this.live = this.versions += 1;
    this.uploaded.set(this.versionId(), { worker: this.worker, bindings: this.bindings });
    await this.run();
    return this.versionId();
  }

  private async api(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    const path = decodeURIComponent(pathname.slice("/client/v4".length));
    const { method } = request;
    const answer = (result: unknown) => Response.json(ok(result));
    const refuse = (status: number, code: number, message: string) =>
      Response.json({ success: false, errors: [{ code, message }], result: null }, { status });
    if (method !== "GET") this.writes.push(`${method} ${path}`);
    const script = `/accounts/${this.account}/workers/scripts`;
    const installed = this.versions > 0;
    const object = /\/r2\/buckets\/kitshn\/objects\/(.+)$/.exec(path)?.[1];
    if (object !== undefined && method === "PUT") {
      await (await this.bucket()).put(object, await request.arrayBuffer());
      return answer({});
    }
    if (object !== undefined && method === "DELETE") {
      await (await this.bucket()).delete(object);
      return answer({});
    }
    if (object !== undefined && method === "GET") {
      const file = await (await this.bucket()).get(object);
      return file === null ? refuse(404, 10007, "not found") : new Response(await file.text());
    }
    if (path === `/accounts/${this.account}/r2/buckets/kitshn/objects`) {
      const prefix = new URL(request.url).searchParams.get("prefix") ?? "";
      return answer((await (await this.bucket()).list({ prefix })).objects.map(({ key }) => ({ key })));
    }
    if (path.endsWith("/observability/telemetry/query") && this.log !== null)
      return answer({ events: { events: this.log } });
    if (path === `/accounts/${this.account}/r2/buckets/kitshn` && method === "DELETE") {
      if ((await (await this.bucket()).list()).objects.length > 0) return refuse(409, 10008, "not empty");
      this.hasBucket = false;
      return answer({});
    }
    if (path === `/accounts/${this.account}/r2/buckets` && method === "POST") this.hasBucket = true;
    if (path === `${script}/kitshn` && method === "DELETE") {
      this.versions = 0;
      this.secrets.clear();
      return answer(null);
    }
    if (path === `${script}/kitshn` && method === "PUT") {
      const before = this.beforeUpload;
      this.beforeUpload = null;
      await before?.();
      const { repeats } = this;
      this.repeats = null;
      if (repeats !== null)
        return this.repeatsPlain
          ? new Response(`<p>bad binding ${repeats}</p>`, { status: 400 })
          : refuse(400, 10021, `bad binding ${repeats}`);
      const form = await request.formData();
      const metadata = JSON.parse(await (form.get("metadata") as Blob).text()) as { bindings: Binding[] };
      this.worker = await (form.get("worker.js") as Blob).text();
      this.bindings = metadata.bindings.filter(({ type }) => type !== "secret_text");
      for (const { type, name, text } of metadata.bindings)
        if (type === "secret_text") this.secrets.set(name, text ?? "");
      const version = this.versionId(this.versions + 1);
      if (this.overtaken) {
        this.versions += 1;
        this.bindings = this.bindings.map((each) =>
          each.name === "KITSHN_CHECK_KEY" ? { ...each, text: "k".repeat(43) } : each,
        );
      }
      await this.release();
      return answer({ deployment_id: version.replaceAll("-", "") });
    }
    // Another Worker of the account. Nothing here runs it.
    const other = /\/workers\/scripts\/([^/]+)$/.exec(path)?.[1];
    if (other !== undefined && method === "PUT") {
      this.lists["scripts"]!.push({ id: other });
      return answer({ id: other });
    }
    // The installers from before 22 December 2026 write each secret on its own.
    if (path === `${script}/kitshn/secrets` && method === "PUT") {
      const { name, text } = (await request.json()) as { name: string; text: string };
      this.secrets.set(name, text);
      await this.release();
      return answer({ name, type: "secret_text" });
    }
    const secret = /\/scripts\/kitshn\/secrets\/([^/]+)$/.exec(path)?.[1];
    if (secret !== undefined && method === "DELETE") {
      if (this.keepsSecrets || !this.secrets.delete(secret)) return refuse(404, 10056, "not found");
      await this.release();
      return answer(null);
    }
    if (path === `${script}/kitshn/deployments` && method === "POST") {
      const { versions } = (await request.json()) as { versions: { version_id: string }[] };
      const before = this.uploaded.get(versions[0]!.version_id);
      if (before === undefined) return refuse(404, 10007, "not found");
      this.live = Number(versions[0]!.version_id.split("-").at(-1));
      ({ worker: this.worker, bindings: this.bindings } = before);
      await this.run();
      return answer({ id: "deployment" });
    }
    switch (`${method} ${path}`) {
      case "GET /user/tokens/verify":
        return this.isNew ? refuse(401, 1000, "Invalid API Token") : answer({ status: "active" });
      case `GET /accounts/${this.account}/tokens/verify`:
        return answer({ status: "active" });
      case "GET /accounts":
        return answer([{ id: this.account, name: this.newName ?? "Account" }]);
      case "GET /zones":
        return answer(this.isNew ? [] : [{ id: "zone", name: this.host.slice(this.host.indexOf(".") + 1) }]);
      case `GET /accounts/${this.account}/access/organizations`:
        return answer({ auth_domain: TEAM });
      case `GET /accounts/${this.account}/access/custom_pages`:
        return this.isNew ? answer(this.lists["custom_pages"]) : refuse(403, 10000, "Authentication error");
      case `GET /accounts/${this.account}/workers/subdomain`:
        return answer({ subdomain: this.host.split(".")[1] });
      // The Worker of a page with a free address.
      case `POST /accounts/${this.account}/workers/workers`:
        return answer({ id: `worker-${++this.made}` });
      case `GET ${script}`:
        return answer([
          ...(installed
            ? [{ id: "kitshn", tag: "t", etag: String(this.versions), migration_tag: "v2" }]
            : []),
          ...this.lists["scripts"]!,
        ]);
      case `GET ${script}/kitshn/settings`:
        return installed
          ? answer({
              bindings: [
                ...this.bindings,
                ...[...this.secrets.keys()].map((name) => ({ type: "secret_text", name })),
              ],
            })
          : refuse(404, 10007, "not found");
      case `GET ${script}/kitshn/versions`:
        return answer({ items: [{ id: this.versionId(this.versions) }] });
      case `GET ${script}/kitshn/versions/${this.versionId(this.versions)}`:
        return answer({
          id: this.versionId(this.versions),
          resources: { bindings: [...this.secrets.keys()].map((name) => ({ type: "secret_text", name })) },
        });
      case `GET ${script}/kitshn/secrets`:
        return answer([...this.secrets.keys()].map((name) => ({ type: "secret_text", name })));
      case `GET ${script}/kitshn/deployments`:
        return answer({ deployments: [{ versions: [{ version_id: this.versionId(), percentage: 100 }] }] });
      case `POST ${script}/kitshn/assets-upload-session`:
        return answer({ jwt: "jwt", buckets: [] });
      case `GET /accounts/${this.account}/r2/buckets`:
        return answer({ buckets: this.hasBucket ? [{ name: "kitshn" }] : [] });
      case `GET /accounts/${this.account}/r2/buckets/kitshn/lifecycle`:
        return answer({ rules: [{ id: "kitshn deploys" }] });
    }
    const [, user, what] =
      /\/access\/users\/([^/]+)\/(last_seen_identity|mfa_authenticators\/.+)$/.exec(path) ?? [];
    if (user !== undefined) {
      const passkeys = this.lists["users"]!.find(({ id }) => id === user)?.["passkeys"] as
        string[] | undefined;
      if (method === "GET")
        return passkeys === undefined
          ? refuse(404, 7003, "not found")
          : answer({ mfa_authenticators: passkeys.map((id) => ({ id })) });
      const index = passkeys?.indexOf(what!.split("/")[1]!) ?? -1;
      if (index < 0) return refuse(404, 7003, "not found");
      passkeys!.splice(index, 1);
      return answer({});
    }
    if (/\/cfd_tunnel\/[^/]+\/token$/.test(path)) return answer("tunnel-token");
    // Everything else is a list of things that somebody makes, changes and deletes.
    const [, name, id] = new RegExp(`/(${Object.keys(this.lists).join("|")})(?:/([^/]+))?$`).exec(path) ?? [];
    if (name === undefined) return method === "GET" ? refuse(404, 7003, "not found") : answer({});
    if (name === "domains" && method === "PUT" && this.refusesAddress) return refuse(400, 1, "not now");
    const list = this.lists[name]!;
    if (method === "GET")
      return id === undefined ? answer(list) : answer(list.find((item) => item.id === id));
    const at = list.findIndex((item) => item.id === id);
    if (method === "DELETE") return answer(at < 0 ? {} : list.splice(at, 1)[0]);
    const body = (await request.json()) as Record<string, unknown>;
    const known = id === undefined || name === "domains" ? undefined : list[at];
    if (id !== undefined && known === undefined) return refuse(404, 12130, "not found");
    const next: Item = {
      id: known?.id ?? `${name}-${++this.made}`,
      aud: known?.["aud"] ?? `aud-${this.made}`,
      ...(name === "service_tokens" && {
        client_id: `client-${this.made}`,
        client_secret: `secret-${this.made}`,
      }),
      ...(name === "custom_pages" && { uid: known?.id ?? `custom_pages-${this.made}` }),
      ...body,
      // As the real one answered on 1 January 2027, whatever name it got.
      ...(body["type"] === "app_launcher" && { name: "App Launcher" }),
    };
    if (name === "apps" && list.some((app) => app.id !== next.id && app["domain"] === next["domain"]))
      return refuse(409, 11010, "access.api.error.application_already_exists");
    if (known === undefined) list.push(next);
    else list[at] = next;
    return answer(next);
  }
}

/** A folder for the release bundle of this source, and the bundle itself. */
export function releaseFolder() {
  const dir = mkdtempSync(join(tmpdir(), "kitshn-release-"));
  mkdirSync(join(dir, "bundle"));
  return { dir, bundle: join(dir, "bundle"), tarball: join(dir, "release.tar.gz") };
}

/** The Worker of this source as a release. */
export function buildRelease({ dir, bundle, tarball }: ReturnType<typeof releaseFolder>) {
  const config = join(dir, "wrangler.json");
  const worker = join(import.meta.dirname, "worker.ts");
  const settings = { compatibility_date: "2026-10-20", compatibility_flags: ["nodejs_compat"] };
  writeFileSync(config, JSON.stringify({ name: "kitshn", main: worker, ...settings }));
  const args = ["exec", "wrangler", "deploy", "--dry-run", "--outdir", bundle, "-c", config];
  const quiet = { WRANGLER_SEND_METRICS: "false", WRANGLER_HIDE_BANNER: "true" };
  execFileSync("pnpm", args, { env: { ...process.env, ...quiet } });
  writeFileSync(join(bundle, "assets.json"), "{}");
  stampRelease(bundle, tarball, "bbbbbbbbbbbb", "aaaaaaaaaaaa", 1);
}
