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
- A Compose app gets both in every service, with no line in the Compose file. A native `service` app gets them in its process env. This is true for an app with images only and for an app that kitshn builds from source. A value that a service sets itself wins.
- kitshn reads the values when the deploy starts. When the Access application of the card does not exist yet, that deploy gets neither value. Deploy again to get them.

A tag changes when kitshn makes the Access application again. A running app gets the new tag only with its next deploy.

A card that the built-in Member `everyone` views (a full-level `view` Wire of `everyone` on the card or a Room above it) compiles to an Access Bypass policy, and Access sends no JWT for Bypass. On such a site, do not require the token. Treat a request without a token as a visitor with no identity.

## Know that a call came from your Site's hook

While an Active Site hook may call the card, kitshn also sets `KITSHN_HOOK_CLIENT_ID` in the same places as the two variables above. It is the Access client ID of the card's hook token (`kitshn hook <cardId>`). A request whose verified service token has `common_name` equal to that value came through a Site hook. A client ID is no secret.

- The token is shared by every Site whose hook calls the card, and any Member with outright `use` on the card (for `site.configure` and `site.hook`) who controls a Site can add one. On each call the Worker also sends `X-Kitshn-Site` (the sending Site card) and `X-Kitshn-Envelope` (`kitshn` or `raw`). A visitor sets neither. A Site with `envelope: "raw"` lets its visitors choose the whole body, so trust the `kitshn` envelope only when `X-Kitshn-Envelope` is `kitshn`, and check `X-Kitshn-Site` when only some Sites may call.
- kitshn makes the token in the first reconcile after a Site hook names the card. The first deploy of a new target, including each new PR preview, comes before that, so it has no value and the receiver refuses hook calls (a `queue` hook keeps retrying). After the Site deploy, once kitshn has reconciled, deploy the target again to get it. Known limit: kitshn does not yet refresh the env of a running app.
- When no hook calls the card any more, or kitshn is paused, the next deploy or rollback leaves the variable out, so the receiver refuses hook calls again. If a target was deployed during a Pause, deploy it again after the Pause ends.
- `kitshn try` sets no Access values, so a receiver that verifies Access refuses its local calls. Test the envelope handling without Access locally, as the example receivers do.
