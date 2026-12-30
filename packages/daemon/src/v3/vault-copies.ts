// Until version 1 the CLI could keep an encrypted copy of a vault for when kitshn was unreachable. Nothing reads one any
// more, so the daemon deletes those of its user: the file, and the key that a keychain held for it.
import { existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { errorText, type Argv, type Runner } from "./run.ts";

const SERVICE = "kitshn-vault-cache";
const TIMEOUT_MS = 10_000;

/** What deletes the key of one copy. On Windows the key is a file beside it. */
const forget = (platform: NodeJS.Platform, account: string): Argv | null =>
  platform === "darwin"
    ? ["security", "delete-generic-password", "-s", SERVICE, "-a", account]
    : platform === "linux"
      ? ["secret-tool", "clear", "service", SERVICE, "account", account]
      : null;

/**
 * `folder`: `vault-cache` in the config folder of the CLI. The values go in any case. Where the keychain does not answer,
 * an empty file keeps the name of its entry, and the next start tries it again.
 */
export async function deleteVaultCopies(
  folder: string,
  runner: Pick<Runner, "run">,
  log: (text: string) => void,
  platform = process.platform,
): Promise<void> {
  try {
    if (!existsSync(folder)) return;
    for (const name of readdirSync(folder)) {
      const file = join(folder, name);
      const account = /^([0-9a-f]{40})\.bin$/.exec(name)?.[1];
      const argv = account === undefined ? null : forget(platform, account);
      if (argv === null) {
        rmSync(file, { recursive: true, force: true });
        continue;
      }
      writeFileSync(file, "");
      const { code, stderr } = await runner.run(argv, { timeoutMs: TIMEOUT_MS });
      // `security` exits with 44 when it holds no such entry.
      if (code === 0 || code === 44) rmSync(file, { force: true });
      else log(`the key of an old vault copy is still in the keychain: ${stderr.trim() || `exit ${code}`}`);
    }
    if (readdirSync(folder).length === 0) rmSync(folder, { recursive: true });
    log("deleted the old offline copies of vaults");
  } catch (error) {
    log(`the old offline copies of vaults were not deleted: ${errorText(error)}`);
  }
}
