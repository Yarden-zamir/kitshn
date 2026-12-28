// The one command that makes the SSH server of a machine trust kitshn, for Health and for the refusal of `exec.ssh`.

/** What the daemon says when the SSH server of its machine trusts another key than the one of now (`sshProblem`). */
const AGAIN = /^the SSH CA of kitshn changed: run (.+) again$/s;
/** The program that a machine names is text of that machine, and somebody copies the command: only a plain path. */
const COMMAND = /^sudo (?:kitshn|(\/[\w.+@-]+)+\/kitshn|"(\/[\w.+@ -]+)+\/kitshn") ssh install$/;

export type SshAgain = { readonly command: string } | { readonly windows: true };

/** What the machine needs before SSH works on it again, or null. */
export function sshAgainOf(problem: string | null | undefined): SshAgain | null {
  const said = AGAIN.exec(problem ?? "")?.[1];
  if (said === undefined) return null;
  if (said.includes("PowerShell")) return { windows: true };
  return { command: COMMAND.test(said) ? said : "sudo kitshn ssh install" };
}

/**
 * `anywhere`: from any computer with kitshn, where `sudo` of the machine asks for no password. `there`: at the machine
 * itself, in a terminal of the user that kitshn runs as.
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
