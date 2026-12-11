# Proxy cards: call an outside API without its key

A card with the `proxy` capability names an outside https API, such as the Anthropic or OpenAI API. kitshn keeps the API key as a secret, on the proxy card itself or on a vault card that it uses, and adds it to each call. Your machines, agents and people call the API through kitshn and never hold the key.

## How it works

- The proxy config holds the base URL, the name of the secret, the header that carries it, fixed headers and the allowed methods. The secret is a key of the proxy card itself, or of the card that its `uses` link names.
- A caller with `use` on the card calls `/proxy/<cardId>/<path>` on the admin host. kitshn sends the call to `<baseUrl>/<path>` with the key, and streams the answer back.
- kitshn reads the key as the Member who saved the config. When that Member loses `secrets.read.<KEY>` (or full `control`) on the card that holds the key, the proxy stops. Save the config again to fix it.
- A joined machine with `use` on the card reaches it on its loopback mesh, at `http://<slug>.kitshn.localhost:<port>`. The daemon adds the machine's token.

## Make a proxy

On the map:

1. Open `+` > New Card, pick `Proxy`, give it a name such as `Anthropic API`, and create it.
2. In the card panel, fill in the base URL, such as `https://api.anthropic.com`.
3. Turn on the API key. Pick the card that holds it (`This card` keeps it on the proxy card itself), the key name, and the header (`x-api-key`, or `authorization` with the prefix `Bearer `). Saving needs `secrets.read.<KEY>` (or full `control`) on that card.
4. Clear the methods that callers do not need, add fixed headers such as `anthropic-version: 2023-06-01`, and save.

From the CLI, keep the key on the proxy card itself:

```sh
kitshn op card.create '{"name":"Anthropic API","roomId":"<roomId>","placeId":null,"capabilities":{"proxy":{"baseUrl":"https://api.anthropic.com"}}}'
printf %s "$ANTHROPIC_API_KEY" | kitshn vault set <cardId> ANTHROPIC_API_KEY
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

`proxy.configure` needs `control` on the proxy card and `secrets.read.<KEY>` (or full `control`) on the card that holds the key. Leave out `auth` for an API with no key, and leave out `methods` to allow `GET`, `HEAD`, `POST`, `PUT`, `PATCH` and `DELETE`.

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

On a joined machine, the loopback mesh is on by default (see [the loopback mesh](local-cli.md#reach-your-cards-from-local-tools-kitshn-mesh)). Run `kitshn mesh` to list the address of each proxy:

```sh
kitshn mesh
curl http://anthropic-api-7f3a1b.kitshn.localhost:4783/v1/messages \
  -H "content-type: application/json" -d @request.json
```

The slug is the card name as a DNS label, plus the last 6 letters and digits of the card id. When two cards share a slug, the mesh uses the card id. The card panel shows both addresses.

Point an SDK at the mesh address as its base URL. If the SDK insists on an API key, give it any placeholder: kitshn replaces the key header.

## Call it from a Compose container

A Compose app gets its own mesh socket at `$KITSHN_MESH_SOCKET` (`/run/kitshn/mesh.sock`). kitshn binds its folder read-only into every container of the app at `/run/kitshn`, so the app needs no Compose change, no host network and no credential.

Name the proxy cards in the recipe, by card id (at most 10):

```ts
export default defineApp(compose({ proxies: ["card-7f3a1b"] }));
```

Each deploy links the app's card to them with `uses`, and unlinks a proxy that the list drops. The deployer (the repo in GitHub Actions) must call each proxy itself, with `use` and `proxy.call` and no approval or passkey step, or the deploy fails before anything changes. A preview card gets no proxies, because it runs pull request code. A card that is itself a proxy names none: its `uses` link names its vault.

The socket reaches only the proxy cards that the app's card links with `uses`, and only while the machine holds `use` on them with no approval or passkey step. It reaches no other card, no peer of the loopback mesh and no route of kitshn.

Name the proxy by its slug (or card id) in the path or in the Host:

```sh
curl --unix-socket "$KITSHN_MESH_SOCKET" http://unix/anthropic-api-7f3a1b/v1/messages \
  -H "content-type: application/json" -d @request.json
curl --unix-socket "$KITSHN_MESH_SOCKET" http://anthropic-api-7f3a1b.kitshn.localhost/v1/messages \
  -H "content-type: application/json" -d @request.json
```

- `GET /` lists the proxies that the socket reaches now.
- A proxy that the card does not link, or that the machine cannot call, answers `403`.
- When the `uses` link or the machine's Wire goes, the next call answers `403`. The container keeps running.
- The daemon drops the `cf-*` and `x-kitshn-*` headers of the container and adds the machine's token.
- `POST /_kitshn/event` sends a signal of the app as an event of its card ([events](events.md#signals-from-a-compose-app)). Every Compose app has the socket for this, also with no proxy.
- Known limit: the socket is a Unix socket on the machine, so Docker Desktop on macOS and Windows may not pass it into a container.

## What keeps the key safe

- The key stays a secret of its card. No caller, config or answer holds it, and the map never reads it.
- kitshn drops the caller's own credentials (cookies, `authorization`, Access headers) before the call goes out.
- kitshn follows no redirect, so no other host gets the key. A path cannot leave the base URL.
- The base URL must be a public https host on the default port. kitshn refuses its own hosts, the zones that it manages, private addresses and URLs with a user name, a query or a fragment.
- Only API metadata headers come back (content type, rate limits, request ids). Every upstream response gets a sandbox CSP and `cache-control: no-store`, so it cannot set cookies or act on the admin host.
- kitshn refuses calls from other sites in a browser, WebSockets, and every call while kitshn is paused.
