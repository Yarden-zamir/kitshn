# Add a machine to kitshn

Join a machine to run commands, host apps or connect a local plugin such as T3 Code. You can use a machine behind a router or VPN if it can reach kitshn and Cloudflare Tunnel.

## Before you join

- **Choose the account.** Use a regular OS account with only the permissions the machine needs. The installer uses this account for both services and creates no user. Remote commands run with its permissions, including any access to Docker or passwordless sudo.
- **Check the network policy.** The machine opens an outbound tunnel that lets authorized clients reach services from outside the local network. On a managed machine, get approval for the tunnel, remote commands, updates and any external data transfers first.
- **Check the map.** Review Wires on the destination Room and its parents. In **Who → Auto sets**, check grants to **Machines** (`all:machines`). The new machine joins that set automatically. Choose **Private** to avoid grants from a shared Room. Grants from the top Room still apply.
- **On a shared host**, other local users can use the loopback mesh with the machine’s access. To disable it, set `KITSHN_MESH_PORT=off` in the daemon service environment. On Linux, you can create a user service override before the join.

- **On a network that you do not trust**, the machine opens a port for a moment when you call it from the same network. Only that call gets in. To turn this off, set **Local network** to **Off** on the machine Card, or `KITSHN_LOCAL_NETWORK=off` in the daemon service environment.

### Disable the mesh on Linux

```sh
mkdir -p ~/.config/systemd/user/kitshn.service.d
```

Put these lines in `~/.config/systemd/user/kitshn.service.d/mesh.conf`. Preserve any existing settings.

```ini
[Service]
Environment=KITSHN_MESH_PORT=off
```

For an existing installation, run `systemctl --user daemon-reload` and `kitshn service restart` after the edit.

## Join and verify

1. On the map, open **Machines → Add machine**. Give the machine a name of its own, check the Room and select **Make join command**. You need `control` for `machine.join` on that Room. The default Private destination uses the top Room. Without a name the machine is called `machine`, so a second one without a name looks the same.
2. Select the target OS. Copy the command to a private terminal on the target. The code works once for one hour. Keep it out of chat, logs and saved shell history.
3. Run the command as the account that will run the daemon. Use a normal PowerShell window on Windows. Leave the dialog open to follow progress. The installer downloads the daemon, checks its checksum, registers the machine, installs the daemon and tunnel services and installs the agent skill.
4. On the target, run `kitshn status`. On Linux or macOS, use `~/.local/bin/kitshn` if the shell cannot find it. On Windows, open a new PowerShell window.
5. Wait for **Agent connected**. Open the machine and select **Check again** to check the Session relay from this browser. For terminal access, run `kitshn connection box` from the intended client. Replace `box` with the machine name or Card ID.

**An agent that guides a person through this** shows the progress as a short checklist. In a chat that renders HTML, use Kitshn cards with warm white backgrounds, dark outlines, small offset shadows, yellow primary buttons and selectable commands. Never show credentials.

The map command includes all install steps. With an existing daemon binary, `kitshn join <code> --server <address>` only registers the machine. Then run `kitshn service install` and `kitshn skill install` as the same user.

### What stays on the machine

| OS | Services | Default configuration and data |
| --- | --- | --- |
| Linux | systemd user units `kitshn.service` and `kitshn-tunnel.service` | `~/.config/kitshn` and `~/.local/share/kitshn` |
| macOS | launchd agents `com.kitshn.daemon` and `com.kitshn.tunnel` | `~/Library/Application Support/kitshn` |
| Windows | Task Scheduler tasks `\kitshn\daemon` and `\kitshn\tunnel` | `%LOCALAPPDATA%\kitshn` |

Keep these folders private. They contain the machine key and service credentials. The daemon includes its runtime. The join works without Node.js or Docker.

On Linux, check `loginctl show-user "$USER" -p Linger`. To start the services without a login, use `loginctl enable-linger "$USER"` if your administrator permits it. Check both units with `systemctl --user is-active kitshn.service kitshn-tunnel.service`. On macOS and Windows the user needs a login session.

### Network requirements

