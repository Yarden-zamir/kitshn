// Packs the v3 release bundle (`pnpm --filter @kitshn/edge run build`). The bootstrap uploads it in place of the
// v2 Worker with `KITSHN_BUNDLE=packages/edge/dist/kitshn-v3-edge.tar.gz`: the same script name and the same `KITSHN`
// binding of the `Kitshn` class, so the live Durable Object imports its v2 state on its first start.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { filesIn, packRelease } from "./release.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const built = join(root, "dist/v3-worker");
const run = (command: string, args: string[]) => execFileSync(command, args, { cwd: root, stdio: "inherit" });

run("pnpm", ["--filter", "@kitshn/ui", "build"]);
// Wrangler bundles the Worker and its Durable Object classes into one ES module, as the Workers API takes it.
run("pnpm", ["exec", "wrangler", "deploy", "--dry-run", "--outdir", built, "-c", "wrangler.v3.jsonc"]);
const worker = join(built, "worker.js");
// `public/install` binds `KITSHN` to the class `Kitshn` and `SITE_DO` to `SiteDO`; an upload without them would fail.
// Wrangler can append arbitrarily long license notices after the module's export list.
const exports = new Set(
  [...readFileSync(worker, "utf8").matchAll(/^export\s*\{([^{}]*)\};/gm)]
    .flatMap((block) => block[1]!.split(","))
    .map((entry) =>
      entry
        .trim()
        .split(/\s+as\s+/)
        .at(-1),
    ),
);
for (const name of ["Kitshn", "ProductionKitshnV3", "SiteDO", "default"])
  if (!exports.has(name)) throw new Error(`${worker} does not export ${name}.`);

const publicDir = join(root, "public");
packRelease({
  worker,
  assets: [
    ...filesIn(join(root, "../ui/dist")),
    ...filesIn(join(root, "../kitshn/skill"))
      .filter(({ name }) => name.endsWith(".md"))
      .map(({ path, name }) => ({ path, name: "skill/" + name })),
    // The machine join scripts (K-602), the bootstrap (K-1201) and the offline page of live sites (K-1108).
    ...["join", "join.ps1", "install", "offline.html"].map((name) => ({ path: join(publicDir, name), name })),
  ],
  out: join(root, "dist/release-v3"),
  tarball: join(root, "dist/kitshn-v3-edge.tar.gz"),
});
