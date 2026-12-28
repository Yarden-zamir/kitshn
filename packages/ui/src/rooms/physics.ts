/**
 * Springs for things that the pointer carries. A dragged card is a body: a grip follows the pointer, the card slides
 * in the grip to its rest offset, its scale pops to its lifted size, and its tilt follows its own horizontal speed.
 * A frame driver writes the pose to the DOM and sleeps once the body is still.
 */

export interface SpringConfig {
  /** The pull toward the target per pixel (or degree) of distance, for a unit mass. */
  readonly stiffness: number;
  /** The brake per unit of speed. `2 * sqrt(stiffness)` is critical: less overshoots, more creeps. */
  readonly damping: number;
  /** A distance from the target that counts as there. */
  readonly precision?: number;
  /** A speed, per second, that counts as still. */
  readonly velocityPrecision?: number;
}

export interface SpringState {
  readonly value: number;
  /** Units per second. */
  readonly velocity: number;
  readonly target: number;
}

/** The longest step, in seconds: after a slow frame or a tab switch the motion goes on from where it was. */
export const MAX_DT = 0.05;
/** How close to 1 the damping ratio must be to use the critical solution, whose terms do not divide by zero. */
const CRITICAL_BAND = 1e-4;

/**
 * Advances a spring by `dt` seconds with the exact solution of the damped oscillator, so any frame rate gives the
 * same path and no step can blow up.
 */
export const stepSpring = (state: SpringState, dt: number, config: SpringConfig): SpringState => {
  const t = Math.min(MAX_DT, Math.max(0, dt));
  const x0 = state.value - state.target;
  const v0 = state.velocity;
  if (t === 0 || (x0 === 0 && v0 === 0)) return state;
  const w0 = Math.sqrt(config.stiffness);
  const zeta = config.damping / (2 * w0);
  const a = zeta * w0;
  let x: number;
  let v: number;
  if (Math.abs(zeta - 1) < CRITICAL_BAND) {
    const decay = Math.exp(-w0 * t);
    const b = v0 + w0 * x0;
    x = (x0 + b * t) * decay;
    v = (v0 - w0 * b * t) * decay;
  } else if (zeta < 1) {
    const wd = w0 * Math.sqrt(1 - zeta * zeta);
    const decay = Math.exp(-a * t);
    const cos = Math.cos(wd * t);
    const sin = Math.sin(wd * t);
    x = decay * (x0 * cos + ((v0 + a * x0) / wd) * sin);
    v = decay * (v0 * cos - ((a * v0 + w0 * w0 * x0) / wd) * sin);
  } else {
    const s = w0 * Math.sqrt(zeta * zeta - 1);
    const r1 = -a + s;
    const r2 = -a - s;
    const c2 = (v0 - r1 * x0) / (r2 - r1);
    const c1 = x0 - c2;
    const e1 = Math.exp(r1 * t);
    const e2 = Math.exp(r2 * t);
    x = c1 * e1 + c2 * e2;
    v = r1 * c1 * e1 + r2 * c2 * e2;
  }
  return { value: state.target + x, velocity: v, target: state.target };
};

export const isSpringSettled = (state: SpringState, config: SpringConfig): boolean =>
  Math.abs(state.value - state.target) <= (config.precision ?? 0.01) &&
  Math.abs(state.velocity) <= (config.velocityPrecision ?? 0.01);

/** A settled spring lands exactly on its target, so the last frame shows the rest pose and the driver can sleep. */
const settle = (state: SpringState, config: SpringConfig): SpringState =>
  isSpringSettled(state, config) ? { value: state.target, velocity: 0, target: state.target } : state;

const still = (value: number, target = value): SpringState => ({ value, velocity: 0, target });

/** A place on screen and a scale: where the pointer holds a body, or where a body sits. */
export interface Aim {
  readonly x: number;
  readonly y: number;
  readonly scale: number;
}

/** What a frame shows: the top-left corner of the body, its scale, and its tilt in degrees, clockwise. */
export interface Pose extends Aim {
  readonly angle: number;
}

