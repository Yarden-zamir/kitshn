# Library, files and sites

The Worker serves the page and file libraries. [Site releases](deploys.md#site-moves-and-recovery) use a separate revision model. Single files and Sites without a release still use the mutable file prefix. The first release switches a Site to immutable revisions and closes direct file writes. Keep the prefix until those older Sites have a release. [Active Sites](../v3/architecture.md#15-active-sites) share routes and data rules across the edge, machines and local trials.

## Automatic Site addresses

- **sites/isolated-origin** A shared path lets one page act in another page’s origin. Bind one generated Worker to a public static Card, outside the DNS plan. The named receiver verifies the assignment and anonymous access on each request. Keep the claim after purge so a replacement Card cannot take over browser storage. [No-zone release and purge](../../packages/edge/test/v3-site-address.test.ts) · [Generated Worker boundaries](../../packages/edge/src/v3/kernel/site-worker.test.ts).

- **sites/reviewed-drop** Card and inherited Room Wires determine who can view a Site. Publish and Save show that audience and leave Wires unchanged. Keep the destination and audience digest in the original drop. Rebuilding the manifest from the current Room could publish changed files or broaden access after a restart. Check the [interrupted upload](../../packages/ui/src/rooms/drop/static-site.test.ts) and [activation and revocation](../../packages/edge/test/v3-site-address.test.ts).
- **sites/browser-route** Same-zone Worker requests can miss the public route. Changing global fetch routing would also affect origin forwarding. A browser can relay a signed, one-minute receipt from the Site root. Recheck the original caller, provider and active revision before confirming. See the [receipt tests](../../packages/edge/test/v3-site-address.test.ts) and [browser check](../../packages/ui/src/rooms/drop/SiteAddress.test.tsx).

## Active Sites

- **sites/quota-accounting** Counting every row before each create exhausts the free read allowance as a collection grows. SQLite triggers keep initialized counts and upload bytes current across edge, machine and preview writers, including an older writer after rollback. Import replaces collection counts in the same transaction as the rows. The [quota tests](../../packages/edge/test/v3-site-quota.test.ts) measure complete SQLite cursors, including trigger work.

## Pages and files

- **K-1003** The Worker serves the pages and files of kitshn 2 at their old addresses, on `pages.<zone>` and `files.<zone>`, so no link breaks. Only the kitshn admin host may frame a page or a file (`frame-ancestors`), for the previews of K-520.
- **K-1004** The Worker checks each page and file request itself: these hosts have no Access application on the whole host. A public item opens with no login. A private one answers only to a person who holds it. Such a person logs in through an Access application on `pages.<zone>/login`, and a second one on `pages.<zone>/login/passkey` adds the passkey check. Only these two applications prove a visitor there, never the admin application (K-417). Files use the same paths on `files.<zone>`. Traps:
  - Both applications write the one `CF_Authorization` cookie. So each login path checks the token against its own application, and the audience of the token sets the level, never the cookie name. A passkey login wins over a plain one, and the newest token wins in each.
  - A logout at the Access logout URL does not end these logins. "Sign out everywhere" (K-110) does: a token from before it counts as no token.
  - The bootstrap makes the login applications and never changes their policies later (K-1205).
- **K-1102** The Worker serves files at `files.<zone>`, with the checks of K-1004.
- **K-1116** The page library and the file library each have their own host of the zone. A page or a file opens over HTTPS only: plain HTTP gets a 308 to HTTPS. kitshn sends no HSTS, because browsers keep it and the owner cannot take it back.
- **K-1117** R2 keeps two slots of each library item, and the database names the one that serves. For an imported file, `files.publish` writes the inactive slot and then switches the slot, size and content type together. Only one upload can own that slot. A failed upload leaves the existing link and bytes intact. Both the library link and a card hostname read the selected slot.
- **files/first-publication** A one-time approval can publish the first version of an ordinary single-file edge Site. Stage the object under a random key in `site-files/<card>/`, outside all served prefixes. A request may already have resolved the old key, or a rollback may ignore the publication table. Verify the size and SHA-256 and recheck the approval, access and destination synchronously before switching the pointer in `site_file_publications`. Direct replacements write the current object and invalidate prior reviews. Concurrent file changes on the same Card must wait. An interrupted upload is cleaned up by its recorded key on the next write. Deleting all files or purging the Site clears the private prefix. An older Worker or a state export without the pointer cannot serve the new file. Use a Worker and database with the active pointer for recovery. See the [publication tests](../../packages/edge/test/v3-kernel.test.ts).
- **K-1123** For Worker assets, the CLI uses a direct upload session that kitshn opens. A Site uses its own release path.
- **K-1129** A file or a folder that starts with a dot, such as `.git` and `.env`, is never part of a site, from the CLI or from the browser.

## Live sites and the offline page

- **K-1105** A live site of a dev server gets the `Host` header `localhost` toward its origin, because Vite and similar servers refuse other hosts.
- **K-1106** When the origin of a live site or a Compose app is down, visitors who pass Access get the kitshn offline page: status 503 with `Retry-After: 60` and `Cache-Control: no-store`, served from the Worker's static assets with no call to the machine. It has one "Knock again" button, and no animation and no automatic reload.
- **K-1108** An exposure may ask for the offline fallback: while its origin is down, a route of the kitshn Worker answers first and shows the offline page. So a visit to a healthy site never runs the Worker. Custom error rules would do this with no Worker, but the free plan has none. The Worker bundle sets `run_worker_first`, so the route runs before the static assets of the map. Known limit: the reconciler never sets the fallback yet, because the kernel keeps no machine state. Revisit with machine state.

## Domains, icons and login pages

- **K-1111** kitshn publishes only on zones that the owner adds. The zone of `KITSHN_HOST` is the kitshn zone. The bootstrap adds further zones with `KITSHN_ZONES` and checks that the token sees each. kitshn finds the zone of an address by its name. A card may use the apex of a further zone or a name below it.
- **K-1112** A static or Worker deploy takes the site icon from the built files: each `<link rel="icon">` of the entry page, then `/favicon.ico`, then the web manifest icons. The CLI picks it, because only Actions has the bytes. Known limit: kitshn ignores `<base href>`. Revisit when such a site shows the wrong icon.
- **K-1113** A site icon is at most 100 KB and an image by its first bytes. The CLI takes the first candidate of K-1112 that exists and fits.
- **K-1130** No Access application that kitshn makes shows the bare Cloudflare login. Each one shows a kitshn login page with the Cloudflare sign-in box under it. The pages change only what a visitor sees, never who gets in. A login page allows no script, so it cannot hide the sign-in box. The bootstrap makes the pages. They need the token permission "Account > Access: Custom Pages > Edit". Without it, the applications keep the Cloudflare login.

## kitshn 2 rules that v3 still cites

These rules describe kitshn 2. v3 does not follow them. They stay because something still cites them: a kitshn 2 procedure in `docs/operations/`, or a field that v3 carries over from kitshn 2.

- **K-1008** An import adds all past pages of each machine once. Each imported page is private, as a new page, work pages too.
- **K-1101** "Upload" on the map and `kitshn publish` (K-1116) put a file into R2 and a card into the tray. A file is at most 100 MB. A file dropped onto the map lands where it was dropped, in one revision, so it gets the shares of the circles there at once. An `.html` file becomes a page, and a folder becomes a folder site (K-1129). A drop into a public circle asks first.
- **K-1104** A live site is a local server of a machine, shared through the tunnel of the machine at `<name>.<zone>`. `kitshn expose` or `kitshn_expose` adds it, and `kitshn unexpose` removes it. kitshn makes its card, DNS record and ingress only when nothing else uses the address, and its DNS record and ingress only after its Access application exists. It is live only: when the machine is off, the site is off. `--time` gives the card an end time (K-212), and `--circle` places it by the rules of an agent upload (K-1116).
