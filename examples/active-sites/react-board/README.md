# House notes

Open the same Active Site in two tabs. A note added in one appears in the other. The board shows five notes per page. A reader can browse but cannot add a note.

## Run from this checkout

Use Node 24 or later, pnpm and Bun. From the repository root, package the same CLI and browser entries that an edge release ships.

```sh
pnpm install --frozen-lockfile
pnpm --filter kitshn build
(cd packages/kitshn && pnpm pack --out dist/kitshn.tgz)
cd examples/active-sites/react-board
pnpm --ignore-workspace install
pnpm types
pnpm dev
```

In another terminal in this example folder, run `pnpm preview`. Open [the local board](http://127.0.0.1:8787). Edit the heading in [Board.tsx](Board.tsx) while typing a note. The heading changes and your draft stays.

Stop the preview and run `KITSHN_TRY_AS=view pnpm preview` to see a read-only board. Each restart creates a fresh local database. Stop both processes when you finish.

For a separate project, replace the local `file:` dependency in [package.json](package.json) with the [package of the supported version](https://github.com/Yarden-zamir/kitshn/releases/latest/download/kitshn.tgz). If your kitshn runs a newer build, take the package of that [release](https://github.com/Yarden-zamir/kitshn/releases). Include the generated declarations in your TypeScript project. The [recipe](kitshn.recipe.ts) defines the row shape. The [client](client.ts) reads its type from the generated declarations.

## Check the app

```sh
pnpm exec playwright install chromium
pnpm test
```

The test generates types, checks TypeScript and builds with Vite. Chromium runs against the Vite dev server and the built files behind `kitshn try`. It checks live updates, draft preservation during a hot edit and refusal of reader writes. The HMR edit runs in a disposable copy. The built preview uses local Wrangler and may download it on first use.
