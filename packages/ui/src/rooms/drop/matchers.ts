// What each plugin offers for a drop. A handler per plugin reads the payload and answers its choices; the map shows
// the highest-priority one first. `registerDropHandler` adds or replaces a handler, and the drop accepts of external
// plugins (`PluginReport.accepts`) become choices too.
import type { CardId, RoomId } from "@kitshn/core/client";
import { acceptProblem } from "@kitshn/core/attest";
import { SECRET_STORE, VALUE_STORE } from "../../viewers/stores.ts";
import type { PluginsList } from "@kitshn/edge/reads";
import {
  deployAssets,
  deployCompose,
  deployExternal,
  deployFiles,
  deployLocalhost,
  deployPort,
  deployRepo,
  deploySite,
  deployStore,
  deployWorker,
  MAX_SITE_FILES,
  sitePages,
} from "./deploy.ts";
import { MAX_DROP_FILES } from "./normalize.ts";
import { extractExposePort, synthesizeComposeYml, type TarEntry } from "./tar.ts";
import {
  composeBuilds,
  composeHasServices,
  composePorts,
  isEnvText,
  markdownPage,
  parseEnv,
  parseWrangler,
} from "./text.ts";
import type {
  DropCandidate,
  DropField,
  DropHandler,
  DropMachine,
  DroppedFile,
  DropInput,
  DroppedPayload,
  MatchContext,
} from "./types.ts";

/** A drop makes at most this many `file` cards; a bigger folder is a site or an app. */
export const MAX_FILE_CARDS = 50;

export const COMPOSE_FILES = ["compose.yml", "compose.yaml", "docker-compose.yml", "docker-compose.yaml"];
const WRANGLER_FILES = ["wrangler.toml", "wrangler.json", "wrangler.jsonc"];
const RECIPE_FILE = "kitshn.recipe.ts";

// ── helpers ────────────────────────────────────────────────────────────────

const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const extOf = (path: string) => {
  const name = baseName(path);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot).toLowerCase() : "";
};
const stem = (path: string) => {
  const name = baseName(path);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(0, dot) : name;
};
/** A file at the root of the dropped folder, by exact name. */
const atRoot = (payload: DroppedPayload, names: readonly string[]) =>
  payload.files.find((file) => names.includes(file.path));
const single = (payload: DroppedPayload): DroppedFile | null =>
  !payload.isFolder && payload.files.length === 1 ? (payload.files[0] ?? null) : null;
const isEnvFile = (path: string) => {
  const name = baseName(path);
  return name === ".env" || name.startsWith(".env.");
};

/** A DNS label from a title: lower case, `-` between words, at most 63 characters. */
export function slug(title: string): string {
  const words = title
    .toLowerCase()
    .split("")
    .map((char) => ((char >= "a" && char <= "z") || (char >= "0" && char <= "9") ? char : " "))
    .join("")
    .split(" ")
    .filter((word) => word !== "");
  return words.join("-").slice(0, 63).replace(/-+$/, "") || "app";
}

const hostnameFor = (title: string, ctx: MatchContext) =>
  ctx.zones[0] === undefined ? undefined : `${slug(title)}.${ctx.zones[0]}`;

const edgeOn = (ctx: MatchContext, plugin: string) => ctx.edgePlugins === null || ctx.edgePlugins.has(plugin);

/** The online machines whose daemon runs `plugin` (all online ones when the viewer cannot list plugins). */
const machinesFor = (ctx: MatchContext, plugin: string) =>
  ctx.machines.filter(
    (machine) => machine.online && (machine.plugins === null || machine.plugins.includes(plugin)),
  );

/** The fields and machines of a choice that runs on a machine: a picker only when more than one can run it. */
function onMachine(
  ctx: MatchContext,
  plugin: string,
  fields: readonly DropField[],
): Pick<DropCandidate, "needsInput" | "machines"> & { readonly unavailable?: string } {
  const machines = machinesFor(ctx, plugin);
  const needsInput: DropField[] = [...(machines.length > 1 ? ["machine" as const] : []), ...fields];
  if (machines.length === 0)
    return { needsInput, machines, unavailable: `No online machine runs ${plugin}. Add or start one first.` };
  return { needsInput, machines };
}

