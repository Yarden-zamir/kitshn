// The `proxy` edge plugin: a card with the `proxy` capability names an outside HTTPS API, and kitshn calls it for
// whoever holds `use` on the card (`/proxy/<cardId>/<path>`, kernel/proxy.ts). The API keys are secrets of the card
// itself, or of the vault card that its `uses` link names: kitshn reads them as the Member who configured the proxy
// (`grantedBy`) and adds them to each call, so no caller ever holds one. Only `proxy.configure` writes the capability.
// `proxy.issue_token` gives a caller off the mesh a `proxy_token` leaf with an expiring `use` Wire and a token for
// `/join/proxy/<cardId>/<path>` (kernel/proxy-tokens.ts).
import {
  EVERYONE_MEMBER_ID,
  MAX_AUTH_HEADERS,
  MAX_EXPOSE_HEADERS,
  MAX_FIXED_HEADERS,
  MAX_PROXY_RULES,
  PROXY_CALL_OP,
  PROXY_METHODS,
  capabilityConfig,
  exposeDenied,
  proxyRulePathProblem,
  cardTarget,
  linksOf,
  proxySetupProblem,
  secretReadOp,
  type Card,
  type CardId,
  type MemberId,
  headerNameProblem,
  headerValueProblem,
  BY_CALL,
  READS,
  TARGET,
  addressText,
  deciding,
  decides,
  details,
  inside,
  leftOut,
  lost,
  parts,
  said,
  spanText,
  type Shows,
} from "@kitshn/core";
import { Option, Schema } from "effect";
import { hookUrlProblem } from "../kernel/hooks.ts";
import { CardIdSchema, PluginError, callOp, type CardReader, type Need, type Plugin } from "./contract.ts";

export { PROXY_CALL_OP };
/** The route of the proxy on the admin host: `/proxy/<cardId>` and `/proxy/<cardId>/<path>`. */
export const PROXY_ROUTE = "/proxy/";
export const proxyPath = (cardId: string) => `${PROXY_ROUTE}${cardId}`;

const MAX_BASE_URL_CHARS = 2048;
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

const ProxyAuthSchema = Schema.Struct({
  key: Schema.String.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/)),
  /** The header that carries the key, such as `x-api-key` or `authorization`. */
  header: HeaderName,
  /** Text before the key, such as `Bearer `. */
  prefix: Schema.optionalKey(HeaderValue.check(Schema.isMaxLength(64))),
});
export type ProxyAuth = typeof ProxyAuthSchema.Type;

const ProxyAuthList = Schema.Array(ProxyAuthSchema).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(MAX_AUTH_HEADERS),
  Schema.makeFilter((auths: readonly ProxyAuth[]) => {
    const names = new Set(auths.map((auth) => auth.header.toLowerCase()));
    return names.size === auths.length || "Two auth entries set the same header.";
  }),
);

const RulePath = Schema.String.check(
  Schema.makeFilter((path: string) => proxyRulePathProblem(path) ?? undefined, {
    expected: "an exact path such as /v1/messages, or a prefix such as /v1/*",
  }),
);

/** One route rule: these methods on this path. A list of rules is never a cross-product of methods and paths. */
export const ProxyRouteRuleSchema = Schema.Struct({
  methods: Schema.Array(Schema.Literals(PROXY_METHODS)).check(Schema.isMinLength(1), Schema.isUnique()),
  path: RulePath,
});
export type ProxyRouteRule = typeof ProxyRouteRuleSchema.Type;
export const ProxyRouteRules = Schema.Array(ProxyRouteRuleSchema).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(MAX_PROXY_RULES),
);

/** Whether `rule` lets `method` reach the upstream path `pathname` (already resolved: `upstream.pathname`). */
export function ruleMatches(rule: ProxyRouteRule, method: string, pathname: string): boolean {
  if (!(rule.methods as readonly string[]).includes(method)) return false;
  return rule.path.endsWith("/*") ? pathname.startsWith(rule.path.slice(0, -1)) : pathname === rule.path;
}

const RESPONSE_HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/;

