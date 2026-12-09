// The `proxy` edge plugin: a card with the `proxy` capability names an outside HTTPS API, and kitshn calls it for
// whoever holds `use` on the card (`/proxy/<cardId>/<path>`, kernel/proxy.ts). The API key is a secret of the card
// itself, or of the vault card that its `uses` link names: kitshn reads it as the Member who configured the proxy
// (`grantedBy`) and adds it to each call, so no caller ever holds it. Only `proxy.configure` writes the capability.
import {
  capabilityConfig,
  cardTarget,
  linksOf,
  secretReadOp,
  type Card,
  type CardId,
  type MemberId,
} from "@kitshn/core";
import { Option, Schema } from "effect";
import { hookUrlProblem } from "../kernel/hooks.ts";
import { CardIdSchema, PluginError, callOp, type CardReader, type Need, type Plugin } from "./contract.ts";

/** The op name that the rule checks for a proxied call, so a Wire with an op list can name it. */
export const PROXY_CALL_OP = "proxy.call";
/** The route of the proxy on the admin host: `/proxy/<cardId>` and `/proxy/<cardId>/<path>`. */
export const PROXY_ROUTE = "/proxy/";
export const proxyPath = (cardId: string) => `${PROXY_ROUTE}${cardId}`;

export const PROXY_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] as const;
export type ProxyMethod = (typeof PROXY_METHODS)[number];
export const MAX_FIXED_HEADERS = 16;
const MAX_BASE_URL_CHARS = 2048;
const MAX_HEADER_VALUE_CHARS = 1024;

/** RFC 9110 token characters, so a name never splits a header line. */
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,64}$/;
/** Headers that belong to one hop, to the caller, or to Cloudflare and kitshn: no config sets them. */
const FORBIDDEN_HEADERS: ReadonlySet<string> = new Set([
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "te",
  "trailer",
  "upgrade",
  "expect",
  "cookie",
  "origin",
  "referer",
  "forwarded",
  "x-real-ip",
  "kitshn-audit-name",
]);
const FORBIDDEN_PREFIXES = ["cf-", "x-kitshn-", "x-forwarded-", "proxy-", "sec-"];

/** Why a config may not set this header, or null. */
export function headerNameProblem(name: string): string | null {
  if (!HEADER_NAME.test(name)) return `${JSON.stringify(name)} is no HTTP header name.`;
  const lower = name.toLowerCase();
  if (FORBIDDEN_HEADERS.has(lower) || FORBIDDEN_PREFIXES.some((prefix) => lower.startsWith(prefix)))
    return `A proxy does not set the header ${lower}.`;
  return null;
}

/** Why a header value cannot go on a request line, or null: no control characters such as CR, LF or NUL. */
export function headerValueProblem(value: string): string | null {
  if (value.length > MAX_HEADER_VALUE_CHARS)
    return `A header value has at most ${MAX_HEADER_VALUE_CHARS} characters.`;
  return /\p{Cc}/u.test(value) ? "A header value has no control characters." : null;
}

/**
 * The base URL in the form that kitshn stores (`https://host/path`, no trailing slash), or why it is not one: https on
 * the default port, a public name, no credentials, no query and no fragment (`hookUrlProblem`, the SSRF check of hooks).
 */
export function normalizeBaseUrl(
  text: string,
  reservedHosts: readonly string[] = [],
  reservedZones: readonly string[] = [],
): { readonly url: string } | { readonly problem: string } {
  if (text.length > MAX_BASE_URL_CHARS)
    return { problem: `A base URL has at most ${MAX_BASE_URL_CHARS} characters.` };
  if (!URL.canParse(text)) return { problem: "The base URL is no URL." };
  const url = new URL(text);
  if (url.search !== "" || url.hash !== "" || text.includes("?") || text.includes("#"))
    return { problem: "The base URL has no query and no fragment." };
  const host = url.hostname.toLowerCase();
  const zones = reservedZones.map((zone) => zone.toLowerCase()).filter((zone) => zone !== "");
  if (zones.some((zone) => host === zone || host.endsWith(`.${zone}`)))
    return { problem: `kitshn does not call ${url.origin}: hosts in kitshn's own zones are reserved.` };
  const problem = hookUrlProblem(
    url,
    reservedHosts.map((host) => host.toLowerCase()),
  );
  if (problem !== null) return { problem: `kitshn does not call ${url.origin}: ${problem}` };
  let path = url.pathname;
  while (path.endsWith("/")) path = path.slice(0, -1);
  return { url: `${url.origin}${path}` };
}

