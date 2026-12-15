import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_HEIGHT_LAMBDA,
  HEIGHT_SETTLE_EPSILON,
  isWidthReflow,
  stepSmoothHeight,
} from "./smooth-height-math.ts";

test("stepSmoothHeight converges monotonically on grow and shrink without overshoot", () => {
  let h = 28;
  const growTarget = 160;
  let steps = 0;
  while (steps < 120) {
    const prev = h;
    const res = stepSmoothHeight(h, growTarget, 1 / 60);
    h = res.height;
    steps += 1;
    assert.ok(h >= prev && h <= growTarget, `expected monotonic grow, got ${h} (prev=${prev})`);
    if (res.settled) break;
  }
  assert.equal(h, growTarget);
  assert.ok(steps > 3 && steps < 120);

  const shrinkTarget = 28;
  steps = 0;
  while (steps < 120) {
    const prev = h;
    const res = stepSmoothHeight(h, shrinkTarget, 1 / 60);
    h = res.height;
    steps += 1;
    assert.ok(h <= prev && h >= shrinkTarget, `expected monotonic shrink, got ${h} (prev=${prev})`);
    if (res.settled) break;
  }
  assert.equal(h, shrinkTarget);
  assert.ok(steps > 3 && steps < 120);
});

test("stepSmoothHeight is frame-rate independent (1x 33.3ms step matches 2x 16.67ms steps)", () => {
  const dt30 = 1 / 30;
  const dt60 = 1 / 60;
  const oneStep30 = stepSmoothHeight(0, 200, dt30, DEFAULT_HEIGHT_LAMBDA);
  const first60 = stepSmoothHeight(0, 200, dt60, DEFAULT_HEIGHT_LAMBDA);
  const second60 = stepSmoothHeight(first60.height, 200, dt60, DEFAULT_HEIGHT_LAMBDA);

  assert.ok(Math.abs(oneStep30.height - second60.height) < 1e-6);
});

test("stepSmoothHeight smoothly follows a mid-flight moving target without jumping backward", () => {
  let h = 40;
  for (let i = 0; i < 4; i += 1) {
    h = stepSmoothHeight(h, 120, 1 / 60).height;
  }
  assert.ok(h > 40 && h < 120);

  // Target jumps higher mid-flight while approaching 120
  const beforeJump = h;
  const afterJump = stepSmoothHeight(h, 240, 1 / 60).height;
  assert.ok(afterJump > beforeJump && afterJump < 240);

  // Target flips below current height (e.g. sudden collapse while still rising)
  const beforeCollapse = afterJump;
  const afterCollapse = stepSmoothHeight(afterJump, 30, 1 / 60).height;
  assert.ok(afterCollapse < beforeCollapse && afterCollapse > 30);
});

test("stepSmoothHeight snaps immediately to exact target within HEIGHT_SETTLE_EPSILON", () => {
  const nearBelow = stepSmoothHeight(100 - HEIGHT_SETTLE_EPSILON, 100, 1 / 60);
  assert.deepEqual(nearBelow, { height: 100, settled: true });

  const nearAbove = stepSmoothHeight(100 + HEIGHT_SETTLE_EPSILON * 0.5, 100, 1 / 60);
  assert.deepEqual(nearAbove, { height: 100, settled: true });
});

test("isWidthReflow detects null, zero transitions, and drawer/window resizes while ignoring subpixel noise", () => {
  assert.equal(isWidthReflow(null, 720), true);
  assert.equal(isWidthReflow(0, 720), true);
  assert.equal(isWidthReflow(720, 0), true);
  assert.equal(isWidthReflow(720, 600), true);
  assert.equal(isWidthReflow(720, 720.5), false);
  assert.equal(isWidthReflow(720, 720), false);
});
