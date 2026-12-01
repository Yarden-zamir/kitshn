// Build guard for the two entries. It fails the build when the `ask` entry reaches the main app, when any
// client chunk holds `effect`, or when the ask app code grows past its budget, and it prints the sizes.
import { gzipSync } from "node:zlib";
import type { Plugin, Rollup } from "vite";

/** Modules that only the main Rooms app may load. */
const MAIN_APP_ONLY = ["/src/app/", "/src/main.tsx"];
const EFFECT = "/node_modules/effect/";
/**
 * The ask app code (everything except the shared `vendor` chunk with React) must stay under this gzip size.
 * Limit: React 19 itself is about 60 KB gzip, so the 10 KB target of docs/v3/architecture.md section 6.2
 * holds only for our own code. Revisit if the ask route moves off React or the vendor chunk changes.
 */
const ASK_APP_BUDGET = 10 * 1024;

type Chunk = Rollup.OutputChunk;

function reachable(bundle: Rollup.OutputBundle, entry: Chunk, withDynamic: boolean): Chunk[] {
  const seen = new Map<string, Chunk>();
  const visit = (chunk: Chunk) => {
    if (seen.has(chunk.fileName)) return;
    seen.set(chunk.fileName, chunk);
    for (const file of withDynamic ? [...chunk.imports, ...chunk.dynamicImports] : chunk.imports) {
      const next = bundle[file];
      if (next?.type !== "chunk")
        throw new Error(`bundle-guard: ${chunk.fileName} imports missing chunk ${file}`);
      visit(next);
    }
  };
  visit(entry);
  return [...seen.values()];
}

function gzipSize(bundle: Rollup.OutputBundle, chunks: readonly Chunk[]) {
  let size = 0;
  for (const chunk of chunks) {
    size += gzipSync(chunk.code).length;
    for (const css of chunk.viteMetadata?.importedCss ?? []) {
      const asset = bundle[css];
      if (asset?.type !== "asset") throw new Error(`bundle-guard: missing CSS asset ${css}`);
      size += gzipSync(asset.source).length;
    }
  }
  return size;
}

const kb = (bytes: number) => `${(bytes / 1024).toFixed(1)} KB`;

export function bundleGuard(): Plugin {
  return {
    name: "kitshn-bundle-guard",
    apply: "build",
    generateBundle(_options, bundle) {
      const chunks = Object.values(bundle).filter((file): file is Chunk => file.type === "chunk");
      const entry = (name: string) => {
        const found = chunks.find((chunk) => chunk.isEntry && chunk.name === name);
        if (!found) throw new Error(`bundle-guard: no entry chunk named ${name}`);
        return found;
      };

      for (const chunk of chunks) {
        const leak = chunk.moduleIds.find((id) => id.includes(EFFECT));
        if (leak) throw new Error(`bundle-guard: ${chunk.fileName} holds effect (${leak})`);
      }

      const ask = entry("ask");
      for (const chunk of reachable(bundle, ask, true)) {
        const leak = chunk.moduleIds.find((id) => MAIN_APP_ONLY.some((part) => id.includes(part)));
        if (leak) throw new Error(`bundle-guard: the ask entry reaches the main app (${leak})`);
      }

      const askChunks = reachable(bundle, ask, false);
      const askTotal = gzipSize(bundle, askChunks);
      const askApp = gzipSize(
        bundle,
        askChunks.filter((chunk) => chunk.name !== "vendor"),
      );
      const indexTotal = gzipSize(bundle, reachable(bundle, entry("index"), false));
      console.log(
        `\nbundle-guard (gzip, JS + CSS): index ${kb(indexTotal)} | ask ${kb(askTotal)} (ask app ${kb(askApp)}, budget ${kb(ASK_APP_BUDGET)})`,
      );
      if (askApp > ASK_APP_BUDGET) {
        for (const chunk of askChunks)
          console.log(
            `  ${chunk.fileName} ${kb(gzipSize(bundle, [chunk]))}: ${chunk.moduleIds
              .map((id) => id.split("/src/")[1] ?? "")
              .filter(Boolean)
              .join(", ")}`,
          );
        throw new Error(`bundle-guard: the ask app code is ${kb(askApp)} gzip, over ${kb(ASK_APP_BUDGET)}`);
      }
    },
  };
}
