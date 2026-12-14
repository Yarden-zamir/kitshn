// Synthetic site metadata for `?demo=1`: favicons, social images and framed pages as `data:` URLs, so the demo shows
// every preview state with no network call.
import type { FetchMeta, SiteMeta } from "./site-meta.ts";

const svg = (markup: string) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(markup)}`;

const favicon = (letter: string, color: string) =>
  svg(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect x="1" y="1" width="30" height="30" rx="7" fill="${color}" stroke="#19191b" stroke-width="2"/><text x="16" y="22" font-family="sans-serif" font-size="17" font-weight="800" text-anchor="middle" fill="#19191b">${letter}</text></svg>`,
  );

const ogImage = (title: string, color: string) =>
  svg(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 630"><rect width="1200" height="630" fill="${color}"/><circle cx="1010" cy="140" r="90" fill="#ffffff" opacity="0.6"/><path d="M0 520 L300 300 L520 470 L760 260 L1200 560 L1200 630 L0 630 Z" fill="#19191b" opacity="0.85"/><text x="70" y="170" font-family="sans-serif" font-size="96" font-weight="800" fill="#19191b">${title}</text></svg>`,
  );

/** A small page to frame: a header, a paragraph and a button, so Interact has something to press. */
const page = (title: string, text: string, color: string) =>
  `data:text/html;charset=utf-8,${encodeURIComponent(
    `<!doctype html><meta name="viewport" content="width=device-width"><title>${title}</title><body style="margin:0;font-family:system-ui,sans-serif;background:#fbfbf9;color:#19191b"><header style="padding:18px 28px;background:${color};border-bottom:2px solid #19191b;font-weight:800;font-size:28px">${title}</header><main style="padding:24px 28px;font-size:20px;line-height:1.5"><p>${text}</p><button onclick="this.textContent='Clicked ✓'" style="font:inherit;font-weight:700;padding:8px 16px;border:2px solid #19191b;border-radius:5px;background:#ffd23f;box-shadow:3px 3px 0 #19191b">Press me</button></main></body>`,
  )}`;

type DemoSite = Omit<SiteMeta, "cardId" | "checkedAt">;

/** The demo sites by address. An address with no entry frames a plain page. */
const SITES: Partial<Record<string, DemoSite>> = {
  "trek.example.com": {
    url: page(
      "Trek dossier",
      "Seven days on the GR52, with the day plan, the map and the weather.",
      "#6ee7a0",
    ),
    title: "Trek dossier — GR52",
    description:
      "Seven days on the GR52: the day plan, a live map from the real GPX, and the weather of each day.",
    ogImage: ogImage("GR52 trek", "#6ee7a0"),
    faviconUrl: favicon("T", "#6ee7a0"),
    frameable: true,
    frameReason: null,
  },
  "riffle.example.com": {
    url: page("Riffle", "Your feed, your desk and your shelf, in one place.", "#5cc8ff"),
    title: "Riffle",
    description: "A calm reader for feeds, changelogs and notes.",
    ogImage: null,
    faviconUrl: favicon("R", "#5cc8ff"),
    frameable: true,
    frameReason: null,
  },
  "docs.example.com": {
    url: "https://docs.example.com/",
    title: "Docs",
    description: "The handbook: setup, recipes and the reference of every command.",
    ogImage: ogImage("The handbook", "#c4b5fd"),
    faviconUrl: favicon("D", "#c4b5fd"),
    frameable: false,
    frameReason: "It sends X-Frame-Options: DENY.",
  },
  "studio.example.com": {
    // The probe stops at the Access login; the browser of the viewer holds the cookie and frames the page.
    url: page("studio", "A machine dashboard behind Cloudflare Access.", "#ffad4d"),
    title: null,
    description: null,
    ogImage: null,
    faviconUrl: null,
    frameable: false,
    frameReason: "It asks for a Cloudflare Access login, so kitshn cannot read it.",
  },
  "mc.example.com:25565": {
    url: "https://mc.example.com:25565/",
    title: null,
    description: null,
    ogImage: null,
    faviconUrl: null,
    frameable: false,
    frameReason: "It did not answer in time.",
  },
};

/** The demo `FetchMeta`: reads the card's address through `addressOf` and answers after `wait`. */
export const demoFetchMeta =
  (addressOf: (cardId: string) => string | null, wait: () => Promise<unknown>): FetchMeta =>
  async (cardId) => {
    await wait();
    const address = addressOf(cardId);
    if (address === null) throw new Error(`No card ${cardId} with an address.`);
    const site = SITES[address] ?? {
      url: page(address, "A site that kitshn runs.", "#ffd23f"),
      title: address,
      description: null,
      ogImage: null,
      faviconUrl: null,
      frameable: true,
      frameReason: null,
    };
    return {
      ...site,
      cardId,
      checkedAt: Date.now(),
      ...(site.faviconUrl ? { faviconSource: "site" as const } : {}),
    };
  };