const asText = async (file: DroppedFile) => file.file.text();

// ── files ──────────────────────────────────────────────────────────────────

const filesHandler: DropHandler = {
  plugin: "files",
  async match(payload, ctx) {
    if (!edgeOn(ctx, "files") || payload.files.length === 0) return [];
    const out: DropCandidate[] = [];
    const tooMany =
      payload.files.length > MAX_FILE_CARDS
        ? `A drop makes at most ${MAX_FILE_CARDS} file cards; this one has ${payload.files.length} files.`
        : undefined;
    const one = single(payload);
    if (one !== null) {
      out.push({
        plugin: "files",
        id: "files:file",
        cardLook: "file",
        label: "File",
        description: "Keep the file as a file card. Give it an address later to share it.",
        priority: 60,
        needsInput: [],
        defaultTitle: baseName(one.path),
        run: (input, ops) => deployFiles([one], input, ops),
      });
      const ext = extOf(one.path);
      if (ext === ".html" || ext === ".htm")
        out.push({
          plugin: "files",
          id: "files:site",
          cardLook: "site",
          label: "Site",
          description: "Publish the page as the front page (index.html) of a site.",
          priority: 80,
          needsInput: [],
          optionalInput: ["hostname"],
          defaultTitle: stem(one.path),
          run: (input, ops) =>
            deploySite(
              [{ path: "index.html", data: one.file, type: "text/html; charset=utf-8" }],
              input,
              ops,
            ),
        });
      if (ext === ".md" || ext === ".markdown")
        out.push({
          plugin: "files",
          id: "files:site",
          cardLook: "site",
          label: "Site from markdown",
          description: "Turn the markdown into a styled page and publish it as a site.",
          priority: 80,
          needsInput: [],
          optionalInput: ["hostname"],
          defaultTitle: stem(one.path),
          run: async (input, ops) => {
            const page = markdownPage(input.title, await asText(one));
            return deploySite(
              [{ path: "index.html", data: new Blob([page]), type: "text/html; charset=utf-8" }],
              input,
              ops,
            );
          },
        });
      return out;
    }
    const name = payload.folderName ?? `${payload.files.length} files`;
    if (!payload.isFolder) {
      out.push({
        plugin: "files",
        id: "files:files",
        cardLook: "file",
        label: `${payload.files.length} file cards`,
        description: "Make one file card per file in this Room.",
        priority: 60,
        needsInput: [],
        defaultTitle: name,
        ...(tooMany === undefined ? {} : { unavailable: tooMany }),
        run: (input, ops) => deployFiles(payload.files, input, ops),
      });
      return out;
    }
    const index = atRoot(payload, ["index.html"])
      ? ""
      : atRoot(payload, ["dist/index.html"])
        ? "dist/"
        : null;
    const pages = sitePages(payload.files, index ?? "");
    const tooBig =
      pages.length > MAX_SITE_FILES
        ? `A site drop publishes at most ${MAX_SITE_FILES} files; this one has ${pages.length}. Run kitshn deploy.`
        : undefined;
    out.push({
      plugin: "files",
      id: "files:site",
      cardLook: "site",
      label: index === null ? "Shared folder site" : "Static site",
      description:
        index === null
          ? "Publish every file of the folder at its path, as a site to browse and download from."
          : `Publish ${index === "" ? "the folder" : "dist/"} as a static site with index.html as its front page.`,
      priority: index === null ? 40 : 100,
      needsInput: [],
      optionalInput: ["hostname"],
      defaultTitle: name,
      ...(tooBig === undefined ? {} : { unavailable: tooBig }),
      run: (input, ops) => deploySite(pages, input, ops),
    });
    out.push({
      plugin: "files",
      id: "files:folder",
      cardLook: "file",
      label: "Folder of file cards",
      description: "Make a Folder in this Room with one file card per file.",
      priority: 30,
      needsInput: [],
      defaultTitle: name,
      ...(tooMany === undefined ? {} : { unavailable: tooMany }),
      run: (input, ops) => deployFiles(payload.files, input, ops, input.title.slice(0, 80)),
    });
    return out;
  },
};

