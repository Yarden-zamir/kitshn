# Active Sites

An Active Site is a `site` card with a small backend at `/_kitshn/*` on its own host. A page gets shared state, rows, read-only SQL, file uploads, live updates, hooks to your machines and op buttons. Use plain HTML and JavaScript or build a typed React app. You run no server, and your visitors make no account.

## How it works

- Each `site` card with Active Site features gets one SQLite database: a Durable Object (`SiteDO`) on `place-edge`, or `site.db` on the disk of its machine. A plain static site gets none. A page works the same at both places. kitshn runs the hooks, op buttons, notifications and crons of both, so a site on a machine needs the connection to kitshn for them (see [an Active Site on a machine](places.md#an-active-site-on-a-machine)).
- For plain HTML, import one module from the Site host with `import kitshn from "/_kitshn/sdk.js"`. For a bundled client, see [React, Vite and TypeScript](active-sites.md#react-vite-and-typescript).
- Cloudflare Access signs people in, as on every kitshn card. The Wires of the card decide the level of each caller: `view`, `use` or `control`.
- A caller is a principal. When an identity Member (an account) holds your email login and your phone token, both leaves are the same principal. Rows that you add on your phone are yours on your laptop too, and `:me` in a query is the same.
- The built-in Member `everyone` stands for anonymous visitors:
  - `everyone` with `view`: anyone can read public data and submit rows where `rules.create` is `"view"`. For writes that need `use`, Members with a `use` Wire sign in at `/_kitshn/login`. `kitshn.login()` sends them there. A Wire that needs a passkey, such as the owner's Wire on the Room kitshn, also needs a passkey login: `/_kitshn/login` sends such a writer on to `/_kitshn/login/passkey`. A passkey login lasts 24 hours for the site's own routes (op buttons whose target Wire needs a passkey still require `/op/passkey` on the map). `kitshn.logout()` (`/_kitshn/logout`) signs out.
  - A Wire to **Anyone who signs in** (`all:signed-in`): each verified login holds its level, with or without a Member. See [Let anyone sign in](active-sites.md#let-anyone-sign-in).
  - `everyone` with `use`: anyone writes. An anonymous visitor has no principal, so `author` rules and personal keys (`kv/me/*`) never match them.
  - No `everyone` Wire: the whole host is private behind Access.
- `kitshn deploy` stages the files and activates the Active Site fields with the same release. A recipe with no Active Site field leaves the config of the card as it is.
- A new collection row and its `site.submitted` event share one transaction, and so do a finished upload and its `site.uploaded` event. A successful write confirms the row or the file. [Event handlers](events.md#work-on-an-uploaded-file) run separately.
- If delivery to the kernel stops, the site retries with the original event ID and time. For a site on a machine, the time of the event is when it arrives at kitshn. If the event budget runs out, the site resumes at midnight UTC. Local previews publish neither event.
- `kitshn try` runs the same routes on your computer with local data. See [Try it locally](active-sites.md#try-it-locally).

## The recipe

For a client router, set `spa: true` to serve `index.html` on document navigations after a file and directory miss. If the build prerenders the home page, use `spa: { fallback: "__spa-fallback.html" }` with the generated shell. A prerendered home page can hydrate with the wrong content on a deep link. Keep asset URLs rooted at `/`. Everybody who opens or shares a deep link gets the page, also a chat that makes a preview, a monitor and `curl`. The same holds when a service worker of the app passes the request on with `fetch(event.request)`. Requests for missing scripts and API paths still fail, and so does `fetch(event.request.url)`, because it looks like a call of a script. Replace catch-all `200` rewrites in `_redirects` with the recipe setting.

Edge Sites now honor explicit SPA settings on new releases. Machine Sites that previously returned HTML for missing scripts now return 404. Public revisioned edge files and private edge assets support conditional GET and HEAD with `If-None-Match`. Browsers can store private assets (`private, no-cache`). The host checks access before each reuse. Shared caches cannot store them. Read `X-Kitshn-Release` on a same-origin document request to identify the serving revision.

Put the features on `site()` next to `output`. Every field is optional.

| Field | Route | What it gives |
| --- | --- | --- |
| `state: true` | `/_kitshn/state` | One shared JSON document. Readers need `view` and writers need `use`. |
| `kv: true` | `/_kitshn/kv/<key>`, `/_kitshn/kv/me/<key>` | Shared keys are readable with `view` and writable with `use`. Personal keys require sign-in and `use`. For editor-only writes, use a collection with `control` write rules. |
| `visitorChoices: true` | `/_kitshn/live?table=<id>` | Visitors at one table share temporary picks. Each tab controls its own pick. |
| `live: true` | `/_kitshn/live` | Live updates include presence. Connected viewers, including anonymous visitors on a public Site, can see the names and IDs of signed-in participants. Leave live updates off if those identities must stay private. |
| `collections` | `/_kitshn/data/<name>` | JSON rows with row rules, filters, sorts and pages. |
| `queries` | `/_kitshn/query/<name>` | Named read-only SQL over the tables `rows`, `kv` and `uploads`. |
| `uploads` | `/_kitshn/uploads` | Files in R2, served with a sandbox CSP and byte ranges. |
| `hooks` | `/_kitshn/hook/<name>` | Calls to a card or an external URL, now (`sync`) or through a retry queue (`queue`). |
| `ops` | `/_kitshn/op/<name>` | Buttons that run one op on one card as the caller. |
| `inbound` | `/_kitshn/in/<name>` | Webhooks from servers that write a row or a shared key. |
| `notify` | `/_kitshn/notify` | Web Push to fixed Members. |
| `crons` | none | Scheduled calls of a hook (UTC). |
| `contact` | none | An email address or an `https://` link that a person reads [while sign-in is closed](active-sites.md#let-anyone-sign-in). It turns no feature on. |
| `visitorLimits` | none | How much people who are no Members can write. The defaults hold while you set nothing. See [Limit what visitors write](visitor-limits.md). |

For owner-only editing, check who actually holds `control`, including inherited grants. A collection with `rules: { read: "view", create: "control", update: "control", delete: "control" }` allows all controllers to edit. Hiding the editor does not restrict writes. Test a valid same-origin write on a test Site. A signed-out visitor should get 401, a signed-in reader without permission should get 403 or a passkey challenge, and an authorized controller should succeed.

Run `kitshn check` to see each named query’s required level. It defaults to `view`. Collection rules do not filter named SQL. Use `collection.list` for scoped rows. A query that accepts `:me` must use it in its own SQL to restrict results.

Collections accept arbitrary JSON objects unless you declare a `shape`. For example, this collection requires a title and permits a completion flag.

```ts
const tasks = {
  shape: {
    fields: {
      title: { type: "string" },
      done: { type: "boolean", optional: true },
    },
  },
} as const;
```

Use `collections: { tasks }` in the Site recipe. A shape accepts up to 64 fields of type `string`, `number` or `boolean`. A field can be absent with `optional: true` and can hold null with `nullable: true`. Set `allowExtra: true` on the shape to allow other fields. A merge patch removes a field when you set it to null. Removing a required field fails, even when it allows null. Set a required nullable field to null at creation or import.

Kitshn checks existing rows before applying a shape. A large collection can require a full scan. Fix incompatible rows under the old rules and retry. Creates, merged patches, inbound writes and imports must match the declared shape. An invalid row stops the entire import. Collection access rules still apply.

`kitshn check` checks the fields with the same schema as the Worker, plus the rules that need no map: a cron names a hook of the site, an inbound webhook writes a collection of the site, and a kv target needs `kv: true`. The Worker checks the rest when planning and activating a release or running `site.configure`. It checks that each card, store and Member exists.

`site.configure` needs `control` on the site. A hook needs `use` on its target for both configuration and `site.hook`. Each secret it reads requires `control` for `secrets.read.<KEY>`. Delivery runs unattended, so these permissions must work without an Ask or passkey each time. Under a share with several approvals, people [approve a hook or webhook once](approval-details.md#the-hooks-webhooks-and-buttons-of-a-site) instead. Inbound webhooks also require permission to read each configured secret. For an op button, `site.configure` checks `use` on the target card. At each press, the Member who configured it must hold its op without an Ask or passkey. A delivery or button stops when that Member loses the access. A release needs the same grants. Missing grants fail the deploy (exit 1). If a Wire carries `asks`, the deploy waits for approval (exit 3) before publishing files. Use the **Active Site** tab of a `site` card to edit row rules and indexes. Set collection limits in the recipe or with `site.configure`.

To share temporary picks, enable **Visitor choices** on the Active Site tab or set `visitorChoices: true` in your Site recipe. A visitor needs VIEW. Use one fixed 32-character lowercase hexadecimal table ID to put everyone on the Site at the same table, as the [lunch picker](https://kitshn.com/install/lunch.html) does. For separate tables, generate a random ID for each and share it in the link’s fragment. Open the table WebSocket from the Site’s own origin. A table ID groups visitors and grants no access.

On join, change or departure, each tab receives `{"type":"table","self":"…","players":[{"id":"…","choice":0}]}`. Send `{"type":"pick","choice":2}` to change your own number. Choices range from 0 to 255, start at 0 and disappear on disconnect. Each table holds up to 24 tabs. Each socket accepts up to eight changes per second. Pause closes the table. Tables use temporary IDs and work independently of named presence and storage.

For a public form, give `everyone` only `view`. This recipe lets guests submit requests. Only callers with `control` can list or read them.

```ts
site({
  output: "public",
  collections: {
    requests: {
      rules: { create: "view", read: "control", update: "control", delete: "control" },
      createRateLimit: { max: 3, windowSec: 60 },
      maxCreateBodyBytes: 4096,
    },
  },
});
```

- Each visitor gets 3 attempts per 60 seconds. All visitors together get ten times that limit per collection. A visitor is a principal or, for guests, an IP address (one IPv6 /64 counts as one address).
- Authorized `POST` attempts count before the body check, including requests with `?id=`. Excess attempts return 429 with `Retry-After`. Counters live in memory and can reset on restart or eviction. Omit `createRateLimit` or set it to `false` for no limit of the collection. This does not turn off `visitorLimits.perMinute` for people who are no Members. See [Limit what visitors write](visitor-limits.md).
- `maxCreateBodyBytes` limits the request body in bytes, up to 256 KiB. Larger bodies return 413. Both settings apply only to direct collection creates. Edits and inbound webhooks keep their own limits.

### Let anyone sign in

By default only people of your kitshn can sign in to a Site. Access refuses every other login. Give the Site a Wire to **Anyone who signs in** when each request needs an author, but you do not want to add each author first.

```sh
kitshn access grant board all:signed-in --level use --permanent
```

On the map, open the Site, add a Wire and pick **Anyone who signs in**. A recipe can suggest it for the first deploy with `who: "Anyone who signs in"`. The Site needs rows with an owner rule, for example:

```ts
site({
  output: "public",
  collections: {
    requests: { rules: { create: "use", read: "author | control", update: "none", delete: "author | control" } },
  },
});
```

- **Who gets in.** Anyone who proves an email with a login method of your kitshn, such as an email code or GitHub. They get the level of the Wire on this Site and nothing anywhere else. A Member who signs in keeps a higher level that they already hold.
- **What the Wire can give.** Full `view` or full `use`, on a Site that runs on Cloudflare. It cannot give `control` or single ops, and it cannot ask for a passkey or an approval. A Room or a machine cannot have such a Wire.
- **Public or private.** With an `everyone` Wire of `view`, anyone reads the Site and a login adds the level of this Wire. Without one, visitors sign in before they see any page.
- **Where they sign in.** A public Site knows nobody until they sign in there, so give it a button that calls `kitshn.login()`, or a link to `/_kitshn/login?next=/guestbook`. Until then, what somebody writes has no author. The login lasts up to 24 hours. A private Site signs people in before its first page.
- **What opens.** Every route that the level allows, such as shared state, KV writes, hooks and queries with `level: "use"`. Give owner-only data the rule `control`. Op buttons and inbound webhooks still need a Member.
- **Who they are.** `/_kitshn/me` gives `kind: "visitor"`, `name: null` and a random-looking `principalId`. It is the same at each login on this Site and differs on other Sites. The page gets no email, so ask for a contact in your form. The owner of the Cloudflare account can see the emails in Zero Trust. If you add the person as a Member later, their earlier rows stay under the visitor ID.
- **How much they can write.** As much as visitors without a login. See [Limit what visitors write](visitor-limits.md).
- **Sign-in seats.** Cloudflare counts each new person as one of the 50 seats of the free plan. At 40 seats in use, kitshn closes these Sites to new logins without a Member until seats are free. People who are in stay in. When their session ends, they cannot come back until the Site opens, although they already hold a seat. That keeps seats for your own people. While you have such a Site, **Health** shows the count, and says when and why the Sites are closed. A seat becomes free when the person stays away for a month, or when you remove them in Cloudflare Zero Trust. The Cloudflare token from the installer can count the seats. Without a count, the Sites stay closed.
- **What people read while it is closed.** The login page of Cloudflare says: "This Site takes no new people at the moment. If you were here before, try again later." Add a contact with `contact: "ask@example.com"` in the recipe, or on the map under **Active Site**, **Visitors**. It is an email address or an `https://` link. kitshn fills in nothing by itself. If the recipe sets features of the Site, put the contact there, because the next deploy replaces what you set on the map.
- **Block one person.** On the map, open the Site and choose **Active Site**, then **Visitors**. You see an ID for each person who left something, the busiest first, with the number of their rows and files. **Block** closes the Site for that person at their next request and ends their open live updates. Their rows stay until you delete them. **Unblock** takes it back. History shows both. Their entries under **Data** have the same buttons.
  - A blocked person can come back with another email address.
  - The block holds for this Site only, because each Site has its own IDs.
  - What everybody can open without a login stays open to them once they sign out.
  - Somebody who only reads leaves nothing, so the list does not show them. A page can show the person their own ID from `/_kitshn/me`.
  - Members are not in this list. Change their Wires instead.
  - An agent with `control` uses `site.visitors`, `site.block_visitor` and `site.unblock_visitor`. The buttons of a Site can never run them.
- **When it stops.** At the end time of the Wire, when you remove it, and in Lockdown. A Pause closes a private Site and stops the writes on a public one.
- **Uploads and rows that start work.** If [an upload to the Site](events.md#work-on-an-uploaded-file) or a new row starts a command, a stranger can start it too. The map and an agent's request name the command before you open that.

To disable an Active Site from its recipe after removing all other Active Site fields, keep `state: false` (a plain `site({ output })` with no Active Site fields keeps the current configuration) or use **Turn off Active Site** on the map.

## React, Vite and TypeScript

Start with the [notes board](https://github.com/Yarden-zamir/kitshn/blob/main/examples/active-sites/react-board/README.md) or add the same kitshn release package you use for recipes to a Vite app. React is an optional peer. Plain TypeScript needs only `kitshn/site`.

```sh
pnpm add https://github.com/Yarden-zamir/kitshn/releases/latest/download/kitshn.tgz
pnpm exec kitshn types --sites
```

A newer kitshn has [its own](local-cli.md). pnpm does not check who made it. To check, ask GitHub with [`gh`](https://cli.github.com/), then run `pnpm add ./kitshn.tgz`:

```sh
curl -fsSLO https://github.com/Yarden-zamir/kitshn/releases/latest/download/kitshn.tgz
gh attestation verify kitshn.tgz -R Yarden-zamir/kitshn \
  --cert-identity https://github.com/Yarden-zamir/kitshn/.github/workflows/edge.yml@refs/heads/main
```

Review the recipe first. `--sites` runs it and adds `KitshnSites` to `kitshn-env.d.ts`. Include that file in your app's TypeScript project. Run the command again after editing the recipe. Use Node 22.16 or later for SQLite column names. Plain `kitshn types` replaces the file with recipe declarations only.

For a recipe that exports `defineApps({ board })`, with `live: true` and a `notes` collection shaped as `{ text: string }`, create one client outside React.

```tsx
import type { KitshnSites } from "kitshn";
import { createSite } from "kitshn/site";
import { createHooks } from "kitshn/react";

const site = createSite<KitshnSites["board"]>();
const { useCollection, useMe, useMutation } = createHooks(site);

function Notes() {
  const me = useMe();
  const page = useCollection("notes", { limit: 10 });
  const add = useMutation(site.collection("notes").add);
  const error = me.error ?? page.error ?? add.error;
  if (error) return <p role="alert">{error.message}</p>;
  if (!page.data) return <p>Loading notes…</p>;
  return <>
    {page.data.rows.map(row => <p key={row.id}>{row.data.text}</p>)}
    {me.data?.canUse && <button disabled={add.loading}
      onClick={() => void add.mutate({ text: "Back at six" }).catch(() => {})}>
      Leave a note
    </button>}
  </>;
}
```

Use `{ live: false }` in `createSite` when the recipe omits live updates. The client reads from its own origin and loads `/_kitshn/sdk.js` there for writes and live events. The dynamic import targets Vite and needs no external module rule. With another bundler, check that it leaves the SDK URL for the browser to resolve at runtime. The Site checks every request against Wires, even when a button is visible.

Use `site.submitUpload()` and `site.cleanupUpload()` for recoverable uploads. Load the [plain browser SDK](active-sites.md#the-client-_kitshnsdkjs) for `upload`, `deleteUpload`, `notify`, debounced autosave and recoverable row creation.

- Reads return `data`, `loading`, `error` and `refresh()`. Pass `page.data.cursor` to the next `useCollection` call through component state. A null cursor ends the list. Use `useRow(name, id)` for one row.
- Use `useKv(key, "me")` for personal values, `useKv(key)` for shared keys, `useSiteState()` for the shared document and `usePresence()` for live visitors.
- `useQuery(name, params)` checks declared parameters. Omit `:me` and pass `{}` for a query with no client parameters. Give computed columns simple SQL aliases for typed names. SQLite values can be strings, numbers or null. Collection shapes type reads and writes. Collections without shapes accept JSON objects.
- `useHook(name)` and `useOp(name)` return a mutation with `mutate(input)`. Hooks take JSON. Op inputs expose the keys the browser can set. Recipe inbound targets suggest known KV keys. Other keys remain valid.
- Matching readers share a request. The last unmount cancels the read. On reconnect or focus, readers check the visitor again. A changed account or level clears cached results. Key forms by principal to discard your own component state too. If the session ends and the same person signs in again, their next write goes out. If another person signed in, the write is refused with "Account changed. Review the action before sending." A write that loses its session is refused with 401 `sign-in`, never sent without its author. A mutation rejects on error. Check uncertain outcomes before repeating a write.

### Recover a mutation in React

Prepare and save the handle before the first submission, as in [the recovery examples](site-examples.md#recover-an-edit-upload-queued-call-or-button-press). For a patch, call `const edit = useSubmitPatch("notes")` during render. In the event handler, prepare and save `await site.prepare("patch", "notes")` and call `edit.mutate({ id, patch, handle, ifRevision })`. Mount `useStatus(handle)` with the saved handle on return. It refreshes after submission, including a lost reply. Use `refresh()` to check an Ask again. Use `useDeliveryStatus(id)` to follow a queued delivery by ID.

`useSubmitDelete(name)` takes `{ id, handle, ifRevision }`, `useSubmitUpload()` takes `{ file, handle, filename? }` and `useCleanupUpload()` takes an upload ID. Use `useSubmitHook(name)` with `{ payload, handle, headers? }` or `useSubmitOp(name)` with `{ input, handle }`. Generated `queuedHooks` limits recoverable calls to queue hooks. `KitshnSites["board"]["compoundIndexes"]["notes"]` describes the declared filter fields and sort keys.

`useRelease(preserve)` returns `offer`, `error` and `check()`. Show a button for `offer.update()` when `offer` is present. The hook stops watching on unmount. [Confirm the draft is safe](active-sites.md#offer-an-update-to-a-stale-tab) in `preserve`.

## TanStack Query

With an existing React Query v5 client, install `@tanstack/react-query` 5.108.7 or later in v5. Use the same `site` instance and connect once for the lifetime of the app's `queryClient`.

```tsx
import { createQueries } from "kitshn/tanstack";
import { useMutation, useQuery } from "@tanstack/react-query";

const api = createQueries(site);
const disconnect = api.connect(queryClient);

function useNotes() {
  const page = useQuery(api.collection("notes", { limit: 10 }));
  const add = useMutation(api.add("notes"));
  return { page, add };
}
```

Call `disconnect()` when disposing of that client. Query factories also cover `me`, `row`, `kv`, `state` and `query`. Use `api.hook(name)` and `api.op(name)` with `useMutation`. Live events invalidate matching reads. Each adapter uses a fresh key namespace so a restored cache cannot supply another visitor's results during startup. Account changes reset Site queries and remove Site mutations from the cache. Keep the `["kitshn", "site"]` key prefix out of persistence and use a principal key for forms that hold mutation results.

Pass `api.status(handle)` or `api.deliveryStatus(id)` to `useQuery`. The `submitPatch`, `submitDelete`, `submitUpload`, `cleanupUpload`, `submitHook` and `submitOp` mutation factories take the same names and mutation arguments as their React hooks. Automatic mutation retries are off. Save handles separately from the query cache. Use `site.watchRelease(offer, preserve)` for updates and call `stop()` on the returned watcher after awaiting it.

## The client: `/_kitshn/sdk.js`

```js
import kitshn from "/_kitshn/sdk.js";

await kitshn.me(); // { signedIn, principalId, name, level, canView, canUse, canControl, ... }
kitshn.login(); // to /_kitshn/login (and on to /_kitshn/login/passkey when only a passkey helps), then back here
kitshn.logout(); // ends the login of this site

const doc = kitshn.state({ debounceMs: 200 }); // get, set, patch, subscribe, flush, cancel
const key = kitshn.kv("score"); // get, set, patch, delete, subscribe
const mine = kitshn.kv("draft", { scope: "me" });
const todos = kitshn.collection("todos"); // list, get, add, patch, delete, subscribe
await kitshn.query("recent", { since: 0 }); // { rows, truncated }
await kitshn.upload(file); // { id, url, filename, contentType, sizeBytes, ... }
await kitshn.deleteUpload(id);
await kitshn.hook("agent", { text: "hi" }); // sync answer, or { deliveryId, status, onStatus }
await kitshn.op("restart", { service: "app" }); // { status: "ok", data } or { status: "ask", url, wait }
await kitshn.notify({ title: "Done", body: "The build passed", path: "/" });
kitshn.onPresence(({ members, anonymous }) => {});
kitshn.onEvent((message) => {});
```

- A key that does not exist reads as `{ value: null, version: 0 }`. `patch` is a JSON Merge Patch (RFC 7396): `null` removes a field.
- Use `{ ifRevision: entry.revision }` for edits and deletes. Read the opaque revision from a stored key, state document, row or live update. It changes after every write, including a restore or recreation with the same ID and numeric version. HTTP callers send the quoted revision in `If-Match`. A stale write returns 409. Only authorized readers receive the current value. Read it again before deciding whether the edit still applies.
- For CLI and MCP operations, pass the revision string in **`ifVersion`**. Older servers reject the string before writing. This works with `site.rows_mutate` for patch and delete, and with `site.kv_set`, `site.kv_patch` and `site.kv_delete`. Exports omit revisions, and imports make new ones. Named SQL that selects `*` from `kv` or `rows` now includes a storage column named `revision`. Select explicit columns and get edit tokens from the row or key API.
- If the rule of a row wants `control`, your share may ask somebody. Their yes holds for that revision.
- Older clients can use `{ ifVersion: n }` with `If-Match: "v<n>"`. Numeric versions can repeat after replacement. Use `ifVersion: 0` to create a missing key. Supply only one condition.
- `subscribe` requires `live: true`. It reads the value once the live socket connects, then calls back on each change and again after a reconnect (if subscribing after the socket is already open, call `get()` or `list()` for an immediate read).
- A failed call throws `KitshnError` with `status`, `code` and `body`.
- A successful sync hook returns `{ status: "delivered", upstreamStatus, body }`. The body is text, limited to 2,048 UTF-16 code units. If the reply exceeds that limit or stops early after a successful status, the result also includes `truncated: true`. Check that flag before parsing JSON. Verify the outcome with the receiver before repeating an action.

### Save a draft without racing a delete

Keep one handle per open editor. With `debounceMs`, the SDK checks the Site and account when the handle opens. The server checks them again on each delayed request. Another person invalidates the handle. The same person can sign in again, also with another login of the same identity. A save without a session gets 401 `sign-in`.

```js
const draft = kitshn.kv("draft", { scope: "me", debounceMs: 200 });
const original = await draft.get();
const condition = original.version === 0 ? { ifVersion: 0 } : { ifRevision: original.revision };
const saved = draft.set({ text: "Review this" }, condition);
const [entry] = await Promise.all([saved, draft.flush()]);
await draft.delete({ ifRevision: entry.revision });
```

- `flush()` sends pending changes now. A full value replaces pending patches in its window and can absorb later patches with the same condition. Separate merge patches run in order so that removing and recreating an object drops its old fields. When patches share a condition, each subsequent request checks the revision returned by the previous write. A concurrent change stops the sequence. Earlier successful writes remain committed. A different condition during the same window is refused. Wait for the first save before editing its result.
- Call `cancel()` on unmount. It returns the number of unsent requests removed and rejects their promises with `AbortError`. Leaving the page or calling the SDK login or logout methods also cancels pending work. A request already sent can still commit.
- A debounced key’s `delete()` cancels unsent changes, waits for an in-flight save and checks the revision before deleting. A lost save reply blocks deletion. Keep your draft, check the saved value through a new handle and resolve any uncertainty before retrying. Use a new handle after deletion or failure.

#### Offer an update to a stale tab

Install the watcher when the page opens. It compares the document’s release with a fresh `X-Kitshn-Release` on load, window focus, unhandled rejections and failed script or stylesheet loads. Focus on an element and failed images never probe. Focus and unhandled rejections probe at most once every 30 s. A failed script or stylesheet, Vite’s `vite:preloadError` and a page restored from the back-forward cache always probe. Call `watch.check()` after a caught lazy import failure. It always probes, also when you pass it as an event handler. A connection error alone cannot prove the release changed.

```js
const button = document.querySelector("#update");
const watch = kitshn.watchRelease(({ update }) => {
  button.hidden = false;
  button.textContent = "Save and update";
  button.onclick = async () => {
    try {
      await update();
    } catch {
      button.textContent = "Keep this tab open. Check unsaved changes.";
    }
  };
}, () => !document.querySelector("[data-unsaved]"));
```

Mark work outside debounced state and KV with `data-unsaved` until saved. The SDK offers the update and waits for a click in this example. It flushes debounced editors first. The second callback must confirm with `true` that other work is safe. A failed save, a new edit during the flush or a missing confirmation prevents reload. Use `watch.stop()` on unmount. In `kitshn try`, a new preview process has a new release ID.

See [Five kinds of Active Site](site-examples.md).

## Security and access notes

- **Names.** A guest is named by the part before the `@` until you give them a name in **Who**. If two people who can open the Site would read alike, each gets a number, such as `danna (47)` and `danna (82)`. The number comes from their ID, so it stays the same when they leave and come back. It goes away while no other person of that name can open the Site. Everybody in your kitshn can open a public Site.
- Every write sends `X-Kitshn-Requested: 1` from a page of the same origin. The SDK does it. No route sends CORS headers, so no other site reads an answer.
- A Pause refuses every write and hook call. Reads and open live sockets keep working.
- On `GET`, `PATCH`, and `DELETE`, a caller who may touch only the rows or files that it wrote (an `author` rule) gets the same refusal for a missing id as for an id of someone else, so reads and edits never probe ids (a `POST ?id=` create still reports `exists` if an id is taken).
- On a public site where `everyone` holds `use`, each hook allows each Member 30 calls in 60 s by default. For everybody else, [`visitorLimits`](visitor-limits.md) hold. Notify allows 10 calls in 60 s on every site. Set `rateLimit` to change a limit, or `false` to turn it off. `false` does not turn off `visitorLimits.perMinute`. A hook can also ask for Cloudflare Turnstile with `turnstile: { secretStore }`.
- A hook call that goes through other hooks stops after 3 hops (`X-Kitshn-Hop`), so hooks cannot loop.
- A named query runs one read-only `SELECT` or `WITH` statement over `rows`, `kv` and `uploads` with `:name` parameters. The transaction always rolls back. It returns at most 500 rows. Check the query’s own level and filters before making a Site public. Its default `view` audience can read everything the SQL returns, even from author-only collections.
- `site.export` returns the keys, the rows and the list of uploads as JSON, at most 16 MiB (some 60,000 files alone fill that). `site.import` replaces the keys or rows that its input holds, all or nothing. `site.upload_add` stores one file and `site.upload_read` reads one, without a browser. To move or copy a whole Site with a script, see [Copy a Site with its files](copy-site.md).
- When you delete an edge Site, kitshn keeps its files, data and uploads for seven days. Undo brings the Site back as it was: the same version with its `spa`, `_headers` and `_redirects`, at the same address, for the same people. Use Undo before the purge starts. Once the purge starts, Undo cannot restore the Site, even if deletion stops partway through. The kernel retries unfinished deletion.

## Go back to an earlier time

After a wrong delete, take the data of an app back to any time of the last 30 days. Open the page of the app on the map, choose "Go back to…", pick a time and confirm with your passkey. The app closes for up to half a minute and opens with its data of that time. "Undo" on the same page brings the later data back for 30 days.

- Only the database of this one app changes: keys, rows, the shared document and the list of uploads. Access, address, release and settings stay as they are now.
- What went out stays out. A hook call, a scheduled call or a new-row event goes on by itself only if it waited at that time and still waits now. At most 200 new-row events go on, oldest first. `site.deliveries` shows how each other hook call ended, or that it may have gone out before. `site.replay` sends one again.
- Undo continues the queue as it stood when the app closed, without the calls that went out since or were on their way at that moment. Calls that you made after the chosen time leave with the later data, and Undo brings them back too.
- Uploaded files are not part of the history. If a file of that time is gone, the page names it.
- Schedules follow the settings of now. Runs that were missed do not happen.
- If the app does not open again, its card says since when it is closed. kitshn keeps trying, and Undo opens the app with its data from before. After five minutes Health names it too.
- A second change replaces the Undo of the first. You can still go back to a time before it.
- An agent with `control` can ask with `site.go_back` and `site.undo_go_back`. Each approver is a person who confirms this one request with a passkey. The request ends after 24 hours, or when the time of the app changes in another way. `site.time` shows how it goes. History names who asked, and the result once the app is open again.
- An app on a machine cannot do this, because `site.db` keeps no history. Use a [backup of the machine](places.md) there.

While the app is closed, `/_kitshn/*` answers 503 with the code `closed` and `Retry-After: 5`. Its page files still open. Afterwards, an action that a page submitted before the change reads as `unknown`. Read the data again before you send it once more.

## Limits

| What | Limit |
| --- | --- |
| Keys | 500 per scope (shared, and each person); a key name has at most 128 characters and no `/` |
| Value or row | 256 KiB of JSON; at most 100 levels of lists and objects inside each other |
| Collections | 32 per site, 10,000 rows each, 8 single-field indexes each and 4 compound indexes per Site |
| List | 50 rows by default, 200 at most; `where` matches at most 8 fields exactly |
| Queries | 32 per site, 500 rows per answer |
| Uploads | 100 MB per file; together only your own `maxTotalBytes` |
| Hooks | 32 per site; 256 KiB body by default, 1 MiB at most |
| Op buttons, inbound webhooks, crons | 32, 16 and 16 per site |
| Queue | 200 waiting calls per site |
| Writes of visitors | Your own [`visitorLimits`](visitor-limits.md): by default 30 a minute and 200 a day for one visitor, and 2,000 a day for all of them |

## Cost on the Cloudflare Free plan

- Durable Objects with SQLite storage run on the Workers Free plan. A `SiteDO` uses no compute while no visitor, cron or queued call wakes it, and a plain static site has none.
- The live sockets are hibernatable WebSockets. An idle socket keeps no Durable Object awake, and the SDK keepalive `ping` gets its `pong` without waking it.
- kitshn counts existing rows once per collection on its first quota check. It also totals the number and size of existing uploads on first use. Each later insert or deletion updates one counter in the same transaction. Import rebuilds the affected counters in bulk.
- Budget for index writes, pending submission events and alarms as well as the data itself. Presence lives in the socket and writes nothing.
- Uploads live in R2, which includes 10 GB of storage on the free tier. More costs $0.015 per GB a month.
- Check the current numbers on [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) and [R2 pricing](https://developers.cloudflare.com/r2/pricing/).

## Try it locally

Run `kitshn try` with Node 22.13 or later. It serves your site on `127.0.0.1` without a kitshn server or a Cloudflare account.

```sh
kitshn try --port 8787
```

For hot updates, run `pnpm exec vite --host 127.0.0.1 --strictPort` in the app folder. In a second terminal run the following command and open `http://127.0.0.1:8787`.

```sh
pnpm exec kitshn try --upstream http://127.0.0.1:5173 --port 8787
```

Kitshn skips the Site build, serves `/_kitshn/*` locally and forwards other HTTP requests and WebSocket upgrades to Vite. The upstream must be a local HTTP origin on a separate port. Restart the preview after changing the recipe. Stop Vite separately.

The default test Member has `use`. To check another permission, stop the preview and set `KITSHN_TRY_AS` when you start it again.

```sh
KITSHN_TRY_AS=view kitshn try --port 8787
```

| `KITSHN_TRY_AS` | What the site sees |
| --- | --- |
| `anonymous` | An anonymous visitor with `view` and no personal keys. |
| `view` | A signed-in Member with read access. |
| `use` | A signed-in Member who can write subject to the row and upload rules. |
| `visitor` | A person with no Member who signed in through a `use` Wire to **Anyone who signs in**. |
| `owner` | A Member with `control`. A rule of `none` still denies access. |
| `expired` | A signed-in Member whose grant expired, with no other access. |
| `paused` | A Member with `use` on a public site during a Pause. Reads work and writes return 503. |

The preview uses the same routes, CSRF checks, rate limits and data rules as the edge. It uses local SQLite and files. When you stop it, kitshn removes the data. Each identity represents the result of a permission check. The preview reads no live Wires.

For an inbound webhook with `secretStore`, set its key in `.env.local` or pass `--env KEY=VALUE`. A webhook with `auth: "wire"` uses the test Member.

For a synchronous hook targeting a sibling Worker or socket-based Compose app, `kitshn try --app board` also starts the referenced backend locally. Review its build and runtime commands first. Compose requires Docker. The [calculator example](https://github.com/Yarden-zamir/kitshn/blob/main/examples/active-sites/worker-calculator/README.md) includes both the page and receiver. The route check alone does not exercise the hook.

Test Access login and logout, literal card and external hooks, queued delivery, Turnstile, op buttons, Asks and Web Push on the edge. After local checks pass, these routes return `501 unsupported`. The preview warns about crons at startup and skips them.
