// What the entry (main.ts) shares with the modules that it loads. A module that main.ts loads imports only types from
// main.ts (self.ts says why), so the values that both need live here.
import { posix } from "node:path";
import type { Platform } from "../service.ts";

export const USAGE = `usage: kitshn run [--data <folder>] [--config <machine.json>] [--server <url>] [--socket <path>]
       kitshn status [--json] [--data <folder>] [--config <machine.json>] [--socket <path>]
                                               this machine, its key and its daemon (asks the plugin socket)
       kitshn mesh [--json] [--data <folder>] [--config <machine.json>] [--socket <path>]
                                               the http://<card>.kitshn.localhost URLs of the peer cards that
                                               this machine reaches, with its token added (KITSHN_MESH_PORT)
       kitshn state [--json] [--as-machine] [--config <machine.json>] [--server <url>]
                                               the Rooms, cards, places, Wires and Asks that this identity reaches
       kitshn inspect [<cardId>] [--json] [--as-machine] [--config <machine.json>] [--server <url>]
                                               the diagnostics of a card, or of the whole kitshn without one
       kitshn plugins [--json] [--as-machine] [--config <machine.json>] [--server <url>]
                                               the edge and machine plugins, their ops, and the runtime flags
       kitshn ops [--json] [--as-machine] [--config <machine.json>] [--server <url>]
                                               the ops that this machine can call (/mcp tools/list)
       kitshn version [--json]
Environment: KITSHN_SERVER and KITSHN_PLUGINS_SOCKET stand for --server and --socket; the flags win.
On a joined machine, every command that calls kitshn (state, ops, op, logs, deploy, share) takes the server from
machine.json when KITSHN_SERVER is not set, and needs one identity:
  KITSHN_ATTEST=<token>  the attested plugin subject alone, with the machine token for Access
  KITSHN_ATTEST_FILE=<file>  the same, with the token read from the file on each command
  KITSHN_TOKEN=<id>:<secret>  that service token
  --as-machine           the whole machine, with the token of machine.json
The machine token goes only to the server of machine.json. A user that cannot read machine.json sends a command
with KITSHN_ATTEST or KITSHN_ATTEST_FILE through the daemon on KITSHN_PLUGINS_SOCKET, which adds the machine token.
With no --socket, no KITSHN_PLUGINS_SOCKET and no socket of its own, it uses /run/kitshn-plugins/plugins.sock when that exists.
join, rekey, service, skill, servers and ssh install set the machine up: kitshn <command> --help shows each one.`;

/** The plugin socket of a daemon that no flag or variable names: `plugins.sock` in `data`, or a pipe on Windows. */
export const defaultPluginSocket = (os: Platform, data: string) =>
  os === "win32" ? "\\\\.\\pipe\\kitshn-plugins" : posix.join(data, "plugins.sock");
