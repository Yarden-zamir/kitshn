// The cloudflared of the tunnel service (K-603): one version with its SHA-256, which the release of kitshn names. After an
// update of kitshn that names another one, the daemon takes it, and goes back when the tunnel does not come up with it.
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { type Paths, type Platform, WINDOWS_CLOUDFLARED, cloudflaredUrl } from "../service.ts";
import { writeJsonFile } from "./job-shim.ts";
import { readJson } from "./plugins/common.ts";
import { type Runner, errorText } from "./run.ts";

const DOWNLOAD_MS = 5 * 60_000;
/** A tunnel that has no connection this long after the start of a new cloudflared gets the one before back. */
const READY_MS = 2 * 60_000;
const AGAIN_MS = 60 * 60_000;
/** A new version waits this long for the open Sessions. Then they end for a moment, or a machine could stay old for good. */
export const PATIENCE_MS = 24 * 60 * 60_000;

/** `trying`: it took the place of `cloudflared.old`, and nobody saw its tunnel yet. `failed`: the one before is back. */
interface Mark {
  readonly sha256: string;
  readonly state: "runs" | "trying" | "failed";
}
const markFile = (data: string) => join(data, "cloudflared.json");
export const cloudflaredFile = (platform: Platform, data: string) =>
  join(data, platform === "win32" ? WINDOWS_CLOUDFLARED : "cloudflared");

/** Downloads the pinned cloudflared, and gives it out only when it is exactly that file. Answers where it is. */
export async function downloadCloudflared(
  platform: Platform,
  arch: string,
  data: string,
  runner: Runner,
  get: (url: string, init: RequestInit) => Promise<Response> = fetch,
): Promise<{ readonly file: string; readonly sha256: string }> {
  const { url, archive, sha256 } = cloudflaredUrl(platform, arch);
  const response = await get(url, { signal: AbortSignal.timeout(DOWNLOAD_MS) });
  if (!response.ok) throw new Error(`cloudflared download failed: ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (createHash("sha256").update(bytes).digest("hex") !== sha256)
    throw new Error(`the download of ${url} is not the file that kitshn expects, so nobody runs it`);
  mkdirSync(data, { recursive: true });
  const folder = mkdtempSync(join(data, "cloudflared-new-"));
  try {
    const file = join(folder, "cloudflared");
    if (archive) {
      writeFileSync(`${file}.tgz`, bytes);
      const { code, stderr } = await runner.run(["tar", "-xzf", `${file}.tgz`, "-C", folder]);
      if (code !== 0) throw new Error(`cloudflared archive could not be unpacked: ${stderr.trim()}`);
    } else writeFileSync(file, bytes);
    chmodSync(file, 0o755);
    const ready = `${cloudflaredFile(platform, data)}.new`;
    renameSync(file, ready);
    return { file: ready, sha256 };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** The first cloudflared of a machine. */
export async function installCloudflared(
  platform: Platform,
  arch: string,
  data: string,
  runner: Runner,
  get?: Parameters<typeof downloadCloudflared>[4],
) {
  const { file, sha256 } = await downloadCloudflared(platform, arch, data, runner, get);
  renameSync(file, cloudflaredFile(platform, data));
  writeJsonFile(markFile(data), { sha256, state: "runs" } satisfies Mark);
}

export interface RenewDeps {
  readonly platform: Platform;
  readonly arch: string;
  readonly paths: Pick<Paths, "data">;
  readonly runner: Runner;
  readonly log: (text: string) => void;
  /** Stops the tunnel service. Windows replaces no program that runs. */
  readonly stop: () => Promise<unknown>;
  readonly restart: () => Promise<{ readonly ok: boolean; readonly output: string }>;
  readonly ready: () => Promise<boolean>;
  readonly get?: Parameters<typeof downloadCloudflared>[4];
  readonly waitMs?: number;
}

/** Takes the pinned cloudflared once, while the tunnel works. */
export class CloudflaredRenewal {
  #next = 0;
  /** Since when another version waits for the open Sessions. */
  #waits: number | null = null;
  constructor(private readonly deps: RenewDeps) {}

  /**
   * Whether something is to do now. Another version only while the tunnel works, so that its restart shows whether the new
   * one is right. That restart ends each Session, so it waits until none is open, for `PATIENCE_MS` at most. A version
   * that failed here is not tried again.
   */
  due({ ready, open }: { readonly ready: boolean; readonly open: boolean }, now = Date.now()): boolean {
    const { data } = this.deps.paths;
    if (now < this.#next || !existsSync(cloudflaredFile(this.deps.platform, data))) return false;
    const mark = this.#mark();
    // The tunnel can be down because of it.
    if (mark?.state === "trying") return true;
    if (!ready || mark?.sha256 === cloudflaredUrl(this.deps.platform, this.deps.arch).sha256) return false;
    this.#waits ??= now;
    if (open && now - this.#waits < PATIENCE_MS) return false;
    this.#waits = null;
    return true;
  }

  async run(now = Date.now()): Promise<void> {
    const { platform, arch, paths, runner, log, get } = this.deps;
    this.#next = now + AGAIN_MS;
    const file = cloudflaredFile(platform, paths.data);
    const keep = (mark: Mark) => writeJsonFile(markFile(paths.data), mark);
    try {
      const mark = this.#mark();
      let next: Pick<Mark, "sha256">;
      // The daemon stopped in the middle, maybe before the new one took the place or started.
      const old = mark?.state === "trying" && existsSync(`${file}.old`) ? readFileSync(`${file}.old`) : null;
      if (mark !== null && old !== null && !readFileSync(file).equals(old)) {
        next = mark;
        await this.deps.restart();
      } else {
        const { file: downloaded, sha256 } = await downloadCloudflared(
          platform,
          arch,
          paths.data,
          runner,
          get,
        );
        next = { sha256 };
        copyFileSync(file, `${file}.old`);
        keep({ sha256, state: "trying" });
        await this.#swap(downloaded, file);
      }
      if (await this.#comesUp()) {
        keep({ sha256: next.sha256, state: "runs" });
        log("the tunnel runs the cloudflared of this kitshn now");
      } else {
        await this.#swap(`${file}.old`, file);
        // Without a network neither comes up, and that says nothing of the new one.
        const blamed = await this.#comesUp();
        if (blamed) keep({ sha256: next.sha256, state: "failed" });
        else rmSync(markFile(paths.data), { force: true });
        log(
          `the tunnel did not come up with the new cloudflared, so the one before is back ${blamed ? "until the next version" : "for now"}`,
        );
      }
      rmSync(`${file}.old`, { force: true });
    } catch (error) {
      log(`the cloudflared of the tunnel stays as it is, and kitshn tries again later: ${errorText(error)}`);
    }
  }

  async #swap(from: string, to: string) {
    if (this.deps.platform === "win32") await this.deps.stop();
    try {
      renameSync(from, to);
    } finally {
      // Also when the file could not take the place: the tunnel is stopped on Windows.
      const { ok, output } = await this.deps.restart();
      if (!ok) this.deps.log(`the restart of the tunnel service failed: ${output}`);
    }
  }

  async #comesUp() {
    const end = Date.now() + (this.deps.waitMs ?? READY_MS);
    while (Date.now() < end) {
      await Bun.sleep(Math.min(1000, end - Date.now()));
      if (await this.deps.ready()) return true;
    }
    return false;
  }

  #mark(): Mark | null {
    try {
      return readJson<Mark | null>(markFile(this.deps.paths.data), null);
    } catch {
      return null;
    }
  }
}