- Allow DNS lookups. Allow outbound HTTPS on port 443 to your kitshn server, GitHub and its release download hosts. The daemon keeps a secure WebSocket open to `/connect`. Clients need HTTPS and WebSockets to the session and app hostnames they use.
- Allow outbound Cloudflare Tunnel traffic to `region1.v2.argotunnel.com` and `region2.v2.argotunnel.com` on port 7844. The tunnel uses TCP for HTTP/2 or UDP for QUIC. The daemon also uses TCP for regional checks and pinned connections. See [Cloudflare’s firewall requirements](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/tunnel-with-firewall/).
- kitshn writes all addresses of its tunnel, so an address that you add in the dashboard of Cloudflare goes away with the next change.
- The tunnel needs no public inbound port. The mesh listens on loopback port 4783 by default. Sessions, the app gate and tunnel metrics use separate local ports. [LAN access](places.md) and public game ports are separate choices. LAN mode keeps the machine’s Session tunnel.

## Choose what to allow

- **Commands.** Give the caller `control` for `exec.run` on the machine card. [SSH](remote.md#log-in-to-a-machine-kitshn-ssh) needs its own permission and setup. Both use the daemon’s OS account.
- **Deployments.** In **Who**, add the machine to **Deploy machines** only if you want repositories to deploy there. Check [how recipes select a machine](places.md#which-machine-a-deploy-picks-sets-and-runson).
- **T3 Code links.** Run the Kitshn-aware T3 server as the same user so it can access the private plugin socket. Allow Kitshn registration in T3’s background network settings. Check for **Connected to kitshn** in T3 and a **T3 on …** card on the map. With tunnel ingress, the plugin requests a hostname through the machine’s tunnel. Check its applied address before you try a link.

To link from another machine, give the **source machine Member** a Wire on the **destination T3 card**. Start with `view` for read-only access. Check `t3_environment_links` on the source. The reverse direction needs a separate grant. This Wire grants no shell access on the machine card.

A private machine app can serve people with passkeys, people with ordinary logins and machines together. Give each passkey user only passkey grants on that app. If you change the Access policy, sign in again. Update both the Worker and the daemon for shared hosts.

For MCP clients that sign in with OAuth, enable **MCP OAuth address** in T3 under **Settings → Machines → kitshn**. Use the second address, for example `https://t3-studio-mcp.example.com/mcp`. Keep the primary T3 address and the approval pages behind Access.

The second host needs one separate Access path application with an unconditional Bypass for everyone. The owner manages this application. It must list exactly these paths on that host.

- Discovery uses `/.well-known/oauth-authorization-server` and `/.well-known/oauth-protected-resource/mcp`.
- Kitshn also forwards POST to `/oauth/mcp/register`, `/oauth/mcp/token` and `/mcp`. It forwards DELETE only to `/mcp` so a client can close its session. T3 checks OAuth requests and MCP credentials.

### Connect an external app

This connects an app to T3 on a machine. To connect an app to kitshn itself, see [Connect an app](connected-apps.md).

Use the MCP OAuth address in a compatible app. Sign in to T3. Kitshn shows the client name, the domain that receives the OAuth response and the entry Card. The app supplies its name. Check the domain before you continue.

1. Select the destination Cards. Select the entry Card only if you want to share its own threads too.
2. Pick the mode and duration. Full access lets an agent run commands and edit files without routine prompts. It grants no general Kitshn administration rights.
3. Confirm the grant or send the Ask. If a Wire requires fresh proof, use your passkey. Kitshn returns you to the original app.

Each target requires control for `client.grant`, either directly or through an Ask. The grantor must hold the selected rights for the whole duration. A common eligible approver must cover all selected Cards in one Ask. The link to each destination still limits access. A standard link cannot change an existing thread that someone else started.

If the phone closes, reopen the request while it remains valid. The consent window lasts ten minutes. **Approved** means Kitshn saved the Wires. The app still needs to finish OAuth. If the request expires after approval, check the saved grants before you reconnect.

Open the connection page to remove one destination or withdraw the whole connection. The original approver can also withdraw the grants from the Ask. A separate connection to the same app keeps its own access. Pause stops new work and forwarding. Lockdown also closes external access. Disconnected machines stop accepting delegated access when their local policy expires. Revocation does not undo completed work.

## Check a Session route

**Agent connected** confirms the control link. Metrics use that link. **Tunnel connected** reports the machine’s last local sample. The time shows when the Worker received the sample, adjusted to this device’s clock. A tunnel can still return HTTP 530 to a client. **Route reached** confirms that the Session endpoint answered from this client. The WebSocket upgrade and permission for a specific command remain separate checks.

**Check again** refreshes the map and checks one Session address. It needs unconditional access to machine metrics (`place.stats`). It creates no Job, Pass or approval. A legacy agent must update before it can serve current Sessions. Older compatible agents can still serve Sessions without supporting the check.

Route results stay in the current tab or CLI process. After 60 seconds, a reconnect or a network change, check again. A successful check through the browser relay says nothing about a terminal’s direct route, local agent link, CI relay or an application URL. Use the original identity and route. If the route is unreachable, check the tunnel service. If access was refused, review that identity’s access before retrying. The tunnel report and route check require access to machine metrics without approval or a passkey. If the browser asks you to sign in, use the same account. If the relay itself needs Access, ask the owner to check its settings.

## See what a machine waits for

A machine updates itself, but only while nothing is open there. Until then its card says what it waits for, such as "The update waits for 1 open terminal of Alex, since 09:12". It names a person only to somebody who may see their work.

- **Update now** closes what the card names, and the update starts. It asks once. You need `control` of the machine. Commands and terminals that it closes stop. Apps keep running, and so do detached commands that somebody only watches. A deploy goes on too, and the update starts by itself after it. If only deploys run there, you see no button. What somebody opens after you read the question stays open.
- **Runs of [events](events.md), such as builds.** While only runs and deploys hold the update, the machine takes no new runs, so the update comes at the latest when the longest of them ends. Its `timeout` says when that is. Another machine of `runOn` takes the next run meanwhile. Without one, the run waits in line and starts after the update. While a terminal, a command or a port is open too, runs go on, because nobody knows when that ends. If an update does not work, the machine takes runs again.
- An agent reads the same in `connection.update` of `state.read` and calls `place.update` with the `jobIds` that it found there.
- A machine with an older version can only say that its update waits.
- While a machine is offline, its card says how many runs of [events](events.md) wait for it. Turn it on, and they start.
- **1 connection instead of 4** means that the tunnel hangs on its last connection to Cloudflare. When that one breaks, the public pages of the machine close. Check its network and run `kitshn service restart --tunnel` on it. Its pages and open terminals are away for a moment.
- **Large answers get lost in its tunnel** means that the pages of the machine stay empty from outside, although everything runs. A VPN on the machine can do that. kitshn asks for a large answer through the tunnel every five minutes, and soon after the machine wakes or changes its network. If three in a row get lost while small ones pass, it changes the protocol of the tunnel from QUIC to HTTP/2 and says when. Open terminals and pages of the machine are away for a moment. The usual protocol comes back when the machine starts again or changes its network.
- A call from one machine to an app on another ends with `504` after about 20 seconds when that machine gives no answer through Cloudflare at all. An app that only takes its time is not cut.

- **A backup or a restore stopped in the middle**, and the machine cannot read its note any more. kitshn does not guess: Health and your phone say what to look at and which file in the data folder of kitshn to delete then.
- **The disk is nearly full** when less than 10 % is free. Health says so before a deploy fails for it, and takes it back once 15 % are free again. `docker system df` on the machine says what Docker holds, and [Build cache](machines.md#limit-the-build-cache-of-docker) limits a part of it. Apps whose card is gone take space too: see [what a deleted card leaves](cards.md#delete-a-card).

A short wait is no news. Health names an update after 24 hours and the one connection after an hour.

## Limit the build cache of Docker

Docker keeps the steps of each build, so the next one is faster. This cache grows with every build of an app. **Build cache** on the card of the machine says how many GB may stay. After each build, kitshn removes what was used longest ago and least often until the rest fits. What an image uses too stays and does not count.

- **Default** means 10 GB where Docker runs without root in the account of kitshn. Everywhere else it means off, because others may build with the same Docker, and their cache would go too. The card says which one it is now. Choose a size to turn it on there.
- **Cache that you make by hand goes too** if you build with the account of kitshn or with the same Docker.
- **The card says** when the last clean-up was and how much went, or why there was none. The log of kitshn on the machine says why one failed.
- **It is only a cache.** An app whose cache is gone builds slower once. If the apps that you build need more than the limit together, choose a larger one.
- **It needs Buildx 0.18 and BuildKit 0.17 or later,** which come with Docker. With older ones, kitshn removes nothing, and the card says so.
- **Docker before 29.10 can keep more than the limit.** It can count cache as used by an image although it is not, mostly the first steps of a build with several stages. No clean-up removes that while the image that they build on is there. An update of Docker does away with it.
- **It covers the builder of Docker itself.** The cache of another builder that you made with `docker buildx create` stays.
- **A change stops a clean-up that runs.** What it removed until then does not come back. Known limit: on Windows, that clean-up can go on to its end.
- An agent calls `place.set_build_cache` with a number of GB, `off` or `default`. You need `control` of the machine.

## If setup stops

- **The skill failed to install.** Check `kitshn skill check` and retry `kitshn skill install`. The daemon can work without the skill.
- **A computer that worked says `not connected`.** Check its network first. Another computer may have taken its card, somebody may have cut it off, or an older version of kitshn reset its key. `kitshn service logs` shows what kitshn answers. Use [Connect again](machines.md#connect-a-machine-again) on its card.
- **Registered but offline.** Check `kitshn status` and `kitshn service logs` locally. If registration succeeded but service installation failed, run `kitshn service install` as the original user. Reuse the saved registration. **Add machine** creates another machine. **Connect again…** keeps the card.
- **Agent connected but commands fail.** Check the caller’s Wire, the Session details in `kitshn status` and the output of `kitshn service logs`. On Linux and macOS, also check `kitshn service logs --tunnel`. Windows keeps no tunnel log. A running tunnel process can still lack a connection. An SSH-only warning does not block `kitshn run`.
- **The code expired or the reply was lost.** Check the map and local status before you request a new code. If the machine has a card, open it and use [Connect again](machines.md#connect-a-machine-again). A card can exist even if the installer never received its credentials.

## Connect a machine again

Use this after you set up the computer again, bought a new one or moved kitshn to another OS account. The machine keeps its card with its name, Room, apps, Wires, Actions, schedules and History. The old computer loses its access. You need `control` of the machine card.

1. Open the machine on the map and select **Connect again…**.
2. Is the old computer lost or stolen? Turn on **Lost or stolen? Cut the old computer off now**. kitshn then refuses it at once. Its public addresses close as soon as Cloudflare confirms, normally within seconds. This also works during a Pause. Without this switch, the old computer stays connected until you run the command.
3. Select **Make join command**, copy it and run it on the computer, as for a new machine. The code works once for one hour. A newer code ends an older one. During a Pause, resume kitshn before you run the command.
4. Look at the list under the command.
   - **The same computer.** Its apps keep running. Their public addresses can fail for a short time while the new tunnel connects.
   - **Another computer, or a deleted data folder.** Each app shows **Not on this computer yet**. Deploy it again. For a shared port, start the app and connect the port again. Data of an app does not move. Restore it from your own copy.

An old computer that you keep still has the kitshn services, but kitshn refuses them. Run `kitshn service uninstall` there. Sessions that the old computer or its agents opened on other machines end too. Connect again cannot be undone.

## Retire a machine

Move or stop its workloads and preserve the data you need. Stop external plugins that recreate their cards. Remove or move hosted cards. Keep an independent way to reach the host.

Run `kitshn service uninstall` locally as the service user. This removes the user services and the separate tunnel token file. The binary, configuration, machine key, local data, any [copies of kitshn](infrastructure.md#also-keep-the-copies-on-a-machine) and any SSH trust configuration remain. Protect them until you decide what to keep.

In **Machines**, open the machine details and select **Remove… → Remove machine**. This step cannot uninstall local services. Check for a remaining machine Member, its Wires and any provider resources before you dispose of the host.
