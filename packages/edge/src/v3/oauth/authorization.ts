// What an app asks for when it sends a person to `/oauth/authorize`. This only reads the address. It never redirects:
// anybody can register an app, so a person reads who gets the answer before the browser goes there.
import { appResource, AUTHORIZE_PATH, isAppResource } from "./discovery.ts";
import { registeredCallback, registeredClient } from "./registration.ts";

export interface AuthorizationRequest {
  readonly clientId: string;
  readonly clientName: string;
  readonly allowsRefresh: boolean;
  readonly redirectUri: string;
  readonly state: string | null;
  readonly challenge: string;
}
type Read =
  | { readonly ok: true; readonly request: AuthorizationRequest }
  | { readonly ok: false; readonly message: string };
const refuse = (message: string): Read => ({ ok: false, message });

const MAX_URL = 16_384;

export async function readAuthorization(address: string, issuer: string, key: CryptoKey): Promise<Read> {
  const url = new URL(address);
  if (url.origin + url.pathname !== issuer + AUTHORIZE_PATH || address.length > MAX_URL)
    return refuse("This link of the app is too long or does not belong here.");
  const query = url.searchParams;
  // Two values of one name can mean one thing here and another one in the app.
  if (new Set(query.keys()).size !== [...query.keys()].length)
    return refuse("The app sent the same field twice.");
  const clientId = query.get("client_id") ?? "";
  const redirectUri = query.get("redirect_uri") ?? "";
  const client = await registeredClient(clientId, issuer, key);
  if (client === null)
    return refuse("kitshn does not know this app. Remove the connection in the app and add it again.");
  if (!registeredCallback(client, redirectUri))
    return refuse("The app wants its answer at an address that it did not register.");
  const challenge = query.get("code_challenge") ?? "";
  if (query.get("response_type") !== "code" || (query.get("response_mode") ?? "query") !== "query")
    return refuse("The app asks for a kind of answer that kitshn does not give. It needs the code flow.");
  if (query.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(challenge))
    return refuse("The app does not protect its code. It needs PKCE with S256.");
  if (!isAppResource(query.get("resource"), issuer))
    return refuse(`The app asks for something else than ${appResource(issuer)}.`);
  const state = query.get("state");
  if (state !== null && !/^[\x20-\x7e]{1,1024}$/.test(state))
    return refuse("The app sent a state that kitshn cannot give back.");
  const { name: clientName, allowsRefresh } = client;
  return { ok: true, request: { clientId, clientName, allowsRefresh, redirectUri, state, challenge } };
}

/** Where the browser goes with the answer. Both answers name this kitshn, so an app never mixes up two of them. */
export function answerUrl(
  request: { readonly redirectUri: string; readonly state: string | null },
  issuer: string,
  answer: { readonly code: string } | { readonly error: string },
): string {
  const url = new URL(request.redirectUri);
  for (const [name, value] of Object.entries(answer)) url.searchParams.set(name, value);
  if (request.state !== null) url.searchParams.set("state", request.state);
  url.searchParams.set("iss", issuer);
  return url.href;
}