// ── stores ─────────────────────────────────────────────────────────────────

const storesHandler: DropHandler = {
  plugin: "stores",
  async match(payload, ctx) {
    if (!edgeOn(ctx, "stores")) return [];
    const one = single(payload);
    let text: string | null = null;
    let title = "Secrets";
    if (one !== null && isEnvFile(one.path)) {
      text = await asText(one);
      title = baseName(one.path);
    } else if (payload.files.length === 0 && payload.text !== null && isEnvText(payload.text))
      text = payload.text;
    if (text === null) return [];
    const { entries, invalid } = parseEnv(text);
    if (entries.length === 0) return [];
    const skipped =
      invalid === 0
        ? undefined
        : `${invalid} line${invalid === 1 ? " is" : "s are"} not KEY=VALUE and stay${invalid === 1 ? "s" : ""} out, such as a quoted value over several lines. Set those keys by hand.`;
    const keys = `${entries.length} key${entries.length === 1 ? "" : "s"}`;
    const store = (kind: typeof SECRET_STORE | typeof VALUE_STORE): DropCandidate => ({
      plugin: "stores",
      id: `stores:${kind}`,
      cardLook: "vault",
      label: kind === SECRET_STORE ? "Secret store" : "Value store",
      description:
        kind === SECRET_STORE
          ? `Seal the ${keys} in a secret store. Apps get them as env; no one reads them back.`
          : `Keep the ${keys} as plain values that apps get as env and people can read.`,
      priority: kind === SECRET_STORE ? 90 : 85,
      needsInput: [],
      defaultTitle: title,
      ...(skipped === undefined ? {} : { note: skipped }),
      run: (input, ops) => deployStore(entries, kind, input, ops),
    });
    return [store(SECRET_STORE), store(VALUE_STORE)];
  },
};

// ── compose ────────────────────────────────────────────────────────────────

const entriesOf = (files: readonly DroppedFile[]): TarEntry[] =>
  files
    .filter((file) => baseName(file.path) !== ".env.local")
    .map((file) => ({ path: file.path, data: file.file }));

function composeChoice(
  ctx: MatchContext,
  base: Pick<DropCandidate, "id" | "label" | "description" | "priority" | "defaultTitle"> & {
    readonly note?: string;
    readonly unavailable?: string;
    readonly port: number | null;
  },
  /** The files to send, for the input that the person settled (a synthesized compose.yml takes its port). */
  bundle: (input: DropInput) => Promise<{ readonly entries: readonly TarEntry[]; readonly file: string }>,
): DropCandidate {
  const machine = onMachine(ctx, "compose", ["hostname"]);
  const defaultHostname = hostnameFor(base.defaultTitle, ctx);
  const unavailable = base.unavailable ?? machine.unavailable;
  return {
    plugin: "compose",
    id: base.id,
    cardLook: "compose",
    label: base.label,
    description: base.description,
    priority: base.priority,
    needsInput: machine.needsInput,
    optionalInput: ["port"],
    defaultTitle: base.defaultTitle,
    ...(machine.machines === undefined ? {} : { machines: machine.machines }),
    ...(defaultHostname === undefined ? {} : { defaultHostname }),
    ...(base.port === null ? {} : { defaultPort: base.port }),
    ...(base.note === undefined ? {} : { note: base.note }),
    ...(unavailable === undefined ? {} : { unavailable }),
    run: async (input, ops) => {
      const { entries, file } = await bundle(input);
      return deployCompose(entries, file, input, ops);
    },
  };
}

