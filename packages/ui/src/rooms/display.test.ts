import { buildGraph, cardTarget, roomTarget, targetKey, type CardId, type RoomId } from "@kitshn/core/client";
import { describe, expect, it } from "vitest";
import { DEFAULT_UI_PREFS, type UiPrefs } from "../lib/prefs.ts";
import { demoGraph } from "./demo.ts";
import { cardSpan, resizeCard, resizeTile, setDisplay, tileLook, tileSpan } from "./display.ts";
import { EMPTY_LAYOUT, decodeLayout, type Layout, type Span } from "./grid.ts";
import { packRoom } from "./model.ts";
import type { SiteMeta } from "./site-meta.ts";

const meta = (patch: Partial<SiteMeta> = {}): SiteMeta => ({
  cardId: "trek-site",
  url: "https://trek.example.com/",
  title: "Trek",
  description: "Seven days on the GR52.",
  ogImage: "https://trek.example.com/og.png",
  faviconUrl: "/api/cards/trek-site/favicon",
  frameable: true,
  frameReason: null,
  checkedAt: 1,
  ...patch,
});
const REFUSED = meta({ frameable: false, frameReason: "It sends X-Frame-Options: DENY." });
const ACCESS = meta({
  frameable: false,
  frameReason: "It asks for a Cloudflare Access login, so kitshn cannot read it.",
});
const DOWNLOAD = meta({
  title: null,
  description: null,
  ogImage: null,
  frameable: false,
  frameReason: "It serves application/vnd.android.package-archive, which downloads instead of previewing.",
});
const DOWN = meta({ frameable: false, frameReason: "It did not answer in time." });
const S = (w: Span["w"], h: Span["h"]) => ({ w, h }) as Span;
const look = (span: Span, m: SiteMeta | null, display = {}, prefs: Partial<UiPrefs> = {}, liveZoom = true) =>
  tileLook("trek.example.com", span, display, { ...DEFAULT_UI_PREFS, ...prefs }, m, liveZoom);

describe("tile look", () => {
  it("shows the favicon unless the card says Type, the metadata has none, or the global pref is off on Auto", () => {
    expect(look(S(1, 1), meta()).favicon).toBe("/api/cards/trek-site/favicon");
    expect(look(S(1, 1), meta(), { iconMode: "type" }).favicon).toBeNull();
    expect(look(S(1, 1), meta({ faviconUrl: null })).favicon).toBeNull();
    expect(look(S(1, 1), null).favicon).toBeNull();
    expect(look(S(1, 1), meta(), {}, { favicons: false }).favicon).toBeNull();
    expect(look(S(1, 1), meta(), { iconMode: "favicon" }, { favicons: false }).favicon).not.toBeNull();
  });

  it("frames a framable site live on 3×2 and 2×3 tiles on Auto, and on 2×2 only when the card says On", () => {
    expect(look(S(3, 2), meta()).body).toBe("live");
    expect(look(S(2, 3), meta()).body).toBe("live");
    expect(look(S(2, 2), meta()).body).toBe("description");
    expect(look(S(2, 2), meta(), { showDescription: "on" }).body).toBe("image");
    expect(look(S(2, 2), meta(), { livePreview: "on" }).body).toBe("live");
    expect(look(S(2, 1), meta(), { livePreview: "on" }).body).toBe("art");
    expect(look(S(3, 3), meta(), { livePreview: "off" }).body).toBe("image");
    expect(look(S(3, 2), meta(), {}, { livePreviews: false }).body).toBe("image");
    expect(look(S(3, 2), meta(), { livePreview: "on" }, { livePreviews: false }).body).toBe("live");
    expect(look(S(3, 2), meta(), { livePreview: "on" }, {}, false).body).toBe("image");
    expect(look(S(2, 2), meta(), { livePreview: "on" }, {}, false).body).toBe("description");
  });

  it("tries the frame behind Access and on On, and shows the summary for a refusal or a dead site", () => {
    expect(look(S(3, 2), ACCESS).body).toBe("live");
    expect(look(S(3, 2), REFUSED).body).toBe("image");
    expect(look(S(3, 2), DOWN).body).toBe("image");
    expect(look(S(3, 2), REFUSED, { livePreview: "on" }).body).toBe("live");
    expect(look(S(3, 2), null).body).toBe("art");
  });

  it("never frames a download, and still frames a viewable file", () => {
    const file = (m: SiteMeta, display = {}) =>
      tileLook("apk.example.com", S(3, 3), display, DEFAULT_UI_PREFS, m).body;
    expect(file(DOWNLOAD)).toBe("art");
    expect(file(DOWNLOAD, { livePreview: "on" })).toBe("art");
    expect(file(meta({ url: "https://apk.example.com/", title: null, description: null }))).toBe("live");
  });

  it("never frames this app inside itself", () => {
    const self = meta({ url: `${window.location.origin}/` });
    expect(look(S(3, 3), self, { livePreview: "on" }).body).not.toBe("live");
  });

  it("shows the description or the social image on large tiles, and hides both on Off", () => {
    expect(look(S(2, 2), meta({ ogImage: null })).body).toBe("description");
    expect(look(S(2, 2), meta({ ogImage: null, description: null })).body).toBe("art");
    expect(look(S(3, 2), REFUSED, { showDescription: "off" }).body).toBe("art");
    expect(look(S(2, 1), meta()).subDescription).toBe(false);
    expect(look(S(2, 1), meta(), { showDescription: "on" }).subDescription).toBe(true);
  });

  it("hides the address bar only when the card says so", () => {
    expect(look(S(2, 1), meta()).showAddress).toBe(true);
    expect(look(S(2, 1), meta(), { showAddress: false }).showAddress).toBe(false);
  });
});

