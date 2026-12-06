<img src="packages/edge/public/favicon.svg" width="72" alt="kitshn icon: an ink pot on a yellow tile">

# kitshn

kitshn deploys apps from GitHub to Cloudflare and to your own machines. It runs on the Cloudflare free plan, and the admin map lives at `kit.<zone>`.

- Each app is a **Card** in a **Room**. A Room can hold child Rooms (Folders).
- A **Wire** on a Room or a Card gives a **Member** `view`, `use` or `control`. A Member is a person, a token, a repo or a named set of Members.
- The built-in **Everyone** Member is a normal leaf: wire it to a Room or a Card for `view` (public access) or scoped ops.
- An action that needs approval sends the approver a link to `/ask/<askId>`. The approver allows it once or adds a Wire, timed or permanent.
- An app repo describes its apps in a typed `kitshn.recipe.ts` with no card ids, domains or store ids. The first deploy asks the owner to create the card, in the Room and with the Wires that the recipe suggests.

Links:

- Website: [kitshn.com](https://kitshn.com)
- Design: [docs/v3/architecture.md](docs/v3/architecture.md) and [docs/v3/pillars.md](docs/v3/pillars.md)
- All docs and the numbered `K-` rules: [docs/README.md](docs/README.md)
- Add kitshn to an app repo: the agent skill [packages/kitshn/skill/SKILL.md](packages/kitshn/skill/SKILL.md)
- Contributors and agents: [AGENTS.md](AGENTS.md)

KitSHn 1, the VPS and Caddy version, lives in [Yarden-zamir/kitshn-1](https://github.com/Yarden-zamir/kitshn-1).

[MIT](LICENSE)
