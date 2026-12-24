// What each plugin offers for a drop. A handler per plugin reads the payload and answers its choices; the map shows
// the highest-priority one first. `registerDropHandler` adds or replaces a handler, and the drop accepts of external
// plugins (`PluginReport.accepts`) become choices too.
import { SESSION_HOST_PREFIX, type CardId, type RoomId } from "@kitshn/core/client";
import { acceptProblem } from "@kitshn/core/attest";
import { isPublished, markdownPage, pageLabel } from "@kitshn/core/publish";
import { SECRET_STORE, VALUE_STORE } from "../../viewers/stores.ts";
import type { PluginsList } from "@kitshn/edge/reads";
import {
  deployActiveSite,
  deployCompose,
  deployExternal,
  deployFiles,
  deployLocalhost,
  deployPort,
  deployRepo,
  deploySite,
  filePage,
  deployStore,
  deployWorker,
  MAX_SITE_FILES,
  sitePages,
  withStartPage,
} from "./deploy.ts";
import { githubRepoOf } from "../github-repo.ts";
import { MAX_DROP_FILES } from "./normalize.ts";
import { extractExposePort, synthesizeComposeYml, type TarEntry } from "./tar.ts";
import {
  composeBuilds,
  composeHasServices,
  composePorts,
  isEnvText,
  parseEnv,
  parseWrangler,
} from "./text.ts";
import type {
  DropCandidate,
  DropField,
  DropFormat,
  DropHandler,
  DropMachine,
  DroppedFile,
  DropInput,
  DroppedPayload,
  MatchContext,
} from "./types.ts";

const HIDDEN = "A page never takes a hidden file.";
const ASKS = "Each card would need its own request here. Publish the folder as one page.";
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

