import { describe, expect, it } from "vitest";
import { DEFAULT_UI_PREFS } from "../lib/prefs.ts";
import { INITIAL_LOD, resolveMapLod } from "./lod.ts";

describe("resolveMapLod", () => {
  it("switches between overview, compact, and full at the configured defaults with hysteresis", () => {
    const prefs = {
      overviewBelow: DEFAULT_UI_PREFS.overviewBelow, // 0.55
      livePreviewsAbove: DEFAULT_UI_PREFS.livePreviewsAbove, // 0.85
    };
    const full = resolveMapLod(1, prefs, INITIAL_LOD);
    expect(full).toEqual({ lod: "full", liveZoom: true });

    // Inside 3% hysteresis below 0.85 stays full.
    expect(resolveMapLod(0.83, prefs, full)).toEqual({ lod: "full", liveZoom: true });
    // Dropping past 0.85 - 0.03 switches to compact and unmounts live iframes.
    const compact = resolveMapLod(0.8, prefs, full);
    expect(compact).toEqual({ lod: "compact", liveZoom: false });
    // Rising back to 0.84 stays compact until >= 0.85.
    expect(resolveMapLod(0.84, prefs, compact)).toEqual({ lod: "compact", liveZoom: false });
    expect(resolveMapLod(0.85, prefs, compact)).toEqual({ lod: "full", liveZoom: true });

    // Dropping below 0.55 switches to overview.
    const overview = resolveMapLod(0.5, prefs, compact);
    expect(overview).toEqual({ lod: "overview", liveZoom: false });
    // Inside hysteresis above 0.55 stays overview until >= 0.58.
    expect(resolveMapLod(0.56, prefs, overview)).toEqual({ lod: "overview", liveZoom: false });
    expect(resolveMapLod(0.59, prefs, overview)).toEqual({ lod: "compact", liveZoom: false });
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
