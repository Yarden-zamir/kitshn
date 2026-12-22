import type { Room, RoomId } from "@kitshn/core/client";
import { beforeEach, describe, expect, it } from "vitest";
import { firstView, readMapPlace, restoredView, saveMapPlace } from "./map-place.ts";
import type { RoomBox } from "./model.ts";

const box = (id: string, x: number, y: number, width = 500, height = 300) =>
  ({ room: { id, name: id, parentRoomId: null } as unknown as Room, x, y, width, height }) as RoomBox;
const SCREEN = { width: 1200, height: 800 };
const NOTHING_OPEN = { folder: null, matrix: null };
const HOME = box("home", 0, 20);
const GAMES = box("games", 2000, 900);
const VIEW = { x: -1700, y: -500, s: 0.9 };

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

describe("the remembered view", () => {
  it("brings back the pan and the zoom", () => {
    saveMapPlace(VIEW, [HOME, GAMES], SCREEN, { folder: "sites" as RoomId, matrix: null });
    const place = readMapPlace();
    expect(place.folder).toBe("sites" as RoomId);
    const back = restoredView(place.view, [HOME, GAMES], SCREEN)!;
    expect(back.s).toBe(VIEW.s);
    expect(back.x).toBeCloseTo(VIEW.x);
    expect(back.y).toBeCloseTo(VIEW.y);
  });

  it("follows the Room in the middle when that Room moved", () => {
    saveMapPlace(VIEW, [HOME, GAMES], SCREEN, NOTHING_OPEN);
    const back = restoredView(readMapPlace().view, [HOME, box("games", 2100, 900)], SCREEN)!;
    expect(back.x).toBeCloseTo(VIEW.x - 100 * VIEW.s);
    expect(back.y).toBeCloseTo(VIEW.y);
  });

  it("is dropped when its Room is gone, and when it would show no Room", () => {
    saveMapPlace(VIEW, [HOME, GAMES], SCREEN, NOTHING_OPEN);
    expect(restoredView(readMapPlace().view, [HOME], SCREEN)).toBeNull();
    saveMapPlace({ x: 9000, y: 9000, s: 1 }, [HOME, GAMES], SCREEN, NOTHING_OPEN);
    expect(restoredView(readMapPlace().view, [HOME, GAMES], SCREEN)).toBeNull();
  });

  it("reads the place of its own tab first, then the last one of the browser", () => {
    saveMapPlace(VIEW, [HOME, GAMES], SCREEN, NOTHING_OPEN);
    const own = sessionStorage.getItem(sessionStorage.key(0)!)!;
    saveMapPlace({ ...VIEW, s: 0.5 }, [HOME, GAMES], SCREEN, NOTHING_OPEN);
    sessionStorage.setItem(sessionStorage.key(0)!, own);
    expect(readMapPlace().view?.s).toBe(VIEW.s);
    sessionStorage.clear();
    expect(readMapPlace().view?.s).toBe(0.5);
  });

  it("survives a broken entry", () => {
    saveMapPlace(VIEW, [HOME], SCREEN, NOTHING_OPEN);
    sessionStorage.setItem(sessionStorage.key(0)!, '{"view":{"room":"home","s":"big"}}');
    expect(readMapPlace().view).toBeNull();
  });
});

describe("the view of a first visit", () => {
  it("is Fit while the names stay readable there, and else the first Room at a readable zoom", () => {
    expect(firstView([HOME, box("games", 600, 20)], SCREEN, false).s).toBeGreaterThan(0.6);
    const far = firstView([HOME, box("games", 9000, 9000)], SCREEN, false);
    expect(far.s).toBe(0.66);
    expect(far.x).toBeGreaterThan(0);
    expect(far.y).toBeGreaterThan(0);
  });
});