function hostnameFor(title: string, ctx: MatchContext, domain = ctx.zones[0]) {
  const zone = domain?.toLowerCase();
  const label = pageLabel(title, zone ?? "");
  if (!zone || ["kitshn", "pages", "files"].includes(label) || label.startsWith(SESSION_HOST_PREFIX))
    return undefined;
  const host = label + "." + zone;
  return ctx.occupiedHosts?.has(host) ? undefined : host;
}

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
  format: { label: "File or Site", input: "A file, HTML page, Markdown document or folder" },
  plugin: "files",
  async match(payload, ctx) {
    if (payload.files.length === 0) return [];
    const one = single(payload);
    const index = payload.isFolder
      ? (atRoot(payload, ["index.html"]) ?? atRoot(payload, ["dist/index.html"]))
      : undefined;
    const out: DropCandidate[] = [];
    const fileChoices = () => {
      if (!ctx.storageMissing && edgeOn(ctx, "files")) return out;

      const unavailable = "Check Site storage to enable R2 or repair the Worker binding.";
      return out.map((choice) =>
        choice.unavailable || payload.truncated
          ? choice
          : {
              ...choice,
              afterStorageRepair: choice,
              unavailable,
              run: () => Promise.reject(new Error(unavailable)),
            },
      );
    };
    const siteAddress = {
      optionalInput: ["hostname"],
      suggestHostnames: (title: string, zones = ctx.zones) =>
        zones.flatMap((zone) => hostnameFor(title, ctx, zone) ?? []),
    } as const;
    const files = payload.files.filter((file) => isPublished(file.path));
    const tooMany = !files.length
      ? HIDDEN
      : files.length > MAX_FILE_CARDS
        ? `A drop makes at most ${MAX_FILE_CARDS} file cards; this one has ${files.length} files.`
        : undefined;
    if (one !== null) {
      out.push({
        plugin: "files",
        id: "files:file",
        cardLook: "file",
        label: "File",
        description: "Publish the file as it is. You can give it an address later.",
        priority: 60,
        needsInput: [],
        defaultTitle: baseName(one.path),
        ...(isPublished(baseName(one.path)) ? {} : { unavailable: HIDDEN }),
        run: (input, ops) => deploySite([filePage(one)], input, ops, "folder"),
      });
      const ext = extOf(one.path);
      if (ext === ".html" || ext === ".htm") {
        // One literal opt-in at the start of the document. Never interpret arbitrary configuration from HTML.
        const head = await one.readTextHead(512).catch(() => "");
        const choices =
          /^\s*<!doctype html>\s*<html(?: lang="[a-zA-Z-]+")?>\s*<head>\s*<meta charset="utf-8" \/>\s*<meta name="kitshn" content="visitor-choices" \/>/.test(
            head,
          );
        out.push({
          plugin: "files",
          id: "files:site",
          cardLook: "site",
          label: choices ? "Active Site" : "Site",
          description: choices
            ? "Visitors at the same table share temporary picks. Requires control of the new card."
            : "Use this page as the site’s index.html.",
          preview: { source: one },
          priority: 80,
          needsInput: [],
          ...siteAddress,
          defaultTitle: stem(one.path),
          run: (input, ops) =>
            (choices ? deployActiveSite : deploySite)(
              [{ path: "index.html", data: one.file, type: "text/html; charset=utf-8" }],
              input,
              ops,
            ),
        });
      }
      if (ext === ".md" || ext === ".markdown")
        out.push({
          plugin: "files",
          id: "files:site",
          cardLook: "site",
          label: "Site from markdown",
          description: "Turn the markdown into a styled page and publish it as a site.",
          preview: { source: one, markdown: true },
          priority: 80,
          needsInput: [],
          ...siteAddress,
          defaultTitle: stem(one.path),
          run: async (input, ops) => {
            const page = markdownPage(input.title.slice(0, 120), await asText(one));
            return deploySite(
              [{ path: "index.html", data: new Blob([page]), type: "text/html; charset=utf-8" }],
              input,
              ops,
              "markdown",
            );
          },
        });
      return fileChoices();
    }
    const name = payload.folderName ?? `${files.length} files`;
    const asks = ctx.asks?.(ctx.roomId) === true;
    // One request for each card is too much, so they become one page.
    if (!payload.isFolder && !asks) {
      out.push({
        plugin: "files",
        id: "files:files",
        cardLook: "file",
        label: `${files.length} file cards`,
        description: "Make one file card per file in this Room.",
        priority: 60,
        needsInput: [],
        defaultTitle: name,
        ...(tooMany === undefined ? {} : { unavailable: tooMany }),
        run: (input, ops) => deployFiles(files, input, ops),
      });
      return fileChoices();
    }
    const start = payload.isFolder ? index : atRoot(payload, ["index.html"]);
    const root = start?.path === "dist/index.html" ? "dist/" : "";
    const pagesOf = (title: string) => withStartPage(title, sitePages(payload.files, root));
    const pages = pagesOf(name);
    const tooBig =
      pages.length > MAX_SITE_FILES
        ? `A site drop publishes at most ${MAX_SITE_FILES} files; this one has ${pages.length}. Run kitshn deploy.`
        : undefined;
    out.push({
      plugin: "files",
      id: "files:site",
      cardLook: "site",
      label: !start ? "Shared folder site" : "Static site",
      description:
        (!start
          ? `Publish every file${payload.isFolder ? " of the folder at its path" : ""}, with a start page that links to each of them.`
          : `Publish ${!payload.isFolder ? "the files" : root === "" ? "the folder" : "dist/"} as a static site with index.html as its front page.`) +
        (payload.isFolder ? "" : " One request covers all of them."),
      ...(start && { preview: { source: start } }),
      priority: start ? 100 : 40,
      needsInput: [],
      ...siteAddress,
      defaultTitle: name,
      ...(!files.length ? { unavailable: HIDDEN } : tooBig === undefined ? {} : { unavailable: tooBig }),
      run: (input, ops) =>
        deploySite(pagesOf(input.title.slice(0, 120)), input, ops, root ? "dist" : "folder"),
    });
    if (!payload.isFolder) return fileChoices();
    out.push({
      plugin: "files",
      id: "files:folder",
      cardLook: "file",
      label: "Folder of file cards",
      description: "Make a Folder in this Room with one file card per file.",
      priority: 30,
      needsInput: [],
      defaultTitle: name,
      ...(tooMany === undefined && !asks ? {} : { unavailable: tooMany ?? ASKS }),
      run: (input, ops) => deployFiles(files, input, ops, input.title.slice(0, 80)),
    });
    return fileChoices();
  },
};

