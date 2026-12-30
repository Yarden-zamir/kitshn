// `kitshn publish <file|folder>`: one command, one address. It runs the steps of a map drop (`card.create` with
// `siteDrop`, then `sendRelease`), and remembers on this machine which page it made from which path. It saves each
// request before it sends it, so the same command continues after a lost answer, and never makes a second page.
import {
  KITSHN_ROOM_ID,
  PRIVATE_ROOM_ID,
  SESSION_HOST_PREFIX,
  SITE_DROP_LIMIT,
  ASK_RECOVERY_LIMIT,
  canonicalJson,
  configHostnames,
  dropManifest,
  type ReleaseProgress,
  type SiteDrop,
  includedDomain,
  type SiteRelease,
} from "@kitshn/core/client";
import { contentType } from "@kitshn/core/media";
import { filesProblem, isRelativePath } from "@kitshn/core/paths";
import {
  ADDRESS_IN_USE,
  RELEASE_CHANGED,
  filesPage,
  isPublished,
  markdownPage,
  pageLabel,
  sendRelease,
  slug,
} from "@kitshn/core/publish";
import { createHash, randomUUID } from "node:crypto";
import {
  createReadStream,
  existsSync,
  mkdirSync,
  openAsBlob,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { CliError, errorText, fail } from "../cli-error.ts";
import { approvals, stoppedText, withApprovals } from "./approval.ts";
import { HttpAnswerError, LostReplyError, type OpAnswer } from "./client.ts";
import {
  EXIT,
  askStaysOpen,
  askUrlOf,
  waitsText,
  dataOf,
  isRecord,
  nameWithId,
  pickNamed,
  safeText,
  usage,
  type CliIo,
} from "./common.ts";
import { readState, type CardRef, type Remote } from "./remote.ts";
import { roomOf, zoneOf } from "./share.ts";
import { siteOutputProblem, edgeSiteRulesProblem } from "./site-output.ts";
import { uploadOne } from "./site-upload.ts";
import { throughUpdate } from "./through-update.ts";
import { viewProblem } from "./recipe.ts";
import { syncView, viewConfig, viewLine, type ViewWish } from "./view-sync.ts";

export interface PublishOptions {
  readonly to: string | undefined;
  readonly name: string | undefined;
  readonly room: string | undefined;
  readonly public: boolean;
  readonly fresh: boolean;
  readonly json: boolean;
  /** The page becomes a view of kitshn once it is live. */
  readonly view?: ViewWish | undefined;
}

type State = Awaited<ReturnType<typeof readState>>;
type Files = SiteDrop["files"];

// ── The files ───────────────────────────────────────────────────────────────

interface Source {
  readonly kind: SiteDrop["source"];
  readonly files: Files;
  readonly body: (path: string) => Promise<Blob>;
  /** What stays on this machine: hidden and skipped names, and links. */
  readonly leftOut: readonly string[];
  /** kitshn made the start page, because the folder has none. */
  readonly listed?: boolean;
}

/** A page that kitshn makes from the name, so it lies in no folder. */
const madePage = (html: string) => ({
  body: new Blob([html]),
  file: {
    path: "index.html",
    contentType: contentType("index.html"),
    sha256: createHash("sha256").update(html).digest("hex"),
  },
});

async function sha256(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** The files below `root`, and what stays out. It never opens a folder that stays out. */
function walk(root: string, prefix = ""): { readonly paths: string[]; readonly leftOut: string[] } {
  const paths: string[] = [];
  const leftOut: string[] = [];
  for (const entry of readdirSync(join(root, prefix), { withFileTypes: true })) {
    const path = prefix + entry.name;
    if (!isPublished(path) || !(entry.isFile() || entry.isDirectory()))
      leftOut.push(entry.isDirectory() ? path + "/" : path);
    else if (entry.isFile()) paths.push(path);
    else {
      const below = walk(root, path + "/");
      paths.push(...below.paths);
      leftOut.push(...below.leftOut);
    }
  }
  return { paths, leftOut };
}

async function readSource(target: string, name: string): Promise<Source> {
  if (!isPublished(basename(target)))
    return usage(`${basename(target)} is a hidden or skipped name. A page never takes it.`);
  if (statSync(target).isFile()) {
    const extension = extname(target).toLowerCase();
    if (extension === ".md" || extension === ".markdown") {
      const { file, body } = madePage(markdownPage(name, readFileSync(target, "utf8")));
      return { kind: "markdown", files: [file], body: async () => body, leftOut: [] };
    }
    const html = extension === ".html" || extension === ".htm";
    const path = html ? "index.html" : basename(target);
    if (!isRelativePath(path))
      return fail(`A page cannot hold ${JSON.stringify(path)}. Rename it without ?, # and %.`);
    return {
      kind: html ? "html" : "folder",
      files: [{ path, contentType: contentType(path), sha256: await sha256(target) }],
      body: () => openAsBlob(target),
      leftOut: [],
    };
  }
  const all = walk(target);
  const dist = !all.paths.includes("index.html") && all.paths.includes("dist/index.html");
  const folder = dist ? join(target, "dist") : target;
  const { paths, leftOut } = dist ? walk(folder) : all;
  const odd = paths.find((each) => !isRelativePath(each));
  if (odd !== undefined)
    return fail(`A page cannot hold ${JSON.stringify(odd)}. Rename it without ?, # and %.`);
  if (paths.length === 0)
    return fail(
      leftOut.length === 0
        ? `${folder} has no files to publish.`
        : `${folder} has only files that a page leaves out: ${leftOut.slice(0, 10).join(", ")}.`,
    );
  if (paths.length > SITE_DROP_LIMIT)
    return fail(
      `${folder} has ${paths.length} files, and a page takes up to ${SITE_DROP_LIMIT}. Use kitshn deploy with a recipe.`,
    );
  const problem = siteOutputProblem(folder, paths, undefined) ?? edgeSiteRulesProblem(folder, paths);
  if (problem) return fail(problem);
  const files: Files[number][] = [];
  for (const path of paths)
    files.push({ path, contentType: contentType(path), sha256: await sha256(join(folder, path)) });
  // The address of a page of one file shows that file. Without a start page, the address of several shows "Not found."
  const listed = paths.length > 1 && paths.length < SITE_DROP_LIMIT && !paths.includes("index.html");
  const start = listed ? madePage(filesPage(name, paths.toSorted())) : null;
  if (start) files.push(start.file);
  files.sort((a, b) => (a.path < b.path ? -1 : 1));
  const wrong = filesProblem(files);
  if (wrong) return fail(wrong);
  return {
    kind: dist ? "dist" : "folder",
    files,
    body: async (path) =>
      start && path === "index.html" ? start.body : await openAsBlob(join(folder, path)),
    leftOut: leftOut.sort(),
    listed,
  };
}

// ── What this machine remembers ─────────────────────────────────────────────

/** The page of one path, with the last request for it. */
interface Saved {
  readonly path: string;
  readonly name: string;
  readonly roomId: string;
  readonly cardId: string | null;
  /** The address that this request asks for; null when it keeps the addresses of the page. */
  readonly host: string | null;
  readonly requestId: string;
  /** The files of this request; empty before the first one. */
  readonly digest: string;
  /** Visitors see this version. */
  readonly live: boolean;
}

/** The folder of what kitshn remembers on this machine. */
function stateFolder(io: CliIo): string {
  const home = io.env["HOME"] || homedir();
  const xdg = io.env["XDG_STATE_HOME"] ?? "";
  const base = isAbsolute(xdg)
    ? xdg
    : process.platform === "win32"
      ? io.env["LOCALAPPDATA"] || join(home, "AppData", "Local")
      : join(home, ".local", "state");
  return join(base, "kitshn");
}

/**
 * What names a folder of this machine to kitshn: a digest of its path and of a random number that stays here. So the
 * server learns no path, and two computers with the same path never mean the same folder.
 */
export function folderDigest(io: CliIo, path: string): string {
  const file = join(stateFolder(io), "computer");
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    if (!existsSync(file)) writeFileSync(file, randomUUID(), { flag: "wx", mode: 0o600 });
  } catch (error) {
    // Another run wrote it in the same moment.
    if (!(isRecord(error) && error["code"] === "EEXIST"))
      return fail(`kitshn cannot remember this computer in ${file}, so it sent nothing. ${errorText(error)}`);
  }
  const own = readFileSync(file, "utf8").trim();
  if (own === "") return fail(`${file} is empty. Delete it, then run the same command again.`);
  return createHash("sha256")
    .update(canonicalJson([own, realpathSync(path)]))
    .digest("hex");
}

/** One file per server, caller and path. */
function memory(io: CliIo, server: string, viewer: string, path: string) {
  const key = createHash("sha256")
    .update(canonicalJson([new URL(server).origin, viewer, path]))
    .digest("hex");
  const file = join(stateFolder(io), "pages", key + ".json");
  const read = () => (existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Saved) : null);
  return {
    read,
    forget: () => rmSync(file, { force: true }),
    /** Null once saved. When another run saved the first page of this path meanwhile, that page. */
    write(page: Saved, first: boolean): Saved | null {
      try {
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
        const text = JSON.stringify(page);
        if (first) writeFileSync(file, text, { flag: "wx", mode: 0o600 });
        else {
          const next = `${file}.${randomUUID()}`;
          writeFileSync(next, text, { mode: 0o600 });
          renameSync(next, file);
        }
        return null;
      } catch (error) {
        const other = first && isRecord(error) && error["code"] === "EEXIST" ? read() : null;
        return (
          other ??
          fail(`kitshn cannot remember this page in ${file}, so it sent nothing. ${errorText(error)}`)
        );
      }
    },
  };
}

