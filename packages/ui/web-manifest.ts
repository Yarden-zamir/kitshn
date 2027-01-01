// What a phone needs to install the map as an app. The icons are inside the manifest and the page: Chrome on Android
// and Safari load an icon file without the login, so Cloudflare Access would answer with its sign-in page.
import { readFileSync } from "node:fs";
import type { Plugin } from "vite";

const PATH = "/manifest.webmanifest";
const png = (name: string) =>
  `data:image/png;base64,${readFileSync(new URL(`icons/${name}.png`, import.meta.url), "base64")}`;
const icon = (name: string, size: number, purpose: "any" | "maskable") => ({
  src: png(name),
  sizes: `${size}x${size}`,
  type: "image/png",
  purpose,
});

export const manifest = () => ({
  id: "/",
  name: "kitshn",
  short_name: "kitshn",
  description: "Your websites, apps and files online, and who can open each",
  start_url: "/",
  scope: "/",
  display: "standalone",
  background_color: "#fbfbf9",
  icons: [icon("icon-192", 192, "any"), icon("icon-512", 512, "any"), icon("maskable-512", 512, "maskable")],
});

/**
 * The tags of `index.html`, at the end of the head: the charset has to stand in its first 1024 bytes. A browser asks for
 * a manifest without the login unless the link says otherwise.
 */
export const installTags = () => [
  {
    tag: "link",
    injectTo: "head" as const,
    attrs: { rel: "manifest", href: PATH, crossorigin: "use-credentials" },
  },
  {
    tag: "link",
    injectTo: "head" as const,
    attrs: { rel: "apple-touch-icon", sizes: "180x180", href: png("apple-180") },
  },
];

export function webManifest(): Plugin {
  return {
    name: "kitshn-web-manifest",
    configureServer(server) {
      server.middlewares.use(PATH, (_req, res) => {
        res.setHeader("content-type", "application/manifest+json");
        res.end(JSON.stringify(manifest()));
      });
    },
    generateBundle() {
      this.emitFile({ type: "asset", fileName: PATH.slice(1), source: JSON.stringify(manifest()) });
    },
    transformIndexHtml: {
      order: "post",
      handler: (_html, { path }) => (path === "/index.html" ? installTags() : []),
    },
  };
}