// ── stores ─────────────────────────────────────────────────────────────────

const storesHandler: DropHandler = {
  format: { label: "Secrets or Values", input: "An .env file or KEY=VALUE text" },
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
        : `Skipping ${invalid} invalid assignment${invalid === 1 ? "" : "s"}. Check KEY=VALUE syntax and closing quotes before importing.`;
    const keys = `${entries.length} key${entries.length === 1 ? "" : "s"}`;
    const store = (kind: typeof SECRET_STORE | typeof VALUE_STORE): DropCandidate => ({
      plugin: "stores",
      id: `stores:${kind}`,
      cardLook: "vault",
      label: kind === SECRET_STORE ? "Secrets" : "Values",
      description:
        kind === SECRET_STORE
          ? `Seal the ${keys} as the secrets of a new card. Apps get them as env; no one reads them back.`
          : `Keep the ${keys} as the plain values of a new card, which apps get as env and people can read.`,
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
  const defaultHostname = hostnameFor(ctx.title ?? base.defaultTitle, ctx);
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
  format: {
    label: "Compose or Docker app",
    input: "A Compose file, Dockerfile or project folder",
    machine: true,
  },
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
  format: { label: "Cloudflare Worker", input: "A single JS module or built Wrangler project" },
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
      else if (!hasAssets)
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
  format: { label: "Local server", input: "A localhost web URL with a port", machine: true },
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
  format: { label: "Network port", input: "A local URL with a TCP or UDP port", machine: true },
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

const githubHandler: DropHandler = {
  format: { label: "GitHub repo", input: "A GitHub repository URL and an installed GitHub App" },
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

// Explain other inputs independently of execution. An example must never become a runnable choice.
export function otherFormats(ctx: MatchContext, choices: readonly DropCandidate[]): DropFormat[] {
  const matched = new Set(choices.map((c) => c.plugin));
  const formats: DropFormat[] = [];
  for (const { plugin, format } of handlers.values()) {
    if (!format || matched.has(plugin)) continue;
    const { label, input, machine } = format;
    const enabled = machine ? machinesFor(ctx, plugin).length > 0 : edgeOn(ctx, plugin);
    const status = !enabled
      ? machine
        ? "No online machine runs it"
        : "Plugin off"
      : ctx.edgePlugins === null
        ? "Support unknown"
        : machine
          ? "Machine online"
          : "Plugin on";
    formats.push({ label, input, status });
  }
  const seen = new Set<string>();
  for (const machine of ctx.machines) {
    if (!machine.online) continue;
    for (const { plugin, spec } of machine.accepts) {
      const input = [...(spec.extensions ?? []), ...(spec.filenames ?? []), ...(spec.urlPatterns ?? [])].join(
        ", ",
      );
      const key = JSON.stringify([plugin, spec.label, input]);
      if (seen.has(key) || choices.some((c) => c.plugin === plugin && c.label === spec.label)) continue;
      seen.add(key);
      formats.push({ label: spec.label, input, status: "Machine online" });
    }
  }
  return formats;
}

const RECIPE_NOTE =
  "This folder has a kitshn.recipe.ts. The drop deploys the plain folder; run kitshn deploy for its env, stores, previews and the rest of the recipe.";
const RECIPE_TARGETS = new Set(["compose", "files", "cf-app"]);
const TRUNCATED = `The folder has more than ${MAX_DROP_FILES} files, more than a drop reads. Drop a smaller folder, such as its build output, or run kitshn deploy.`;

/** Every choice for a drop: the available ones first, each group by priority. */
export async function matchDropPayload(payload: DroppedPayload, ctx: MatchContext): Promise<DropCandidate[]> {
  const matched = (
    await Promise.all([...handlers.values()].map(async (handler) => handler.match(payload, ctx)))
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
    !only.optionalInput?.length &&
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
