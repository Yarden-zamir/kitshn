// The one command that makes the SSH server of a machine trust kitshn, for Health and for the refusal of `exec.ssh`.

/** What the daemon says when the SSH server of its machine trusts another key than the one of now (`sshProblem`). */
const AGAIN = /^the SSH CA of kitshn changed: run (.+) again$/s;
/** What it says before the first setup. */
const ONCE = /^sshd does not trust kitshn yet: run (.+) once$/s;
/** The paths that a machine names are text of that machine, and somebody copies the command: only plain paths. */
const COMMAND =
  /^sudo (?:kitshn|(\/[\w.+@-]+)+\/kitshn|"(\/[\w.+@ -]+)+\/kitshn") ssh install(?: --data (?:(\/[\w.+@-]+)+|"(\/[\w.+@ -]+)+"))?$/;

export type SshAgain = { readonly command: string } | { readonly windows: true };

/** What the machine needs before SSH works on it again, or null. */
export const sshAgainOf = (problem: string | null | undefined) => commandOf(AGAIN, problem);

/** The first setup of SSH on a machine that never trusted kitshn, or null. */
export const sshFirstOf = (problem: string | null | undefined) => commandOf(ONCE, problem);

function commandOf(says: RegExp, problem: string | null | undefined): SshAgain | null {
  const said = says.exec(problem ?? "")?.[1];
  if (said === undefined) return null;
  if (said.includes("PowerShell")) return { windows: true };
  return { command: COMMAND.test(said) ? said : "sudo kitshn ssh install" };
}

/**
 * `anywhere`: from any computer with kitshn, where the user of kitshn has `sudo` without a password. `there`: at the
 * machine itself, in a terminal of root or of anybody who may use `sudo`, because it names the data folder.
 */
export const sshAgainSteps = (placeId: string, again: SshAgain) =>
  "windows" in again
    ? {
        anywhere: null,
        there: '& "$env:LOCALAPPDATA\\Programs\\kitshn\\kitshn.exe" ssh install',
      }
    : {
        anywhere: `kitshn run ${placeId} -- ${again.command.replace("sudo ", "sudo -n ")}`,
        there: again.command,
      };
