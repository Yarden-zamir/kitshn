# Five kinds of Active Site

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

A script on a joined machine reads and writes a Site through [the loopback mesh](remote.md#reach-your-cards-from-local-tools-kitshn-mesh). It holds no token. This works for a Site at Cloudflare and for a Site on another machine. It does not work for a private Site **on the same machine**: that request goes straight to the Site without a token, so the Site sees nobody.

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
- **A Site that everybody can open** without a login does not learn which machine calls. There a script can do only what everybody can. Use an [inbound webhook with a secret](site-examples.md#5-live-tracker-with-inbound-webhooks-crons-and-notifications), or take the public Wire away.
- **A token Member** opens no page and no data of a Site at Cloudflare, only an inbound webhook with `auth: "wire"`.

## Breaking changes

These changes protect visitors’ data and files. Sites written for earlier releases may need to change.

- **A name holds no email address.** `name` in `/_kitshn/me`, in presence and in the `actor` of a hook reads `dana` for a guest who was invited as `dana@example.com`. A Site that took the address from the name finds none. Ask for it in a form. To tell people apart use `principalId`, which stays as it is.
- **Uploads have no limit unless you set one.** Earlier releases stopped at 250 MB per Site. If strangers can upload, set `maxTotalBytes` and deploy again.
- **Photos and videos of visitors lose their place.** A Site that reads the place from an upload finds none until its recipe sets `keepLocation: true` in `uploads` and you deploy it again. Files that kitshn stored before stay as they are. See [what kitshn removes](site-examples.md#4-media-gallery-or-drop-box).
- **A file name can hold any letter.** Earlier releases kept only `A-Z`, `a-z`, `0-9`, `.`, `_` and `-`. A page that puts `upload.filename` into HTML or an address must escape it.
- **Guests no longer follow queued hook calls live.** Live `hook` events go only to the signed-in sender and to Site control. `GET /_kitshn/delivery/<id>` (`kitshn.deliveryStatus(id)`) answers 404 to a guest, as it does for any delivery the caller did not send. On a public Site, `kitshn.hook(...).onStatus(...)` no longer fires for a guest. To show progress to guests, prepare a handle with `kitshn.prepare("hook", name)`, send with `kitshn.submitHook(name, payload, handle)` and poll `kitshn.status(handle)`. It answers with the delivery’s status in the same browser, which holds the recovery cookie. Signed-in senders can keep using `onStatus`.
- **A referenced file cannot be deleted.** `DELETE /_kitshn/uploads/<id>` (`kitshn.deleteUpload(id)`) answers 409 `attached` while any row’s ID or JSON contains the upload ID. Remove or replace the reference in the row first, then delete the file.
