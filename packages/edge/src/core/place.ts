import type { Edit } from "./changes.ts";
import { type Circle, type Point, type State, circlesHolding, normalizeMembership } from "./model.ts";

/** A card on the map, around its place: the width and the top margin come from `.card` in styles.css. */
export const CARD_BOX = { half: 95, above: 36, below: 80 } as const;

export interface Box {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

/** A circle head sits this far above the circle edge and is about this tall (`.circle .head`). */
export const HEAD = { above: 20, below: 16 } as const;

/**
 * The width of a circle head, estimated from its name: about 11px for each letter at 1rem, and 130px for the
 * level sticker, the "⋯" button and the padding. Known limit: very wide or narrow letters miss by a few
 * pixels. Revisit when heads get more stickers or a different font size.
 */
export const headWidth = (circle: Circle) =>
  11 * circle.name.length + 130 + (circle.needsPasskey ? 24 : 0) + (circle.match === "all" ? 24 : 0);

export const cardBox = (at: Point): Box => ({
  left: at.x - CARD_BOX.half,
  top: at.y - CARD_BOX.above,
  right: at.x + CARD_BOX.half,
  bottom: at.y + CARD_BOX.below,
});

/** The head of a circle at `angle` (radians from the top, positive to the right), in map units. */
export const headBox = (circle: Circle, angle: number): Box => {
  const x = circle.x + circle.r * Math.sin(angle);
  const y = circle.y - circle.r * Math.cos(angle);
  const half = headWidth(circle) / 2;
  return { left: x - half, top: y - HEAD.above, right: x + half, bottom: y + HEAD.below };
};

export const boxesOverlap = (a: Box, b: Box) =>
  a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

/** The spots that a head tries along its circle edge, in this order: the top, then further to each side. */
const HEAD_ANGLES = [0, -30, 30, -55, 55].map((degrees) => (degrees * Math.PI) / 180);

/**
 * Where a circle head sits (K-506): the first spot along the top of the edge whose head covers no card. When
 * every spot covers a card, the head stays at the top; heads draw above cards, so the head stays readable.
 */
export function headAngle(circle: Circle, cards: ReadonlyArray<Box>): number {
  return HEAD_ANGLES.find((angle) => !cards.some((card) => boxesOverlap(headBox(circle, angle), card))) ?? 0;
}

/** A circle with its head at every spot that the head can slide to (`headAngle`). */
export const circleBox = (circle: Circle): Box =>
  union([
    {
      left: circle.x - circle.r,
      top: circle.y - circle.r,
      right: circle.x + circle.r,
      bottom: circle.y + circle.r,
    },
    ...HEAD_ANGLES.map((angle) => headBox(circle, angle)),
  ]);

export const union = (boxes: ReadonlyArray<Box>): Box => ({
  left: Math.min(...boxes.map((box) => box.left)),
  top: Math.min(...boxes.map((box) => box.top)),
  right: Math.max(...boxes.map((box) => box.right)),
  bottom: Math.max(...boxes.map((box) => box.bottom)),
});

/** The key prefix of a stack that the owner made, as opposed to a stack by group (K-508). */
export const USER_STACK = "stack:";

/** Cards with one group stack when they share the same circles (K-508). */
export function stacksOf(state: State): Map<string, Array<string>> {
  const stacks = new Map<string, Array<string>>();
  // K-521: the owner's stacks come first; their cards leave the stacks by group.
  const owned = new Set<string>();
  for (const stack of state.stacks.values()) {
    const placed = stack.members.filter((id) => state.places.has(id));
    for (const id of placed) owned.add(id);
    if (placed.length > 1) stacks.set(`${USER_STACK}${stack.id}`, placed);
  }
  for (const resource of state.resources.values()) {
    if (!resource.group || owned.has(resource.id) || !state.places.has(resource.id)) continue;
    const circles = circlesHolding(state, resource.id)
      .map((circle) => circle.id)
      .sort()
      .join(",");
    const key = `${resource.group}|${circles}`;
    stacks.set(key, [...(stacks.get(key) ?? []), resource.id]);
  }
  for (const [key, ids] of stacks) if (ids.length < 2) stacks.delete(key);
  return stacks;
}

/** Two cards whose boxes overlap on the map; a card keeps this clear of the spots in `taken`. */
const cardsOverlap = (a: Point, b: Point) =>
  Math.abs(a.x - b.x) < 2 * CARD_BOX.half && Math.abs(a.y - b.y) < CARD_BOX.above + CARD_BOX.below;

/** Distance a card centre keeps from every circle edge when laying out a visual point. */
const EDGE_MARGIN = 24;

export const fits = (point: Point, circles: Iterable<Circle>, wanted: ReadonlySet<string>) => {
  for (const circle of circles) {
    const distance = Math.hypot(point.x - circle.x, point.y - circle.y);
    if (Math.abs(distance - circle.r) < EDGE_MARGIN) return false;
    if (distance < circle.r !== wanted.has(circle.id)) return false;
  }
  return true;
};

/**
 * Finds the point nearest to `from` that sits inside exactly the wanted circles (K-511, K-209), and, when
 * `taken` names card spots, where the card box overlaps none of them. Returns null when no candidate fits.
 * It tries a fixed set of candidates, so it can miss a very thin overlap. Revisit if users report that.
 */
export function placeInside(
  state: State,
  from: Point,
  wanted: ReadonlySet<string>,
  taken: ReadonlyArray<Point> = [],
): Point | null {
  const circles = [...state.circles.values()];
  const candidates: Array<Point> = [from];
  const anchors = wanted.size > 0 ? circles.filter((circle) => wanted.has(circle.id)) : circles;
  for (const anchor of anchors) {
    for (const fraction of [0, 0.25, 0.5, 0.7, 0.85]) {
      for (let step = 0; step < 24; step++) {
        const angle = (step / 24) * 2 * Math.PI;
        candidates.push({
          x: anchor.x + Math.cos(angle) * anchor.r * fraction,
          y: anchor.y + Math.sin(angle) * anchor.r * fraction,
        });
      }
    }
  }
  if (wanted.size === 0 || taken.length > 0) {
    // Outside every circle, or clear of other cards: walk outward from the card on rings.
    for (let ring = 1; ring <= 40; ring++) {
      for (let step = 0; step < 16; step++) {
        const angle = (step / 16) * 2 * Math.PI;
        candidates.push({ x: from.x + Math.cos(angle) * ring * 60, y: from.y + Math.sin(angle) * ring * 60 });
      }
    }
  }
  let best: Point | null = null;
  let bestDistance = Infinity;
  for (const candidate of candidates) {
    if (!fits(candidate, circles, wanted) || taken.some((spot) => cardsOverlap(candidate, spot))) continue;
    const distance = Math.hypot(candidate.x - from.x, candidate.y - from.y);
    if (distance < bestDistance) {
      best = { x: Math.round(candidate.x), y: Math.round(candidate.y) };
      bestDistance = distance;
    }
  }
  return best;
}

/** K-529: how far past a card's centre the new circle reaches, so the whole card shows inside it. */
const CARD_REACH = EDGE_MARGIN + 100;
/** K-529: the new circle is at most this many times as wide as the widest circle on the map. */
export const NEW_CIRCLE_CAP = 3;

/** The smallest circle around the points (Welzl's algorithm, iterative; fine for the cards of one selection). */
export function enclosingCircle(points: ReadonlyArray<Point>): { x: number; y: number; r: number } {
  const first = points[0];
  if (!first) throw new Error("enclosingCircle needs at least one point.");
  const inside = (c: { x: number; y: number; r: number }, p: Point) =>
    Math.hypot(p.x - c.x, p.y - c.y) <= c.r + 1e-7;
  const two = (a: Point, b: Point) => ({
    x: (a.x + b.x) / 2,
    y: (a.y + b.y) / 2,
    r: Math.hypot(a.x - b.x, a.y - b.y) / 2,
  });
  const three = (a: Point, b: Point, c: Point) => {
    const d = 2 * (a.x * (b.y - c.y) + b.x * (c.y - a.y) + c.x * (a.y - b.y));
    // Points on one line: the widest pair holds the third.
    if (Math.abs(d) < 1e-9)
      return [two(a, b), two(a, c), two(b, c)].reduce((wide, next) => (next.r > wide.r ? next : wide));
    const sq = (p: Point) => p.x * p.x + p.y * p.y;
    const x = (sq(a) * (b.y - c.y) + sq(b) * (c.y - a.y) + sq(c) * (a.y - b.y)) / d;
    const y = (sq(a) * (c.x - b.x) + sq(b) * (a.x - c.x) + sq(c) * (b.x - a.x)) / d;
    return { x, y, r: Math.hypot(a.x - x, a.y - y) };
  };
  let circle = { x: first.x, y: first.y, r: 0 };
  points.forEach((p, i) => {
    if (inside(circle, p)) return;
    circle = { x: p.x, y: p.y, r: 0 };
    for (let j = 0; j < i; j++) {
      const q = points[j] as Point;
      if (inside(circle, q)) continue;
      circle = two(p, q);
      for (let k = 0; k < j; k++) {
        const s = points[k] as Point;
        if (!inside(circle, s)) circle = three(p, q, s);
      }
    }
  });
  return circle;
}

/**
 * K-529: one new circle that holds the selected cards (with their stacks, K-521), with every card keeping all
 * of its existing circle memberships. Under explicit membership (K-204), no unselected card ever needs to move.
 */
export function circleForCards(
  state: State,
  selected: Iterable<string>,
  template: Omit<Circle, "x" | "y" | "r">,
):
  | { readonly edits: Array<Edit>; readonly moved: number; readonly cards: number }
  | { readonly refused: string } {
  const ids = new Set(selected);
  for (const stack of state.stacks.values())
    if (stack.members.some((id) => ids.has(id))) for (const id of stack.members) ids.add(id);
  const missing = [...ids].find((id) => !state.resources.has(id));
  if (missing) return { refused: `No card "${missing}" exists.` };
  if (ids.size === 0) return { refused: "Select at least one card first." };
  const pts = [...ids].flatMap((id) => {
    const place = state.places.get(id);
    return place ? [place] : [];
  });
  const around = pts.length > 0 ? enclosingCircle(pts) : { x: 0, y: 0, r: 160 };
  const circle: Circle = {
    ...template,
    x: Math.round(around.x),
    y: Math.round(around.y),
    r: Math.max(160, Math.ceil(around.r + CARD_REACH)),
  };
  const edits: Array<Edit> = [
    { _tag: "circle", id: circle.id, after: circle },
    ...[...ids].map((id): Edit => ({
      _tag: "membership",
      id,
      after: normalizeMembership([...(state.memberships.get(id) ?? []), circle.id]),
    })),
    ...[...ids]
      .filter((id) => !state.places.has(id))
      .map((id, index): Edit => ({
        _tag: "place",
        id,
        after: { x: circle.x + index * 20, y: circle.y },
      })),
  ];
  return { edits, moved: 0, cards: ids.size };
}
