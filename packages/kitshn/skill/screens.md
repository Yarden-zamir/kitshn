# The Screen and the views

kitshn makes a card with the name **Screen** in Private. It holds the places of the Rooms and cards on the Map and the List. Whoever has **Control** on it places what they see for everybody. When anybody else moves a tile, it goes back and the page says why. You can rename the card or move it to another Room, but the only Screen stays.

The List shows the website of a large tile below its row.

- **Select several cards:** hold one on a phone, or press it with **⌘**, **Ctrl** or **Shift** on a computer. **Select** in the menu of a card does the same. Then press more cards, or **All** for every card that shows. A search or a folded Room leaves cards out. **⌘A** or **Ctrl+A** also takes all.
- **Fold all Rooms:** hold the arrow of a Room, or press it with **Alt**. The same entry is in **⋯** of the Room.

### Several Screens

Another Screen shows the same Rooms and cards with places and views of its own, such as for a display in the kitchen. Open the first tab, **Map** or **List**, and choose **New Screen…**. It can start with the places of the one that is open. Your device stays on its own Screen unless you say otherwise, and the link for a display comes right after. With two or more, the first tab says which one this device shows. A phone has room for one name there: **Map** or **List** on the Screen that new devices show, and the name of the Screen on any other.

- **Which one a device shows:** open the first tab and choose it under **Screen of this device**. The device remembers it. You see a Screen there if you see its card.
- **What it shows:** open its card. Choose the **Views on this Screen**, what it **Opens with**, and whether **Devices that chose no Screen show this one**. Exactly one Screen does. Whoever chooses another one needs **Control** of both, and the one before keeps its settings.
- **A display on the wall:** choose **Copy link for a display** on its card and open that link there. It shows nothing around the view. **Show the bars** brings them back, and **Hide the bars** takes them away again.

### Let an agent open something in front of you

Share the card of a Screen with your agent, at **Use**. Then it can open a card, a request or an address on the page that you used last:

```sh
kitshn op screen.open '{"cardId":"<screen card>","open":{"cardId":"<card>"}}'
```

- The page says who opened it. **Pause** stops them in this tab. **Back to Health**, or whatever stood there before, is one press away.
- What waits for your press ends when you choose another Screen.
- While you type or a form is open, it waits as a line at the bottom until you select **Yes, show it**.
- The share editor proposes to ask you first. Under **Who**, choose the agent to change that.
- Without an open page nothing happens, and the agent reads why.
- An agent of nobody, a machine or a repository needs **Control** and `screen.open_any`. That also reaches every page of a Screen, such as the display in the kitchen: `"on":"all"`.
- An event can do it too: `run: { op: "screen.open", input: { cardId: "<screen card>", open: { cardId: "<card>" } } }`. See [events](events.md).
- A button of your app can do it too, with `op: "screen.open"` and the Screen as its `cardId`. Whoever presses it and whoever set it up both need **Use** on the Screen. The page names your app.

The Map and the List are Members too, under **Who** → **Views**. Each starts with one share of everything. That share gives nobody access: a view shows and does only what you may. To limit what a view can do, change its share. For example, set the share of the Map to **Use**. Then nobody can move or delete a card from the Map any more, while the List still can. What the share does not allow looks off in that view and says why. The panels of kitshn, the command line and agents stay as they are: they need your access only.

A view can also **ask you first**. Open **Who** → **Views**, choose the view, and select **Ask me first** under **Questions**. kitshn then shows each change on its own page before the view makes it: what changes, and who gets or loses access. It also asks before the view gets a secret, an uploaded file or a copy of all data of a Site. What kitshn itself shows of a card comes without a question, such as its state, its logs, the output of its Jobs, and the rows and keys of a Site. Nothing happens without **Yes, do it**. Escape, a reload or another view means no. A view that only looks never asks, so a share that lets it do no more offers no **Ask me first**.

A view can also ask for something while you do nothing, such as every minute. Then no dialog comes over your work. A line at the bottom says "Machines wants to change something", and **Look at it** shows the question. Until then nothing changes. **Pause it** stops that view in this tab.

- **Do not ask again…** lists what the view may do without asking from then on, the smallest first. What already waits and is covered runs too. **Ask me first** brings the question back.
- **No, and pause this view** refuses all that waits. The view changes nothing in this tab until you select **Let it go on**.

Any other share can ask the person at the page too: choose **The person at the page** where a share names who approves, or use `--ask-at-page` with `kitshn access`. A program has no page, so it gets nothing from such a share, except on a Screen: there the page asks that it reaches.

**Who has access** lists the views below the people. If you remove the share of a view, that view shows a message in the place of your Rooms, with a button to share everything with it again. kitshn never brings the share back by itself.
