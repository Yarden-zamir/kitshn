// The `endpoint` edge plugin: an `endpoint` card names an outside HTTPS API, and kitshn calls it for whoever holds
// `use` on the card (`/endpoint/<cardId>/<path>`, kernel/endpoint.ts). The API key stays in a `secret-store`: kitshn
// reads it as the Member who configured the card (`grantedBy`) and adds it to each call, so no caller ever holds it.
// Only `endpoint.configure` writes the `endpoint` key of the card body; `card.create` and `card.set_data` refuse it.
import { cardTarget, type CardId, type MemberId } from "@kitshn/core";
import { Option, Schema } from "effect";
import { hookUrlProblem } from "../kernel/hooks.ts";
import { ENDPOINT_KIND, SECRET_STORE } from "../shared/kinds.ts";
import {
  CardIdSchema,
  PluginError,
  callOp,
  readCard,
  type CardReader,
  type Need,
  type Plugin,
} from "./contract.ts";

/** The card body key that holds the config. Only `endpoint.configure` writes it. */
export const ENDPOINT_KEY = "endpoint";
/** The op name that the rule checks for a proxied call, so a Wire with an op list can name it. */
export const ENDPOINT_PROXY_OP = "endpoint.proxy";
/** The route of the proxy on the admin host: `/endpoint/<cardId>` and `/endpoint/<cardId>/<path>`. */
export const ENDPOINT_ROUTE = "/endpoint/";
export const endpointPath = (cardId: string) => `${ENDPOINT_ROUTE}${cardId}`;

export const ENDPOINT_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] as const;
export type EndpointMethod = (typeof ENDPOINT_METHODS)[number];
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
    return `An endpoint does not set the header ${lower}.`;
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

const EndpointAuth = Schema.Struct({
  /** The `secret-store` card that holds the API key. */
  storeId: CardIdSchema,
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
        return "A fixed header is no secret: put an authorization header in auth with a secret-store.";
    }
    const lower = new Set(names.map((name) => name.toLowerCase()));
    return lower.size === names.length || "Two fixed headers have the same name.";
  }),
);

export const EndpointConfigSchema = Schema.Struct({
  baseUrl: Schema.String.check(
    Schema.makeFilter(
      (text: string) => {
        const normalized = normalizeBaseUrl(text);
        return "problem" in normalized ? normalized.problem : undefined;
      },
      { expected: "an https base URL" },
    ),
  ),
  auth: Schema.optionalKey(EndpointAuth),
  /** Fixed headers that are no secret, such as `anthropic-version`. The auth header wins over them. */
  headers: Schema.optionalKey(FixedHeaders),
  /** The methods that callers may use. Default: all of `ENDPOINT_METHODS`. */
  methods: Schema.optionalKey(Schema.Array(Schema.Literals(ENDPOINT_METHODS)).check(Schema.isMinLength(1))),
  /**
   * The Member whose `use` on the store the endpoint borrows: `endpoint.configure` writes the caller here and ignores
   * any input value. Each call checks that this Member still uses the store, so a revoked Wire stops the endpoint.
   */
  grantedBy: Schema.optionalKey(Schema.String),
});
export type EndpointConfig = typeof EndpointConfigSchema.Type;

const decodeConfig = Schema.decodeUnknownOption(EndpointConfigSchema);

/** The config in an `endpoint` card body, or null while it has none or a broken one. */
export function endpointConfigOf(body: unknown): EndpointConfig | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const raw = (body as Record<string, unknown>)[ENDPOINT_KEY];
  if (raw === undefined) return null;
  return Option.getOrNull(decodeConfig(raw));
}

/**
 * The loopback mesh name of an endpoint card: its `name` or `title` as a DNS label suffixed with a short tag from its
 * card id (`Anthropic API` on `card-7f3a1b` gives `anthropic-api-7f3a1b`), or null when nothing of the name is left.
 * Suffixing keeps endpoint slugs unique and prevents free card text from taking over another card's bare hostname.
 */
export function endpointSlug(cardId: string, body: unknown): string | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  const raw = [record["name"], record["title"]].find(
    (value) => typeof value === "string" && value.trim() !== "",
  );
  if (typeof raw !== "string") return null;
  const words = raw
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

export interface EndpointPluginConfig {
  readonly cards: CardReader;
  /** The hosts of kitshn itself: no endpoint calls them. */
  readonly reservedHosts: () => readonly string[];
  /** The DNS zones that kitshn manages (primary + extra zones): no endpoint calls hosts inside them. */
  readonly reservedZones?: () => readonly string[];
  /** Writes `endpoint` into the card body as a recorded change (History, Undo). */
  readonly configure: (cardId: CardId, endpoint: EndpointConfig, memberId: MemberId) => Promise<string>;
}

/** `control` on the endpoint, and `use` on the store whose key it borrows. */
function configureNeeds(input: { readonly cardId: CardId; readonly endpoint: EndpointConfig }): Need[] {
  const needs: Need[] = [{ ...cardTarget(input.cardId), level: "control" }];
  const storeId = input.endpoint.auth?.storeId;
  if (storeId !== undefined && storeId !== input.cardId)
    needs.push({ ...cardTarget(storeId as CardId), level: "use" });
  return needs;
}

export function endpointPlugin(config: EndpointPluginConfig): Plugin {
  return {
    kind: "endpoint",
    cards: [
      {
        kind: ENDPOINT_KIND,
        title: "Endpoint",
        icon: "plug",
        summarize(body) {
          const endpoint = endpointConfigOf(body);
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
          "Point an endpoint card at an outside https API (baseUrl), with the API key from a secret-store (auth) and fixed headers. Callers with use reach it at /endpoint/<cardId>/<path> and never see the key; needs use on the store.",
        input: Schema.Struct({ cardId: CardIdSchema, endpoint: EndpointConfigSchema }),
        output: Schema.Struct({ changeId: Schema.String }),
        level: "control",
        requires: configureNeeds,
        ask: { text: "configure the endpoint {card}" },
        async run(context, input) {
          readCard(config.cards, input.cardId, [ENDPOINT_KIND], Schema.Unknown);
          const normalized = normalizeBaseUrl(
            input.endpoint.baseUrl,
            config.reservedHosts(),
            config.reservedZones?.() ?? [],
          );
          if ("problem" in normalized) throw new PluginError("invalid", normalized.problem);
          const { auth } = input.endpoint;
          if (auth !== undefined && config.cards.get(auth.storeId as CardId)?.kind !== SECRET_STORE)
            throw new PluginError(
              "invalid",
              `The endpoint reads ${auth.storeId}, which is no secret-store card.`,
            );
          if (
            auth !== undefined &&
            Object.keys(input.endpoint.headers ?? {}).some(
              (name) => name.toLowerCase() === auth.header.toLowerCase(),
            )
          )
            throw new PluginError("invalid", `The fixed headers also set the key header ${auth.header}.`);
          const endpoint: EndpointConfig = {
            ...input.endpoint,
            baseUrl: normalized.url,
            grantedBy: context.caller.memberId,
          };
          return { changeId: await config.configure(input.cardId, endpoint, context.caller.memberId) };
        },
      }),
    },
  };
}