export interface BodyConfig {
  /** The grip follows the pointer. Stiff: the body keeps up with the hand and its speed comes out smooth. */
  readonly follow: SpringConfig;
  /** The body slides in the grip from where it was picked up to `offset`, whatever the pointer does meanwhile. */
  readonly glide: SpringConfig;
  readonly scale: SpringConfig;
  readonly tilt: SpringConfig;
  /** Where the body rests from the pointer, in pixels. */
  readonly offset: { readonly x: number; readonly y: number };
  /** The tilt of a body at rest, in degrees. */
  readonly restAngle: number;
  /** The most that speed adds to the rest tilt, in degrees. */
  readonly maxAngle: number;
  /** The horizontal speed, in px/s, that tilts the body by three quarters of `maxAngle`. */
  readonly tiltSpeed: number;
}

/**
 * A lifted card or Folder. Its grip trails the pointer by about 20ms, it glides from its slot to rest right of and
 * above the pointer (so the drop slot under the pointer stays in view, like `.ghost` in rooms.css) in about 170ms,
 * its scale pops past its lifted size once, and its tilt swings with its speed and wobbles once as it levels out.
 */
export const LIFT_BODY: BodyConfig = {
  follow: { stiffness: 8000, damping: 179, precision: 0.05, velocityPrecision: 2 },
  glide: { stiffness: 900, damping: 51, precision: 0.05, velocityPrecision: 2 },
  scale: { stiffness: 700, damping: 34, precision: 0.0005, velocityPrecision: 0.01 },
  tilt: { stiffness: 700, damping: 29, precision: 0.02, velocityPrecision: 0.5 },
  offset: { x: 14, y: -10 },
  restAngle: -2,
  maxAngle: 9,
  tiltSpeed: 1200,
};

/** A body held by the pointer: a grip that chases the pointer, and the body's offset from that grip. */
export interface Body {
  readonly gripX: SpringState;
  readonly gripY: SpringState;
  readonly offsetX: SpringState;
  readonly offsetY: SpringState;
  readonly scale: SpringState;
  readonly angle: SpringState;
}

/**
 * The tilt that a horizontal speed asks for. A body held at its top-left corner swings its weight back as it moves,
 * so moving right turns it clockwise. `tanh` keeps a fast whip inside `maxAngle` without a hard stop.
 */
export const tiltFor = (vx: number, config: BodyConfig): number =>
  config.restAngle + config.maxAngle * Math.tanh(vx / config.tiltSpeed);

/** The body's speed: the grip's and its own slide in the grip. */
const speedX = (body: Body) => body.gripX.velocity + body.offsetX.velocity;

/**
 * A body that sits at `from`, level, with the pointer at `pointer`: it slides to its rest offset from the pointer.
 * With no `from` it starts at its rest offset and rest tilt.
 */
export const placeBody = (from: Aim | null, pointer: Aim, config: BodyConfig): Body => {
  const angle = from === null ? config.restAngle : 0;
  return {
    gripX: still(pointer.x),
    gripY: still(pointer.y),
    offsetX: still(from === null ? config.offset.x : from.x - pointer.x, config.offset.x),
    offsetY: still(from === null ? config.offset.y : from.y - pointer.y, config.offset.y),
    scale: still(from?.scale ?? pointer.scale, pointer.scale),
    angle: still(angle, angle),
  };
};

/** Moves the pointer and keeps every speed, so a move mid-flight bends the path instead of restarting it. */
export const aimBody = (body: Body, pointer: Aim): Body => ({
  ...body,
  gripX: { ...body.gripX, target: pointer.x },
  gripY: { ...body.gripY, target: pointer.y },
  scale: { ...body.scale, target: pointer.scale },
});

export const stepBody = (body: Body, dt: number, config: BodyConfig): Body => {
  const next = {
    gripX: settle(stepSpring(body.gripX, dt, config.follow), config.follow),
    gripY: settle(stepSpring(body.gripY, dt, config.follow), config.follow),
    offsetX: settle(stepSpring(body.offsetX, dt, config.glide), config.glide),
    offsetY: settle(stepSpring(body.offsetY, dt, config.glide), config.glide),
    scale: settle(stepSpring(body.scale, dt, config.scale), config.scale),
  };
  const tilted = { ...body.angle, target: tiltFor(next.gripX.velocity + next.offsetX.velocity, config) };
  return { ...next, angle: settle(stepSpring(tilted, dt, config.tilt), config.tilt) };
};

