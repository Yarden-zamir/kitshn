import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { animatePresses, tiltOf } from "./press.ts";

const played: { readonly on: Element; readonly frames: Keyframe[] }[] = [];
let still = false;
const before = { animate: Element.prototype.animate, matchMedia: globalThis.matchMedia };
beforeEach(() => {
  still = false;
  played.length = 0;
  Element.prototype.animate = function (this: Element, frames: Keyframe[]) {
    played.push({ on: this, frames });
    return { finished: Promise.resolve(), cancel: mock() } as unknown as Animation;
  } as typeof Element.prototype.animate;
  globalThis.matchMedia = (() => ({ matches: still })) as unknown as typeof matchMedia;
});
afterEach(() => {
  Element.prototype.animate = before.animate;
  globalThis.matchMedia = before.matchMedia;
  document.body.replaceChildren();
});
animatePresses();

const show = (html: string) => {
  document.body.innerHTML = html;
  return document.querySelector<HTMLElement>("#it")!;
};
const pointer = (type: string, on: Element, button = 0) =>
  on.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { button }));
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

it("tilts to both sides, never as much twice in a row, and a wide button less", () => {
  expect(tiltOf(40, () => 0.2)).toBeLessThan(0);
  expect(tiltOf(40, () => 0.9)).toBeGreaterThan(0);
  expect(tiltOf(40, () => 0.9)).not.toBe(tiltOf(40, () => 0.8));
  expect(Math.abs(tiltOf(0, () => 1))).toBeLessThanOrEqual(4);
  // An end of a wide one moves by 3 pixels at most.
  expect(Math.sin((tiltOf(400, () => 1) * Math.PI) / 180) * 200).toBeLessThanOrEqual(3);
});

it("goes down with the finger and up again after it, also from inside the button", async () => {
  show(`<button id="outer"><b id="it">Save</b></button>`);
  const inner = document.querySelector("#it")!;
  pointer("pointerdown", inner);
  await settled();
  expect(played.map(({ on }) => on.id)).toEqual(["outer"]);
  pointer("pointerup", document.body);
  await settled();
  expect(played).toHaveLength(2);
  expect(played[1]!.frames).toEqual(played[0]!.frames.toReversed());
});

it("comes up when a scroll takes the finger", async () => {
  const button = show(`<button id="it">Save</button>`);
  pointer("pointerdown", button);
  pointer("pointercancel", button);
  await settled();
  expect(played).toHaveLength(2);
});

it("leaves everything else alone", async () => {
  for (const html of [
    `<button id="it" disabled>No</button>`,
    `<a id="it" href="#">Link</a>`,
    `<p id="it">Text</p>`,
  ])
    pointer("pointerdown", show(html));
  pointer("pointerdown", show(`<button id="it">Menu</button>`), 2);
  still = true;
  pointer("pointerdown", show(`<button id="it">Calm</button>`));
  await settled();
  expect(played).toEqual([]);
});

describe("a click at the edge of what the press moves", () => {
  const setup = () => {
    const button = show(`<div id="around"><button id="it"><i>Go</i></button></div>`);
    const heard: string[] = [];
    button.addEventListener("click", (event) => heard.push(`button ${event.shiftKey}`));
    document.querySelector("#around")!.addEventListener("click", ({ target }) => {
      if (target === document.querySelector("#around")) heard.push("around");
    });
    const at = (type: string, on: Element, x: number) =>
      on.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: x, detail: 1, shiftKey: true }));
    return {
      button,
      heard,
      at,
      around: document.querySelector("#around")!,
      inside: button.firstElementChild!,
    };
  };

  it("goes to what was pressed, once and with its keys", () => {
    const { heard, at, around, inside } = setup();
    at("pointerdown", inside, 10);
    at("click", around, 11);
    expect(heard).toEqual(["button true"]);
  });

  it("stays where it is after a move, without a press, and when nothing moved away", () => {
    const { heard, at, around, button } = setup();
    at("pointerdown", button, 10);
    at("click", around, 40);
    at("click", around, 40);
    expect(heard).toEqual(["around", "around"]);
    at("pointerdown", button, 10);
    at("click", button, 10);
    expect(heard).toEqual(["around", "around", "button true"]);
  });
});
