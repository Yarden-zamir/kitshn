# Proxy cards: call an outside API without its key

A card with the `proxy` capability names an outside https API, such as the Anthropic or OpenAI API. kitshn keeps the API key as a secret, on the proxy card itself or on a vault card that it uses, and adds it to each call. Your machines, agents and people call the API through kitshn and never hold the key.

## How it works

- The proxy config holds the base URL, the secret headers (`auth`), fixed headers, the allowed methods and optional route `rules`. Each secret is a key of the proxy card itself, or of the card that its `uses` link names.
- A caller with `use` on the card calls `/proxy/<cardId>/<path>` on the admin host. kitshn sends the call to `<baseUrl>/<path>` with the key, and streams the answer back.
- kitshn reads the key as the Member who saved the config. When that Member loses `secrets.read.<KEY>` (or full `control`) on the card that holds the key, the proxy stops. Save the config again to fix it.
- A joined machine with `use` on the card reaches it through its daemon: on the loopback mesh at `http://<slug>.kitshn.localhost:<port>`, or on the daemon's link socket. The daemon adds the machine's token.
- A caller off the mesh, such as a hosted service, can call it with an issued token at `/join/proxy/<cardId>/<path>`. See [Call it from outside kitshn](proxies.md#call-it-from-outside-kitshn).

## Make a proxy

On the map:

1. Open `+` > Something else, pick `Proxy`, give it a name such as `Anthropic API`, and create it.
2. In the card panel, fill in the base URL, such as `https://api.anthropic.com`.
3. Turn on the API key. Pick the card that holds it (`This card` keeps it on the proxy card itself), the key name, and the header (`x-api-key`, or `authorization` with the prefix `Bearer `). Saving needs `secrets.read.<KEY>` (or full `control`) on that card.
4. Clear the methods that callers do not need, add fixed headers such as `anthropic-version: 2023-06-01`, and save.

### Configure a proxy from the CLI

`card.create` makes an empty proxy card: its `proxy` config is `{}`. Only `proxy.configure` writes the base URL and the key, because only it checks that you may read the key. A proxy card has no machine placement, so leave out `placeId`.

Keep the key on the proxy card itself. After `card.create`, replace `<cardId>` with the id from the response.

```sh
kitshn op card.create '{"name":"Anthropic API","roomId":"<roomId>","capabilities":{"proxy":{}}}'
printf %s "$ANTHROPIC_API_KEY" | kitshn vault set '<cardId>' ANTHROPIC_API_KEY
kitshn op proxy.configure '{
  "cardId": "<cardId>",
  "proxy": {
    "baseUrl": "https://api.anthropic.com",
    "auth": { "key": "ANTHROPIC_API_KEY", "header": "x-api-key" },
    "headers": { "anthropic-version": "2023-06-01" },
    "methods": ["POST"]
  }
}'
```

To read the key from a shared vault card instead, add `"vaultId": "<vault cardId>"` next to `proxy`: kitshn links the proxy to that card with `uses`.

`proxy.configure` needs `control` on the proxy card and `secrets.read.<KEY>` (or full `control`) on the card that holds each key. Leave out `auth` for an API with no key, and leave out `methods` to allow `GET`, `HEAD`, `POST`, `PUT`, `PATCH` and `DELETE`.

### Several secret headers

Some APIs need more than one secret header, such as a key and an organization id. Give `auth` a list of up to 4 headers. Every key comes from the same card: the proxy card, or its vault.

```json
"auth": [
  { "key": "OPENAI_API_KEY", "header": "authorization", "prefix": "Bearer " },
  { "key": "OPENAI_ORG", "header": "openai-organization" }
]
```

A single object, as in the first example, still works.

### Limit the routes

`methods` allows a method on every path. To allow less, add `rules`: up to 32 rules, each with its own `methods` and one `path`.

```json
"rules": [
  { "methods": ["POST"], "path": "/v1/messages" },
  { "methods": ["GET"], "path": "/v1/models/*" }
]
```

- A `path` without `/*` matches that path only. `/v1/models/*` matches `/v1/models` and every path below it, by whole segments: it does not match `/v1/models-old`.
- A call must match one rule with both its method and its path. With `rules`, a call that matches none gets `403`.
- kitshn checks the final upstream path, after it joins the base URL and the caller's path. It refuses `%2f`, `%5c`, `;`, and any segment that starts with `.`, such as `/..` or `/.env`.

### Return more response headers

kitshn returns only API metadata headers, such as the content type, rate limits and request ids. To return another header, such as `x-request-cost`, add it to `exposeHeaders`. The list only adds headers. kitshn always refuses headers that act on the admin host, such as `set-cookie`, `location`, `refresh`, `link`, `content-security-policy`, `access-control-*`, `strict-transport-security`, `clear-site-data`, `www-authenticate`, `nel`, `report-to`, `reporting-endpoints`, `alt-svc` and `service-worker-allowed`.

## Give access

- Give a person, a service token or a machine `use` on the proxy card.
- To allow the API calls and nothing else, give a `use` Wire with `ops: ["proxy.call"]`.
- A Wire with an approval or a passkey step does not work: a streamed call cannot wait for either.

## Call it

Through the admin host, with a login or a service token:

```sh
curl https://<admin host>/proxy/<cardId>/v1/messages \
  -H "cf-access-client-id: $ID" -H "cf-access-client-secret: $SECRET" \
  -H "content-type: application/json" -d @request.json
```

On a joined machine, the loopback mesh is on unless the map or `KITSHN_MESH_PORT=off` turns it off (see [the loopback mesh](remote.md#reach-your-cards-from-local-tools-kitshn-mesh)). Run `kitshn mesh` to list the address of each proxy:

```sh
kitshn mesh
curl http://anthropic-api-7f3a1b.kitshn.localhost:4783/v1/messages \
  -H "content-type: application/json" -d @request.json
```

The slug is the card name as a DNS label, plus the last 6 letters and digits of the card id. When two cards share a slug, the mesh uses the card id. The card panel shows both addresses.

Point an SDK at the mesh address as its base URL. If the SDK insists on an API key, give it any placeholder: kitshn replaces the key header.

### Who on the machine reaches the mesh

The mesh adds the machine's token, so anyone who reaches it can spend the proxy. `kitshn status` shows what protects it:

- **Blocks other OS users**: on Linux, the daemon matches each connection to its OS user and refuses other users.
- **Other OS users not checked**: on macOS and Windows, any local user reaches the mesh. Turn it off on a shared machine.

Neither mode separates processes of your own OS user, such as an agent that runs as you. To contain an agent, run it as its own OS user or in a container, or turn the mesh off on the map.

`kitshn mcp` gives an agent the tools `local_mesh_list` and `local_mesh_fetch`. They use the daemon's link socket when it is there, so they work with the mesh off. An agent that runs with `KITSHN_ATTEST` or `KITSHN_ATTEST_FILE` gets neither tool, because both add the machine's token.

## Call it from a Compose container

Name up to ten proxy cards in `proxies`, as a list or as a map from an alias to a card id:

```ts
import { compose, defineApp } from "kitshn";

// Call each proxy by its slug or card id.
export default defineApp(compose({ proxies: ["card-7f3a1b"] }));
```

With a map, each alias also gets its own variable, `KITSHN_MESH_PROXY_<ALIAS>`:

```ts
import { compose, defineApp } from "kitshn";

export default defineApp(compose({ proxies: { anthropic: "card-7f3a1b", openai: "card-9c2d4e" } }));
```

An alias starts with a letter and uses letters, digits and `_`. Two aliases may not differ only in case. `kitshn check` lists each proxy and its variable.

Each container gets these variables:

| Variable                    | What it is                                                                                                   |
| --------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `KITSHN_MESH_URL`           | An HTTP base URL. Call a proxy at `$KITSHN_MESH_URL/<slug or card id>/<path>`.                               |
| `KITSHN_MESH_PROXY_<ALIAS>` | The base URL of one proxy of a map, such as `KITSHN_MESH_PROXY_ANTHROPIC`.                                   |
| `KITSHN_MESH_SOCKET`        | The Unix socket `/run/kitshn/mesh.sock`, for proxies and [app events](events.md#signals-from-a-compose-app). |

```sh
curl "$KITSHN_MESH_PROXY_ANTHROPIC/v1/messages" \
  -H "content-type: application/json" -d @request.json
```

Each deploy replaces the app’s proxy links (`uses`). The deployer and the machine both need `use` with `proxy.call` without an approval or passkey. Previews get no proxies. A proxy card reserves `uses` for its vault.

### How the container reaches kitshn

- **Linux:** the deploy adds a small service named `kitshn-mesh` to each network of the project. It forwards `http://kitshn-mesh:4783` to a proxies-only socket of the daemon. Your Compose file may not name a service `kitshn-mesh` or mount `/run/kitshn` itself.
- **macOS and Windows:** Docker Desktop cannot share a host Unix socket, so the daemon opens a loopback port for the card. `KITSHN_MESH_URL` is `http://host.docker.internal:<port>/<secret>`. The secret is random, changes when the daemon restarts, and never leaves the machine. The daemon closes the port when the app stops, moves or kitshn pauses. The deploy log masks the secret.

The Unix socket still works where Docker allows it. Call a linked proxy by slug or card id in the path or Host header:

```sh
curl --unix-socket "$KITSHN_MESH_SOCKET" http://unix/anthropic-api-7f3a1b/v1/messages \
  -H "content-type: application/json" -d @request.json
```

`GET /` lists available proxies. Missing links or access give `403` on the next call.

### Socket access

The daemon mounts the socket folder read-only. It drops `cf-*`, `x-kitshn-*`, `authorization` and `cookie` headers before it adds a short-lived signature that names the card. kitshn checks that the card still links to the proxy and that the Member who linked it may still call it. The socket cannot reach other mesh peers.

## Call it from outside kitshn

A service that cannot join kitshn, such as a hosted tool, can call a proxy with an issued token. The token works for that proxy only and cannot sign in or call other operations.

1. Run `kitshn op proxy.issue_token` with the proxy card id, a name, and an optional `expiresInDays` (30 days by default, at most 365 days; you can renew by issuing a replacement token).
2. Copy the token from the answer. kitshn shows it once and never again.
3. Call `https://<admin host>/join/proxy/<cardId>/<path>` with the token in `Authorization: Bearer`, `x-api-key` or `x-goog-api-key`.

```sh
curl https://<admin host>/join/proxy/<cardId>/v1/messages \
  -H "authorization: Bearer $KITSHN_PROXY_TOKEN" \
  -H "content-type: application/json" -d @request.json
```

Issuing needs `control` on the proxy card and `use` with `proxy.call`, without an approval or passkey. Each token is a Member with its own `use` Wire on the map. It appears in History and expires with its Wire. It can carry narrower `rules` than the proxy.

To stop a token, run `kitshn op proxy.revoke_token` or delete its Member on the map. A revoked, expired or paused token gets `403`, the same answer as a wrong token. kitshn refuses calls from other sites in a browser.

## What keeps the key safe

- The key stays a secret of its card. No caller, config or answer holds it, and the map never reads it.
- kitshn drops the caller's own credentials before the call goes out: cookies, `authorization`, `x-api-key`, `x-goog-api-key`, Access headers, `x-kitshn-*`, method-override headers, and any header that holds a kitshn proxy token.
- kitshn follows no redirect, so no other host gets the key. A path cannot leave the base URL.
- The base URL must be a public https host on the default port. kitshn refuses its own hosts, the zones that it manages, private addresses and URLs with a user name, a query or a fragment.
- Only API metadata headers and your `exposeHeaders` come back. Every upstream response gets a sandbox CSP and `cache-control: no-store`, so it cannot set cookies or act on the admin host.
- kitshn refuses calls from other sites in a browser, WebSockets, and every call while kitshn is paused.
