import { describe, expect, it } from "vitest";
import {
  MAX_DT,
  aimBody,
  aimFromRect,
  createBodyDriver,
  isBodySettled,
  placeBody,
  poseOf,
  stepBody,
  stepSpring,
  tiltFor,
  type Aim,
  type Body,
  type BodyConfig,
  type Frames,
  type Pose,
  type SpringConfig,
} from "./physics.ts";

const CONFIG: BodyConfig = {
  follow: { stiffness: 8000, damping: 179, precision: 0.05, velocityPrecision: 2 },
  glide: { stiffness: 900, damping: 51, precision: 0.05, velocityPrecision: 2 },
  scale: { stiffness: 700, damping: 34, precision: 0.0005, velocityPrecision: 0.01 },
  tilt: { stiffness: 700, damping: 29, precision: 0.02, velocityPrecision: 0.5 },
  offset: { x: 14, y: -10 },
  restAngle: -2,
  maxAngle: 9,
  tiltSpeed: 1200,
};
/** The tile on screen at the press, and the pointer once the drag starts. */
const FROM: Aim = { x: 0, y: 0, scale: 0.6 };
const AIM: Aim = { x: 146, y: -30, scale: 1.05 };
/** Where the body rests for the pointer at `aim`. */
const rest = (aim: Aim) => ({ x: aim.x + 14, y: aim.y - 10, scale: aim.scale, angle: CONFIG.restAngle });

const run = (body: Body, seconds: number, hz: number, config = CONFIG) => {
  let next = body;
  for (let i = 0; i < Math.round(seconds * hz); i++) next = stepBody(next, 1 / hz, config);
  return next;
};

describe("stepSpring", () => {
  // Under-, critically and over-damped: the closed form matches a fine numeric run of the same oscillator.
  it.each([
    { stiffness: 400, damping: 10 },
    { stiffness: 400, damping: 40 },
    { stiffness: 400, damping: 120 },
  ] satisfies SpringConfig[])("follows the damped oscillator for %o", (config) => {
    let exact = { value: 30, velocity: -200, target: 0 };
    let x = 30;
    let v = -200;
    const h = 1e-5;
    for (let frame = 0; frame < 6; frame++) {
      exact = stepSpring(exact, 0.02, config);
      for (let i = 0; i < 0.02 / h; i++) {
        v += (-config.stiffness * x - config.damping * v) * h;
        x += v * h;
      }
      expect(exact.value).toBeCloseTo(x, 2);
      expect(exact.velocity).toBeCloseTo(v, 0);
    }
  });

  it("clamps a long frame to MAX_DT and never returns NaN", () => {
    const state = { value: 1e6, velocity: -1e6, target: 0 };
    for (const config of [
      { stiffness: 900, damping: 0 },
      { stiffness: 900, damping: 60 },
      { stiffness: 900, damping: 500 },
    ]) {
      const spike = stepSpring(state, 10, config);
      expect(spike).toEqual(stepSpring(state, MAX_DT, config));
      expect(Number.isFinite(spike.value) && Number.isFinite(spike.velocity)).toBe(true);
    }
    expect(stepSpring(state, -1, CONFIG.glide)).toBe(state);
  });
});