// ── The page ────────────────────────────────────────────────────────────────

const GENERIC = new Set(["dist", "build", "out", "output", "public", "site", "www", "index"]);

/** `report/dist` and `report/index.html` are both the page "report". */
function defaultName(path: string): string {
  const folder = statSync(path).isDirectory();
  const own = folder
    ? basename(path)
    : basename(path, /^\.(html?|md|markdown)$/i.test(extname(path)) ? extname(path) : "");
  const parent = basename(dirname(path));
  return ((GENERIC.has(own.toLowerCase()) ? parent : own) || "page").slice(0, 120);
}

/** The next address to try for `name`: `report`, `report-2`, `report-3`. */
function nextHost(name: string, zone: string, server: string, current: string | null): string {
  const label = pageLabel(name, zone);
  let found = current === null;
  for (let n = 1; n <= 100; n++) {
    const suffix = n === 1 ? "" : `-${n}`;
    const host = `${label.slice(0, 63 - suffix.length)}${suffix}.${zone}`;
    const reserved =
      n === 1 &&
      (["kitshn", "pages", "files"].includes(label) ||
        label.startsWith(SESSION_HOST_PREFIX) ||
        host === new URL(server).hostname);
    if (found && !reserved) return host;
    found ||= host === current;
  }
  return fail(`kitshn found no free address for ${name}. Choose another name with --name.`);
}

