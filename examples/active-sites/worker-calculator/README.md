# Worker calculator

Send quantities to a private Worker through the Site’s synchronous `calculate` hook. This receiver has no database and performs no privileged action.

## Run the Site and Worker together

From this directory, use the CLI built from this checkout with Node 24.

```sh
node ../../../packages/kitshn/dist/kitshn.mjs try --app board
```

Build that CLI once with `pnpm --filter kitshn build` at the repository root. The first run downloads the bundler and Wrangler. The recipe starts the API Worker and the Site on separate loopback ports. Open the printed Site URL and choose **Calculate total**. Expect **36 items**. Clear the second quantity but keep both commas. The page should explain which numbers are allowed. Press Ctrl-C to stop both apps and remove local state.

The Site uses `kind: "app"` to refer to the Worker declared in the same recipe. The CLI starts that dependency before the Site and routes only the declared synchronous hook to it. The page never needs the backend address.

## Test the receiver and client

Use Node 24 or later. From this directory run `node --test calculator.test.mjs`. The tests pass a synthetic Kitshn envelope to the Worker and pass its response through the same decoder the Site uses. They need no credentials, account or installed packages. No data is retained.

The Worker accepts `POST /calculate` with JSON in the default [Kitshn envelope](../../../docs/user/active-sites.md). The hook name must be `calculate`. A payload of `{"quantities":[2,0,3]}` returns `{"total":5}`. Send 1–50 whole numbers between 0 and 1,000. A fraction or a string in the array returns HTTP 422.

Use `requestTotal(kitshn, { quantities: [2, 0, 3] })` in a Site module. The helper validates the input, calls the hook and checks the returned text before showing the total. It rejects a clipped reply even if the prefix parses as JSON.

## Deployment boundary

Keep the Worker private. A deployed Site needs permission to use the target card, a managed address and a working delivery route through Access. The envelope describes a visitor but does not authenticate one. Never use its actor alone to authorize a sensitive operation.

The local tests exercise the receiver and client contract. They do not verify same-zone Worker routing, Access or deployment.