const HeaderName = Schema.String.check(
  Schema.makeFilter((name: string) => headerNameProblem(name) ?? undefined, {
    expected: "an HTTP header name",
  }),
);
const HeaderValue = Schema.String.check(
  Schema.makeFilter((value: string) => headerValueProblem(value) ?? undefined, {
    expected: "a header value",
  }),
);

const ProxyAuth = Schema.Struct({
  key: Schema.String.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/)),
  /** The header that carries the key, such as `x-api-key` or `authorization`. */
  header: HeaderName,
  /** Text before the key, such as `Bearer `. */
  prefix: Schema.optionalKey(HeaderValue.check(Schema.isMaxLength(64))),
});

const FixedHeaders = Schema.Record(Schema.String, HeaderValue).check(
  Schema.isMaxProperties(MAX_FIXED_HEADERS),
  // A key schema with a filter would drop a bad name silently, so this refuses the whole record instead.
  Schema.makeFilter((headers: Readonly<Record<string, string>>) => {
    const names = Object.keys(headers);
    for (const name of names) {
      const problem = headerNameProblem(name);
      if (problem !== null) return problem;
      if (name.toLowerCase() === "authorization")
        return "A fixed header is no secret: put an authorization header in auth with a secret.";
    }
    const lower = new Set(names.map((name) => name.toLowerCase()));
    return lower.size === names.length || "Two fixed headers have the same name.";
  }),
);

export const ProxyConfigSchema = Schema.Struct({
  baseUrl: Schema.String.check(
    Schema.makeFilter(
      (text: string) => {
        const normalized = normalizeBaseUrl(text);
        return "problem" in normalized ? normalized.problem : undefined;
      },
      { expected: "an https base URL" },
    ),
  ),
  /** The secret that goes into each call. It is a key of the vault: the card of the `uses` link, else the proxy itself. */
  auth: Schema.optionalKey(ProxyAuth),
  /** Fixed headers that are no secret, such as `anthropic-version`. The auth header wins over them. */
  headers: Schema.optionalKey(FixedHeaders),
  /** The methods that callers may use. Default: all of `PROXY_METHODS`. */
  methods: Schema.optionalKey(Schema.Array(Schema.Literals(PROXY_METHODS)).check(Schema.isMinLength(1))),
});
export type ProxyConfig = typeof ProxyConfigSchema.Type;

const decodeConfig = Schema.decodeUnknownOption(ProxyConfigSchema);

/** The config of the card's `proxy` capability, or null while it has none or a broken one. */
export function proxyConfigOf(card: Card): ProxyConfig | null {
  const config = capabilityConfig(card, "proxy");
  return config === null ? null : Option.getOrNull(decodeConfig(config));
}

/**
 * The card whose secret a proxy reads: the card of its `uses` link, else the proxy card itself. A `uses` link never
 * grants a read: the Member who configured the proxy must still read the key there (`grantedBy`).
 */
export const proxyVaultOf = (card: Card): CardId => (linksOf(card, "uses")[0]?.toCardId ?? card.id) as CardId;

/**
 * The loopback mesh name of a proxy card: its name as a DNS label suffixed with a short tag from its card id
 * (`Anthropic API` on `card-7f3a1b` gives `anthropic-api-7f3a1b`), or null when nothing of the name is left.
 * Suffixing keeps proxy slugs unique and prevents free card text from taking over another card's bare hostname.
 */
export function proxySlug(cardId: string, name: string): string | null {
  if (name.trim() === "") return null;
  const words = name
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word !== "");
  const base = words.join("-");
  if (base === "") return null;
  const tag = cardId
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .slice(-6);
  if (tag === "" || base === tag || base.endsWith(`-${tag}`)) {
    const slug = base.slice(0, 63).replace(/-+$/, "");
    return slug === "" ? null : slug;
  }
  const trimmed = base.slice(0, 63 - 1 - tag.length).replace(/-+$/, "");
  return trimmed === "" ? tag : `${trimmed}-${tag}`;
}

