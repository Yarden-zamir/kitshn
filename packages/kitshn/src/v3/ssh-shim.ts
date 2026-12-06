// `kitshn-ssh`: an ssh for `GIT_SSH_COMMAND` and `rsync -e` (plan #401 section 8). `kitshn-ssh [options] [user@]host
// command...` runs the command as `exec.run` with stdin and the real exit code, through `kitshn run`.
// `kitshn-ssh --kitshn-proxy <machine>` is the ProxyCommand of `kitshn ssh`: it joins ssh to the Session of its parent.
import { connect } from "node:net";
import { CliError } from "../cli-error.ts";
import { runCli } from "./cli.ts";
import { EXIT, type CliIo } from "./common.ts";
import { SSH_PROXY_FLAG, SSH_SOCKET_ENV } from "./remote.ts";

/** The ssh options that take a value, as OpenSSH reads them: `-p 22` or `-p22`. */
const WITH_VALUE = new Set("BbcDEeFIiJLlmOoPpQRSWw");
/** The ssh options with no value that kitshn-ssh can ignore. */
const IGNORED = new Set("46AaCfgKkMNqsTtVvXxYy");

export type SshShimArgs =
  | { readonly kind: "run"; readonly host: string; readonly command: string; readonly stdin: boolean }
  | { readonly kind: "proxy"; readonly machine: string };

/**
 * Reads the arguments of an ssh call. kitshn-ssh takes the host and the command; it ignores the port, the options,
 * `-l` and `user@`, because a Job runs as the daemon's user. `-G` fails, so git takes it as the `simple` ssh variant.
 */
export function sshShimArgs(argv: readonly string[]): SshShimArgs {
  if (argv[0] === SSH_PROXY_FLAG) {
    if (argv.length !== 2) throw new CliError(`kitshn-ssh ${SSH_PROXY_FLAG} takes one machine.`);
    return { kind: "proxy", machine: argv[1]! };
  }
  let stdin = true;
  let index = 0;
  for (; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === "--") {
      index++;
      break;
    }
    if (!arg.startsWith("-") || arg === "-") break;
    for (let at = 1; at < arg.length; at++) {
      const flag = arg[at]!;
      if (WITH_VALUE.has(flag)) {
        if (at === arg.length - 1) index++;
        break;
      }
      if (flag === "n") stdin = false;
      else if (flag === "G") throw new CliError("kitshn-ssh does not print an ssh config (-G).");
      else if (!IGNORED.has(flag)) throw new CliError(`kitshn-ssh does not know the ssh option -${flag}.`);
    }
  }
  const destination = argv[index];
  if (destination === undefined) throw new CliError("kitshn-ssh needs a host and a command.");
  const command = argv.slice(index + 1);
  if (command.length === 0)
    throw new CliError("kitshn-ssh runs a command; for a shell, run kitshn ssh <machine>.");
  const at = destination.lastIndexOf("@");
  // ssh joins the words of the command with spaces, and the remote shell reads them.
  return {
    kind: "run",
    host: at < 0 ? destination : destination.slice(at + 1),
    command: command.join(" "),
    stdin,
  };
}

/** Joins stdin and stdout of this process to the socket that `kitshn ssh` serves. */
function proxy(io: CliIo): Promise<number> {
  const path = io.env[SSH_SOCKET_ENV];
  if (!path)
    throw new CliError(`kitshn-ssh ${SSH_PROXY_FLAG} runs under kitshn ssh, which sets ${SSH_SOCKET_ENV}.`);
  return new Promise((done) => {
    const socket = connect(path);
    socket.on("connect", () => process.stdin.pipe(socket));
    socket.pipe(process.stdout);
    socket.on("error", (error) => {
      io.err(`kitshn-ssh: ${error.message}`);
      done(EXIT.remote);
    });
    socket.on("close", () => {
      process.stdin.destroy();
      done(EXIT.ok);
    });
  });
}

export async function runSshShim(argv: readonly string[], io: CliIo): Promise<number> {
  let args: SshShimArgs;
  try {
    args = sshShimArgs(argv);
    if (args.kind === "proxy") return await proxy(io);
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    io.err(`kitshn-ssh: ${error.message}`);
    return EXIT.remote;
  }
  return runCli(["run", args.host, ...(args.stdin ? [] : ["-n"]), "--", "sh", "-c", args.command], io);
}