export const isBodySettled = (body: Body, config: BodyConfig): boolean =>
  isSpringSettled(body.gripX, config.follow) &&
  isSpringSettled(body.gripY, config.follow) &&
  isSpringSettled(body.offsetX, config.glide) &&
  isSpringSettled(body.offsetY, config.glide) &&
  isSpringSettled(body.scale, config.scale) &&
  isSpringSettled(body.angle, config.tilt) &&
  body.angle.target === tiltFor(speedX(body), config);

/** Reduced motion: the body jumps to its rest place by the pointer, level. */
export const snapBody = (body: Body): Body => ({
  gripX: still(body.gripX.target),
  gripY: still(body.gripY.target),
  offsetX: still(body.offsetX.target),
  offsetY: still(body.offsetY.target),
  scale: still(body.scale.target),
  angle: still(0),
});

export const poseOf = (body: Body): Pose => ({
  x: body.gripX.value + body.offsetX.value,
  y: body.gripY.value + body.offsetY.value,
  scale: body.scale.value,
  angle: body.angle.value,
});

/**
 * The aim of an element's on-screen box, for a body `width` pixels wide at scale 1. Null for an element with no box
 * (detached, or a test DOM with no layout), so the body starts at its aim instead of flying in from the corner.
 */
export const aimFromRect = (
  rect: { readonly left: number; readonly top: number; readonly width: number; readonly height: number },
  width: number,
): Aim | null =>
  (rect.width === 0 && rect.height === 0) || width <= 0
    ? null
    : { x: rect.left, y: rect.top, scale: rect.width / width };

export interface Frames {
  request(callback: (time: number) => void): number;
  cancel(id: number): void;
}

const browserFrames: Frames = {
  request: (callback) => requestAnimationFrame(callback),
  cancel: (id) => cancelAnimationFrame(id),
};

const prefersReducedMotion = () =>
  typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

export interface BodyDriver {
  /** Places the body at `from` (at its rest offset when null) with the pointer at `pointer`. */
  start(from: Aim | null, pointer: Aim): void;
  /** Moves the pointer and wakes the driver. Does nothing before `start`. */
  aim(pointer: Aim): void;
  /** Writes the current pose again, for an element that mounted after the last frame. */
  flush(): void;
  stop(): void;
}

/**
 * Runs one body on animation frames and hands each pose to `apply`, with no React render. The loop stops the frame
 * the body comes to rest and `aim` starts it again, so a held but still pointer costs nothing.
 */
export const createBodyDriver = (
  config: BodyConfig,
  apply: (pose: Pose) => void,
  options: { readonly frames?: Frames; readonly reducedMotion?: () => boolean } = {},
): BodyDriver => {
  for (const spring of [config.follow, config.glide, config.scale, config.tilt])
    if (!(spring.stiffness > 0 && spring.damping >= 0)) throw new Error("createBodyDriver: invalid spring");
  const frames = options.frames ?? browserFrames;
  const reducedMotion = options.reducedMotion ?? prefersReducedMotion;
  let body: Body | null = null;
  let frame: number | null = null;
  /** The time of the last frame, or null for the first frame after a wake, which steps one 60 Hz frame. */
  let last: number | null = null;
  let snap = false;
  const tick = (time: number) => {
    frame = null;
    if (body === null) return;
    const dt = last === null ? 1 / 60 : (time - last) / 1000;
    last = time;
    body = stepBody(body, dt, config);
    apply(poseOf(body));
    if (isBodySettled(body, config)) last = null;
    else frame = frames.request(tick);
  };
  const wake = () => {
    if (frame === null) frame = frames.request(tick);
  };
  return {
    start(from, pointer) {
      snap = reducedMotion();
      last = null;
      body = snap ? snapBody(placeBody(null, pointer, config)) : placeBody(from, pointer, config);
      if (snap) apply(poseOf(body));
      else wake();
    },
    aim(pointer) {
      if (body === null) return;
      body = aimBody(body, pointer);
      if (!snap) return wake();
      body = snapBody(body);
      apply(poseOf(body));
    },
    flush() {
      if (body !== null) apply(poseOf(body));
    },
    stop() {
      if (frame !== null) frames.cancel(frame);
      frame = null;
      body = null;
      last = null;
    },
  };
};