/** The page that somebody names by its card id, an address or its title. */
export function findPage(all: readonly CardRef[], wanted: string): CardRef | null {
  const cards = all.filter((card) => card.look === "site" || card.look === "file");
  const host = URL.canParse(wanted) ? new URL(wanted).hostname : wanted.toLowerCase();
  const byId = cards.find((card) => card.id === wanted);
  if (byId) return byId;
  const there = cards.find((card) => configHostnames(card.configs["workload"]).includes(host));
  const page = pickNamed(cards, wanted, "cards", ({ id, title: label }) => ({ id, label }));
  if (there && page && there !== page)
    return usage(
      `${wanted} is the address of one page and the title of another: name one by id (${there.id}, ${page.id}).`,
    );
  return there ?? page ?? null;
}
export const noPage = (wanted: string) => `No page has the id, address or name ${wanted}.`;
/** The page of `--to`. */
const pageOf = (all: readonly CardRef[], wanted: string): CardRef =>
  findPage(all, wanted) ?? usage(noPage(wanted));

/** The Room of a new page. `--public` only chooses among Rooms that everyone can open already. */
export function chooseRoom(state: State, options: Pick<PublishOptions, "room" | "public">): string {
  const rooms = state.rooms.toSorted((a, b) => (a.name < b.name ? -1 : 1));
  if (options.room !== undefined) {
    const id = roomOf(rooms, options.room);
    if (options.public && !rooms.find((room) => room.id === id)?.public)
      return fail(
        `${options.room} is not public. --public changes no access. Omit --room, or ask its owner.`,
      );
    return id;
  }
  const home = rooms.find((room) => room.id === PRIVATE_ROOM_ID);
  const open = options.public ? rooms.find((room) => room.public) : home?.public ? undefined : home;
  if (open) return open.id;
  if (options.public)
    return fail(
      "No Room that you see is public, and --public changes no access. Omit it, or ask an owner for one.",
    );
  // An agent often sees only the Room that it works in. Nobody publishes to everyone without saying so.
  const own = rooms.filter((room) => room.id !== KITSHN_ROOM_ID);
  if (own.length === 1 && own[0]!.closed) return own[0]!.id;
  const names = own
    .map((room) => nameWithId(room.name, room.id) + (room.public ? ", which everyone can open" : ""))
    .join(", ");
  const why = home ? "Everyone can open the Room Private." : "You cannot see the Room Private.";
  return usage(`${why} Choose a Room with --room: ${names || "none is visible"}.`);
}

