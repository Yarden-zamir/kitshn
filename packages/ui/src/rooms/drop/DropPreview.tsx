import { useEffect, useState } from "react";
import { markdownPage } from "@kitshn/core/publish";
import type { DropCandidate } from "./types.ts";

type Preview = NonNullable<DropCandidate["preview"]>;
const MAX_BYTES = 128 * 1024;
const elements = new Set(
  "style main header nav footer article aside section div span h1 h2 h3 h4 h5 h6 p a b strong i em small s u mark sub sup br hr ol ul li dl dt dd blockquote pre code figure figcaption table caption thead tbody tfoot tr th td output button".split(
    " ",
  ),
);

// A template has no browsing context. Only passive HTML and inline styles reach the
// sandbox. CSP also blocks resource loads from CSS, including imports and fonts.
export function previewDocument(html: string): string | null {
  const template = document.createElement("template");
  template.innerHTML = html;
  const nodes = template.content.querySelectorAll("*");
  if (nodes.length > 2000) return null;
  for (const node of nodes) {
    if (node.namespaceURI !== "http://www.w3.org/1999/xhtml" || !elements.has(node.localName)) {
      node.remove();
      continue;
    }
    for (const name of node.getAttributeNames()) {
      if (!["style", "class", "id"].includes(name)) node.removeAttribute(name);
    }
    if (node.localName === "style" && node.textContent?.includes("<")) node.remove();
  }
  const content = template.innerHTML;
  template.content.querySelectorAll("style").forEach((style) => style.remove());
  if (!template.content.textContent?.trim()) return null;
  return `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><body inert>${content}<style>*,*::before,*::after{animation:none!important;transition:none!important}html{overflow:hidden}</style>`;
}

async function renderPreview({ source, markdown }: Preview) {
  if (source.file.size > MAX_BYTES) return null;
  const text = await source.readTextHead(MAX_BYTES);
  return previewDocument(markdown ? markdownPage("", text) : text);
}

export function DropPreview({ preview }: { readonly preview: Preview }) {
  const [result, setResult] = useState<{ preview: Preview; html: string | null }>();
  useEffect(() => {
    let current = true;
    void renderPreview(preview)
      .catch(() => null)
      .then((html) => {
        if (current) setResult({ preview, html });
      });
    return () => {
      current = false;
    };
  }, [preview]);
  const html = result?.preview === preview ? result.html : undefined;
  return (
    <figure className="drop-preview">
      <figcaption className="drop-description">
        {html === undefined
          ? "Preparing preview…"
          : html === null
            ? "Local preview unavailable"
            : "Local preview · Inline styles only"}
        {" · "}
        {preview.source.path}
      </figcaption>
      {html && (
        <div>
          <iframe
            aria-label="Local site preview"
            sandbox=""
            referrerPolicy="no-referrer"
            tabIndex={-1}
            inert
            srcDoc={html}
          />
        </div>
      )}
    </figure>
  );
}
