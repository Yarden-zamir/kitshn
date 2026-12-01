// The `cf-app` edge plugin: a Cloudflare Worker as a card, with a `worker` exposure for its hostnames and the ops
// `deploy`, `teardown`, `logs` and `logs_live`. `logs_live` returns the URL of a Cloudflare tail, so the browser
// streams from Cloudflare directly and the kitshn Worker serves 0 requests for it (section 4).
import { cardTarget, type CardId } from "@kitshn/core";
import { Schema } from "effect";
import type { LogAnswer } from "../../core/logs.ts";
import { CloudflareError, cloudflare } from "../../worker/cloudflare.ts";
import { searchWorker, startWorkerTail } from "../../worker/logs.ts";
import { CardIdSchema, callOp, readCard, type CardReader, type Plugin } from "./contract.ts";

export const CF_APP_KIND = "cf-app";

/** A script name that Cloudflare accepts. */
const Script = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,62}$/));
const Hostname = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(253));

export const CfAppData = Schema.Struct({ script: Script, hostnames: Schema.Array(Hostname) });

/** The Cloudflare API. Each call is one subrequest. Tests pass a fake. */
export interface CloudflareApi {
  /** A JSON call; a path starts after `/client/v4`. Throws a `CloudflareError`. */
  readonly call: <T>(method: "GET" | "POST" | "PUT" | "DELETE", path: string, body?: unknown) => Promise<T>;
  /** A multipart upload, such as a Worker script. */
  readonly upload: (path: string, form: FormData) => Promise<void>;
}

export const cloudflareApi = (token: string): CloudflareApi => ({
  call: (method, path, body) => cloudflare(token, method, path, body),
  async upload(path, form) {
    const response = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
      method: "PUT",
      headers: { authorization: `Bearer ${token}` },
      body: form,
    });
    const answer = (await response.json().catch(() => null)) as {
      success?: boolean;
      errors?: unknown;
    } | null;
    if (!response.ok || answer?.success !== true)
      throw new CloudflareError(
        response.status,
        `PUT ${path} failed: ${JSON.stringify(answer?.errors ?? null)}`,
      );
  },
});

export interface CfAppConfig {
  readonly accountId: string;
  readonly api: CloudflareApi;
  readonly cards: CardReader;
}

/** The free plan's limit on a Worker script. */
const MAX_MODULE_CHARS = 3 * 1024 * 1024;

const LogLine = Schema.Struct({ at: Schema.Number, source: Schema.String, text: Schema.String });
const LogAnswerSchema: Schema.Decoder<LogAnswer> = Schema.Union([
  Schema.Struct({
    state: Schema.Literal("lines"),
    lines: Schema.Array(LogLine),
    matched: Schema.Number,
    cut: Schema.Boolean,
  }),
  Schema.Struct({ state: Schema.Literal("error"), error: Schema.String }),
  Schema.Struct({ state: Schema.Literal("needs-permission") }),
]);

export function cfAppPlugin(config: CfAppConfig): Plugin {
  const account = `/accounts/${config.accountId}`;
  const appOf = (cardId: CardId) => readCard(config.cards, cardId, [CF_APP_KIND], CfAppData).data;
  const at = (level: "use" | "control") => (input: { readonly cardId: CardId }) => [
    { ...cardTarget(input.cardId), level },
  ];

  return {
    kind: CF_APP_KIND,
    cards: [
      {
        kind: CF_APP_KIND,
        title: "Worker",
        icon: "cloud",
        summarize(body) {
          const data = Schema.decodeUnknownSync(CfAppData)(body);
          return {
            status: "unknown",
            facts: [
              { label: "Script", value: data.script },
              ...data.hostnames.map((hostname) => ({ label: "Address", value: hostname })),
            ],
          };
        },
      },
    ],
    exposures: {
      kinds: ["worker"],
      desired(card) {
        const data = Schema.decodeUnknownSync(CfAppData)(card.body);
        return data.hostnames.map((hostname) => ({
          hostname,
          target: { kind: "worker", script: data.script },
          offlineFallback: false,
        }));
      },
    },
    ops: {
      deploy: callOp({
        input: Schema.Struct({
          cardId: CardIdSchema,
          module: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_MODULE_CHARS)),
          compatibilityDate: Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/)),
        }),
        output: Schema.Struct({ script: Script }),
        requires: at("control"),
        job: "deploy",
        async run(_context, input) {
          const { script } = appOf(input.cardId);
          const scripts = await config.api.call<ReadonlyArray<{ id: string }>>(
            "GET",
            `${account}/workers/scripts`,
          );
          const isNew = !scripts.some((item) => item.id === script);
          const form = new FormData();
          const metadata = { main_module: "worker.js", compatibility_date: input.compatibilityDate };
          form.append("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }));
          form.append(
            "worker.js",
            new Blob([input.module], { type: "application/javascript+module" }),
            "worker.js",
          );
          await config.api.upload(`${account}/workers/scripts/${script}`, form);
          // The workers.dev address would skip Access. If it cannot be turned off, a new script goes away again.
          try {
            await config.api.call("POST", `${account}/workers/scripts/${script}/subdomain`, {
              enabled: false,
              previews_enabled: false,
            });
          } catch (error) {
            if (isNew) await teardown(script);
            throw error;
          }
          return { script };
        },
      }),
      teardown: callOp({
        input: Schema.Struct({ cardId: CardIdSchema }),
        output: Schema.Struct({}),
        requires: at("control"),
        job: "teardown",
        async run(_context, input) {
          await teardown(appOf(input.cardId).script);
          return {};
        },
      }),
      /** K-1806: the events of the script that match, from Workers Observability. */
      logs: callOp({
        input: Schema.Struct({
          cardId: CardIdSchema,
          text: Schema.String.check(Schema.isMaxLength(200)),
          from: Schema.Int,
          to: Schema.Int,
        }),
        output: LogAnswerSchema,
        requires: at("use"),
        async run(_context, input) {
          const { script } = appOf(input.cardId);
          return searchWorker(config.api.call, config.accountId, script, input);
        },
      }),
      /**
       * K-1807: a Cloudflare tail of the script. The browser opens `url` itself. Known limit: kitshn does not delete the
       * tail; Cloudflare ends it after a few hours. Revisit when a script hits the limit on open tails.
       */
      logs_live: callOp({
        input: Schema.Struct({ cardId: CardIdSchema }),
        output: Schema.Struct({ tailId: Schema.String, url: Schema.String }),
        requires: at("use"),
        async run(_context, input) {
          const { script } = appOf(input.cardId);
          const { id, url } = await startWorkerTail(config.api.call, config.accountId, script);
          if (!url.startsWith("wss://"))
            throw new Error(`Cloudflare sent a tail address that is no wss URL.`);
          return { tailId: id, url };
        },
      }),
    },
  };

  /** A script that is gone already counts as torn down. */
  async function teardown(script: string) {
    try {
      await config.api.call("DELETE", `${account}/workers/scripts/${script}?force=true`);
    } catch (error) {
      if (!(error instanceof CloudflareError && error.status === 404)) throw error;
    }
  }
}
