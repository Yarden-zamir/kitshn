import { describe, expect, it } from "vitest";
import { DEFAULT_UI_PREFS, decodeUiPrefs } from "../lib/prefs.ts";
import { INITIAL_LOD, resolveMapLod } from "./lod.ts";

describe("resolveMapLod", () => {
  it("switches between overview, compact, and full at separate thresholds with hysteresis", () => {
    const prefs = {
      overviewBelow: 0.55 as const,
      livePreviewsAbove: DEFAULT_UI_PREFS.livePreviewsAbove, // 0.65
    };
    const full = resolveMapLod(1, prefs, INITIAL_LOD);
    expect(full).toEqual({ lod: "full", liveZoom: true });

    // Inside 3% hysteresis below 0.65 stays full.
    expect(resolveMapLod(0.63, prefs, full)).toEqual({ lod: "full", liveZoom: true });
    // Dropping past 0.65 - 0.03 switches to compact and unmounts live iframes.
    const compact = resolveMapLod(0.6, prefs, full);
    expect(compact).toEqual({ lod: "compact", liveZoom: false });
    // Rising back to 0.64 stays compact until >= 0.65.
    expect(resolveMapLod(0.64, prefs, compact)).toEqual({ lod: "compact", liveZoom: false });
    expect(resolveMapLod(0.65, prefs, compact)).toEqual({ lod: "full", liveZoom: true });

    // Dropping below 0.55 switches to overview.
    const overview = resolveMapLod(0.5, prefs, compact);
    expect(overview).toEqual({ lod: "overview", liveZoom: false });
    // Inside hysteresis above 0.55 stays overview until >= 0.58.
    expect(resolveMapLod(0.56, prefs, overview)).toEqual({ lod: "overview", liveZoom: false });
    expect(resolveMapLod(0.59, prefs, overview)).toEqual({ lod: "compact", liveZoom: false });
  });

  it("uses abstract cards below 65% by default, keeping the deadband when zooming back in", () => {
    const overview = resolveMapLod(0.64, DEFAULT_UI_PREFS, INITIAL_LOD);
    expect(overview).toEqual({ lod: "overview", liveZoom: false });
    expect(resolveMapLod(0.66, DEFAULT_UI_PREFS, overview)).toEqual(overview);
    expect(resolveMapLod(0.69, DEFAULT_UI_PREFS, overview).lod).toBe("full");
  });

  it("supports overviewBelow: 0 (Off) and livePreviewsAbove: 0 (Always), and never mounts iframes in overview", () => {
    expect(resolveMapLod(0.3, { overviewBelow: 0, livePreviewsAbove: 0 }, INITIAL_LOD)).toEqual({
      lod: "full",
      liveZoom: true,
    });
    expect(resolveMapLod(0.4, { overviewBelow: 0.55, livePreviewsAbove: 0 }, INITIAL_LOD)).toEqual({
      lod: "overview",
      liveZoom: false,
    });
    expect(resolveMapLod(0.6, { overviewBelow: 0.55, livePreviewsAbove: 0 }, INITIAL_LOD)).toEqual({
      lod: "full",
      liveZoom: true,
    });
  });
});

describe("decodeUiPrefs zoom thresholds", () => {
  it("preserves explicit 0 (Off / Always) and falls back on invalid or corrupt values", () => {
    expect(
      decodeUiPrefs(JSON.stringify({ overviewBelow: 0, livePreviewsAbove: 0, snapRoomsToGrid: true })),
    ).toMatchObject({
      overviewBelow: 0,
      livePreviewsAbove: 0,
      snapRoomsToGrid: true,
    });
    expect(
      decodeUiPrefs(
        JSON.stringify({ overviewBelow: 0.99, livePreviewsAbove: "bad", snapRoomsToGrid: "yes" }),
      ),
    ).toMatchObject({
      overviewBelow: DEFAULT_UI_PREFS.overviewBelow,
      livePreviewsAbove: DEFAULT_UI_PREFS.livePreviewsAbove,
      snapRoomsToGrid: false,
    });
    expect(decodeUiPrefs("{not-json")).toEqual(DEFAULT_UI_PREFS);
  });
});
