<img src="packages/ui/public/favicon.svg" width="72" alt="kitshn">

# kitshn

**kitshn puts your websites, apps and files online, and one map shows who can open each of them.** It runs in your own Cloudflare account. Apps can run at Cloudflare or on your own computers.

It is for people who run their own projects: a page for friends, an app at home, a server that only you may reach. You need no server and no domain to start.

## What it costs

kitshn is free and open source ([MIT](LICENSE)). It is made for the free plan of Cloudflare.

- **Free limits.** Cloudflare counts per day. If a day is used up, the map waits until 00:00 UTC. **Health** shows how much is left.
- **Pages and files** need R2, the storage of Cloudflare. You turn it on once in your account. [Above its free amount it costs money](https://developers.cloudflare.com/r2/pricing/).
- **A domain** is optional for pages. Apps on your own computers need one.

## Start

You need a Cloudflare account, a passkey or security key, and a terminal on macOS, Linux or Windows 11.

1. Follow [the install guide](https://kitshn.com/install/). It installs the newest [supported version](#update) and leads you through each step, up to your first page online.
2. [Add a computer](docs/user/machines.md) if you want to run apps at home. They run there with Docker Compose.
3. [Deploy an app from GitHub](docs/user/deploy-app.md), or [use kitshn from your terminal](docs/user/local-cli.md).

Want to look first? [Try the small map](https://kitshn.com), or [run kitshn on your computer](docs/README.md#run-kitshn-on-your-computer) with example data and no account.

## Four words

- A **Card** is one thing: a page, an app, a computer.
- A **Room** holds Cards that you share in the same way.
- A **Member** is a person, a device, a program, or everyone.
- A **Wire** lets a Member view, use or control a Card or a Room. It can end at a time, or ask you first.

[How kitshn works](https://kitshn.com/architecture/) shows what happens on each visit, share and deploy.

## Update

**Settings → This installation** says whether you have the newest version. To update, [run setup again](https://kitshn.com/install/#update). Your computers update themselves.

**Setup always installs the newest supported version.** That is a build that was tested as a whole and has a name, such as 3.0. There are two days a week for a new one, Monday and Thursday. If a build does not pass, that day has none. [The changelog](CHANGELOG.md) says what is new, what to do when you update, and which limits are known.

Every change in between is a pre-release. Our own kitshn runs it first, and yours does not get it by an update.

## Help

- **Guides:** [all tasks](docs/README.md). In a terminal, `kitshn help` lists each command.
- **Something is wrong:** look at **Health** on your map first. It says what is broken and what to do.
- **A fault or a question:** [open an issue](https://github.com/Yarden-zamir/kitshn/issues). Issues are public, so leave out addresses, names and keys.

[Contribute](AGENTS.md) · [Architecture](docs/v3/architecture.md) · [The first kitshn, for a server with Caddy](https://github.com/Yarden-zamir/kitshn-1)
