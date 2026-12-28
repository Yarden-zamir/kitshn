# Make a view of kitshn

A view shows your Rooms and cards. Map and List are part of kitshn, and a card can bring one of its own: a page that you or your agent write, such as "my machines as a table". It stands next to Map and List once you add it.

A view reads and opens things. It changes nothing. People change things in the panels and menus of kitshn, which a view can open.

## Make one

1. Write a page. Start with [the machine table](https://github.com/Yarden-zamir/kitshn/blob/main/examples/views/machines/index.html): one HTML file.
2. Publish it as a view, and name what it may read:

   ```sh
   kitshn publish ./machines --view "Machines" --shows "Home lab"
   ```

3. Open its card on the map and turn on **In my views**.

With a recipe, the app says it:

```ts
import { defineApp, site } from "kitshn";

export default defineApp(
  site({
    output: "public",
    view: { name: "Machines", shows: ["Home lab"] },
  }),
);
```

| Setting | What it says |
| --- | --- |
| `name` | The name in the switch, with up to 40 characters. The picture there is the icon of the card. |
| `shows` | The Rooms and cards that it may read, by name or ID. Each becomes a share with the view. |
| `path` | Its page at the address of the card. `/` when you set nothing. |
| `loads` | The websites that the page may load from and send to, such as `cdn.example.com`. None when you set nothing. |

`view: false` ends it. A deploy never takes a share away that `shows` named before: remove it on the map.

The page, the setting and each share can need an approval, one after the other. The page is live after the first one. Run the same command again after each.

To see it before you publish, run `kitshn try`. It prints an address where the page runs in a frame with demo data, also in dark and with nothing shared.

## Write the page

```html
<ul id="cards"></ul>
<script type="module">
  import { ask, onState } from "/_kitshn/view.js";

  onState(({ cards }) => {
    document.querySelector("#cards").replaceChildren(
      ...cards.map((card) => {
        const button = document.createElement("button");
        button.textContent = card.name;
        button.onclick = () => ask({ ask: "open-card", cardId: card.id });
        return button;
      }),
    );
  });
</script>
```

- **`onState`** gives the whole state now and after each change. Draw all of it again, and keep nothing.
- **Names come from other people.** Put them in with `textContent`, never as HTML, and give the element `dir="auto"`.
- **Keep the order** of `rooms` and `cards`, so people find the same one in every view.
- **`ask`** answers `done`, `waits`, `refused` or `unknown`. kitshn tells the person why, so the page needs no words for it.
- **Colors:** `document.documentElement.dataset.theme` is `light` or `dark`.
- Ignore a field that you do not know. kitshn adds some later.

| In the state | What it is |
| --- | --- |
| `rooms` | `id`, `name`, `parentId` of a Folder, `isPrivate`, `isPublic`, `color` |
| `cards` | `id`, `roomId`, `name`, `icon`, `kind`, `health`, `line`, `on` (its machine), `running`, `main` (its address), `isPublic`, `isAlone`, `pending` |
| `selected`, `openCard`, `search`, `show` | What the person selected, opened and searched, and the card to show |
| `paused`, `look` | Whether kitshn takes changes now, and how the page looks |

`health` is `ok`, `attention`, `problem`, `off` or `unknown`. Nothing watches an `unknown` card, so show no state for it. The [types](https://github.com/Yarden-zamir/kitshn/blob/main/packages/core/src/view-contract.ts) say each field.

| Ask for | What happens |
| --- | --- |
| `{ ask: "open-card", cardId }` | Opens the panel of the card |
| `{ ask: "menu", of: { cardId }, at: { x, y } }` | Opens the menu of a card, or of a Room with `roomId`, at a place in your page |
| `{ ask: "main", cardId }` | Opens the address of the card |
| `{ ask: "choose-room", cardIds }` | Opens the list of Rooms, where the person can move the cards |
| `{ ask: "new", what, roomId }` | Opens what makes a `card` or a `room` |
| `{ ask: "select", cardIds }`, `{ ask: "clear-search" }` | Selects exactly these cards, or clears the search |

What opens something needs a click of the person in your page in the last seconds. Anything that changes a card is `refused`.

A page of an app of its own takes a copy of `https://<any Site of yours>/_kitshn/view.js` along.

## What a view reads

- **Its shares decide.** The view has a Member, **View: Machines**. Share a Room or a card with it on the map, with **view**, like with anybody else, also with an end. Nobody can sign in as it, so such a share gives nobody anything.
- **Each person gets the smaller of two:** what the view may read, and what they see themselves. Two people see different things in one view.
- **It never gets** people, shares, requests, notes, History, keys or what somebody types into the search.
- **If you take a share away,** an open view starts anew at once with what is left. Without any share, kitshn shows the reason in its place.
- **Undo** of a deleted card or view brings it back with its shares.

## What can leave it

**A view can send away what it reads.** Only share with it what you would tell whoever can change its page. The request for a share names them. A new version of the page goes live without a new request, as with every app.

- **A Site on Cloudflare:** in the frame, the page loads from and sends to its own address and the websites in `loads`, and no others. This stops trackers and mistakes. It does not stop a page that means harm, which can still use WebRTC or a service worker.
- **An app of its own,** such as a Worker, a Compose app or a Site on a machine: kitshn does not serve the page, so it cannot limit it.
- **Always:** the page runs without a login of kitshn. It opens no window, sends no form, asks for no passkey, reads no clipboard and does not leave its frame. The bar above it belongs to kitshn and names it. A dialog that the page draws approves nothing.

## If it does not work

- **"… does not answer".** The page did not load, or it does not use `view.js`. If the page is private, open it once in a tab to sign in, then press **Try again**.
- **"… has no address that opens here".** A browser opens no plain HTTP page inside kitshn. Give the card an address on HTTPS.
- **An image or a script is missing.** Its website is not in `loads`.
- **The view is not in the switch.** "In my views" counts for one browser on one device.