const SOCKET_NOTE =
  "No published port found: the app must serve HTTP on $KITSHN_DEFAULT_SOCKET, or set the port it listens on.";
const MANY_PORTS_NOTE =
  "Several services publish ports: set the port of the web one, or leave it empty to serve on $KITSHN_DEFAULT_SOCKET.";

/** The port and the note of a Compose file: its one published port, or advice when it has none or several. */
function composePortOf(text: string): { readonly port: number | null; readonly note?: string } {
  const ports = composePorts(text);
  if (ports.length === 1) return { port: ports[0] ?? null };
  return { port: null, note: ports.length === 0 ? SOCKET_NOTE : MANY_PORTS_NOTE };
}

const composeHandler: DropHandler = {
  plugin: "compose",
  async match(payload, ctx) {
    if (payload.files.length === 0) return [];
    const one = single(payload);
    if (payload.isFolder) {
      const name = payload.folderName ?? "app";
      const composeFile = atRoot(payload, COMPOSE_FILES);
      if (composeFile !== undefined) {
        const published = composePortOf(await asText(composeFile));
        return [
          composeChoice(
            ctx,
            {
              id: "compose:folder",
              label: "Compose app",
              description: `Build and run ${composeFile.path} on a machine, with the folder as its source.`,
              priority: 110,
              defaultTitle: name,
              ...published,
            },
            async () => ({ entries: entriesOf(payload.files), file: composeFile.path }),
          ),
        ];
      }
      const dockerfile = atRoot(payload, ["Dockerfile", "dockerfile"]);
      if (dockerfile === undefined) return [];
      const port = extractExposePort(await asText(dockerfile));
      return [
        composeChoice(
          ctx,
          {
            id: "compose:dockerfile",
            label: "Docker app",
            description: `Build the Dockerfile on a machine and run it${port === null ? "" : ` on port ${port}`}. kitshn writes a compose.yml for it.`,
            priority: 105,
            defaultTitle: name,
            port,
            ...(port === null ? { note: SOCKET_NOTE } : {}),
          },
          async (input) => ({
            entries: [
              ...entriesOf(payload.files),
              { path: "compose.yml", data: synthesizeComposeYml(input.port) },
            ],
            file: "compose.yml",
          }),
        ),
      ];
    }
    if (one === null) return [];
    const name = baseName(one.path);
    if (COMPOSE_FILES.includes(name.toLowerCase())) {
      const text = await asText(one);
      if (!composeHasServices(text)) return [];
      const published = composePortOf(text);
      const builds = composeBuilds(text);
      return [
        composeChoice(
          ctx,
          {
            id: "compose:file",
            label: "Compose app",
            description: `Run ${name} on a machine. It pulls its images; nothing builds.`,
            priority: 90,
            defaultTitle: "app",
            port: published.port,
            ...(builds
              ? { unavailable: "This Compose file builds from local files: drop its whole folder instead." }
              : published.note === undefined
                ? {}
                : { note: published.note }),
          },
          async () => ({ entries: [{ path: name, data: one.file }], file: name }),
        ),
      ];
    }
    if (name.toLowerCase() !== "dockerfile") return [];
    const text = await asText(one);
    const port = extractExposePort(text);
    const copies = text
      .split(/\r?\n/)
      .some((line) => ["COPY", "ADD"].includes(line.trim().split(/\s+/)[0]?.toUpperCase() ?? ""));
    return [
      composeChoice(
        ctx,
        {
          id: "compose:dockerfile",
          label: "Docker app",
          description: `Build this Dockerfile on a machine and run it${port === null ? "" : ` on port ${port}`}.`,
          priority: 80,
          defaultTitle: "app",
          port,
          ...(copies
            ? {
                note: "The Dockerfile copies files (COPY or ADD) that a lone Dockerfile does not bring: drop the whole folder.",
              }
            : port === null
              ? { note: SOCKET_NOTE }
              : {}),
        },
        async (input) => ({
          entries: [
            { path: "Dockerfile", data: one.file },
            { path: "compose.yml", data: synthesizeComposeYml(input.port) },
          ],
          file: "compose.yml",
        }),
      ),
    ];
  },
};

