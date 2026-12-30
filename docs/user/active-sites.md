# Active Sites

An Active Site is a `site` card with a small backend at `/_kitshn/*` on its own host. A page gets shared state, rows, read-only SQL, file uploads, live updates, hooks to your machines and op buttons. Use plain HTML and JavaScript or build a typed React app. You run no server, and your visitors make no account.

## How it works

- Each `site` card with Active Site features gets one SQLite database: a Durable Object (`SiteDO`) on `place-edge`, or `site.db` on the disk of its machine. A plain static site gets none. A page works the same at both places. kitshn runs the hooks, op buttons, notifications and crons of both, so a site on a machine needs the connection to kitshn for them (see [an Active Site on a machine](places.md#an-active-site-on-a-machine)).
- For plain HTML, import one module from the Site host with `import kitshn from "/_kitshn/sdk.js"`. For a bundled client, see [React, Vite and TypeScript](#react-vite-and-typescript).
- Cloudflare Access signs people in, as on every kitshn card. The Wires of the card decide the level of each caller: `view`, `use` or `control`.
- A caller is a principal. When an identity Member (an account) holds your email login and your phone token, both leaves are the same principal. Rows that you add on your phone are yours on your laptop too, and `:me` in a query is the same.
- The built-in Member `everyone` stands for anonymous visitors:
  - `everyone` with `view`: anyone can read public data and submit rows where `rules.create` is `"view"`. For writes that need `use`, Members with a `use` Wire sign in at `/_kitshn/login`. `kitshn.login()` sends them there. A Wire that needs a passkey, such as the owner's Wire on the Room kitshn, also needs a passkey login: `/_kitshn/login` sends such a writer on to `/_kitshn/login/passkey`. A passkey login lasts 24 hours for the site's own routes (op buttons whose target Wire needs a passkey still require `/op/passkey` on the map). `kitshn.logout()` (`/_kitshn/logout`) signs out.
  - A Wire to **Anyone who signs in** (`all:signed-in`): each verified login holds its level, with or without a Member. See [Let anyone sign in](#let-anyone-sign-in).
  - `everyone` with `use`: anyone writes. An anonymous visitor has no principal, so `author` rules and personal keys (`kv/me/*`) never match them.
  - No `everyone` Wire: the whole host is private behind Access.
- `kitshn deploy` stages the files and activates the Active Site fields with the same release. A recipe with no Active Site field leaves the config of the card as it is.
- A new collection row and its `site.submitted` event share one transaction, and so do a finished upload and its `site.uploaded` event. A successful write confirms the row or the file. [Event handlers](events.md#work-on-an-uploaded-file) run separately.
- If delivery to the kernel stops, the site retries with the original event ID and time. For a site on a machine, the time of the event is when it arrives at kitshn. If the event budget runs out, the site resumes at midnight UTC. Local previews publish neither event.
- `kitshn try` runs the same routes on your computer with local data. See [Try it locally](#try-it-locally).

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
| `contact` | none | An email address or an `https://` link that a person reads [while sign-in is closed](#let-anyone-sign-in). It turns no feature on. |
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

Start with the [notes board](../../examples/active-sites/react-board/README.md) or add the same kitshn release package you use for recipes to a Vite app. React is an optional peer. Plain TypeScript needs only `kitshn/site`.

```sh
pnpm add https://github.com/Yarden-zamir/kitshn/releases/latest/download/kitshn.tgz
pnpm exec kitshn types --sites
```

A newer kitshn has [its own](local-cli.md). pnpm does not check who made it. To check, ask GitHub with [`gh`](https://cli.github.com), then run `pnpm add ./kitshn.tgz`:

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

Use `site.submitUpload()` and `site.cleanupUpload()` for recoverable uploads. Load the [plain browser SDK](#the-client-_kitshnsdkjs) for `upload`, `deleteUpload`, `notify`, debounced autosave and recoverable row creation.

- Reads return `data`, `loading`, `error` and `refresh()`. Pass `page.data.cursor` to the next `useCollection` call through component state. A null cursor ends the list. Use `useRow(name, id)` for one row.
- Use `useKv(key, "me")` for personal values, `useKv(key)` for shared keys, `useSiteState()` for the shared document and `usePresence()` for live visitors.
- `useQuery(name, params)` checks declared parameters. Omit `:me` and pass `{}` for a query with no client parameters. Give computed columns simple SQL aliases for typed names. SQLite values can be strings, numbers or null. Collection shapes type reads and writes. Collections without shapes accept JSON objects.
- `useHook(name)` and `useOp(name)` return a mutation with `mutate(input)`. Hooks take JSON. Op inputs expose the keys the browser can set. Recipe inbound targets suggest known KV keys. Other keys remain valid.
- Matching readers share a request. The last unmount cancels the read. On reconnect or focus, readers check the visitor again. A changed account or level clears cached results. Key forms by principal to discard your own component state too. If the session ends and the same person signs in again, their next write goes out. If another person signed in, the write is refused with "Account changed. Review the action before sending." A write that loses its session is refused with 401 `sign-in`, never sent without its author. A mutation rejects on error. Check uncertain outcomes before repeating a write.

### Recover a mutation in React

Prepare and save the handle before the first submission, as in [the recovery examples](#recover-an-edit-upload-queued-call-or-button-press). For a patch, call `const edit = useSubmitPatch("notes")` during render. In the event handler, prepare and save `await site.prepare("patch", "notes")` and call `edit.mutate({ id, patch, handle, ifRevision })`. Mount `useStatus(handle)` with the saved handle on return. It refreshes after submission, including a lost reply. Use `refresh()` to check an Ask again. Use `useDeliveryStatus(id)` to follow a queued delivery by ID.

`useSubmitDelete(name)` takes `{ id, handle, ifRevision }`, `useSubmitUpload()` takes `{ file, handle, filename? }` and `useCleanupUpload()` takes an upload ID. Use `useSubmitHook(name)` with `{ payload, handle, headers? }` or `useSubmitOp(name)` with `{ input, handle }`. Generated `queuedHooks` limits recoverable calls to queue hooks. `KitshnSites["board"]["compoundIndexes"]["notes"]` describes the declared filter fields and sort keys.

`useRelease(preserve)` returns `offer`, `error` and `check()`. Show a button for `offer.update()` when `offer` is present. The hook stops watching on unmount. [Confirm the draft is safe](#offer-an-update-to-a-stale-tab) in `preserve`.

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

## Five kinds of Active Site

The examples use `card` so that the card id is clear. Give access with Wires on the map.

### 1. Public board or party quiz

Anyone votes without an account, and everyone sees the count and who is here. Wires: `everyone` with `view` and `use` on `quiz`.

```ts
import { defineApp, site } from "kitshn";

export default defineApp(site({ output: "public", card: "quiz", state: true, kv: true, live: true }));
```

`card` takes the ID of a Card that exists already and that you may deploy to with `control`. For a new app leave it out: the first deploy makes the Card and [asks where it goes](deploy-app.md).

```html
<!doctype html>
<h1 id="question">Waiting for the host</h1>
<button data-answer="yes">Yes</button> <button data-answer="no">No</button>
<p id="count"></p>
<p id="here"></p>
<script type="module">
  import kitshn from "/_kitshn/sdk.js";

  kitshn.state().subscribe(({ value }) => {
    if (value?.question) document.querySelector("#question").textContent = value.question;
  });
  const votes = { yes: 0, no: 0 };
  for (const answer of ["yes", "no"])
    kitshn.kv(`votes-${answer}`).subscribe(({ value }) => {
      votes[answer] = value ?? 0;
      document.querySelector("#count").textContent = `Yes ${votes.yes}, No ${votes.no}`;
    });

  // Two visitors can vote at the same moment: retry on 409 so that no vote gets lost.
  async function vote(answer) {
    const key = kitshn.kv(`votes-${answer}`);
    for (;;) {
      const { value, version } = await key.get();
      try {
        return await key.set((value ?? 0) + 1, { ifVersion: version });
      } catch (error) {
        if (error.status !== 409) throw error;
      }
    }
  }
  for (const button of document.querySelectorAll("button")) button.onclick = () => vote(button.dataset.answer);

  kitshn.onPresence(({ members, anonymous }) => {
    document.querySelector("#here").textContent = `${members.length + anonymous} here`;
  });
</script>
```

The host sets the question with `site.kv_set` (key `state`), or from a page that only `control` opens.

### 2. Personal checklist with an agent hook

Your list follows you from phone to laptop. "Ask the agent" queues a call to a card on your laptop. When the laptop is offline, the call waits and goes when the laptop connects again. Wires: your account with `use` on `todo`.

```ts
import { defineApp, site } from "kitshn";

export default defineApp(
  site({
    output: "public",
    card: "todo",
    live: true,
    collections: {
      todos: { rules: { read: "author | control", update: "author", delete: "author | control" }, compoundIndexes: [{ where: ["done"], sort: "createdAt" }] },
    },
    hooks: {
      agent: { target: { kind: "card", cardId: "laptop-agent", path: "/todo" }, delivery: "queue", maxAttempts: 20 },
    },
  }),
);
```

```html
<!doctype html>
<form><input name="title" placeholder="New item" /><button>Add</button></form>
<ul id="list"></ul>
<script type="module">
  import kitshn from "/_kitshn/sdk.js";

  const todos = kitshn.collection("todos");
  const list = document.querySelector("#list");

  async function render() {
    const { rows } = await todos.list({ where: { done: false }, sort: "createdAt", dir: "asc" });
    list.replaceChildren(
      ...rows.map((row) => {
        const item = document.createElement("li");
        item.textContent = row.data.title + " ";
        const done = Object.assign(document.createElement("button"), { textContent: "Done" });
        done.onclick = () => todos.patch(row.id, { done: true }, row.revision ? { ifRevision: row.revision } : { ifVersion: row.version });
        const ask = Object.assign(document.createElement("button"), { textContent: "Ask the agent" });
        ask.onclick = async () => {
          const call = await kitshn.hook("agent", { id: row.id, title: row.data.title });
          call.onStatus((delivery) => (ask.textContent = delivery.status)); // queued, retrying, delivered, completed, failed
        };
        item.append(done, ask);
        return item;
      }),
    );
  }
  todos.subscribe(render); // each row change, and each reconnect

  document.querySelector("form").onsubmit = async (event) => {
    event.preventDefault();
    await todos.add({ title: event.target.title.value, done: false });
    event.target.reset();
  };
</script>
```

- Hooks run at the edge. Choose a target the edge can reach over HTTPS. A LAN-only card cannot receive a Site hook. If the target switches to LAN-only, delivery stops, including queued attempts.
- `laptop-agent` is a card on your laptop, such as a `local-port` card or a Compose app, that takes `POST /todo`. kitshn calls it with its own Access service token, `kitshn hook laptop-agent`. A Worker, Compose or native `service` target gets the client ID of that token as `KITSHN_HOOK_CLIENT_ID`, so it can tell a hook call from other callers (see [know who opens your app](app-identity.md#know-that-a-call-came-from-your-sites-hook)).
- The target gets the `kitshn` envelope: `{ actor, cardId, hook, at, payload }`. Set `envelope: "raw"` to send the payload alone.
- A `queue` hook retries after 10 s, 20 s, 40 s and so on, at most every hour, up to `maxAttempts` (default 10). While the machine is offline, a call waits without spending attempts, for at most 7 days.
- Each attempt sends `X-Kitshn-Delivery-Id`, so the target can drop a second copy. A call that carries the card's hook token also sends `X-Kitshn-Site` (the sending Site) and `X-Kitshn-Envelope` (`kitshn` or `raw`, the kind of the body it carries, fixed when the call was made). A call queued before kitshn kept that kind goes as `raw`, also when replayed. `site.deliveries` lists the queue, and `site.replay` sends a delivered, completed or failed call again.

#### Check a submission after a lost reply

Use `prepareAdd()` before sending a create that you may need to verify. Store the handle before transmitting any data. This example keeps one outstanding handle in the current tab and stores no task text.

```js
const pending = "todos.pending";
let sending = false;

async function submitTask(data, retry = false) {
  if (sending) throw new Error("Already sending.");
  const saved = sessionStorage.getItem(pending);
  if (retry !== Boolean(saved)) throw new Error("Check the previous submission first.");
  sending = true;
  try {
    const action = saved ? JSON.parse(saved) : await todos.prepareAdd();
    sessionStorage.setItem(pending, JSON.stringify(action));
    const proof = await todos.submit(data, action);
    sessionStorage.removeItem(pending);
    return proof.id;
  } catch (error) {
    // A refused retry says nothing about the first attempt.
    if (!saved && error instanceof kitshn.KitshnError &&
        ((error.status >= 400 && error.status < 500) || error.code === "paused")) {
      sessionStorage.removeItem(pending);
    }
    throw error;
  } finally {
    sending = false;
  }
}

async function checkSubmission() {
  const saved = sessionStorage.getItem(pending);
  if (!saved || sending) return;
  const result = await todos.addStatus(JSON.parse(saved).id);
  if (result.status === "committed" && sessionStorage.getItem(pending) === saved) {
    sessionStorage.removeItem(pending);
  }
  return result;
}
```

A committed result confirms creation and includes the original row ID. The row may have changed or been deleted since then. An identical retry with the same handle returns that ID without creating another row or submission event. Changed input is refused. An unknown result cannot establish whether the write landed. If the result is unknown and you still have the original data, call `submitTask(originalData, true)` to reuse the handle. After expiry or loss of the original data, verify the outcome with the recipient. Once resolved, clear the handle with `sessionStorage.removeItem(pending)` before starting another submission.

The handle belongs to one Site, origin, collection and signed-in leaf. Anonymous submissions require HTTPS and the same browser’s secure HttpOnly cookie. On a plain HTTP LAN or anonymous local preview, use ordinary `add()` if recovery is optional. Check `(await kitshn.me()).recovery` before offering recovery. Preparation, status and submission each allow 30 calls per visitor per collection per minute. Edits, deletions, uploads, queued hooks and buttons each have their own submission limit of the same size, per action and name. All visitors together get 10 times that, 300 calls a minute per route and name. A visitor is a signed-in principal, or for guests an IPv4 address or IPv6 /64. Replays count toward the submission limit and leave the collection’s create quota unchanged. Current create permission is required. Handles expire seven days after issuance. A Site retains at most 20,000 receipts, and a full Site refuses new recoverable writes. One visitor holds at most 1,000 of them. A visitor at that share gets 429 `recovery-limit` for new recoverable actions until its receipts expire. Other visitors are unaffected only while the Site holds fewer than 20,000 receipts. A sender with many addresses, such as several IPv6 /64s, can still fill the limit of the Site. Each committed action writes two more rows for this share, and pruning an expired receipt writes two or three. Ordinary `add()` remains available without recovery.

#### Recover an edit, upload, queued call or button press

Save the handle before sending. Give each independent action a separate slot, scoped to the account. Keep sensitive inputs out of browser storage. Read the saved handle on return and check `await kitshn.status(handle)` before offering a retry.

```js
const slot = "tasks.edit." + (await kitshn.me()).leafId;
const saved = localStorage.getItem(slot);
if (saved) {
  const handle = JSON.parse(saved);
  console.log(await kitshn.status(handle));
} else {
  const row = await todos.get("buy-milk");
  const handle = await kitshn.prepare("patch", "todos");
  localStorage.setItem(slot, JSON.stringify(handle));
  await todos.submitPatch(row.id, { done: true }, handle, { ifRevision: row.revision });
}
```

| Prepare with `kitshn.prepare(...)` | Send with the same handle | What to check |
| --- | --- | --- |
| `"patch", "todos"` | `todos.submitPatch(id, patch, handle, { ifRevision })` | `committed` confirms the original edit. Read again for current data. |
| `"delete", "todos"` | `todos.submitDelete(id, handle, { ifRevision })` | `committed` still identifies that deletion if the ID was reused. |
| `"upload"` | `kitshn.submitUpload(file, handle)` | `committed` includes `upload` and `attachment`. An identical retry returns the original file. |
| `"hook", "agent"` | `kitshn.submitHook("agent", payload, handle)` | `saved: true` confirms the queue accepted one delivery. |
| `"op", "restart"` | `kitshn.submitOp("restart", input, handle)` | `pending` includes the Ask URL. The last approval starts it. Submit the same handle again only if the status says `approved`. |

Use the original row revision on every retry. A fresh revision could apply the intent to a different row. Changed input is refused. Clear the slot after resolving the outcome. The same seven-day lifetime, receipt limit and caller binding apply as for creates. `unknown` gives no proof either way. Never switch to an ordinary write or a new handle to recover a lost reply. Older servers reject recovery routes.

**Uploads.** Save the returned ID or URL in row data. `attachment` is `attached` if a stored row ID matches or its JSON contains the upload ID, including nested URLs. Otherwise it is `unattached`. Use `kitshn.cleanupUpload(upload.id)` only after resolving outstanding row submissions. Cleanup checks all collections again in the deletion transaction. Both cleanup and ordinary deletion return 409 while any row references the file. Remove references first. A removed file stays `removed` on the original handle. Interrupted transfers and pending file removals share 32 slots. Transfers use at most 24, so file removals always keep 8. One visitor stages at most 4 transfers at a time and gets 429 `busy` beyond that. A visitor is a signed-in principal, or for a guest the client address (one IPv6 /64). Guests whose requests carry no client address, such as on a machine Site reached without Cloudflare, or behind one IPv4 NAT, share one allowance. Six visitors who stall their transfers can fill all 24 transfer slots for up to an hour: recoverable uploads then get 409 `full`, while file removals and ordinary uploads keep working. A file awaiting removal counts toward the byte limit until storage confirms deletion. An unfinished transfer counts toward its own visitor’s uploads at its declared size, and toward everyone else’s once it commits. Concurrent uploads from different visitors can each start within the limit, and the commit checks the limit again: a transfer that loses that race gets 409 `quota` after sending its body. kitshn did not store that file, so check the handle and retry the same handle once there is room. Until those losing files are deleted, which happens in the same request, the bucket can briefly hold up to 24 unfinished files beyond the limit. A body shorter or longer than its `Content-Length` frees its slot at once, so the retry fits. After a storage error the file may still exist, so its slot and bytes stay held until a delete succeeds, usually within the same request. A transfer that ended without any reply holds its slot for up to an hour. When such a transfer blocks a retry with the same handle, the retry fences it and removes its file, and the earlier transfer can no longer commit. Later uploads and cleanups retry removal in batches of four. Keys, external links and encoded IDs do not count as row references. Checking references reads every row of the Site, up to 320,000 rows. A status check reuses its answer until the Site changes, so repeated polls of a quiet Site read almost nothing. Each cleanup or deletion always reads every row again.

**Queued hooks.** The current status is `queued`, `retrying`, `delivered`, `completed` or `failed`. A successful response confirms delivery. To confirm completion, the receiver must finish the work and echo the exact delivery ID as `X-Kitshn-Completed` on a successful response other than 202. Deduplicate by delivery ID even after a restart. Status omits the response body. The sender and Site control can also use `kitshn.deliveryStatus(deliveryId)` while the delivery log retains the call. Guests need the original handle and cookie. Live delivery events go to the signed-in sender and control.

**Op buttons.** `saved` records the request. `checking` means that kitshn decides on it, or starts it after an approval. If its machine is offline, kitshn tries for up to an hour. An Ask can be `pending`, `denied` or `expired`. **The last approval starts a prepared press by itself, once, also when its page is closed.** So the status goes from `pending` to `started`, and then to `completed` or `failed`. Right before the start, kitshn checks again that the person did not sign out everywhere, may do it and may use the page, that the button is the same, and that whoever set it up still may. **kitshn does not keep a secret value for you:** a press that sends variables (`env`) or `stdin` waits for its page, which sends it again after the approval. Then, or if kitshn gave up after an hour, the status is `approved`, and submitting the same handle and input starts it. Lost confirmation can leave the last observed step or `unknown`. Check the target before starting a new action. Only the original signed-in caller can recover the button outcome. Queues and buttons require the edge because it owns delivery alarms, Asks and Jobs.

Known limits of button recovery:

- If the kernel stops or fails after it claims a press and before it records an Ask or a start, the handle reads `unknown` at once. A claim older than one minute also reads `unknown`. The press never runs again. Check the target before you press again with a new handle.
- A copy of kitshn leaves out button receipts (`command_receipts`). After it comes back, an earlier handle reads `saved`, and submitting it again can run the op a second time. Check the target first.
- When `site.configure` itself waits for an Ask and the approver grants a longer approval, which installs a Wire, the configuration fails at its final recheck with “Site authority changed during validation”. Run `site.configure` again. The new Wire now authorizes it without an Ask.

#### Page through open tasks

Use `rows.length` for the number on screen. To show the number of open tasks across all pages, request `includeTotal` on the first read.

```js
const options = { where: { done: false }, sort: "createdAt", dir: "asc", limit: 25 };
const first = await todos.list({ ...options, includeTotal: true });
console.log(first.rows.length, "shown out of", first.total);
if (first.cursor !== null) {
  const next = await todos.list({ ...options, cursor: first.cursor });
  console.log(next.rows);
}
```

The page and total use the same read and the same row permissions. A filtered or author-only count can scan many rows, so request it only when needed. The agent operation `site.rows_list` accepts the same option.

Rows sort by `createdAt` in the order they arrived. If several arrive in one millisecond, each later one gets the next free millisecond, so `createdAt` can run slightly ahead of the clock.

Keep the same reader, filters and sort while paging. Each page sees current data. Refresh from the first page after changes to the sort order. A cursor from an older release using offsets, a replaced dataset or a moved or deleted boundary for a mutable sort returns a restart instruction. Discard the old pages and request the first page again without a cursor.

#### Index a filtered list

`indexes: ["status"]` makes sorting by `data.status` cheap. It helps neither a filter nor the grouped query of the tracker example below. A list with a filter, newest first, needs `compoundIndexes`. Rows that a page reads, measured with 5,000 rows, 100 matches and a page of 100:

| List | Without an index | With `indexes` | With `compoundIndexes` |
| --- | --- | --- | --- |
| Filter by a field, newest first | 5,000 | 5,000 | 136 |
| All rows, sorted by a field | 10,001 | 102 | not for this |

The Durable Objects free plan allows 5 million rows read per day, for all Sites and kitshn together. A page that lists 5,000 rows on each visit reaches that after 1,000 visits. A list for a reader who may see only their own rows (an `author` rule) has no index of its own and reads the collection until its page is full. A filter with a compound index helps there too. **Health → Cloudflare free plan → Where the rows went today** counts the rows of all Sites together as **Data of your Sites**.

Add `compoundIndexes: [{ where: ["status", "priority"], sort: "createdAt" }]` to the collection recipe. Use `list({ where: { status: "open", priority: 1 }, sort: "createdAt", dir: "desc" })`. The index supports both directions. Each index covers one collection, one to three distinct equality fields and either `createdAt` or `updatedAt`. A Site may declare up to four. Each text key keeps its first 64 characters, at most 256 bytes. The query still compares full values, including empty strings. Installing an index writes one index entry per row of its collection. In the worst case that is about 10,001 row writes for a full collection of 10,000 rows, and about 40,000 for four indexes. The Durable Objects free plan allows 100,000 rows written per day, so install indexes on large collections one at a time or on a quiet day. Each later row write also updates every index of its collection.

Kitshn applies indexes after approved configuration changes, when a machine opens or updates its Site database and when local preview starts. If installation fails, the same query still works and can scan more rows. A local Worker measured 1,001 writes to index 1,000 rows. With one index, a subsequent insert used five writes instead of four in Site storage, excluding the submission event.

### 3. Private ops dashboard with op buttons

A button restarts a Compose app. kitshn runs the op as the person who pressed it, under their own Wires, so an Ask or a passkey applies as anywhere else. Wires: your team with `use` on `ops`.

```ts
import { defineApp, site } from "kitshn";

export default defineApp(
  site({
    output: "public",
    card: "ops",
    ops: { restart: { cardId: "web", op: "compose.restart", allowInputKeys: ["service"] } },
  }),
);
```

```html
<!doctype html>
<button id="restart" disabled>Restart the app service</button>
<button id="check">Check status</button>
<a id="approve" hidden>Review the Ask</a>
<output></output>
<script type="module">
  import kitshn from "/_kitshn/sdk.js";

  const me = await kitshn.me();
  const slot = `restart:app:${me.leafId}`;
  const button = document.querySelector("#restart");
  const link = document.querySelector("#approve");
  const output = document.querySelector("output");
  const read = () => JSON.parse(localStorage.getItem(slot));
  async function refresh() {
    const handle = read();
    const result = handle && await kitshn.status(handle);
    output.textContent = result?.status ?? "Ready";
    link.hidden = result?.status !== "pending";
    if (!link.hidden) link.href = result.url;
    button.disabled = !me.signedIn || Boolean(handle);
  }
  button.onclick = async () => {
    button.disabled = true;
    try {
      await navigator.locks.request(slot, async () => {
        if (read()) return;
        const handle = await kitshn.prepare("op", "restart");
        localStorage.setItem(slot, JSON.stringify(handle));
        await kitshn.submitOp("restart", { service: "app" }, handle);
      });
    } finally {
      await refresh();
    }
  };
  document.querySelector("#check").onclick = refresh;
  await refresh();
</script>
```

- `compose.restart` needs `control` on `web`. The deploy identity (the Member who configures the button) must hold `compose.restart` outright on `web` with no Ask and no passkey. For an approval on each press by teammates, give the team a Wire on `web` with `ops: ["compose.restart"]`, level `control` and `asks` set to the Owner.
- This example keeps one restart per signed-in account. The browser lock serializes presses across tabs. After confirming the result, clear the slot with `localStorage.removeItem(slot)` before offering a new restart. Keep the handle while the outcome is uncertain.
- **With one approver or several, the last approval starts the restart, and nobody has to press again.** That is so for a prepared press, as in this example.
- For the ordinary `kitshn.op` helper, an Ask answers HTTP 202 with `{ status: "ask", askId, url }`. An approval starts nothing there: `wait()` says `approved`, and your page sends the same call again. `url` is the Approval page on the kitshn admin host.
- The button always targets its own `cardId`. `fixedInput` is input that the browser cannot change, and the browser can send only `allowInputKeys`.
- An op button can never run an op of `wire.*`, `member.*`, `room.*`, `card.*`, `ask.*`, `pause.*`, `change.*`, `machine.*`, `backup.*`, `device.*`, `copies.*`, `stores.*`, `clipboard.*`, `events.*`, `subscriptions.*` or `deliveries.*`, `files.drop_offline`, or an op that writes a capability: `secrets.*`, `values.*`, `actions.*`, `proxy.*`, `deploy.*`, `release.*`, `place.set_ingress`, `github.link_repo`, `site.configure`, `site.import`, `site.export`, `site.upload_add`, `site.upload_read` and `site.sql`. The caller must be signed in.

### 4. Media gallery or drop box

Signed-in Members upload photos. Once no row references a photo, its author or a Member with `control` can delete it. Wires: `everyone` with `view`, your family with `use`.

```ts
import { defineApp, site } from "kitshn";

export default defineApp(
  site({
    output: "public",
    card: "photos",
    live: true,
    collections: { photos: { rules: { delete: "author | control" } } },
    uploads: { enabled: true, maxBytes: 20_000_000, maxTotalBytes: 1_000_000_000, delete: "author | control" },
  }),
);
```

```html
<!doctype html>
<input type="file" accept="image/*" multiple />
<ul id="problems" role="status"></ul>
<div id="grid"></div>
<script type="module">
  import kitshn from "/_kitshn/sdk.js";

  const photos = kitshn.collection("photos");
  const me = await kitshn.me();

  document.querySelector("input").onchange = async (event) => {
    if (!me.canUse) return kitshn.login(); // a reader signs in first, then comes back
    const problems = document.querySelector("#problems");
    problems.replaceChildren();
    for (const file of event.target.files)
      try {
        const upload = await kitshn.upload(file);
        await photos.add({ uploadId: upload.id, url: upload.url, name: upload.filename });
      } catch (error) {
        // An empty file, one that is too large, or no space: say so and go on with the others.
        const line = document.createElement("li");
        line.textContent = `${file.name}: ${error.message}`;
        problems.append(line);
      }
  };

  async function render() {
    const { rows } = await photos.list({ limit: 200 });
    document.querySelector("#grid").replaceChildren(
      ...rows.map((row) => Object.assign(document.createElement("img"), { src: row.data.url, alt: row.data.name })),
    );
  }
  photos.subscribe(render);
</script>
```

- A file holds at most `maxBytes` (and at most 100 MB, about the limit of a Cloudflare request). All files together hold at most `maxTotalBytes`, whatever you set. Without it there is no limit.
- **Set `maxTotalBytes` before you let strangers upload,** which means everyone, or anyone who signs in. Without it they can fill your storage. Cloudflare charges for each GB above the free 10 GB of R2, and each file also takes from the rows that the free plan lets your kitshn write in a day. On a machine they can fill its disk. The request that opens such a Site says so, and so does its page on the map.
- **A photo or video loses the place where it was taken** before kitshn stores it. The picture, its rotation, the time and the camera stay, and so does the length of the file. It works for JPEG, PNG, WebP, HEIC, AVIF, MP4, MOV and M4A. If your Site needs the place, for example for a map of walks, set `uploads: { enabled: true, keepLocation: true }`.
- **What kitshn does not remove:** a place that somebody typed as text, notes of the camera maker, a second picture or video inside one file, the route that an action camera or dashcam records during a video, and compressed metadata. DNG and other raw formats stay as they come, and so does a file that kitshn cannot read.
- A file keeps its name with letters of every language, spaces and emoji, up to 200 bytes. Slashes, quotes, `<`, `>`, `&`, `=`, control characters, marks that turn the reading direction and leading dots go. The name is text of a visitor, so escape it in your page, for example with `textContent`.
- kitshn serves a file with `Content-Security-Policy: default-src 'none'; sandbox` and `X-Content-Type-Options: nosniff`, so a file never runs code on the site. Only raster images (PNG, JPEG, GIF, WebP, AVIF), PDF, plain text, audio and video open inline in the browser; every other type (including HTML, XML, SVG and JS) downloads.
- A file answers `HEAD` and a single byte range (`Range: bytes=0-99`, `bytes=100-` or `bytes=-100`) with `206 Partial Content`, so `<video>` and `<audio>` can seek, and Safari plays video. A range past the end gets `416`; a multi-part or malformed `Range` gets the whole file.
- `deleteUpload` removes the file. Remove its row too: a row and a file are separate.

### 5. Live tracker with inbound webhooks, crons and notifications

Machines and CI jobs post events. A named query sums them. Each morning a cron sends a digest to an external URL, and the page notifies you when something fails. Wires: `everyone` with `view`, so that a CI job reaches `/_kitshn/in/*` through Access.

```ts
import { defineApp, site } from "kitshn";

export default defineApp(
  site({
    output: "public",
    card: "tracker",
    kv: true,
    live: true,
    collections: { events: { rules: { create: "none" } } },
    queries: {
      pushes: {
        sql: "SELECT json_extract(data_json, '$.repo') AS repo, COUNT(*) AS pushes FROM rows WHERE collection = 'events' AND created_at > :since GROUP BY repo ORDER BY pushes DESC",
        params: ["since"],
      },
    },
    inbound: {
      ci: {
        auth: { secretStore: { storeId: "tracker-secrets", key: "CI_TOKEN" } },
        target: { kind: "collection", collection: "events" },
      },
      machine: { auth: "wire", target: { kind: "kv", key: "status", mode: "patch" } },
    },
    hooks: {
      digest: {
        target: { kind: "external", urlStore: { storeId: "tracker-secrets", key: "DIGEST_URL" } },
        delivery: "queue",
      },
    },
    crons: { morning: { schedule: "0 6 * * *", hook: "digest", payload: { kind: "daily" } } },
    notify: { enabled: true, recipients: ["<your Member id>"], level: "use" },
  }),
);
```

The `pushes` query defaults to `view`. Anyone who can view this Site can run it, including anonymous readers on a public Site. **Collection rules do not filter named SQL.** The query chooses which rows, keys and uploads it returns. A `:me` parameter supplies the caller’s principal ID or null. Only the SQL determines how that value limits the result.

Use `collection.list` when each reader should see only the rows allowed by the collection rules. For a report reserved for controllers, set `level: "control"` on the query. Run `kitshn check` to review each query’s required level. With full map visibility, `kitshn access tracker` also shows whether the public can run each query.

A GitHub Actions step posts an event with the secret as a bearer token:

```yaml
- run: >
    curl -fsS -X POST https://tracker.example.com/_kitshn/in/ci
    -H "Authorization: Bearer $CI_TOKEN" -H "Content-Type: application/json"
    -d "{\"repo\":\"$GITHUB_REPOSITORY\",\"sha\":\"$GITHUB_SHA\"}"
  env:
    CI_TOKEN: ${{ secrets.TRACKER_CI_TOKEN }}
```

```js
import kitshn from "/_kitshn/sdk.js";

const { rows } = await kitshn.query("pushes", { since: Date.now() - 86_400_000 });
kitshn.kv("status").subscribe(({ value }) => {
  if (value?.failed) kitshn.notify({ title: "A machine failed", body: String(value.failed), path: "/" });
});
```

- `auth: "wire"` takes a signed-in kitshn caller with `use` on the site, such as a machine or a token that sends its Access service token.
- With `secretStore`, the caller sends the secret (a key of a card) in `Authorization: Bearer <token>` or `X-Kitshn-Secret`. Access still stands in front of the host. On a private site, a caller with no Access login never reaches the webhook, so give `everyone` `view` for a CI job or another outside server.
- A GitHub repository webhook signs its body with HMAC and sends no bearer token, so it cannot call `/_kitshn/in/*` directly. Post from a GitHub Actions step, as above.
- A row that a secret writes has no author (`createdBy: null`).
- A cron is a 5-field schedule in UTC. Each run calls its hook with `{ cron, scheduledAt, payload }`.
- When the storage of the Site does not take new `crons` or `compoundIndexes` at once, kitshn tries again by itself. After some minutes the card says so.
- `notify` reaches only the Members in `recipients`, by Member id. A page names only the title, the body and a path of the site.

## Call a Site from a script on a machine

A script on a joined machine reads and writes a Site through [the loopback mesh](local-cli.md#reach-your-cards-from-local-tools-kitshn-mesh). It holds no token. This works for a Site at Cloudflare and for a Site on another machine. It does not work for a private Site **on the same machine**: that request goes straight to the Site without a token, so the Site sees nobody.

1. Give the machine a Wire on the Site: `view` to read, `use` to write. A Wire that needs a passkey or an approval opens nothing here.
2. Run `kitshn mesh` on that machine for the address, such as `http://board.kitshn.localhost:4783`.
3. Call the routes below `/_kitshn/`. Each write needs two headers: `X-Kitshn-Requested: 1`, and `Origin` with exactly the address that you call.

```sh
site=http://board.kitshn.localhost:4783
write=(-H "Origin: $site" -H "X-Kitshn-Requested: 1")
json=("${write[@]}" -H "Content-Type: application/json")

curl -fsS "$site/_kitshn/me"                       # who the Site sees, and its level
curl -fsS "$site/_kitshn/data/notes?limit=50"
curl -fsS "${json[@]}" -d '{"title":"Backup done"}' "$site/_kitshn/data/notes"

# Change a row only if nobody else did: 409 means that it changed since you read it.
# <revision> is the "revision" of the row, such as r0123….
curl -fsS "${json[@]}" -X PATCH -H 'If-Match: "<revision>"' -d '{"done":true}' "$site/_kitshn/data/notes/<id>"

# An upload needs the current daemon on this machine. With an older one the Site answers 411.
curl -fsS "${write[@]}" -H "Content-Type: text/plain" --data-binary @report.txt "$site/_kitshn/uploads?filename=report.txt"
```

- **The Site sees the machine.** `/_kitshn/me` says `kind: "place"`, and rows of the script have the machine as `createdBy`. So `author` rules, `:me` and personal keys belong to the machine, not to you. If the machine is in the identity of a person, they are the ones of that person.
- **Every program of that OS user can do the same.** Give the machine only the level that the script needs.
- **A Site that everybody can open** without a login does not learn which machine calls. There a script can do only what everybody can. Use an [inbound webhook with a secret](#5-live-tracker-with-inbound-webhooks-crons-and-notifications), or take the public Wire away.
- **A token Member** opens no page and no data of a Site at Cloudflare, only an inbound webhook with `auth: "wire"`.

## Breaking changes

These changes protect visitors’ data and files. Sites written for earlier releases may need to change.

- **A name holds no email address.** `name` in `/_kitshn/me`, in presence and in the `actor` of a hook reads `dana` for a guest who was invited as `dana@example.com`. A Site that took the address from the name finds none. Ask for it in a form. To tell people apart use `principalId`, which stays as it is.
- **Uploads have no limit unless you set one.** Earlier releases stopped at 250 MB per Site. If strangers can upload, set `maxTotalBytes` and deploy again.
- **Photos and videos of visitors lose their place.** A Site that reads the place from an upload finds none until its recipe sets `keepLocation: true` in `uploads` and you deploy it again. Files that kitshn stored before stay as they are. See [what kitshn removes](#4-media-gallery-or-drop-box).
- **A file name can hold any letter.** Earlier releases kept only `A-Z`, `a-z`, `0-9`, `.`, `_` and `-`. A page that puts `upload.filename` into HTML or an address must escape it.
- **Guests no longer follow queued hook calls live.** Live `hook` events go only to the signed-in sender and to Site control. `GET /_kitshn/delivery/<id>` (`kitshn.deliveryStatus(id)`) answers 404 to a guest, as it does for any delivery the caller did not send. On a public Site, `kitshn.hook(...).onStatus(...)` no longer fires for a guest. To show progress to guests, prepare a handle with `kitshn.prepare("hook", name)`, send with `kitshn.submitHook(name, payload, handle)` and poll `kitshn.status(handle)`. It answers with the delivery’s status in the same browser, which holds the recovery cookie. Signed-in senders can keep using `onStatus`.
- **A referenced file cannot be deleted.** `DELETE /_kitshn/uploads/<id>` (`kitshn.deleteUpload(id)`) answers 409 `attached` while any row’s ID or JSON contains the upload ID. Remove or replace the reference in the row first, then delete the file.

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

For a synchronous hook targeting a sibling Worker or socket-based Compose app, `kitshn try --app board` also starts the referenced backend locally. Review its build and runtime commands first. Compose requires Docker. The [calculator example](../../examples/active-sites/worker-calculator/README.md) includes both the page and receiver. The route check alone does not exercise the hook.

Test Access login and logout, literal card and external hooks, queued delivery, Turnstile, op buttons, Asks and Web Push on the edge. After local checks pass, these routes return `501 unsupported`. The preview warns about crons at startup and skips them.
