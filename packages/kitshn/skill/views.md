# Make a view of kitshn

A view shows your Rooms and cards. The Map and the List are part of kitshn, and a card can bring one of its own: a page that you or your agent write, such as "my machines as a table". It stands next to Map and List once you add it.

A view can do whatever the Map can do, and run any operation of kitshn. What it may do stands in its shares, and through it nobody does more than they may do anyway.

## Make one

1. Write a page. One HTML file is enough. [Write the page](views.md#write-the-page) has a complete one.
2. Publish it as a view, and say what it may do:

   ```sh
   kitshn publish ./machines --view "Machines" --may "view Home lab" --may "compose.restart Home lab" --may "screen.open"
   ```

   The page goes to the Room Private. If you cannot see Private and exactly one other Room is there for you, it goes to that one. Else name the Room with `--room Garden`. An agent should always name it, because a share somewhere else can let it see one more Room. If the Room does not take the page, the refusal names those that do.
3. If that needs an approval, somebody says yes once, to the page and all of its shares. Then run the same command again, or add `--wait-for-approval` and it goes on by itself.
4. Press **Map** or **List** and choose **Machines · Add**, or open its card and turn on **In my views**. Whoever says yes to the request finds the same switch there. It counts for one person on one device.

To see the page before that, run `kitshn try` in a folder with a recipe. It prints an address where the page runs with demo data. It answers each request as kitshn does, and says which need is missing.

With a recipe, the app says it:

```ts
import { defineApp, site } from "kitshn";

export default defineApp(
  site({
    output: "public",
    view: {
      name: "Machines",
      needs: [
        { may: "view", on: "Home lab" },
        { may: "compose.restart", on: "Home lab" },
        { may: "screen.open" },
      ],
    },
  }),
);
```

| Setting | On the command line | What it says |
| --- | --- | --- |
| `name` | `--view` | The name in the switch, with up to 40 characters. The picture there is the icon of the card. |
| `needs` | `--may` | What it may do, and where |
| `loads` | `--loads` | The websites that the page may load from and send to, such as `cdn.example.com`. None when you set nothing. |
| `path` | | Its page at the address of the card. `/` when you set nothing. |

`view: false` ends it. Its shares go too.

## What it may do

Each need is a share with the view, such as **View: Machines**:

- **What:** a level (`view`, `use` or `control`), an operation (`compose.restart`), several (`place.stats,compose.restart`), or a name of the page (`screen.open`). `kitshn ops` lists the operations.
- **Where:** a Room or a card, by its name. A Room covers all that is in it, and `kitshn` covers everything. A workflow that does not see the place writes `room:<id>` or `card:<id>`. The names of the page need no place. They are about the Screen that every device starts with, and `screen.open Kitchen` is about another one.
- **Whether it asks.** Reading asks nothing, except for a secret. Before each change, kitshn asks the person at the page, and shows what changes. `--may-without-asking` or `asks: false` turns that off for one need. Whoever controls the place can change it later, under **Who** → **Views**.

- **People and shares:** a view on a Room shows its cards, and not who else has access. `state.read kitshn` reads the whole map with all people and shares, for a person who may see them.

Give a view as little as it needs. Everybody who says yes reads each line.

| Name of the page | What it gives |
| --- | --- |
| `screen.read` | Read what the person selected and opened |
| `screen.select` | Select cards |
| `screen.open` | Open a panel, a menu or the address of a card |
| `screen.search` | Read and change the search text |
| `screen.arrange` | Place the shared tiles of the Map |

**A new version keeps its shares** and goes live without a request. If it needs more, only that asks. Until then the rest works, and the new part hears `refused`. A share that somebody took away stays away. The panel of the card shows what the view asked for and does not have.

## Write the page

```html
<!doctype html>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width" />
<ul id="cards"></ul>
<script type="module">
  import { ask, onState } from "/_kitshn/view.js";

  const button = (text, onclick) => Object.assign(document.createElement("button"), { textContent: text, onclick });

  onState(({ cards }) => {
    const list = document.querySelector("#cards").cloneNode();
    list.append(
      ...cards.map((one) => {
        const item = document.createElement("li");
        item.dir = "auto";
        item.dataset.card = one.id;
        item.append(button(one.name, () => ask({ ask: "open-card", cardId: one.id })), ` ${one.line}`);
        if (one.kind === "Compose app")
          item.append(
            button("Restart", () => ask({ ask: "call", op: "compose.restart", input: { cardId: one.id } })),
          );
        return item;
      }),
    );
    // The same as before? Then the list stays, and so does the focus of the keyboard.
    const old = document.querySelector("#cards");
    if (list.innerHTML !== old.innerHTML) old.replaceWith(list);
  });
</script>
```

- **`onState`** gives the whole state now and after each change. Build all of it again and keep nothing, but leave the page alone if it looks the same. While something runs, a state can come twice a second, and new buttons take the focus of the keyboard away.
- **While somebody presses something,** `onState` waits until they let go, so no press gets lost. `getState()` has the newest state at any time.
- **Names come from other people.** Put them in with `textContent`, never as HTML, and give the element `dir="auto"`.
- **Keep the order** of `rooms` and `cards`, so people find the same one in every view.
- **Colors:** `document.documentElement.dataset.theme` is `light` or `dark`.
- **Ignore what you do not know.** kitshn adds fields, values and requests later. Show nothing for a `health` or a `pending` that you do not know.

Two whole examples: [the machine table](https://github.com/Yarden-zamir/kitshn/blob/main/examples/views/machines/index.html) reads the load of each machine and restarts an app. [The second map](https://github.com/Yarden-zamir/kitshn/blob/main/examples/views/map/index.html) moves cards, places tiles and shares, in about 300 lines. It works on everything:

```sh
kitshn publish ./map --view "Second map" --may "view kitshn" --may "state.read kitshn" \
  --may "card.move,room.move,wire.set kitshn" --may "screen.open" --may-without-asking "screen.arrange"
```

### What it gets

| In the state | What it is |
| --- | --- |
| `rooms` | `id`, `name`, `parentId` of a Folder, `isPrivate`, `isPublic`, `color`, `pending` |
| `cards` | `id`, `roomId`, `name`, `icon`, `kind`, `health`, `wrong`, `advice`, `line`, `on` (its machine), `running`, `main` (its address or first Action), `preview`, `isPublic`, `lan`, `isAlone`, `pending` |
| `facts` | What is behind them: `graph` with the Rooms, cards, Members and Wires (each a `Map` by ID), `viewer`, `machines`, `activity`, `pages` and more |
| `tiles` | Where everything stands on the Map |
| `selected`, `openCard`, `found`, `searchText`, `show`, `lens` | What the person does now. `selected` and `openCard` need `screen.read`, and `searchText` needs `screen.search`. |
| `may` | The requests that the shares of the view allow somewhere, such as `move-cards` |
| `paused`, `look`, `settings` | Whether kitshn takes changes now, and how the page looks |

`health` is `ok`, `attention`, `problem`, `off` or `unknown`. Nothing watches an `unknown` card, so show no state for it. `wrong` says what is wrong, and `advice` what to do about it: up to three `steps` and a `command` to copy. Where `advice` is there, show a small "!" that asks for `what-to-do`. kitshn then opens the same note as on the Map, with the button that repairs it. The [types](https://github.com/Yarden-zamir/kitshn/blob/main/packages/core/src/view-contract.ts) say each field.

**Start nothing that cannot end.** Where `may` has no `move-cards`, let nobody drag a card. Where `facts.moreWires` is true, the view may not read every Wire, so show no number of them.

### What stays the same

A view that works today works with the next versions of kitshn. No field, value or request on this page goes away or gets another meaning without a new version of the contract, and `contract` in the state says which one it is. Two parts stand outside of that promise, because they show how kitshn works inside:

- **`settings`**, which belong to the Map, and `show` of the request `lens`, which changes two of them.
- **In `facts`**, the `capabilities` of a card, the conditions of a share, and whatever this page does not name. Of a share in `graph.wires` you can count on `who`, `targetKind` and `targetId`, `level`, `ops` and `endsAt`. Do not show `asks` or `needsPasskey`: `asks` names only the first of several people. Use `kind`, `health`, `wrong`, `running`, `main` and `pending` of the card in their place.

**A kitshn that is older than your page** answers `unknown` to a request that it does not have, while a missing share answers `refused`. A field that it does not have is `undefined`.

### What it can ask for

`ask` answers `done`, `waits` (somebody has to approve it), `refused` or `unknown`, and `menu` answers `{ picked }` for an entry of your own. kitshn tells the person why, so the page needs no words for it. If something has to happen first, such as a domain that is missing, that message has the button for it.

| Ask for | It needs |
| --- | --- |
| `{ ask: "read-pages", cardIds }`, `show-previews` | `state.read`, or `view` on the cards |
| `{ ask: "open-card", cardId }`, `what-to-do`, `visit`, `menu`, `share`, `new`, `choose-room` | `screen.open` |
| `{ ask: "select", cardIds }` | `screen.select` |
| `{ ask: "move-cards", cardIds, roomId }` | `card.move` |
| `{ ask: "place-tiles", tiles }` | `screen.arrange` |
| `{ ask: "give-access", of: { cardId }, memberId, level }` | `wire.set`, and all that it gives |
| `{ ask: "rename-card", cardId, name }`, `{ ask: "rename-room", roomId, name }` | `card.set_data`, `room.rename` |
| `{ ask: "delete-card", cardId }`, `{ ask: "delete-room", roomId }`, `{ ask: "new-folder", roomId }` | `card.delete`, `room.delete`, `room.create` |
| `{ ask: "call", op, input }` | The operation `op`, on what the call is about |

**`call` runs any operation.** It answers `{ result }`, or `{ why }` in words for a person:

```js
const { result, why } = await ask({ ask: "call", op: "place.stats", input: { cardId, window: "1h" } });
```

- **A call costs the kitshn something,** and a free Cloudflare account has 100,000 requests a day. Read once a minute at most. In the background, kitshn runs none.
- **A call that nobody pressed anything for asks nobody.** One that needs a yes then only says so.
- **Some operations work for no view,** such as `ask.answer` and `state.read`. A view can approve nothing, and finds the map in its state.

### The website of a card

A view can show the website behind a card, as the Map does on a large tile:

1. Ask for `read-pages` once for each card with an address. Its icon then comes too.
2. Where `preview` of the card is not null, put an empty element with `data-preview="<its ID>"` at the place for it. `view.js` tells kitshn where that is, also while the page scrolls.

```js
if (one.preview) {
  const place = document.createElement("div");
  place.dataset.preview = one.id;
  place.style.height = "150px";
  item.append(place);
}
```

- **The person chose it once,** with the size of the tile, the display settings of the card and the setting for live previews. `live` is the website itself, and `image` its picture. An app that is off shows its picture or nothing.
- **kitshn draws it over the page,** because the website can need the login of the person. So nothing of the page can lie over it, and it ends where the scrolling part around the element ends.
- **A press goes through it** to the page of the view. The view cannot read the website or reach its window. The website knows its size, and it could write to the view if both work together.
- **While your page shows a dialog or menu of its own,** take `data-preview` away, or the website lies over it.
- **A website that takes the keyboard** by itself stops, and its place says so.
- **Six websites run at once** at most, and only those that somebody sees.
- **A website that adds steps to the history** takes a press of Back for each, as on the Map.

### Files and people that somebody drags over it

Give each card an attribute `data-card="<its ID>"`, and each Room and Folder `data-into="<its ID>"`. A file that somebody drops there then goes into that Room, and a Member from **Who** gets access. kitshn takes both, so the page never gets the file. While they drag, `dropRoom` and `dropMember` say what is under the pointer.

## What a view reads

- **Its shares decide,** by the same rule as for a person. Nobody can sign in as the view, so such a share gives nobody anything.
- **Each person gets the smaller of two:** what the view may read, and what they see themselves. Two people see different things in one view.
- **If you take a share away,** an open view starts anew at once with what is left. Without any share, kitshn shows the reason in its place.
- **Undo** of a deleted card or view brings it back with its shares.

## What can leave it

**A view can send away what it reads.** Only share with it what you would tell whoever can change its page. The request names them. A new version of the page goes live without a new request, as with every app.

- **A Site on Cloudflare:** in the frame, the page loads from and sends to its own address and the websites in `loads`, and no others. This stops trackers and mistakes. It does not stop a page that means harm, which can still use WebRTC or a service worker.
- **An app of its own,** such as a Worker, a Compose app or a Site on a machine: kitshn does not serve the page, so it cannot limit it.
- **Always:** the page runs without a login of kitshn. It opens no window, sends no form, asks for no passkey, reads no clipboard and does not leave its frame. The bar above it belongs to kitshn and names it. A dialog that the page draws approves nothing.

## What a page in a frame cannot do

A page of another website stands behind a border of the browser, so a few things differ from the Map:

- **Its own menus and dialogs end at the edge of the frame.** Those that kitshn opens for it do not.
- **The keys go to the page** while somebody works in it. The shortcuts of kitshn work again after a press outside.
- **The picture of a website** (`ogImage`) loads only if its website is in `loads`. [`data-preview`](views.md#the-website-of-a-card) shows it without that. Icons of cards work, because kitshn sends the image itself.
- **After it opened something,** a press on that rests for a moment. The page chose when it opens, and no press meant for the page should land there.
- **Its name** in the bar opens what it may do, with a button to change it. For the Map and the List, that stands in the switch, below the open one.
- **Pause** in the bar stops everything that it wants to change or open, until you let it go on. It still shows the map, icons and previews.

## If it does not work

- **"… does not answer".** The page did not load, or it does not use `view.js`. If the page is private, open it once in a tab to sign in, then press **Try again**. An app of its own takes a copy of `https://<any Site of yours>/_kitshn/view.js` along.
- **"… has no address that opens here".** A browser opens no plain HTTP page inside kitshn. Give the card an address on HTTPS.
- **"You may do this, but "View: Machines" may not".** A need is missing, or somebody took the share away. The panel of the card has a button for whoever may share it.
- **An image or a script is missing.** Its website is not in `loads`.
- **The view is not in the switch.** **In my views** counts for one browser on one device.
