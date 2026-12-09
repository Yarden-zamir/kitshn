// The `proxy` capability of a card (packages/edge/src/v3/plugins/proxy.ts): an outside https API that kitshn calls with
// a secret of the card itself or of the vault of its `uses` link, so no caller ever holds the key. The edge module
// imports `effect`, so the map keeps its own copy of the config shape, the method list and the slug rule;
// `endpoint.contract.test.ts` checks each against the plugin.
import { capabilityConfig, cardLook, linksOf, type Card, type CardId } from "@kitshn/core/client";
import { isRecord } from "../lib/kernel.ts";
import { pluginData } from "../lib/op.ts";
import { callPluginOpWithPasskey } from "../lib/op-passkey.ts";

/** `PROXY_CALL_OP`: the op that a Wire with an op list names to let a caller through the proxy. */
export const PROXY_CALL_OP = "proxy.call";
export const ENDPOINT_CONFIGURE_OP = "proxy.configure";
/** `PROXY_METHODS`: the methods that an endpoint may allow. No list in the config allows all of them. */
export const PROXY_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] as const;
export type ProxyMethod = (typeof PROXY_METHODS)[number];
/** `MAX_FIXED_HEADERS`. */
export const MAX_FIXED_HEADERS = 16;
/** `MESH_PORT` of packages/daemon/src/v3/mesh.ts: the port of the loopback mesh with `KITSHN_MESH_PORT=on`. */
export const MESH_PORT = 4783;

export interface EndpointAuth {
  /** The card that holds the secret: the proxy card itself, or the vault of its `uses` link. */
  readonly storeId: string;
  readonly key: string;
  readonly header: string;
  readonly prefix?: string;
}

/** `ProxyConfig`. `grantedBy` is the column that `proxy.configure` writes from the caller; the map never sends it. */
export interface ProxyConfig {
  readonly baseUrl: string;
  readonly auth?: EndpointAuth;
  readonly headers?: Readonly<Record<string, string>>;
  readonly methods?: readonly ProxyMethod[];
  readonly grantedBy?: string;
}

/** What the editor sends: the config, with the card of the secret in `auth.storeId`. */
export type EndpointInput = Omit<ProxyConfig, "grantedBy">;

/** `proxy.configure`. A refusal or an Ask throws `PluginOpRefused` with its text. */
export interface EndpointsSource {
  readonly configure: (cardId: CardId, endpoint: EndpointInput) => Promise<void>;
}

/** The input of `proxy.configure`: the card of the secret goes as `vaultId`, which the Worker keeps as a `uses` link. */
export function configureInput(cardId: CardId, endpoint: EndpointInput) {
  const { auth, ...rest } = endpoint;
  if (auth === undefined) return { cardId, proxy: rest };
  const { storeId, ...key } = auth;
  return { cardId, proxy: { ...rest, auth: key }, ...(storeId === cardId ? {} : { vaultId: storeId }) };
}

export const httpEndpoints: EndpointsSource = {
  async configure(cardId, endpoint) {
    pluginData(await callPluginOpWithPasskey(ENDPOINT_CONFIGURE_OP, configureInput(cardId, endpoint)));
  },
};

/** `/proxy/<cardId>` on the admin host: the proxy route (`proxyPath`). */
export const proxyPath = (cardId: string) => `/proxy/${cardId}`;

const isMethod = (value: unknown): value is ProxyMethod =>
  (PROXY_METHODS as readonly unknown[]).includes(value);
const isText = (value: unknown): value is string => typeof value === "string";

/**
 * The config of the `proxy` capability of a card, or null while it has none. The Worker decodes it on
 * `proxy.configure`, so this checks the outer shape only and drops a field it cannot read.
 */
export function endpointOf(card: Card): ProxyConfig | null {
  const raw = capabilityConfig(card, "proxy");
  const grantedBy = card.capabilities.proxy?.grantedBy ?? null;
  const storeId = linksOf(card, "uses")[0]?.toCardId ?? card.id;
  if (!isRecord(raw) || !isText(raw.baseUrl) || !URL.canParse(raw.baseUrl)) return null;
  const auth = raw.auth;
  const headers = raw.headers;
  const methods = raw.methods;
  return {
    baseUrl: raw.baseUrl,
    ...(isRecord(auth) && isText(auth.key) && isText(auth.header)
      ? {
          auth: {
            storeId,
            key: auth.key,
            header: auth.header,
            ...(isText(auth.prefix) ? { prefix: auth.prefix } : {}),
          },
        }
      : {}),
    ...(isRecord(headers)
      ? {
          headers: Object.fromEntries(
            Object.entries(headers).filter((entry): entry is [string, string] => isText(entry[1])),
          ),
        }
      : {}),
    ...(Array.isArray(methods) && methods.length > 0 && methods.every(isMethod) ? { methods } : {}),
    ...(grantedBy === null ? {} : { grantedBy }),
  };
}

/** The line of an endpoint tile in place of an address: its upstream host and key header, or "Not configured". */
export function endpointLine(card: Card): string | null {
  if (cardLook(card) !== "proxy") return null;
  const config = endpointOf(card);
  if (config === null) return "Not configured";
  const host = new URL(config.baseUrl).host;
  return config.auth === undefined ? `${host} · no key` : `${host} · ${config.auth.header.toLowerCase()}`;
}

