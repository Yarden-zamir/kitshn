# Limit what visitors write

A visitor of an [Active Site](active-sites.md) is anybody who is no Member: whoever opens a public Site without a login, and [anyone who signs in](active-sites.md#let-anyone-sign-in). Three settings of the Site say how much they can write. Members have no such limits.

```ts
site({
  output: "public",
  collections: { guestbook: {} },
  visitorLimits: { perMinute: 30, perVisitorPerDay: 200, perDay: 2000 },
});
```

| Setting | What it limits | When you set nothing |
| --- | --- | --- |
| `perMinute` | Writes of one visitor in a minute, for each kind of write. | 30 |
| `perVisitorPerDay` | Writes of one visitor in a day | 200 |
| `perDay` | Writes of all visitors together in a day | 2,000 |

Each takes a number up to 1,000,000, or `false` for no limit. A day ends at midnight UTC.

- **What counts.** Rows, shared state, keys, uploads, hooks and notifications, and changing or deleting any of them. Each of these is one kind of write. For the day, only what the Site accepted counts, and an upload is one write whatever its size. An upload that breaks off can count too, because it takes a place in the Site first. Reading, named queries, live updates and signing out never count. An inbound webhook has its own `rateLimit`.
- **Who is one visitor.** Without a login, a network address (one IPv6 /64 counts as one). So people behind one connection, such as an office or a school, share `perMinute` and `perVisitorPerDay`. For an event with many people in one place, raise both. With a login, each person counts alone. The Site stores no address for this: only a code that changes every day. It counts the first 5,000 visitors of a day one by one. Later ones count for `perDay` only.
- **Your own gateway.** An nginx or Caddy [gateway](deploy-app.md#serve-an-app-only-on-the-lan) names the address of the connection to the Site. Caddy has to be 2.7 or newer. With an older one, all visitors without a login count as one. If another proxy stands in front of it, such as a DNS name that Cloudflare proxies, all visitors come from the addresses of that proxy and share its limits. Tell your gateway to believe that proxy: `set_real_ip_from` with `real_ip_header` in nginx, or `trusted_proxies` with `client_ip_headers` in Caddy. A Site behind the Cloudflare Tunnel needs nothing.
- **A Site on a `lanPort`.** kitshn passes that [port](places.md) on as it is, so a visitor there can name any address. Only `perDay` holds for people without a login.
- **What a refused visitor gets.** Status 429 with `Retry-After`, and a message that names the setting and its value.
- **See and change them.** On the map, open the Site, then **Active Site** and **Visitors**. The values stand there also when nobody changed them, with the writes of today for a Site on Cloudflare. In a terminal, `kitshn show board` and `kitshn limits board` print them, and `kitshn limits board --per-day 10000 --per-visitor off` changes them. If the recipe sets features of the Site, put the limits there, because the next deploy replaces what you set on the map.
- **Limits of a route.** A `createRateLimit` of a collection, or a `rateLimit` of a hook or of notify, takes the place of `perMinute` there. `false` in one of these does not turn off `perMinute`. The two limits for a day hold in every case.
- **Why a day has a limit.** The free plan of Cloudflare writes 100,000 rows a day for all of your kitshn. A new row takes about 6 of them, with its count, and more with indexes or an event handler. Without `perDay`, visitors of one Site can use up what the others need, and kitshn too.
- **A Site on a machine** counts on its disk. kitshn runs its hooks and notifications and counts those apart, with the same limits.

## Limits that you cannot change

These hold on every Site beside your three settings, so that one visitor cannot fill the Site for the others.

| What | Limit |
| --- | --- |
| Uploads with recovery that run at once | 4 for one visitor, 24 for the Site |
| Actions with recovery in 7 days | 1,000 for one visitor, 20,000 for the Site |
| Live connections | 100 for all people without a login together, 10 for one person with a login, 200 for the Site |
| `rateLimit` of a hook, a webhook or notify, and `createRateLimit` of a collection | All visitors together get ten times the number that you set for one |

A login of a Member counts here like any other. Without a login, one visitor is a network address, as above.