// ── cf-app ─────────────────────────────────────────────────────────────────

const WORKER_EXPORT = /export\s+default\b/;
const WORKER_HANDLER = /\b(fetch|scheduled)\s*\(/;
const isWorkerScript = (head: string) => WORKER_EXPORT.test(head) && WORKER_HANDLER.test(head);

function cfChoice(
  base: Pick<DropCandidate, "id" | "label" | "description" | "priority" | "defaultTitle" | "run"> & {
    readonly note?: string;
    readonly unavailable?: string;
  },
): DropCandidate {
  return { plugin: "cf-app", cardLook: "cf-worker", needsInput: [], optionalInput: ["hostname"], ...base };
}

const cfAppHandler: DropHandler = {
  plugin: "cf-app",
  async match(payload, ctx) {
    if (!edgeOn(ctx, "cf-app") || payload.files.length === 0) return [];
    const one = single(payload);
    if (one !== null) {
      const ext = extOf(one.path);
      if ((ext !== ".js" && ext !== ".mjs") || !isWorkerScript(await one.readTextHead())) return [];
      return [
        cfChoice({
          id: "cf-app:worker",
          label: "Cloudflare Worker",
          description: "Deploy the script as a Worker on Cloudflare. It must be one module with no imports.",
          priority: 90,
          defaultTitle: stem(one.path),
          run: async (input, ops) => deployWorker(await asText(one), input, ops),
        }),
      ];
    }
    if (!payload.isFolder) return [];
    const name = payload.folderName ?? "site";
    const out: DropCandidate[] = [];
    const wrangler = atRoot(payload, WRANGLER_FILES);
    if (wrangler !== undefined) {
      const entry = parseWrangler(wrangler.path, await asText(wrangler));
      const main = entry.main === null ? undefined : payload.files.find((file) => file.path === entry.main);
      const builtMain = main !== undefined && [".js", ".mjs"].includes(extOf(main.path));
      const assetsRoot = entry.assets === null ? null : `${entry.assets}/`;
      const hasAssets = assetsRoot !== null && payload.files.some((file) => file.path.startsWith(assetsRoot));
      if (builtMain)
        out.push(
          cfChoice({
            id: "cf-app:worker",
            label: "Cloudflare Worker",
            description: `Deploy ${main.path} as a Worker on Cloudflare.`,
            priority: 105,
            defaultTitle: name,
            note: `The drop sends ${main.path} as one module${hasAssets ? " without its assets" : ""}, and no bindings. For imports, bindings or assets, run kitshn deploy.`,
            run: async (input, ops) => deployWorker(await asText(main), input, ops),
          }),
        );
      else if (hasAssets)
        out.push(
          cfChoice({
            id: "cf-app:assets",
            label: "Cloudflare static site",
            description: `Deploy ${entry.assets}/ as Workers static assets on Cloudflare.`,
            priority: 105,
            defaultTitle: name,
            run: (input, ops) => deployAssets(sitePages(payload.files, assetsRoot), input, ops),
          }),
        );
      else
        out.push(
          cfChoice({
            id: "cf-app:build",
            label: "Cloudflare Worker",
            description: "A Worker project from wrangler config.",
            priority: 105,
            defaultTitle: name,
            unavailable: `This Worker needs a build first (${entry.main ?? "no main"}): run kitshn deploy with a recipe, or drop the built output.`,
            run: () => Promise.reject(new Error("This Worker needs a build first.")),
          }),
        );
    }
    const index = atRoot(payload, ["index.html"])
      ? ""
      : atRoot(payload, ["dist/index.html"])
        ? "dist/"
        : null;
    if (index !== null && !out.some((choice) => choice.id === "cf-app:assets"))
      out.push(
        cfChoice({
          id: "cf-app:assets",
          label: "Cloudflare static site",
          description: `Deploy ${index === "" ? "the folder" : "dist/"} as Workers static assets on Cloudflare, with _headers and _redirects.`,
          priority: 90,
          defaultTitle: name,
          run: (input, ops) => deployAssets(sitePages(payload.files, index), input, ops),
        }),
      );
    return out;
  },
};

// ── localhost and ports ────────────────────────────────────────────────────

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** The scheme and port of a URL to a local server, or null. */
function localUrl(url: string): { readonly scheme: string; readonly port: number } | null {
  if (!URL.canParse(url)) return null;
  const parsed = new URL(url);
  const scheme = parsed.protocol.slice(0, -1);
  // A special scheme drops its default port, so `http://localhost:80` has none; take the default back.
  const port = Number(parsed.port || (scheme === "http" ? 80 : scheme === "https" ? 443 : Number.NaN));
  if (!LOCAL_HOSTS.has(parsed.hostname) || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { scheme, port };
}

const firstLocal = (payload: DroppedPayload) =>
  payload.files.length > 0 ? null : (payload.urls.map(localUrl).find((each) => each !== null) ?? null);

const localhostHandler: DropHandler = {
  plugin: "localhost",
  match(payload, ctx) {
    const local = firstLocal(payload);
    if (local === null || (local.scheme !== "http" && local.scheme !== "https")) return [];
    const title = `localhost:${local.port}`;
    const machine = onMachine(ctx, "localhost", ["hostname"]);
    const hostname = hostnameFor(`app ${local.port}`, ctx);
    return [
      {
        plugin: "localhost",
        id: "localhost:share",
        cardLook: "local-port",
        label: "Share local server",
        description: `Share the web server on port ${local.port} of a machine at an address, behind kitshn's sign-in.`,
        priority: 100,
        ...machine,
        defaultTitle: title,
        defaultPort: local.port,
        ...(hostname === undefined ? {} : { defaultHostname: hostname }),
        run: (input, ops) => deployLocalhost(input, ops),
      },
    ];
  },
};

const portsHandler: DropHandler = {
  plugin: "ports",
  match(payload, ctx) {
    const local = firstLocal(payload);
    if (local === null) return [];
    const protocol = local.scheme === "udp" ? "udp" : "tcp";
    const raw = local.scheme === "tcp" || local.scheme === "udp";
    const machine = onMachine(ctx, "ports", ["hostname"]);
    const hostname = hostnameFor(`port ${local.port}`, ctx);
    return [
      {
        plugin: "ports",
        id: "ports:set",
        cardLook: "port",
        label: `Open ${protocol.toUpperCase()} port`,
        description: `Open ${protocol.toUpperCase()} port ${local.port} of a machine at an address, for game servers and other non-web apps.`,
        priority: raw ? 100 : 80,
        ...machine,
        defaultTitle: `${protocol} ${local.port}`,
        defaultPort: local.port,
        ...(hostname === undefined ? {} : { defaultHostname: hostname }),
        run: (input, ops) => deployPort(protocol, input, ops),
      },
    ];
  },
};

// ── github ─────────────────────────────────────────────────────────────────

/** The first path segments of github.com that are pages of GitHub, not an owner. */
const GITHUB_PAGES = new Set([
  "settings",
  "orgs",
  "topics",
  "explore",
  "marketplace",
  "notifications",
  "pulls",
  "issues",
  "new",
  "login",
  "signup",
  "sponsors",
]);

/** `owner/name` of a GitHub repo URL (`.git` and a trailing path dropped), or null. */
export function githubRepoOf(url: string): string | null {
  if (!URL.canParse(url)) return null;
  const parsed = new URL(url);
  if (
    parsed.protocol !== "https:" ||
    (parsed.hostname !== "github.com" && parsed.hostname !== "www.github.com")
  )
    return null;
  const [owner, rawName] = parsed.pathname.split("/").filter((part) => part !== "");
  const name = rawName?.endsWith(".git") ? rawName.slice(0, -4) : rawName;
  if (owner === undefined || name === undefined || name === "" || GITHUB_PAGES.has(owner.toLowerCase()))
    return null;
  return `${owner}/${name}`;
}

const githubHandler: DropHandler = {
  plugin: "github",
  match(payload, ctx) {
    if (!edgeOn(ctx, "github") || payload.files.length > 0) return [];
    const repo = payload.urls.map(githubRepoOf).find((each) => each !== null);
    if (repo === undefined || repo === null) return [];
    return [
      {
        plugin: "github",
        id: "github:repo",
        cardLook: "repo",
        label: "GitHub repo",
        description: `Add ${repo} as a repo card, so its workflows can deploy and get tokens. The kitshn GitHub App must be installed on it.`,
        priority: 100,
        // A repo card lets its workflows deploy, so the person confirms it in the dialog, never on the drop alone.
        needsInput: ["title"],
        defaultTitle: repo.slice(repo.indexOf("/") + 1),
        run: (input, ops) => deployRepo(repo, input, ops),
      },
    ];
  },
};

// ── external plugins ───────────────────────────────────────────────────────

function acceptsPayload(
  payload: DroppedPayload,
  spec: { extensions?: readonly string[]; filenames?: readonly string[]; urlPatterns?: readonly string[] },
): boolean {
  if (payload.files.length > 0) {
    const extensions = (spec.extensions ?? []).map((ext) => ext.toLowerCase());
    const names = spec.filenames ?? [];
    if (extensions.length === 0 && names.length === 0) return false;
    return payload.files.every(
      (file) => extensions.includes(extOf(file.path)) || names.includes(baseName(file.path)),
    );
  }
  const prefixes = spec.urlPatterns ?? [];
  return (
    payload.urls.length > 0 && payload.urls.every((url) => prefixes.some((prefix) => url.startsWith(prefix)))
  );
}

/** The choices of the drop accepts that the external plugins of online machines declare. */
function externalChoices(payload: DroppedPayload, ctx: MatchContext): DropCandidate[] {
  const byAccept = new Map<
    string,
    { plugin: string; spec: DropMachine["accepts"][number]["spec"]; machines: DropMachine[] }
  >();
  for (const machine of ctx.machines) {
    if (!machine.online) continue;
    for (const { plugin, spec } of machine.accepts) {
      if (!acceptsPayload(payload, spec)) continue;
      // Two machines with the same plugin share a choice only when they declare the very same accept.
      const key = `${plugin}|${JSON.stringify(spec)}`;
      const entry = byAccept.get(key) ?? { plugin, spec, machines: [] };
      entry.machines.push(machine);
      byAccept.set(key, entry);
    }
  }
  const title =
    payload.folderName ??
    (payload.files.length === 1 ? stem(payload.files[0]?.path ?? "") : null) ??
    payload.urls[0] ??
    "drop";
  const seen = new Map<string, number>();
  return [...byAccept.values()].map(({ plugin, spec, machines }): DropCandidate => {
    const base = `${plugin}:${spec.op}:${spec.label}`;
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    return {
      plugin,
      id: count === 1 ? base : `${base}:${count}`,
      cardLook: `external:${plugin}`,
      label: spec.label,
      description: spec.description ?? `Hand the drop to the ${plugin} plugin (${spec.op}).`,
      priority: 70,
      // An external plugin can declare broad accepts, so the person confirms in the dialog, never on the drop alone.
      needsInput: machines.length > 1 ? ["machine", "title"] : ["title"],
      machines,
      defaultTitle: title.slice(0, 80),
      run: (input, ops) =>
        deployExternal(plugin, spec.cardType, spec.op as `${string}.${string}`, payload, input, ops),
    };
  });
}

// ── registry ───────────────────────────────────────────────────────────────

const handlers = new Map<string, DropHandler>();

/** Adds the handler of a plugin, or replaces the one it had. Answers a function that takes it away again. */
export function registerDropHandler(handler: DropHandler): () => void {
  const before = handlers.get(handler.plugin);
  handlers.set(handler.plugin, handler);
  return () => {
    if (handlers.get(handler.plugin) !== handler) return;
    if (before === undefined) handlers.delete(handler.plugin);
    else handlers.set(handler.plugin, before);
  };
}

for (const handler of [
  filesHandler,
  storesHandler,
  composeHandler,
  cfAppHandler,
  localhostHandler,
  portsHandler,
  githubHandler,
])
  registerDropHandler(handler);

const RECIPE_NOTE =
  "This folder has a kitshn.recipe.ts. The drop deploys the plain folder; run kitshn deploy for its env, stores, previews and the rest of the recipe.";
const RECIPE_TARGETS = new Set(["compose", "files", "cf-app"]);
const TRUNCATED = `The folder has more than ${MAX_DROP_FILES} files, more than a drop reads. Drop a smaller folder, such as its build output, or run kitshn deploy.`;

/** Every choice for a drop: the available ones first, each group by priority. */
export async function matchDropPayload(payload: DroppedPayload, ctx: MatchContext): Promise<DropCandidate[]> {
  const matched = (
    await Promise.all([...handlers.values()].map((handler) => handler.match(payload, ctx)))
  ).flat();
  const all = [...matched, ...externalChoices(payload, ctx)];
  const recipe = payload.isFolder && atRoot(payload, [RECIPE_FILE]) !== undefined;
  const noted = all.map((choice) =>
    payload.truncated
      ? { ...choice, unavailable: TRUNCATED }
      : recipe && RECIPE_TARGETS.has(choice.plugin) && choice.id !== "files:folder"
        ? { ...choice, note: choice.note === undefined ? RECIPE_NOTE : `${choice.note} ${RECIPE_NOTE}` }
        : choice,
  );
  return noted.toSorted(
    (a, b) =>
      Number(a.unavailable !== undefined) - Number(b.unavailable !== undefined) || b.priority - a.priority,
  );
}

/** The one choice that runs with no dialog: the sole choice, available, with nothing to settle. */
export function canRunImmediately(candidates: readonly DropCandidate[]): DropCandidate | null {
  const [only] = candidates;
  return candidates.length === 1 &&
    only !== undefined &&
    only.needsInput.length === 0 &&
    only.unavailable === undefined
    ? only
    : null;
}

/** The drop machines of `plugins.list`, or of the machine cards when the viewer cannot list plugins. */
export function dropMachinesOf(
  list: Pick<PluginsList, "machines"> | null,
  places: readonly { readonly id: CardId; readonly name: string; readonly online: boolean }[] = [],
): DropMachine[] {
  if (list === null) return places.map((place) => ({ ...place, plugins: null, accepts: [] }));
  return list.machines.map((machine) => ({
    id: machine.placeId as CardId,
    name: machine.name,
    online: machine.connected,
    plugins: machine.plugins.map((plugin) => plugin.name),
    // The Worker drops a forged accept already (`ownAccepts`); the map checks again before it acts on one.
    accepts: machine.plugins.flatMap((plugin) =>
      plugin.scope === "external"
        ? (plugin.accepts ?? [])
            .filter((spec) => acceptProblem(plugin.name, plugin.ops, spec) === null)
            .map((spec) => ({ plugin: plugin.name, spec }))
        : [],
    ),
  }));
}

/** The defaults of a choice as a `DropInput`, for a choice that runs at once. */
export const defaultInput = (choice: DropCandidate, roomId: RoomId) => ({
  title: choice.defaultTitle,
  roomId,
  machineId: choice.machines?.length === 1 ? (choice.machines[0]?.id ?? null) : null,
  hostname: choice.defaultHostname ?? null,
  port: choice.defaultPort ?? null,
});
