// What the machine has besides its OS, for the automated sets `place:docker` and `place:gpu` (`facts` of `status`).
// These sets only place work; they never grant anything, so a wrong fact costs a bad placement, not access.
import { existsSync } from "node:fs";
import type { Runner } from "./run.ts";

export interface Facts {
  readonly docker: boolean;
  readonly gpu: boolean;
}

/** A probe that takes longer counts as no. */
const PROBE_TIMEOUT_MS = 10_000;
/** How often the daemon probes again, so a Docker or a driver that came or went shows. */
export const FACTS_INTERVAL_MS = 10 * 60_000;

export interface FactsEnv {
  readonly runner: Runner;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly exists: (path: string) => boolean;
}

/**
 * Docker: `docker info` reaches a Docker engine. It follows the same Docker context as the `docker` calls of the
 * compose plugin, so it holds where the socket sits elsewhere (Docker Desktop, Colima, OrbStack, rootless, a remote
 * `DOCKER_HOST`), which a check of one socket path would miss.
 */
async function probeDocker(env: FactsEnv): Promise<boolean> {
  const ran = await env.runner.run(["docker", "info", "--format", "{{.ServerVersion}}"], {
    timeoutMs: PROBE_TIMEOUT_MS,
  });
  return ran.code === 0 && ran.stdout.trim() !== "";
}

/**
 * GPU: an NVIDIA device on Linux and Windows, and Apple Silicon on macOS. Every Intel Mac that runs a current macOS
 * names Metal support, so that check would mark each Mac; an Intel Mac counts as no GPU. Known limit: AMD (ROCm) and
 * Intel GPUs on Linux and Windows count as none; revisit when a workload targets them.
 */
async function probeGpu(env: FactsEnv): Promise<boolean> {
  if (env.platform === "darwin") return env.arch === "arm64";
  if (env.platform === "linux" && (env.exists("/dev/nvidiactl") || env.exists("/dev/nvidia0"))) return true;
  const ran = await env.runner.run(["nvidia-smi", "-L"], { timeoutMs: PROBE_TIMEOUT_MS });
  return ran.code === 0 && ran.stdout.includes("GPU ");
}

/** Probes both facts. Never throws: a probe that cannot run says no. */
export async function probeFacts(
  runner: Runner,
  env: Partial<Omit<FactsEnv, "runner">> = {},
): Promise<Facts> {
  const full: FactsEnv = {
    runner,
    platform: env.platform ?? process.platform,
    arch: env.arch ?? process.arch,
    exists: env.exists ?? existsSync,
  };
  const [docker, gpu] = await Promise.all([
    probeDocker(full).catch(() => false),
    probeGpu(full).catch(() => false),
  ]);
  return { docker, gpu };
}