/**
 * `proxySlug`: the loopback mesh name of a proxy card, its name as a DNS label with the last 6 letters and digits of
 * its card id (`Anthropic API` on `card-7f3a1b` gives `anthropic-api-7f3a1b`), or null when nothing of the name is left.
 */
export function proxySlug(cardId: string, name: string): string | null {
  if (name.trim() === "") return null;
  const base = name
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word !== "")
    .join("-");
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

/**
 * The loopback mesh address of the card on a machine with a `use` Wire to it. The mesh falls back to the card id when
 * two peers share a slug (mesh.ts `meshRoutes`), so the card id always works too.
 */
export const meshUrl = (card: Card, port = MESH_PORT) =>
  `http://${proxySlug(card.id, card.name) ?? card.id.toLowerCase()}.kitshn.localhost:${port}`;

// ── The form ────────────────────────────────────────────────────────────────

export interface HeaderRow {
  readonly name: string;
  readonly value: string;
}

/** The editable form of a config: every field as text, so a half-typed value stays as typed. */
export interface EndpointForm {
  readonly baseUrl: string;
  readonly useKey: boolean;
  readonly storeId: string | null;
  readonly key: string;
  readonly header: string;
  readonly prefix: string;
  readonly methods: readonly ProxyMethod[];
  readonly headers: readonly HeaderRow[];
}

export const formOf = (config: ProxyConfig | null): EndpointForm => ({
  baseUrl: config?.baseUrl ?? "",
  useKey: config === null || config.auth !== undefined,
  storeId: config?.auth?.storeId ?? null,
  key: config?.auth?.key ?? "",
  header: config?.auth?.header ?? "x-api-key",
  prefix: config?.auth?.prefix ?? "",
  methods: config?.methods ?? PROXY_METHODS,
  headers: Object.entries(config?.headers ?? {}).map(([name, value]) => ({ name, value })),
});

/** The problems of a form, by field. The Worker checks the rest (public host, reserved zones, header rules). */
export interface FormProblems {
  readonly baseUrl?: string;
  readonly storeId?: string;
  readonly key?: string;
  readonly header?: string;
  readonly methods?: string;
  readonly headers?: string;
}

/** `HEADER_NAME` of the plugin: RFC 9110 token characters. */
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,64}$/;
/** The `key` pattern of `EndpointAuth`. */
const STORE_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

function baseUrlProblem(text: string): string | undefined {
  if (text.trim() === "") return "Give the https address of the API.";
  if (!URL.canParse(text)) return "This is no URL.";
  if (text.includes("?") || text.includes("#")) return "The base URL has no query and no fragment.";
  const url = new URL(text);
  if (url.protocol !== "https:") return "kitshn calls https APIs only.";
  if (url.username !== "" || url.password !== "")
    return "Put the key in the secrets of a card, not in the URL.";
  return undefined;
}

export function formProblems(form: EndpointForm): FormProblems {
  const names = form.headers.map((row) => row.name.trim().toLowerCase());
  const header = form.header.trim();
  const headerProblem = !form.useKey
    ? undefined
    : !HEADER_NAME.test(header)
      ? "Give a header name, such as x-api-key or authorization."
      : undefined;
  const rowsProblem =
    form.headers.length > MAX_FIXED_HEADERS
      ? `At most ${MAX_FIXED_HEADERS} fixed headers.`
      : names.some((name) => !HEADER_NAME.test(name))
        ? "Each fixed header needs a name of letters, digits and -."
        : names.includes("authorization")
          ? "A fixed header is no secret: send authorization as the API key."
          : new Set(names).size !== names.length
            ? "Two fixed headers have the same name."
            : form.useKey && names.includes(header.toLowerCase())
              ? `The API key already sets ${header.toLowerCase()}.`
              : undefined;
  const problems: Record<string, string | undefined> = {
    baseUrl: baseUrlProblem(form.baseUrl.trim()),
    storeId: form.useKey && form.storeId === null ? "Pick the card that holds the key." : undefined,
    key:
      form.useKey && !STORE_KEY.test(form.key.trim())
        ? "Give the key name in the store, such as ANTHROPIC_API_KEY."
        : undefined,
    header: headerProblem,
    methods: form.methods.length === 0 ? "Allow at least one method." : undefined,
    headers: rowsProblem,
  };
  return Object.fromEntries(Object.entries(problems).filter(([, value]) => value !== undefined));
}

/** The input of `proxy.configure` for a form with no problems. Methods in their fixed order; all of them as none. */
export function inputOf(form: EndpointForm): EndpointInput {
  const methods = PROXY_METHODS.filter((method) => form.methods.includes(method));
  const headers = form.headers.map((row) => [row.name.trim(), row.value] as const);
  return {
    baseUrl: form.baseUrl.trim(),
    ...(form.useKey && form.storeId !== null
      ? {
          auth: {
            storeId: form.storeId,
            key: form.key.trim(),
            header: form.header.trim(),
            ...(form.prefix === "" ? {} : { prefix: form.prefix }),
          },
        }
      : {}),
    ...(headers.length === 0 ? {} : { headers: Object.fromEntries(headers) }),
    ...(methods.length === PROXY_METHODS.length ? {} : { methods }),
  };
}
