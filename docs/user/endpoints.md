# Endpoint cards: call an outside API without its key

An `endpoint` card names an outside https API, such as the Anthropic or OpenAI API. kitshn keeps the API key in a `secret-store` card and adds it to each call. Your machines, agents and people call the API through kitshn and never hold the key.

## How it works

- The card holds a config: the base URL, the store and key name of the API key, the header that carries the key, fixed headers and the allowed methods.
- A caller with `use` on the card calls `/endpoint/<cardId>/<path>` on the admin host. kitshn sends the call to `<baseUrl>/<path>` with the key, and streams the answer back.
- kitshn reads the key as the Member who saved the config. When that Member loses `use` on the store, the endpoint stops. Save the config again to fix it.
- A joined machine with `use` on the card reaches it on its loopback mesh, at `http://<slug>.kitshn.localhost:<port>`. The daemon adds the machine's token.

## Make an endpoint

On the map:

1. Open `+` > New Card, pick `Endpoint`, give it a name such as `Anthropic API`, and create it.
2. In the card panel, fill in the base URL, such as `https://api.anthropic.com`.
3. Turn on "Send an API key from a secret store". Pick the store, the key name, and the header (`x-api-key`, or `authorization` with the prefix `Bearer `).
4. Clear the methods that callers do not need, add fixed headers such as `anthropic-version: 2023-06-01`, and click Save endpoint.

From the CLI, create the card and then save its config with `endpoint.configure`:

```sh
kitshn op card.create '{"kind":"endpoint","roomId":"<roomId>","placeId":null,"body":{"name":"Anthropic API"}}'
kitshn op endpoint.configure '{
  "cardId": "<cardId>",
  "endpoint": {
    "baseUrl": "https://api.anthropic.com",
    "auth": { "storeId": "<storeId>", "key": "ANTHROPIC_API_KEY", "header": "x-api-key" },
    "headers": { "anthropic-version": "2023-06-01" },
    "methods": ["POST"]
  }
}'
```

`endpoint.configure` needs `control` on the endpoint card and `use` on the store. Leave out `auth` for an API with no key, and leave out `methods` to allow `GET`, `HEAD`, `POST`, `PUT`, `PATCH` and `DELETE`.

## Give access

- Give a person, a service token or a machine `use` on the endpoint card.
- To allow the API calls and nothing else, give a `use` Wire with `ops: ["endpoint.proxy"]`.
- A Wire with an approval or a passkey step does not work: a streamed call cannot wait for either.

## Call it

Through the admin host, with a login or a service token:

```sh
curl https://<admin host>/endpoint/<cardId>/v1/messages \
  -H "cf-access-client-id: $ID" -H "cf-access-client-secret: $SECRET" \
  -H "content-type: application/json" -d @request.json
```

On a joined machine, turn on the loopback mesh first (`KITSHN_MESH_PORT=on`, see [the loopback mesh](local-cli.md#reach-your-cards-from-local-tools-kitshn-mesh)). Then run `kitshn mesh` to list the address of each endpoint:

```sh
kitshn mesh
curl http://anthropic-api-7f3a1b.kitshn.localhost:4783/v1/messages \
  -H "content-type: application/json" -d @request.json
```

The slug is the card name as a DNS label, plus the last 6 letters and digits of the card id. When two cards share a slug, the mesh uses the card id. The card panel shows both addresses.

Point an SDK at the mesh address as its base URL. If the SDK insists on an API key, give it any placeholder: kitshn replaces the key header.

## What keeps the key safe

- The key stays in the secret store. No caller, card body or answer holds it, and the map never reads it.
- kitshn drops the caller's own credentials (cookies, `authorization`, Access headers) before the call goes out.
- kitshn follows no redirect, so no other host gets the key. A path cannot leave the base URL.
- The base URL must be a public https host on the default port. kitshn refuses its own hosts, the zones that it manages, private addresses and URLs with a user name, a query or a fragment.
- Only API metadata headers come back (content type, rate limits, request ids). Every upstream response gets a sandbox CSP and `cache-control: no-store`, so it cannot set cookies or act on the admin host.
- kitshn refuses calls from other sites in a browser, WebSockets, and every call while kitshn is paused.
