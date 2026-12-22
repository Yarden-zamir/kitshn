// The rules of a Cloudflare Tunnel, as `cf_objects` keeps them and as the API answers them.
import { Option, Schema } from "effect";
import type { CloudflaredRule } from "./plan.ts";

const RuleFields = {
  path: Schema.optionalKey(Schema.String),
  service: Schema.String,
  // Every other setting of cloudflared stays in the value, so a rule that kitshn did not make keeps working.
  originRequest: Schema.optionalKey(
    Schema.StructWithRest(
      Schema.Struct({
        access: Schema.optionalKey(
          Schema.Struct({
            required: Schema.optionalKey(Schema.Boolean),
            teamName: Schema.String,
            audTag: Schema.Array(Schema.String),
          }),
        ),
      }),
      [Schema.Record(Schema.String, Schema.Json)],
    ),
  ),
};
const decodeRule = Schema.decodeUnknownOption(Schema.Struct({ hostname: Schema.String, ...RuleFields }));
/** The host rules of an ingress list; the catch-all has no hostname, so it stays out. */
export const rulesOf = (ingress: unknown): CloudflaredRule[] | null =>
  Array.isArray(ingress) ? ingress.flatMap((rule) => Option.toArray(decodeRule(rule))) : null;

/**
 * The answer of `GET /accounts/{account_id}/cfd_tunnel/{tunnel_id}/configurations`. The API documents `config` and
 * `ingress` as optional: a tunnel that nobody configured serves nothing.
 */
const decodeTunnel = Schema.decodeUnknownOption(
  Schema.Struct({
    source: Schema.optionalKey(Schema.Literals(["cloudflare", "local"])),
    config: Schema.optionalKey(
      Schema.NullOr(
        Schema.Struct({
          ingress: Schema.optionalKey(
            Schema.Array(Schema.Struct({ hostname: Schema.optionalKey(Schema.String), ...RuleFields })),
          ),
          originRequest: RuleFields.originRequest,
        }),
      ),
    ),
  }),
);

/**
 * The rules that a tunnel serves now. null: kitshn cannot write them back as they are, because a file on the machine
 * holds them, one serves every hostname, or the answer is not what Cloudflare documents.
 */
export function liveRules(answer: unknown): CloudflaredRule[] | null {
  const tunnel = Option.getOrNull(decodeTunnel(answer));
  if (tunnel === null || tunnel.source === "local") return null;
  const rules: CloudflaredRule[] = [];
  for (const { hostname = "", path, service, originRequest } of tunnel.config?.ingress ?? []) {
    if (hostname === "" || hostname === "*") {
      // The client writes its own catch-all, which serves nothing either.
      if (path || !service.startsWith("http_status:")) return null;
      continue;
    }
    // A write drops the settings of the whole tunnel, so each rule takes them along.
    const origin = { ...tunnel.config?.originRequest, ...originRequest };
    // No audience means every visitor of the team, which a kept check cannot say.
    if (origin.access?.required && origin.access.audTag.length === 0) return null;
    rules.push({
      hostname,
      ...(path ? { path } : {}),
      service,
      ...(Object.keys(origin).length === 0 ? {} : { originRequest: origin }),
    });
  }
  return rules;
}