/** Why a proxy may not expose this response header, or null. */
export function exposeHeaderProblem(name: string): string | null {
  if (!RESPONSE_HEADER_NAME.test(name)) return `${JSON.stringify(name)} is no HTTP header name.`;
  const lower = name.toLowerCase();
  return exposeDenied(lower) ? `A proxy never exposes the header ${lower}.` : null;
}

const ExposeHeaders = Schema.Array(
  Schema.String.check(
    Schema.makeFilter((name: string) => exposeHeaderProblem(name) ?? undefined, {
      expected: "a response header that does not act on the admin origin",
    }),
  ),
).check(
  Schema.isMaxLength(MAX_EXPOSE_HEADERS),
  Schema.makeFilter((names: readonly string[]) => {
    const lower = new Set(names.map((name) => name.toLowerCase()));
    return lower.size === names.length || "Two exposed headers have the same name.";
  }),
);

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
  /**
   * The secret headers that go into each call: one entry, or a list of 1 to 4 with distinct headers. Each key is a
   * key of the vault: the card of the `uses` link, else the proxy itself.
   */
  auth: Schema.optionalKey(Schema.Union([ProxyAuthSchema, ProxyAuthList])),
  /** Fixed headers that are no secret, such as `anthropic-version`. The auth headers win over them. */
  headers: Schema.optionalKey(FixedHeaders),
  /** The methods that callers may use on any path. Default: all of `PROXY_METHODS`. `rules` replaces it. */
  methods: Schema.optionalKey(Schema.Array(Schema.Literals(PROXY_METHODS)).check(Schema.isMinLength(1))),
  /**
   * The routes that callers may use, each a list of methods on one exact or prefix path of the upstream URL. Set: a
   * call must match one rule, and `methods` stays absent. Absent: `methods` applies to every path.
   */
  rules: Schema.optionalKey(ProxyRouteRules),
  /** Response headers that go back to the caller besides the default allowlist (never cookies, CORS or CSP). */
  exposeHeaders: Schema.optionalKey(ExposeHeaders),
}).check(
  Schema.makeFilter((config: { readonly rules?: unknown; readonly methods?: unknown }) =>
    config.rules !== undefined && config.methods !== undefined
      ? "Set rules or methods, not both: each rule names its own methods."
      : undefined,
  ),
);
export type ProxyConfig = typeof ProxyConfigSchema.Type;

/** Every secret header of a config, in order: `auth` is one entry or a list of 1 to 4. */
export const proxyAuthsOf = (config: Pick<ProxyConfig, "auth">): readonly ProxyAuth[] =>
  config.auth === undefined ? [] : Array.isArray(config.auth) ? config.auth : [config.auth as ProxyAuth];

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

// ── Proxy grant tokens ───────────────────────────────────────────────────────

/** What a `proxy_token` Member stores in its body. Never the token or its MAC, which kitshn never stores. */
export const ProxyTokenBodySchema = Schema.Struct({
  name: Schema.String,
  proxyCardId: Schema.String,
  issuedBy: Schema.String,
  rules: Schema.optionalKey(ProxyRouteRules),
});
export const decodeProxyTokenBody = Schema.decodeUnknownOption(ProxyTokenBodySchema);

/** One issued token as `proxy.list_tokens` shows it: never its nonce or the token. */
export const ProxyTokenViewSchema = Schema.Struct({
  memberId: Schema.String,
  name: Schema.String,
  issuedBy: Schema.String,
  endsAt: Schema.NullOr(Schema.Number),
  active: Schema.Boolean,
  rules: Schema.NullOr(Schema.Array(ProxyRouteRuleSchema)),
});
export type ProxyTokenView = typeof ProxyTokenViewSchema.Type;

/** The lifetime of a new token: 1 to 365 days, 30 when the caller names none. No token lives forever. */
export const PROXY_TOKEN_DEFAULT_DAYS = 30;
export const PROXY_TOKEN_MAX_DAYS = 365;
const DAY_MS = 24 * 60 * 60_000;

export interface IssueProxyToken {
  readonly cardId: CardId;
  readonly issuer: MemberId;
  readonly name: string;
  readonly endsAt: number;
  readonly rules: readonly ProxyRouteRule[] | null;
  readonly now: number;
}