describe("body", () => {
  it("glides from where the tile was to its rest offset from the pointer and settles there", () => {
    const body = placeBody(FROM, AIM, CONFIG);
    expect(poseOf(body)).toEqual({ ...FROM, angle: 0 });
    const early = poseOf(run(body, 0.05, 60));
    expect(early.x).toBeGreaterThan(0);
    expect(early.x).toBeLessThan(rest(AIM).x);
    expect(early.angle).toBeGreaterThan(0);
    const done = run(body, 0.6, 60);
    expect(isBodySettled(done, CONFIG)).toBe(true);
    expect(poseOf(done)).toEqual(rest(AIM));
  });

  it("bends toward a new aim mid-flight without a jump in place or speed", () => {
    const flying = run(placeBody(FROM, AIM, CONFIG), 0.05, 60);
    const moved = aimBody(flying, { x: 40, y: 200, scale: AIM.scale });
    expect(poseOf(moved)).toEqual(poseOf(flying));
    expect(moved.offsetX).toEqual(flying.offsetX);
    expect(moved.offsetY).toEqual(flying.offsetY);
    expect(moved.gripX.velocity).toBe(flying.gripX.velocity);
    const done = run(moved, 0.6, 60);
    expect(poseOf(done)).toEqual(rest({ x: 40, y: 200, scale: AIM.scale }));
  });

  it("tilts with its horizontal speed and levels back to rest when the aim stops", () => {
    const atRest = placeBody(null, { x: 0, y: 0, scale: 1 }, CONFIG);
    const right = run(aimBody(atRest, { x: 300, y: 0, scale: 1 }), 0.06, 60);
    expect(right.gripX.velocity).toBeGreaterThan(0);
    expect(right.angle.value).toBeGreaterThan(CONFIG.restAngle + 2);
    const left = run(aimBody(atRest, { x: -300, y: 0, scale: 1 }), 0.06, 60);
    expect(left.angle.value).toBeLessThan(CONFIG.restAngle - 2);
    expect(Math.abs(tiltFor(1e9, CONFIG) - CONFIG.restAngle)).toBeCloseTo(CONFIG.maxAngle);
    const stopped = run(right, 0.8, 60);
    expect(isBodySettled(stopped, CONFIG)).toBe(true);
    expect(stopped.angle.value).toBe(CONFIG.restAngle);
  });

  it("takes the same path at 60 Hz and at 120 Hz", () => {
    const body = placeBody(FROM, AIM, CONFIG);
    for (const seconds of [0.05, 0.1, 0.2]) {
      const a = run(body, seconds, 60);
      const b = run(body, seconds, 120);
      const [pa, pb] = [poseOf(a), poseOf(b)];
      expect(pb.x).toBeCloseTo(pa.x, 6);
      expect(pb.y).toBeCloseTo(pa.y, 6);
      expect(pb.scale).toBeCloseTo(pa.scale, 6);
      // The tilt aim follows the speed between frames, so a finer frame rate differs a little.
      expect(Math.abs(pb.angle - pa.angle)).toBeLessThan(0.5);
    }
  });
});

describe("aimFromRect", () => {
  it("scales the box of the tile against its unscaled width", () => {
    expect(aimFromRect({ left: 10, top: 20, width: 75, height: 50 }, 150)).toEqual({
      x: 10,
      y: 20,
      scale: 0.5,
    });
  });
  it("gives null for an element with no box, so the body starts at its aim", () => {
    expect(aimFromRect({ left: 0, top: 0, width: 0, height: 0 }, 150)).toBeNull();
  });
});

/** Animation frames that a test runs by hand, 60 per second. */
const manualFrames = () => {
  const pending = new Map<number, (time: number) => void>();
  let id = 0;
  let time = 0;
  const frames: Frames = {
    request(callback) {
      pending.set(++id, callback);
      return id;
    },
    cancel: (each) => pending.delete(each),
  };
  const tick = () => {
    time += 1000 / 60;
    const callbacks = [...pending.values()];
    pending.clear();
    for (const callback of callbacks) callback(time);
  };
  return { frames, pending, tick };
};

describe("createBodyDriver", () => {
  it("sleeps once the body is still and wakes on a new aim", () => {
    const clock = manualFrames();
    const poses: Pose[] = [];
    const driver = createBodyDriver(CONFIG, (pose) => poses.push(pose), {
      frames: clock.frames,
      reducedMotion: () => false,
    });
    driver.start(FROM, AIM);
    for (let i = 0; i < 60 && clock.pending.size > 0; i++) clock.tick();
    expect(clock.pending.size).toBe(0);
    expect(poses.at(-1)).toEqual(rest(AIM));
    driver.aim({ ...AIM, x: AIM.x + 50 });
    expect(clock.pending.size).toBe(1);
    clock.tick();
    expect(poses.at(-1)?.x).toBeGreaterThan(rest(AIM).x);
    driver.stop();
    expect(clock.pending.size).toBe(0);
    driver.aim(AIM);
    expect(clock.pending.size).toBe(0);
  });

  it("starts at its rest offset when the tile had no box", () => {
    const clock = manualFrames();
    const poses: Pose[] = [];
    const driver = createBodyDriver(CONFIG, (pose) => poses.push(pose), {
      frames: clock.frames,
      reducedMotion: () => false,
    });
    driver.start(null, AIM);
    driver.flush();
    expect(poses).toEqual([rest(AIM)]);
  });

  it("snaps to its rest offset, level, with no frames under reduced motion", () => {
    const clock = manualFrames();
    const poses: Pose[] = [];
    const driver = createBodyDriver(CONFIG, (pose) => poses.push(pose), {
      frames: clock.frames,
      reducedMotion: () => true,
    });
    driver.start(FROM, AIM);
    driver.aim({ ...AIM, x: 400 });
    expect(clock.pending.size).toBe(0);
    expect(poses).toEqual([
      { ...rest(AIM), angle: 0 },
      { ...rest({ ...AIM, x: 400 }), angle: 0 },
    ]);
  });
});
