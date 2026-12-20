// Packs the v3 release bundle (`pnpm --filter @kitshn/edge run build`). The bootstrap uploads it in place of the
// v2 Worker with `KITSHN_BUNDLE=packages/edge/dist/kitshn-v3-edge.tar.gz`: the same script name and the same `KITSHN`
// binding of the `Kitshn` class, so the live Durable Object imports its v2 state on its first start.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { filesIn, packRelease } from "./release.ts";

const root = new URL("..", import.meta.url).pathname;
const built = join(root, "dist/v3-worker");
const run = (command: string, args: string[]) => execFileSync(command, args, { cwd: root, stdio: "inherit" });

run("pnpm", ["--filter", "@kitshn/ui", "build"]);
// Wrangler bundles the Worker and its Durable Object classes into one ES module, as the Workers API takes it.
run("pnpm", ["exec", "wrangler", "deploy", "--dry-run", "--outdir", built, "-c", "wrangler.v3.jsonc"]);
const worker = join(built, "worker.js");
// `public/install` binds `KITSHN` to the class `Kitshn` and `SITE_DO` to `SiteDO`; an upload without them would fail.
const exports = readFileSync(worker, "utf8").slice(-2000);
for (const name of ["as Kitshn", "ProductionKitshnV3", "SiteDO", "StaticSite", "as default"])
  if (!exports.includes(name)) throw new Error(`${worker} does not export ${name}.`);

const publicDir = join(root, "public");
packRelease({
  worker,
  assets: [
    ...filesIn(join(root, "../ui/dist")),
    // The machine join scripts (K-602), the bootstrap (K-1201) and the offline page of live sites (K-1108).
    ...["join", "join.ps1", "install", "offline.html"].map((name) => ({ path: join(publicDir, name), name })),
  ],
  out: join(root, "dist/release-v3"),
  tarball: join(root, "dist/kitshn-v3-edge.tar.gz"),
});
