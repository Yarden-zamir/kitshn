# Tile Studio

Design one 8 by 8 tile together. People paint on the page. An agent paints and changes the design through kitshn ops on the same Site. Every open page sees each change live, whoever made it.

The tile is never stored. Each page replays the strokes of the current canvas under the current settings with [pattern.js](site/pattern.js), so a change of symmetry repaints every stroke at once.

| What | Where | Who |
| --- | --- | --- |
| Settings: name, symmetry, repeat, canvas number | the state document (`site.kv_get` and `site.kv_patch` with key `state`) | read: `view`, write: `use` |
| Strokes: `{ x, y, color, epoch }` | collection `strokes` | read: `view`, add: `use`, take back: its author or `control` |

## Play

1. Open the Site. Without a login, the page says that you are watching and offers **Sign in to paint**.
2. Pick a color and click cells. **Paper** erases. **Take back my last stroke** removes your own last stroke.
3. Change **Symmetry** or **Repeat** and watch the tile and the wallpaper change on every open page.
4. **New canvas** starts an empty tile. The strokes of the old canvas stay in the collection.
5. Open the Site in a second tab or on a second device, or have a second person open it. Their names show at the top while they are there.

Each control is a button, a select or a slider with a label, so a keyboard or screen reader reaches each cell by its position and color.

## Let an agent play

An agent finds the card of this Site with `kitshn state --json` by its hostname. Then it uses the same ops as any other kitshn client, under its own Wires:

```sh
kitshn op site.kv_get '{"cardId":"<card>","key":"state"}'
kitshn op site.rows_list '{"cardId":"<card>","collection":"strokes","where":{"epoch":0},"sort":"createdAt","dir":"asc","limit":200}'
kitshn op site.rows_mutate '{"cardId":"<card>","collection":"strokes","action":"create","data":{"x":3,"y":2,"color":"coral","epoch":0}}'
kitshn op site.kv_patch '{"cardId":"<card>","key":"state","patch":{"symmetry":"quad"}}'
```

- `x` and `y` are whole numbers from 0 to 7. `color` is `ink`, `sun`, `coral`, `sea`, `leaf` or `paper`. `epoch` is the canvas number from the state document.
- The row shape checks only types. A stroke that breaks a rule of the game, such as `x: 12`, still gets stored, but it paints nothing and the page names the broken rule.
- An agent without `use` on the Site gets refused or an Ask, as a reader on the page does.

## Run from this checkout

Package the CLI once from the repository root, then serve the Site locally:

```sh
pnpm install --frozen-lockfile
pnpm --filter kitshn build
cd examples/active-sites/tile-studio
node ../../../packages/kitshn/dist/kitshn.mjs try --port 8787
```

Open [the local studio](http://127.0.0.1:8787) in two tabs. `KITSHN_TRY_AS=view` shows the reader's page. The local preview has one identity per run.

## Check it

- `node --test pattern.test.mjs` checks the rules of the game. CI runs it with the other examples.
- `node live.browser.mjs` drives Chromium against `kitshn try`. Two pages stay in step, and a write from outside the page arrives live. A stroke that breaks a rule is named. A page of another origin frames the Site, and it still paints. A reader is refused with 403. It needs `playwright` next to it and a Chromium for Playwright. Set `TILE_SHOTS=<folder>` to keep screenshots.
