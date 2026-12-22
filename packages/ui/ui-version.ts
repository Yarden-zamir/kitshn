// `/ui.json` names the entry scripts of a build, so an open tab can see that a newer UI is live (src/lib/reload.ts).
// The name of an entry holds a hash over everything the page loads, its styles included.
import type { Plugin } from "vite";

export function uiVersion(): Plugin {
  return {
    name: "kitshn-ui-version",
    apply: "build",
    generateBundle(_options, bundle) {
      const entries = Object.values(bundle)
        .flatMap((file) => (file.type === "chunk" && file.isEntry ? [`/${file.fileName}`] : []))
        .sort();
      this.emitFile({ type: "asset", fileName: "ui.json", source: JSON.stringify({ entries }) });
    },
  };
}
