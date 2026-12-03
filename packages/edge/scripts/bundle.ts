// Packs the v2 build into the release bundle that the bootstrap script uploads (K-1203).
import { join } from "node:path";
import { filesIn, packRelease } from "./release.ts";

const root = new URL("..", import.meta.url).pathname;
packRelease({
  worker: join(root, "dist/kitshn/index.js"),
  assets: filesIn(join(root, "dist/client")),
  out: join(root, "dist/release"),
  tarball: join(root, "dist/kitshn-edge.tar.gz"),
});
