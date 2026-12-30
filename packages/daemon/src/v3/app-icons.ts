// The icon of each app that this machine serves, for a website that asks a stranger for a login. The daemon asks the app on its
// own local service, after a start or a deployment, and tells kitshn only what changed.
import type { CardId } from "@kitshn/core";
import {
  FETCH_TIMEOUT_MS,
  findIcon,
  HTML_MAX_BYTES,
  iconAnswer,
  iconLinks,
  readCapped,
} from "@kitshn/edge/page-icon";
import { type Exposure, SESSION_EXPOSURE_PLUGIN, type Service } from "./protocol.ts";

/** An app that starts gets this long, and one that still does not answer a second look. */
const LOOKS_MS = [5_000, 60_000];
const MAX_REDIRECTS = 3;

/** One GET of the app itself at `host`. An address or a redirect of another host ends there: this machine asks nobody else. */
async function ask(service: Service, host: string, start: URL): Promise<Response | "none" | "failed"> {
  let url = start;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (url.hostname !== host) return "none";
    const local = service.kind === "port" ? `127.0.0.1:${service.port}` : "localhost";
    const response = await fetch(`http://${local}${url.pathname}${url.search}`, {
      redirect: "manual",
      headers: { host, accept: "text/html,image/*;q=0.9,*/*;q=0.5" },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      ...(service.kind === "unix" ? { unix: service.path } : {}),
    }).catch(() => null);
    if (response === null) return "failed";
    const location = response.headers.get("location");
    if (response.status < 300 || response.status >= 400 || location === null) return response;
    await response.body?.cancel();
    if (!URL.canParse(location, url.href)) return "none";
    url = new URL(location, url);
  }
  return "none";
}

/** The icon of an app as a `data:` address, null when it has none, or undefined when it did not say. */
export async function readAppIcon(service: Service, hostname: string): Promise<string | null | undefined> {
  const page = new URL(`https://${hostname}/`);
  const answer = await ask(service, hostname, page);
  if (answer === "failed" || (answer !== "none" && answer.status >= 500)) return undefined;
  let links: readonly string[] = [];
  if (answer !== "none" && answer.headers.get("content-type")?.toLowerCase().includes("html")) {
    const html = await readCapped(answer, HTML_MAX_BYTES, "truncate").catch(() => null);
    if (html === null) return undefined;
    const rewriter = new HTMLRewriter();
    const icons = iconLinks(rewriter);
    await rewriter.transform(new Response(html)).arrayBuffer();
    links = icons();
  } else if (answer !== "none") await answer.body?.cancel();
  const { icon, settled } = await findIcon([...links, "/favicon.ico"], page, async (url) => {
    const image = await ask(service, hostname, url);
    return typeof image === "string" ? image : iconAnswer(image);
  });
  if (icon) return `data:${icon.contentType};base64,${Buffer.from(icon.bytes).toString("base64")}`;
  return settled ? null : undefined;
}

export class AppIcons {
  readonly #sent = new Map<CardId, string | null>();
  #timers: ReturnType<typeof setTimeout>[] = [];

  constructor(
    private readonly deps: {
      readonly buckets: () => readonly { readonly plugin: string; readonly exposures: readonly Exposure[] }[];
      /** False: kitshn did not get it, so the next look sends it again. */
      readonly send: (cardId: CardId, icon: string | null) => boolean;
    },
  ) {}

  /** Something started or changed here. */
  soon(looks: readonly number[] = LOOKS_MS) {
    this.stop();
    this.#timers = looks.map((ms) => setTimeout(() => void this.look(), ms));
  }

  stop() {
    for (const timer of this.#timers) clearTimeout(timer);
  }

  async look(): Promise<void> {
    const seen = new Set<CardId>();
    for (const { plugin, exposures } of this.deps.buckets())
      for (const each of exposures) {
        // A Session is no page, and a Site shows a stranger a page of kitshn in place of its own.
        if (each.kind !== "tunnel" || plugin === SESSION_EXPOSURE_PLUGIN || plugin === "site") continue;
        if (seen.has(each.cardId)) continue;
        seen.add(each.cardId);
        const icon = await readAppIcon(each.service, each.httpHostHeader ?? each.hostname);
        if (icon === undefined || this.#sent.get(each.cardId) === icon) continue;
        if (this.deps.send(each.cardId, icon)) this.#sent.set(each.cardId, icon);
      }
  }
}