describe("display settings in ui_layout", () => {
  const graph = () => buildGraph(demoGraph(Date.UTC(2026, 11, 1)));
  const trek = () => graph().cards.get("trek-site" as CardId)!;
  /** Two tiles of the Room share a cell. */
  const overlapsIn = (g: ReturnType<typeof graph>, layout: Layout, roomId: RoomId) => {
    const rects = packRoom(g, g.rooms.get(roomId)!, layout, null).items.map((item) => item.rect);
    return rects.some((a) =>
      rects.some(
        (b) =>
          a !== b && a.col < b.col + b.w && a.col + a.w > b.col && a.row < b.row + b.h && a.row + a.h > b.row,
      ),
    );
  };
  const key = targetKey(cardTarget("trek-site" as CardId));

  it("stores only the fields that differ from Auto, and drops the entry when all are back on Auto", () => {
    const set = setDisplay(EMPTY_LAYOUT, trek(), { iconMode: "type", showAddress: false });
    expect(set.display[key]).toEqual({ iconMode: "type", showAddress: false });
    const back = setDisplay(set, trek(), { iconMode: "auto", showAddress: true });
    expect(back.display).toEqual({});
  });

  it("resizes a card in place with a preset and pushes its neighbours out of the way", () => {
    const g = graph();
    const card = trek();
    expect(cardSpan(g, EMPTY_LAYOUT, card)).toEqual({ w: 2, h: 1 });
    const resized = resizeCard(g, EMPTY_LAYOUT, card, { w: 3, h: 3 });
    expect(resized.slots[key]).toMatchObject({ w: 3, h: 3 });
    expect(cardSpan(g, resized, card)).toEqual({ w: 3, h: 3 });
    expect(overlapsIn(g, resized, card.roomId)).toBe(false);
  });

  it("resizes a Folder tile with a preset, 1-wide tall too, and the slot survives a save and reload", () => {
    const g = graph();
    const folder = g.rooms.get("previews" as RoomId)!;
    const tile = { kind: "folder", folder } as const;
    expect(tileSpan(g, EMPTY_LAYOUT, tile)).toEqual({ w: 1, h: 1 });
    const tall = resizeTile(g, EMPTY_LAYOUT, tile, { w: 1, h: 2 });
    expect(tall.slots[targetKey(roomTarget(folder.id))]).toMatchObject({ w: 1, h: 2 });
    const reloaded = decodeLayout(JSON.parse(JSON.stringify(tall)));
    expect(tileSpan(g, reloaded, tile)).toEqual({ w: 1, h: 2 });
    const wide = resizeTile(g, reloaded, tile, { w: 3, h: 3 });
    expect(tileSpan(g, wide, tile)).toEqual({ w: 3, h: 3 });
    expect(overlapsIn(g, wide, folder.parentRoomId!)).toBe(false);
  });
});