export type IssuerOf = Pick<IssueProxyToken, "cardId" | "issuer" | "endsAt" | "now">;

export interface IssuedProxyToken {
  readonly memberId: string;
  readonly wireId: string;
  readonly token: string;
  readonly changeId: string;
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
  /**
   * Makes a `proxy_token` leaf and its `use` (`proxy.call`) Wire on the card in one recorded change, and the token,
   * which only this answer holds. Missing: this kitshn issues no token (no KITSHN_STORES_KEY).
   */
  readonly issueToken?: (issue: IssueProxyToken) => Promise<IssuedProxyToken>;
  /** Throws unless this Member reads the key without an approval: the proxy reads it as them on each call. */
  readonly checkReader?: (memberId: MemberId, vaultId: CardId, key: string) => void;
  /** Throws why this Member can issue no token until then: it calls as they do. */
  readonly checkIssuer?: (issue: IssuerOf) => void;
  /** Deletes a token leaf of the card, and with it its Wire, in one recorded change. */
  readonly revokeToken?: (cardId: CardId, memberId: MemberId, caller: MemberId) => Promise<string>;
  /** The tokens issued for the card, active or expired. */
  readonly listTokens?: (cardId: CardId, now: number) => readonly ProxyTokenView[];
}

const ConfigureInput = Schema.Struct({
  cardId: CardIdSchema,
  proxy: ProxyConfigSchema,
  /** The card that holds the secrets of `auth`, through a `uses` link. Without it, the proxy card itself holds them. */
  vaultId: Schema.optionalKey(CardIdSchema),
});
type ConfigureInput = typeof ConfigureInput.Type;

const ruleText = ({ methods, path }: ProxyRouteRule) => said`${methods} ${path}`;
const proxyShows: Shows<ProxyConfig> = {
  baseUrl: decides("Calls", (url: string) => addressText(url)),
  rules: decides("Allows", (rules: ProxyConfig["rules"]) => (rules ?? []).map(ruleText)),
  methods: decides("Allows", (methods: ProxyConfig["methods"], { rules }: ProxyConfig) =>
    rules !== undefined ? null : methods === undefined ? said`every call` : said`${methods} on every path`,
  ),
  auth: leftOut("The line of each key says it."),
  headers: details.names("Fixed headers"),
  exposeHeaders: details("Headers that the caller gets back"),
};

/** `control` on the proxy card, and the read of every auth key on the vault, which the proxy borrows. */
function configureNeeds(input: ConfigureInput): Need[] {
  const needs: Need[] = [{ ...cardTarget(input.cardId), level: "control" }];
  for (const key of new Set(proxyAuthsOf(input.proxy).map((auth) => auth.key)))
    needs.push({ ...cardTarget(input.vaultId ?? input.cardId), level: "control", op: secretReadOp(key) });
  return needs;
}

const TokenName = Schema.String.check(Schema.isPattern(/^[^\p{Cc}\p{Cf}]{1,80}$/u));

const IssueInput = Schema.Struct({
  cardId: CardIdSchema,
  name: TokenName,
  /** Days until the token ends: 1 to 365, default 30. */
  expiresInDays: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: PROXY_TOKEN_MAX_DAYS })),
  ),
  /** Narrower routes for this token: a call must match one of them and the proxy's own routes too. */
  rules: Schema.optionalKey(ProxyRouteRules),
});
type IssueInput = typeof IssueInput.Type;

const off = () =>
  new PluginError("refused", "This kitshn has no KITSHN_STORES_KEY, so it issues no proxy token.");