export interface ProxyPluginConfig {
  readonly cards: CardReader;
  /** The hosts of kitshn itself: no proxy calls them. */
  readonly reservedHosts: () => readonly string[];
  /** The DNS zones that kitshn manages (primary + extra zones): no proxy calls hosts inside them. */
  readonly reservedZones?: () => readonly string[];
  /**
   * Sets the `proxy` capability of the card with `grantedBy` as a recorded change (History, Undo), and its `uses` link
   * to `vaultId` (null: the card reads its own secret).
   */
  readonly configure: (
    cardId: CardId,
    proxy: ProxyConfig,
    memberId: MemberId,
    vaultId: CardId | null,
  ) => Promise<string>;
}

const ConfigureInput = Schema.Struct({
  cardId: CardIdSchema,
  proxy: ProxyConfigSchema,
  /** The card that holds the secret of `auth`, through a `uses` link. Without it, the proxy card itself holds it. */
  vaultId: Schema.optionalKey(CardIdSchema),
});
type ConfigureInput = typeof ConfigureInput.Type;

/** `control` on the proxy card, and the read of its key on the vault, which the proxy borrows. */
function configureNeeds(input: ConfigureInput): Need[] {
  const needs: Need[] = [{ ...cardTarget(input.cardId), level: "control" }];
  const key = input.proxy.auth?.key;
  if (key !== undefined)
    needs.push({ ...cardTarget(input.vaultId ?? input.cardId), level: "control", op: secretReadOp(key) });
  return needs;
}

export function proxyPlugin(config: ProxyPluginConfig): Plugin {
  return {
    kind: "proxy",
    cards: [
      {
        look: "proxy",
        title: "API proxy",
        icon: "plug",
        summarize(card) {
          const endpoint = proxyConfigOf(card);
          if (endpoint === null)
            return { status: "unknown", facts: [{ label: "Upstream", value: "not configured" }] };
          return {
            status: "ok",
            facts: [
              { label: "Upstream", value: new URL(endpoint.baseUrl).host },
              { label: "Key header", value: endpoint.auth?.header.toLowerCase() ?? "none" },
            ],
          };
        },
      },
    ],
    ops: {
      configure: callOp({
        description:
          "Make a card a proxy of an outside https API (baseUrl), with the API key from a secret (auth) of the card itself or of the vault card vaultId, and fixed headers. Callers with use reach it at /proxy/<cardId>/<path> and never see the key; needs secrets.read of the key on the vault.",
        input: ConfigureInput,
        output: Schema.Struct({ changeId: Schema.String }),
        level: "control",
        requires: configureNeeds,
        requirementOps: ["secrets.read"],
        ask: { text: "configure the proxy {card}" },
        async run(context, input) {
          if (config.cards.get(input.cardId) === null)
            throw new PluginError("not-found", `No card ${input.cardId}.`);
          const vaultId =
            input.vaultId === undefined || input.vaultId === input.cardId ? null : input.vaultId;
          if (vaultId !== null && config.cards.get(vaultId) === null)
            throw new PluginError("invalid", `The proxy reads ${vaultId}, which is no card.`);
          const normalized = normalizeBaseUrl(
            input.proxy.baseUrl,
            config.reservedHosts(),
            config.reservedZones?.() ?? [],
          );
          if ("problem" in normalized) throw new PluginError("invalid", normalized.problem);
          const { auth } = input.proxy;
          if (
            auth !== undefined &&
            Object.keys(input.proxy.headers ?? {}).some(
              (name) => name.toLowerCase() === auth.header.toLowerCase(),
            )
          )
            throw new PluginError("invalid", `The fixed headers also set the key header ${auth.header}.`);
          const proxy: ProxyConfig = { ...input.proxy, baseUrl: normalized.url };
          return { changeId: await config.configure(input.cardId, proxy, context.caller.memberId, vaultId) };
        },
      }),
    },
  };
}
