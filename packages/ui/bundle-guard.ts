// Check static and lazy imports. The browser test measures the whole cold load.
import type { Plugin, Rollup } from "vite";

/** Modules that only the main Rooms app may load. */
const MAIN_APP_ONLY = ["/src/app/", "/src/main.tsx", "/src/rooms/", "/src/lib/map.ts"];
const EFFECT = "/node_modules/effect/";

type Chunk = Rollup.OutputChunk;

function reachable(bundle: Rollup.OutputBundle, entry: Chunk): Chunk[] {
  const seen = new Map<string, Chunk>();
  const visit = (chunk: Chunk) => {
    if (seen.has(chunk.fileName)) return;
    seen.set(chunk.fileName, chunk);
    for (const file of [...chunk.imports, ...chunk.dynamicImports]) {
      const next = bundle[file];
      if (next?.type !== "chunk")
        throw new Error(`bundle-guard: ${chunk.fileName} imports missing chunk ${file}`);
      visit(next);
    }
  };
  visit(entry);
  return [...seen.values()];
}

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
      for (const chunk of reachable(bundle, ask)) {
        const leak = chunk.moduleIds.find((id) => MAIN_APP_ONLY.some((part) => id.includes(part)));
        if (leak) throw new Error(`bundle-guard: the ask entry reaches the main app (${leak})`);
      }
    },
  };
}