// ── The command ─────────────────────────────────────────────────────────────

/** A step that waits for an Ask. The same step runs once someone approves it. */
class Waiting extends Error {
  readonly op: string;
  readonly askId: string;
  readonly lost: boolean;
  /** Several people answer it. */
  readonly identityRequest: true | undefined;
  constructor(op: string, answer: Extract<OpAnswer, { readonly askId: string }>) {
    super("Waiting for approval.");
    this.op = op;
    this.askId = answer.askId;
    this.lost = answer.requestRecovery === "unavailable";
    this.identityRequest = answer.identityRequest;
  }
}
/** The files, the page or its viewers are no longer what this request covers. */
class Changed extends Error {}

const LIVE: ReadonlySet<string> = new Set(["routing", "cleanup", "confirmed"]);
/** The release of the request exists, so the same request ID continues it. */
const STARTED: ReadonlySet<string> = new Set(["staging", "activating", ...LIVE]);
const STOPPED: ReadonlySet<string> = new Set(["expired", "changed", "superseded"]);
/** How often a new address is checked, one second apart. */
const ROUTE_CHECKS = 8;

/** Every step repeats safely, so whatever cut this run off, the same command continues. */
export const publish = (remote: Remote, target: string, options: PublishOptions): Promise<number> =>
  run(throughUpdate(remote), target, options).catch((caught: unknown) => {
    // Its requests have an ID, so the same command finds what a lost reply left.
    const error = caught instanceof LostReplyError ? caught.cause : caught;
    if (error instanceof CliError && !(error instanceof HttpAnswerError)) throw error;
    return fail(`${errorText(error)}\nRun the same command again. It continues with the same page.`);
  });

