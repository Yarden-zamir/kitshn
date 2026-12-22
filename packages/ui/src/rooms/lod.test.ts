import { describe, expect, it } from "vitest";
import { DEFAULT_UI_PREFS, decodeUiPrefs } from "../lib/prefs.ts";
import { MIN_ZOOM } from "./grid.ts";
import { TEXT_PX, lodStep, lodText, lodWords, resolveLiveZoom, resolveOverview } from "./lod.ts";

describe("lodStep", () => {
  it("keeps text at its smallest screen size or more at every zoom, and never much larger than needed", () => {
    for (let scale = MIN_ZOOM; scale <= 1; scale += 0.005) {
      const onScreen = Number.parseFloat(lodText(lodStep(scale))) * scale;
      expect(onScreen).toBeGreaterThan(TEXT_PX - 0.02);
      expect(onScreen).toBeLessThan(TEXT_PX * 1.25);
    }
  });

  it("names every step up to the current one", () => {
    expect(lodWords(lodStep(1.4))).toBe("");
    expect(lodWords(lodStep(0.65))).toBe("1 2 3");
  });
});

describe("resolveLiveZoom", () => {
  it("mounts live previews above the zoom of the preference, with a deadband", () => {
    expect(resolveLiveZoom(0.64, 0.65, false)).toBe(false);
    expect(resolveLiveZoom(0.65, 0.65, false)).toBe(true);
    expect(resolveLiveZoom(0.63, 0.65, true)).toBe(true);
    expect(resolveLiveZoom(0.6, 0.65, true)).toBe(false);
    expect(resolveLiveZoom(0.3, 0, false)).toBe(true);
  });
});

describe("resolveOverview", () => {
  it("turns names into lines below the zoom of the preference, with a deadband, and never when it is Off", () => {
    const below = DEFAULT_UI_PREFS.overviewBelow;
    expect(below).toBe(0.65);
    expect(resolveOverview(0.65, below, false)).toBe(false);
    expect(resolveOverview(0.64, below, false)).toBe(true);
    expect(resolveOverview(0.67, below, true)).toBe(true);
    expect(resolveOverview(0.68, below, true)).toBe(false);
    expect(resolveOverview(0.3, 0, true)).toBe(false);
  });
});

describe("decodeUiPrefs zoom thresholds", () => {
  it("preserves an explicit 0 (Off, Always) and falls back on invalid or corrupt values", () => {
    expect(decodeUiPrefs('{"overviewBelow":0}').overviewBelow).toBe(0);
    expect(decodeUiPrefs('{"overviewBelow":0.55}').overviewBelow).toBe(0.55);
    expect(decodeUiPrefs('{"overviewBelow":0.99}').overviewBelow).toBe(DEFAULT_UI_PREFS.overviewBelow);
    expect(decodeUiPrefs(JSON.stringify({ livePreviewsAbove: 0, snapRoomsToGrid: true }))).toMatchObject({
      livePreviewsAbove: 0,
      snapRoomsToGrid: true,
    });
    expect(decodeUiPrefs(JSON.stringify({ livePreviewsAbove: "bad", snapRoomsToGrid: "yes" }))).toMatchObject(
      { livePreviewsAbove: DEFAULT_UI_PREFS.livePreviewsAbove, snapRoomsToGrid: false },
    );
    expect(decodeUiPrefs("{not-json")).toEqual(DEFAULT_UI_PREFS);
  });
});