export function proxyPlugin(config: ProxyPluginConfig): Plugin {
  /** The proxy as kitshn stores it, or why it cannot be one. */
  const checked = ({ cardId, proxy, vaultId }: ConfigureInput) => {
    const problem = config.cards.get(cardId) && proxySetupProblem(config.cards.get(cardId)!);
    if (problem) throw new PluginError("invalid", problem);
    for (const id of [cardId, vaultId ?? cardId])
      if (config.cards.get(id) === null) throw new PluginError("not-found", `No card ${id}.`);
    const normalized = normalizeBaseUrl(
      proxy.baseUrl,
      config.reservedHosts(),
      config.reservedZones?.() ?? [],
    );
    if ("problem" in normalized) throw new PluginError("invalid", normalized.problem);
    const fixed = new Set(Object.keys(proxy.headers ?? {}).map((name) => name.toLowerCase()));
    for (const auth of proxyAuthsOf(proxy))
      if (fixed.has(auth.header.toLowerCase()))
        throw new PluginError("invalid", `The fixed headers also set the key header ${auth.header}.`);
    return { ...proxy, baseUrl: normalized.url } satisfies ProxyConfig;
  };
  const issuable = (cardId: CardId) => {
    if (config.issueToken === undefined) throw off();
    const card = config.cards.get(cardId);
    if (card === null) throw new PluginError("not-found", `No card ${cardId}.`);
    if (proxyConfigOf(card) === null)
      throw new PluginError("invalid", `The proxy ${cardId} has no config: run proxy.configure first.`);
    return config.issueToken;
  };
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
          const headers = proxyAuthsOf(endpoint).map((auth) => auth.header.toLowerCase());
          return {
            status: "ok",
            facts: [
              { label: "Upstream", value: new URL(endpoint.baseUrl).host },
              {
                label: headers.length > 1 ? "Key headers" : "Key header",
                value: headers.join(", ") || "none",
              },
              ...(endpoint.rules === undefined
                ? []
                : [{ label: "Routes", value: String(endpoint.rules.length) }]),
            ],
          };
        },
      },
    ],
    ops: {
      configure: callOp({
        description:
          "Make a card a proxy of an outside https API (baseUrl), with API keys from secrets (auth: one entry or up to 4) of the card itself or of the vault card vaultId, fixed headers, optional route rules ({methods, path} with exact or /* prefix paths) and extra exposed response headers. Callers with use reach it at /proxy/<cardId>/<path> and never see a key; needs secrets.read of each key on the vault.",
        input: ConfigureInput,
        output: Schema.Struct({ changeId: Schema.String }),
        level: "control",
        requires: configureNeeds,
        requirementOps: ["secrets.read"],
        ask: { text: "configure the proxy {card}" },
        shows: {
          cardId: TARGET,
          proxy: parts((proxy: ProxyConfig, input: ConfigureInput, names) => [
            ...inside(null, proxyShows, proxy, names),
            ...proxyAuthsOf(proxy).map(({ key, header, prefix }) =>
              deciding(
                said`Each call sends the key ${key} of ${names.card(input.vaultId ?? input.cardId)} in the header ${header}${prefix === undefined ? said`` : said` after ${prefix}`}`,
              ),
            ),
          ]),
          vaultId: leftOut("The line of each key names the card that holds it."),
        },
        after: BY_CALL,
        beforeAsk(input, memberId, asks) {
          checked(input);
          const { cardId, vaultId = cardId, proxy } = input;
          if (asks) for (const { key } of proxyAuthsOf(proxy)) config.checkReader?.(memberId, vaultId, key);
        },
        async run(context, input) {
          // The proxy sends the key as `grantedBy` on every call, so it must name one signed-in Member, and a pull
          // request run never binds a key of the vault to a card.
          if (context.caller.memberId === EVERYONE_MEMBER_ID)
            throw new PluginError("refused", "Only a signed-in Member configures a proxy.");
          if (context.caller.preview)
            throw new PluginError("refused", "A pull request run configures no proxy.");
          const proxy = checked(input);
          const vaultId =
            input.vaultId === undefined || input.vaultId === input.cardId ? null : input.vaultId;
          return { changeId: await config.configure(input.cardId, proxy, context.caller.memberId, vaultId) };
        },
      }),
      issue_token: callOp({
        description:
          "Issue a token for callers off the mesh: POST or GET /join/proxy/<cardId>/<path> with Authorization: Bearer <token>, x-api-key or x-goog-api-key. It ends after expiresInDays (1 to 365, default 30), may narrow the routes (rules), and is shown only in this answer. Needs control and use with proxy.call (no Ask or passkey) on the proxy.",
        input: IssueInput,
        output: Schema.Struct({
          memberId: Schema.String,
          wireId: Schema.String,
          endsAt: Schema.Number,
          token: Schema.String,
          changeId: Schema.String,
        }),
        level: "control",
        requires: (input) => [
          { ...cardTarget(input.cardId), level: "control" },
          { ...cardTarget(input.cardId), level: "use", op: PROXY_CALL_OP },
        ],
        requirementOps: [PROXY_CALL_OP],
        ask: { text: "issue the proxy token {name} for {card}" },
        shows: {
          cardId: TARGET,
          name: decides("Token"),
          rules: decides.line((rules: IssueInput["rules"]) =>
            rules === undefined
              ? said`Whoever holds the token can make every call that the proxy allows.`
              : rules.map((rule) => said`Whoever holds the token can call: ${ruleText(rule)}`),
          ),
          expiresInDays: decides("The token works for", (days: number | undefined) =>
            spanText((days ?? PROXY_TOKEN_DEFAULT_DAYS) * DAY_MS),
          ),
        },
        after: ({ expiresInDays = PROXY_TOKEN_DEFAULT_DAYS }) => ({
          undo: "call",
          access: { ms: expiresInDays * DAY_MS },
        }),
        beforeAsk({ cardId, expiresInDays = PROXY_TOKEN_DEFAULT_DAYS }, issuer) {
          issuable(cardId);
          const now = Date.now();
          config.checkIssuer?.({ cardId, issuer, endsAt: now + expiresInDays * DAY_MS, now });
        },
        async run(context, input) {
          const issueToken = issuable(input.cardId);
          // The token calls as its issuer's grant, so it must name one signed-in Member, never a pull request run.
          if (context.caller.memberId === EVERYONE_MEMBER_ID)
            throw new PluginError("refused", "Only a signed-in Member issues a proxy token.");
          if (context.caller.preview)
            throw new PluginError("refused", "A pull request run issues no proxy token.");
          const endsAt = context.now + (input.expiresInDays ?? PROXY_TOKEN_DEFAULT_DAYS) * DAY_MS;
          const issued = await issueToken({
            cardId: input.cardId,
            issuer: context.caller.memberId,
            name: input.name,
            endsAt,
            rules: input.rules ?? null,
            now: context.now,
          });
          return { ...issued, endsAt };
        },
      }),
      revoke_token: callOp({
        description: "Revoke a token of the proxy: its Member and its Wire go, so its next call is refused.",
        input: Schema.Struct({ cardId: CardIdSchema, memberId: Schema.String }),
        output: Schema.Struct({ changeId: Schema.String }),
        level: "control",
        requires: (input) => [{ ...cardTarget(input.cardId), level: "control" }],
        lowersAccess: true,
        ask: { text: "revoke a proxy token of {card}" },
        shows: {
          cardId: TARGET,
          memberId: decides("Token", (id: string, _input: unknown, names) => names.member(id)),
        },
        after: lost("The token stops for good."),
        async run(context, input) {
          if (config.revokeToken === undefined) throw off();
          return {
            changeId: await config.revokeToken(
              input.cardId,
              input.memberId as MemberId,
              context.caller.memberId,
            ),
          };
        },
      }),
      list_tokens: callOp({
        description:
          "The tokens issued for the proxy, active or expired: name, issuer, end and routes. Never a token itself.",
        input: Schema.Struct({ cardId: CardIdSchema }),
        output: Schema.Struct({ tokens: Schema.Array(ProxyTokenViewSchema) }),
        level: "control",
        requires: (input) => [{ ...cardTarget(input.cardId), level: "control" }],
        read: "rule",
        shows: { cardId: TARGET },
        after: READS,
        async run(context, input) {
          if (config.cards.get(input.cardId) === null)
            throw new PluginError("not-found", `No card ${input.cardId}.`);
          return { tokens: config.listTokens?.(input.cardId, context.now) ?? [] };
        },
      }),
    },
  };
}