async function run(remote: Remote, target: string, options: PublishOptions): Promise<number> {
  const { client, io } = remote;
  const { view } = options;
  if (view) {
    if (view.needs.length === 0) return usage('Say what the view may do, such as --may "view Home lab".');
    const problem = viewProblem(view);
    if (problem !== null) return usage(problem);
  }
  const given = resolve(io.cwd, target);
  if (!existsSync(given)) return usage(`${target} does not exist.`);
  const path = realpathSync(given);
  const workflow = io.env["GITHUB_ACTIONS"] === "true" ? (io.env["GITHUB_RUN_ID"] ?? "run") : null;
  if (workflow !== null && options.to === undefined)
    return usage("A workflow run remembers no page. Name the page with --to.");

  const settle = (name: string, answer: OpAnswer): unknown => {
    if (!answer.ok && "askId" in answer) throw new Waiting(name, answer);
    if (!answer.ok && "error" in answer && answer.error.message === RELEASE_CHANGED) throw new Changed();
    return dataOf(client, name, answer);
  };
  const call = async (name: string, input: unknown) => settle(name, await client.call(name, input));

  const state = await readState(client);
  /** The view of a new page goes out with its files, in one request. */
  const config = view && viewConfig(state, view);
  const store = workflow === null ? memory(io, client.server, state.viewerId, path) : null;
  const say = (line: string) => io.err(safeText(line));

  const gone = (name: string, cardId: string): never =>
    fail(
      `The page ${nameWithId(name, cardId)} is gone, or you can no longer see it. Make another one with --new.`,
    );

  // Which page. A first publish that did not finish always continues, so a lost answer never makes a second page.
  let page = store?.read() ?? null;
  let known = page !== null;
  if (options.to !== undefined) {
    const card = pageOf(state.cards, options.to);
    if (page?.cardId !== card.id)
      page = {
        path,
        name: card.title,
        roomId: card.roomId,
        cardId: card.id,
        host: null,
        requestId: "",
        digest: "",
        live: false,
      };
  } else if (options.fresh && page && (page.live || page.host === null)) page = null;
  // What became of a request whose answer this machine never got.
  const inspect = async (requestId: string, cardId: string | null) => {
    const input = { requestId, ...(cardId ? { cardId } : {}) };
    return ((await call("release.inspect", input)) as ReleaseProgress[])[0];
  };
  let row: ReleaseProgress | undefined;
  if (page?.digest && !page.live) {
    row = await inspect(page.requestId, page.cardId);
    if (row?.cardId) page = { ...page, cardId: row.cardId };
  }
  // kitshn deletes a page that never got its files, so there is nothing left to continue. A page that this caller only
  // cannot see still answers for its request.
  if (page?.cardId && page.host !== null && !page.live && options.to === undefined) {
    const { cardId, requestId } = page;
    if (!state.cards.some((card) => card.id === cardId) && !(row ?? (await inspect(requestId, cardId))))
      page = { ...page, cardId: null, requestId: "", digest: "" };
  }
  if (options.fresh && page) {
    const { cardId, digest } = page;
    if (cardId ? !state.cards.some((card) => card.id === cardId) : digest && !row) page = null;
  }
  if (page?.cardId) {
    const { cardId, name } = page;
    const card = state.cards.find((each) => each.id === cardId);
    if (!card) return gone(name, cardId);
    if (options.room !== undefined && roomOf(state.rooms, options.room) !== card.roomId)
      return fail(
        `${nameWithId(name, cardId)} is in another Room. Move it on the map, or make another page with --new.`,
      );
    if (options.public && !card.public)
      return fail(
        `${nameWithId(name, cardId)} is not public, and --public changes no access. Make a page in a public Room with --new --public.`,
      );
    // An address that somebody gave the page in the meantime wins over the one that this command planned.
    const hosts = configHostnames(card.configs["workload"]);
    const moved = page.host !== null && hosts.length > 0 && !hosts.includes(page.host);
    // Its request names the old address, so it cannot continue. No digest: the files go out with a new one.
    page = { ...page, name: card.title, roomId: card.roomId, ...(moved ? { host: null, digest: "" } : {}) };
  } else {
    // Nothing is on the map yet, so a changed name or Room is still a change of the request.
    const name = (options.name ?? page?.name ?? defaultName(path)).trim() || "page";
    const roomId =
      page && options.room === undefined && !options.public ? page.roomId : chooseRoom(state, options);
    if (!page || page.name !== name || page.roomId !== roomId) {
      const zone =
        zoneOf(state) ??
        includedDomain(new URL(client.server).hostname) ??
        usage("kitshn has no domain, so a page gets no address. Add one: kitshn domains add <domain>.");
      const blank = { path, cardId: null, digest: "", live: false, requestId: "" };
      page = {
        ...(page ?? blank),
        name,
        roomId,
        host: nextHost(name, zone, client.server, null),
        digest: "",
      };
    }
  }
  if (options.name !== undefined && options.name !== page.name)
    say(`The page keeps its name ${page.name}. Rename it on the map.`);

  const source = await readSource(path, page.name);
  const digestOf = (value: unknown) => createHash("sha256").update(canonicalJson(value)).digest("hex");
  const filesDigest = digestOf(source.files);
  // Until the page is live, its view is a part of the request for it.
  const digest = config && !page.live ? digestOf([source.files, config]) : filesDigest;
  const save = (next: Saved): Saved => {
    const other = store?.write(next, !known) ?? null;
    known = true;
    return (page = other ?? next);
  };
  /**
   * A workflow remembers nothing, so each of its requests has a number. A rerun has the same run id: it walks past the
   * requests that can no longer go live, and finds the one that somebody approved.
   */
  let number = 0;
  const numbered = async (cardId: string | null): Promise<string> => {
    for (;;) {
      number += 1;
      const requestId = `publish-${workflow}-${digest.slice(0, 16)}${number > 1 ? "-" + number : ""}`;
      row = await inspect(requestId, cardId);
      if (!row || (row.state !== "denied" && !STOPPED.has(row.state))) return requestId;
    }
  };
  /** A new request for these files. The old one no longer describes what this command publishes. */
  const restart = async (from: Saved) => {
    const live = from.live || (row !== undefined && LIVE.has(row.state));
    if (row && !live) {
      const { requestId, askId } = row;
      const answer = await client.call("release.cancel", { requestId }).catch(() => null);
      // A new version of a page has no draft to stop, only its request.
      if (!answer?.ok && askId) await client.call("ask.cancel", { askId }).catch(() => null);
    }
    row = undefined;
    const requestId = workflow === null ? randomUUID() : await numbered(from.cardId);
    return save({ ...from, requestId, digest, live: false, host: live ? null : from.host });
  };
  const declined = (from: Saved, next?: string): never => {
    if (from.cardId) save({ ...from, digest: "", live: from.host === null });
    else store?.forget();
    return fail(
      next === undefined
        ? `The request for the page ${from.name} was declined. The same command asks again.`
        : `The page ${from.name}: ${next}`,
    );
  };

  let saved: Saved = page;
  if (row?.state === "denied" && saved.digest === digest) return declined(saved);
  if (saved.digest !== digest || (row && STOPPED.has(row.state))) saved = await restart(saved);
  let same = saved.live;

  const create = async () => {
    for (;;) {
      const { name, roomId, requestId, host } = saved;
      const answer = await client.call("card.create", {
        name,
        roomId,
        placeId: null,
        capabilities: {
          workload: { driver: "site", hostname: null, name },
          ...(config ? { view: config } : {}),
        },
        siteDrop: { requestId, source: source.kind, hostname: host, files: source.files },
      });
      if (host && !answer.ok && "error" in answer && answer.error.message.startsWith(ADDRESS_IN_USE)) {
        const zone = host.slice(host.indexOf(".") + 1);
        saved = save({ ...saved, requestId: randomUUID(), host: nextHost(name, zone, client.server, host) });
        continue;
      }
      const created = settle("card.create", answer);
      const cardId = isRecord(created) ? created["cardId"] : null;
      if (typeof cardId !== "string") return fail("card.create answered with no card.");
      saved = save({ ...saved, cardId });
      return;
    }
  };
  const send = async (): Promise<SiteRelease> => {
    if (!saved.cardId) await create();
    const { cardId, requestId, host } = saved;
    const drop = { requestId, source: source.kind, hostname: host, files: source.files };
    const { hostnames, ...files } = dropManifest(drop);
    // Without `hostnames` the page keeps the addresses that it has now.
    const manifest = host ? { ...files, hostnames } : files;
    const sleep = io.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
    const sent = await sendRelease(
      { cardId: cardId!, requestId, manifest },
      {
        call,
        upload: async (input) => {
          // Newer versions from elsewhere replaced this one long ago, so these files go live once more.
          same = false;
          return uploadOne(client, input, await source.body(input.path), settle);
        },
        sleep,
        note: say,
      },
    );
    if ("missing" in sent) return fail("kitshn still misses files of this page.");
    let { release } = sent;
    for (
      let check = 0;
      check < ROUTE_CHECKS && release.state !== "confirmed" && release.state !== "cleanup";
      check++
    ) {
      if (check > 0) await sleep(1000);
      const resend = release.state === "activating" ? { manifest } : {};
      release = (await call("release.activate", {
        cardId,
        revision: release.revision,
        ...resend,
      })) as SiteRelease;
    }
    return release;
  };

  let identityRequest: true | undefined;
  const urlOf = (askId: string) => askUrlOf(client.server, { askId, identityRequest });
  const waiting = (askId: string, lost: boolean) => {
    say(`Waiting for approval: ${urlOf(askId)}`);
    if (lost) say(ASK_RECOVERY_LIMIT);
  };
  const next = remote.approvalMs === null ? null : approvals(remote, { ms: remote.approvalMs, waiting });
  let retried = false;
  const approved = new Set<string>();
  let release: SiteRelease | null = null;
  while (release === null) {
    try {
      release = await send();
    } catch (error) {
      if (error instanceof Changed && !retried) {
        // Somebody else can open the page now, or it moved. The new request shows the current state.
        same = false;
        saved = await restart(saved);
        // Only a request that is new can end this. Each earlier one of a workflow makes way for the next.
        retried = row === undefined;
        continue;
      }
      if (error instanceof Changed) {
        const { cards } = await readState(client);
        const { name, cardId } = saved;
        if (cardId && !cards.some((card) => card.id === cardId)) return gone(name, cardId);
        return fail("The page changed while this ran. Check it on the map, then run the same command again.");
      }
      if (!(error instanceof Waiting)) throw error;
      const address = saved.host ? `https://${saved.host}` : null;
      let { askId } = error;
      ({ identityRequest } = error);
      let problem: string | undefined;
      // One approval that does not run the step never starts a loop.
      if (next === null || approved.has(askId)) waiting(askId, error.lost);
      else {
        const step = await next(error.op, askId, error.lost);
        if (step.stopped === null && step.askId === askId && !step.again) {
          approved.add(askId);
          continue;
        }
        if (step.stopped === null) {
          // The page changed, or another run of this command asked again. The new request shows the current state.
          same = false;
          const other = store?.read() ?? null;
          row = await inspect(saved.requestId, saved.cardId);
          saved =
            !step.again && other !== null && other.requestId !== saved.requestId && other.digest === digest
              ? save(other)
              : await restart(saved);
          continue;
        }
        if (step.stopped === "denied") return declined(saved, step.next);
        if (step.stopped === "verify") {
          // The approval ran something. The request says what, and the same request ID only continues it.
          row = await inspect(saved.requestId, saved.cardId);
          if (row === undefined || !STARTED.has(row.state))
            return fail(
              `Somebody approved the page ${saved.name}, and kitshn cannot tell whether it is live. Check it on the map before you run the same command again.`,
            );
          approved.add(askId);
          continue;
        }
        if (step.stopped === "resubmit" || step.stopped === "expired")
          return fail(stoppedText("the page", { ...step, stopped: step.stopped }));
        ({ askId, problem } = step);
      }
      const askUrl = urlOf(askId);
      if (problem !== undefined) say(askStaysOpen(problem));
      say(
        `${address ? `The page ${JSON.stringify(saved.name)} will be at ${address}` : `The new version of ${JSON.stringify(saved.name)} is not live yet`}. Run the same command again after the approval.`,
      );
      if (options.json)
        io.out(
          JSON.stringify({
            state: "waiting",
            page: {
              id: saved.cardId,
              name: saved.name,
              room: state.rooms.find((room) => room.id === saved.roomId)?.name ?? saved.roomId,
            },
            address,
            version: null,
            viewers: null,
            leftOut: source.leftOut,
            askId,
            askUrl,
          }),
        );
      say(waitsText(false));
      return EXIT.asked;
    }
  }

  saved = save({ ...saved, live: true, digest: filesDigest });
  const { page: live, state: phase } = release;
  if (!live)
    return fail(`Published to ${saved.cardId}, but kitshn reports no page. Check the card on the map.`);
  // The page is live from here on, whatever its view still waits for.
  if (view) await syncView(withApprovals(remote, { resumes: true }).client, saved.cardId!, view);
  const { name, room, address, version, viewers } = live;
  const change = same ? "none" : version === 1 ? "new" : "updated";
  if (options.json) {
    const state = phase === "confirmed" || phase === "cleanup" ? "live" : "starting";
    io.out(
      JSON.stringify({
        state,
        change,
        page: { id: saved.cardId, name, room },
        address,
        version,
        viewers,
        leftOut: source.leftOut,
        ...(view ? { view: view.name } : {}),
      }),
    );
  } else io.out(address ?? `The page ${nameWithId(name, saved.cardId!)} has no address. Add one on the map.`);
  const title = JSON.stringify(name);
  const who = viewers.everyone
    ? "Anyone on the internet can open it."
    : viewers.people === 0
      ? "Nobody can open it yet."
      : `${viewers.people} ${viewers.people === 1 ? "person" : "people"} can open it.`;
  say(
    change === "new"
      ? `New page ${title} in ${room}. ${who}`
      : `${change === "none" ? "No changes. " : ""}Version ${version} of ${title}.`,
  );
  const wanted = address ? pageLabel(name, new URL(address).hostname) : slug(name);
  const label = address ? new URL(address).hostname.split(".")[0]! : wanted;
  if (change === "new" && label !== wanted && label.startsWith(wanted.slice(0, 50)))
    say(
      `${wanted}${new URL(address!).hostname.slice(label.length)} is taken, so the page has another address.`,
    );
  if (view) say(viewLine(view, saved.cardId!, client.server));
  if (phase !== "confirmed" && phase !== "cleanup")
    say("kitshn still connects the address. It can take a minute.");
  const { leftOut, listed } = source;
  if (listed && !same) say("The folder has no index.html, so its address shows a list of the files.");
  if (leftOut.length)
    say(
      `Left out: ${leftOut.slice(0, 10).join(", ")}${leftOut.length > 10 ? ` and ${leftOut.length - 10} more` : ""}. A page takes no hidden files, links or dependencies.`,
    );
  return EXIT.ok;
}
