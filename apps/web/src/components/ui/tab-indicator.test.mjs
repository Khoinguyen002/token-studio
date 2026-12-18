import assert from "node:assert/strict";
import test from "node:test";
import {
  computeIndicatorRect,
  isSameIndicatorRect,
  shouldAnimateIndicatorTransition,
} from "./tab-indicator-math.ts";

test("computeIndicatorRect returns padding-box coordinates accounting for borders", () => {
  const rect = computeIndicatorRect(
    {
      rect: { left: 100, top: 200, width: 320, height: 44 },
      offsetWidth: 320,
      offsetHeight: 44,
      clientLeft: 1,
      clientTop: 1,
      scrollLeft: 0,
      scrollTop: 0,
    },
    { left: 105, top: 205, width: 88, height: 34 },
  );

  assert.deepEqual(rect, { x: 4, y: 4, width: 88, height: 34 });
});

test("computeIndicatorRect compensates for horizontal and vertical scroll offset", () => {
  const rect = computeIndicatorRect(
    {
      rect: { left: 20, top: 40, width: 240, height: 40 },
      offsetWidth: 240,
      offsetHeight: 40,
      clientLeft: 2,
      clientTop: 2,
      scrollLeft: 140,
      scrollTop: 12,
    },
    { left: 62, top: 46, width: 96, height: 32 },
  );

  assert.deepEqual(rect, { x: 180, y: 16, width: 96, height: 32 });
});

test("computeIndicatorRect normalizes desktop ModalShell scale(0.96) and mobile translateY transforms", () => {
  const desktopScale = 0.96;
  const scaled = computeIndicatorRect(
    {
      rect: {
        left: 100,
        top: 200,
        width: 400 * desktopScale,
        height: 44 * desktopScale,
      },
      offsetWidth: 400,
      offsetHeight: 44,
      clientLeft: 1,
      clientTop: 1,
      scrollLeft: 0,
      scrollTop: 0,
    },
    {
      left: 100 + (1 + 100) * desktopScale,
      top: 200 + (1 + 4) * desktopScale,
      width: 92 * desktopScale,
      height: 34 * desktopScale,
    },
  );

  assert.ok(scaled);
  assert.ok(Math.abs(scaled.x - 100) < 1e-6);
  assert.ok(Math.abs(scaled.y - 4) < 1e-6);
  assert.ok(Math.abs(scaled.width - 92) < 1e-6);
  assert.ok(Math.abs(scaled.height - 34) < 1e-6);

  const mobileTranslated = computeIndicatorRect(
    {
      rect: { left: 16, top: 120 + 600, width: 360, height: 44 },
      offsetWidth: 360,
      offsetHeight: 44,
      clientLeft: 1,
      clientTop: 1,
      scrollLeft: 0,
      scrollTop: 0,
    },
    { left: 16 + 1 + 84, top: 120 + 600 + 1 + 4, width: 104, height: 34 },
  );

  assert.deepEqual(mobileTranslated, { x: 84, y: 4, width: 104, height: 34 });
});

test("computeIndicatorRect returns null for zero, hidden, negative, or non-finite dimensions", () => {
  const baseContainer = {
    rect: { left: 0, top: 0, width: 300, height: 40 },
    offsetWidth: 300,
    offsetHeight: 40,
    clientLeft: 0,
    clientTop: 0,
    scrollLeft: 0,
    scrollTop: 0,
  };
  const baseTab = { left: 10, top: 4, width: 80, height: 32 };

  assert.equal(
    computeIndicatorRect({ ...baseContainer, offsetWidth: 0 }, baseTab),
    null,
  );
  assert.equal(
    computeIndicatorRect({ ...baseContainer, rect: { ...baseContainer.rect, height: 0 } }, baseTab),
    null,
  );
  assert.equal(
    computeIndicatorRect(baseContainer, { ...baseTab, width: 0 }),
    null,
  );
  assert.equal(
    computeIndicatorRect(baseContainer, { ...baseTab, height: -2 }),
    null,
  );
  assert.equal(
    computeIndicatorRect({ ...baseContainer, scrollLeft: Number.NaN }, baseTab),
    null,
  );
  assert.equal(
    computeIndicatorRect(baseContainer, { ...baseTab, left: Number.POSITIVE_INFINITY }),
    null,
  );
});

test("isSameIndicatorRect handles nulls and epsilon threshold cleanly", () => {
  const a = { x: 10, y: 4, width: 80, height: 32 };

  assert.equal(isSameIndicatorRect(null, null), true);
  assert.equal(isSameIndicatorRect(a, null), false);
  assert.equal(isSameIndicatorRect(null, a), false);
  assert.equal(isSameIndicatorRect(a, { x: 10.5, y: 3.5, width: 80.5, height: 31.5 }), true);
  assert.equal(isSameIndicatorRect(a, { x: 10.51, y: 4, width: 80, height: 32 }), false);
  assert.equal(isSameIndicatorRect(a, { x: 10, y: 4, width: 80.6, height: 32 }), false);
});

test("shouldAnimateIndicatorTransition dispatches jump vs animate correctly", () => {
  assert.equal(
    shouldAnimateIndicatorTransition({
      wasPositioned: false,
      tabChanged: true,
      reason: "render",
      reducedMotion: false,
      inFlight: false,
    }),
    "jump",
  );

  assert.equal(
    shouldAnimateIndicatorTransition({
      wasPositioned: true,
      tabChanged: true,
      reason: "render",
      reducedMotion: true,
      inFlight: true,
    }),
    "jump",
  );

  assert.equal(
    shouldAnimateIndicatorTransition({
      wasPositioned: true,
      tabChanged: true,
      reason: "render",
      reducedMotion: false,
      inFlight: false,
    }),
    "animate",
  );

  assert.equal(
    shouldAnimateIndicatorTransition({
      wasPositioned: true,
      tabChanged: false,
      reason: "render",
      reducedMotion: false,
      inFlight: false,
    }),
    "jump",
  );

  assert.equal(
    shouldAnimateIndicatorTransition({
      wasPositioned: true,
      tabChanged: false,
      reason: "resize",
      reducedMotion: false,
      inFlight: true,
    }),
    "animate",
  );

  assert.equal(
    shouldAnimateIndicatorTransition({
      wasPositioned: true,
      tabChanged: false,
      reason: "resize",
      reducedMotion: false,
      inFlight: false,
    }),
    "jump",
  );
});
