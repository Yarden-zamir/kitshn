// Builds the release binaries (K-601). The host gets AOT. Cross builds keep Bun's JIT.
//   node scripts/build.ts --v3             all platforms (--v3 is the old name of the default mode)
//   node scripts/build.ts --v3 linux-x64   one platform
//   node scripts/build.ts --host [--aot]   only this machine's platform
import { mkdirSync } from "node:fs";
import { compileDaemon, nativeTarget, releaseDefines } from "./compile.ts";

const targets = [
  ["bun-linux-arm64", "kitshn-linux-arm64"],
  ["bun-linux-x64", "kitshn-linux-x64"],
  ["bun-darwin-arm64", "kitshn-darwin-arm64"],
  ["bun-darwin-x64", "kitshn-darwin-x64"],
  // K-620: one console binary, so `kitshn status` prints in a terminal; the tasks start it without a window.
  ["bun-windows-x64", "kitshn-windows-x64.exe"],
] as const;
const args = process.argv.slice(2);
const flags = args.filter((arg) => arg.startsWith("--"));
for (const flag of flags)
  if (!["--v3", "--host", "--aot"].includes(flag)) throw new Error(`build.ts: unknown flag ${flag}`);
const selected = args.filter((arg) => !arg.startsWith("--"));
if (selected.length > 1) throw new Error("build.ts: name at most one platform");
const hostOnly = flags.includes("--host") || flags.includes("--aot");
const host = nativeTarget();
const only = selected[0] === undefined ? undefined : `bun-${selected[0].replace(/\.exe$/, "")}`;
if (hostOnly && only !== undefined && only !== host)
  throw new Error(`build.ts: --host and --aot require this machine's platform (${host}), got ${selected[0]}`);
const target = hostOnly ? host : only;
const chosen = targets.filter(([name]) => target === undefined || name === target);
if (chosen.length === 0) throw new Error(`build.ts: no release platform matches ${target}`);

const version = (process.env["KITSHN_SHA"] ?? process.env["GITHUB_SHA"])?.slice(0, 12) ?? "dev";
const define = releaseDefines(version);
mkdirSync(new URL("../dist/v3", import.meta.url), { recursive: true });
for (const [platform, name] of chosen) compileDaemon(platform, `dist/v3/${name}`, define);
