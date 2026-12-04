# Know who opens your app

Tunnel ingress checks the Access JWT (K-603), so a request reaches an app only through Access. That check does not tell the app who the user is. Access also sends `Cf-Access-Authenticated-User-Email`, but that header is not signed, and anything on the machine that reaches the socket can set it.

An app that needs the user identity verifies the `Cf-Access-Jwt-Assertion` header itself ([validate JWTs](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/)):

1. Get the signing keys from `https://$KITSHN_ACCESS_TEAM_DOMAIN/cdn-cgi/access/certs`.
2. Check the signature and the expiry of the token.
3. Check that `iss` is `https://$KITSHN_ACCESS_TEAM_DOMAIN`.
4. Check that `aud` contains one of the tags in `KITSHN_ACCESS_AUDIENCES`, a comma list. An empty list accepts no token.
5. Read the identity from the verified token: `email`, or `common_name` for a service token.

Where kitshn sets the two variables (K-822):

- A Worker app (`"cf-app"` with `main`) gets both as plain vars at each deploy. A var or secret of the app with the same name wins.
- A Compose app that kitshn builds from source (`build:` in the Compose file, or `build: true` in the recipe) gets both in the environment of `docker compose`. A container sees them only when the Compose file passes them on, for example `KITSHN_ACCESS_AUDIENCES: ${KITSHN_ACCESS_AUDIENCES}`.
- A Compose app with images only does not get them in v3. This is an open gap. Until it closes, set both values in the Compose file by hand.

A tag changes when kitshn makes the Access application again. A running app gets the new tag only with its next deploy.

A card or Room with `public: true` compiles to an Access Bypass policy, and Access sends no JWT for Bypass. On such a site, do not require the token. Treat a request without a token as a visitor with no identity.
