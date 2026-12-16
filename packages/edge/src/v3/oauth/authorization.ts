import type { Graph, MemberId, PauseMode } from "@kitshn/core";
import { authorizationEndpoint, readResource, READ_SCOPE } from "./discovery.ts";
import { registeredClient } from "./registration.ts";

export interface AuthorizationContext {
  readonly issuer: string;
  readonly key: CryptoKey;
  // Resolved only by the interactive Access handler. No identity from the URL or request body.
  readonly personId: MemberId | null;
  current(): { mode: PauseMode | "disabled"; graph: Graph };
}
export interface ConsentRequest {
  readonly clientId: string;
  readonly allowsRefresh: boolean;
  readonly clientName: string;
  readonly redirectUri: string;
  readonly returnOrigin: string;
  readonly initiatorId: MemberId;
  readonly state: string | null;
  readonly challenge: string;
  readonly scope: typeof READ_SCOPE;
  readonly resource: string;
}
type Result = { ok: true; request: ConsentRequest } | { ok: false; status: number; error: string };
const refuse = (status: number, error: string): Result => ({ ok: false, status, error });

function unavailable(context: AuthorizationContext) {
  const { graph, mode } = context.current();
  if (mode === "disabled") return refuse(404, "disabled");
  if (mode === "lockdown") return refuse(503, "lockdown");
  if (mode !== "off") return refuse(423, "paused");
  const member = context.personId && graph.members.get(context.personId);
  if (!member || member.kind !== "leaf" || member.verifier !== "person")
    return refuse(401, "person_required");
  return null;
}

// This step produces only a consent proposal. Never redirect, persist grants or issue codes here.
export async function prepareConsent(request: Request, context: AuthorizationContext): Promise<Result> {
  const { issuer, personId } = context;
  const url = new URL(request.url);
  if (url.origin + url.pathname !== authorizationEndpoint(issuer) || url.hash)
    return refuse(404, "not_found");
  if (request.method !== "GET") return refuse(405, "method_not_allowed");
  const closed = unavailable(context);
  if (closed) return closed;
  if (!personId) return refuse(401, "person_required");
  if (request.url.length > 16384) return refuse(414, "invalid_request");
  const query = url.searchParams;
  const seen = new Set<string>();
  for (const key of query.keys()) {
    if (seen.has(key)) return refuse(400, "invalid_request");
    seen.add(key);
  }
  if (query.has("request") || query.has("request_uri")) return refuse(400, "invalid_request");
  if (query.get("response_type") !== "code") return refuse(400, "unsupported_response_type");
  if (query.has("response_mode") && query.get("response_mode") !== "query")
    return refuse(400, "invalid_request");
  const clientId = query.get("client_id");
  const redirectUri = query.get("redirect_uri");
  const resource = query.get("resource");
  const challenge = query.get("code_challenge");
  const state = query.get("state");
  if (
    !clientId ||
    !redirectUri ||
    query.get("code_challenge_method") !== "S256" ||
    !challenge ||
    !/^[A-Za-z0-9_-]{43}$/.test(challenge)
  )
    return refuse(400, "invalid_request");
  if (resource !== readResource(issuer)) return refuse(400, "invalid_target");
  if (state !== null && !/^[\x20-\x7e]{1,1024}$/.test(state)) return refuse(400, "invalid_request");
  const scopes = (query.get("scope") ?? READ_SCOPE).split(" ");
  if (
    new Set(scopes).size !== scopes.length ||
    !scopes.includes(READ_SCOPE) ||
    scopes.some((scope) => scope !== READ_SCOPE && scope !== "offline_access")
  )
    return refuse(400, "invalid_scope");
  const client = await registeredClient(clientId, issuer, context.key);
  if (!client || !client.redirectUris.includes(redirectUri)) return refuse(400, "invalid_client");
  if (scopes.includes("offline_access") && !client.allowsRefresh) return refuse(400, "invalid_scope");
  const changed = unavailable(context);
  if (changed) return changed;
  return {
    ok: true,
    request: {
      clientId,
      allowsRefresh: client.allowsRefresh,
      clientName: client.name,
      redirectUri,
      returnOrigin: new URL(redirectUri).origin,
      initiatorId: personId,
      state,
      challenge,
      scope: READ_SCOPE,
      resource,
    },
  };
}
