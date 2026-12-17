import assert from "node:assert/strict";
import test from "node:test";
import {
  NEAR_BOTTOM_REATTACH_PX,
  computeAnchoredPrependScrollTop,
  doesJumpLandAtBottom,
  resolveNearBottomAfterScroll,
  shouldNestedContainerCaptureScroll,
  syncDetachedDistanceOnResize,
} from "./chat-scroll.ts";

test("small upward scroll from bottom detaches even when still within reattach threshold", () => {
  const res = resolveNearBottomAfterScroll({
    wasNearBottom: true,
    prevScrollTop: 4100,
    prevDistanceFromBottom: 0,
    currScrollTop: 4080,
    currScrollHeight: 5000,
    currClientHeight: 900,
  });

  assert.equal(res.distanceFromBottom, 20);
  assert.ok(res.distanceFromBottom <= NEAR_BOTTOM_REATTACH_PX);
  assert.equal(res.isNearBottom, false);
});

test("bottom content shrinking at turn end clamps scrollTop without detaching sticky state", () => {
  const res = resolveNearBottomAfterScroll({
    wasNearBottom: true,
    prevScrollTop: 4100,
    prevDistanceFromBottom: 0,
    currScrollTop: 3900,
    currScrollHeight: 4800,
    currClientHeight: 900,
  });

  assert.equal(res.distanceFromBottom, 0);
  assert.equal(res.isNearBottom, true);
});

test("sub-epsilon DPI jitter preserves current sticky and detached state", () => {
  const sticky = resolveNearBottomAfterScroll({
    wasNearBottom: true,
    prevScrollTop: 4100,
    prevDistanceFromBottom: 0,
    currScrollTop: 4099.7,
    currScrollHeight: 5000,
    currClientHeight: 900,
  });
  assert.equal(sticky.isNearBottom, true);

  const detached = resolveNearBottomAfterScroll({
    wasNearBottom: false,
    prevScrollTop: 4080,
    prevDistanceFromBottom: 20,
    currScrollTop: 4080.3,
    currScrollHeight: 5000,
    currClientHeight: 900,
  });
  assert.equal(detached.isNearBottom, false);
});

test("detached user stays detached when content collapse pulls distanceFromBottom to 0", () => {
  const res = resolveNearBottomAfterScroll({
    wasNearBottom: false,
    prevScrollTop: 3900,
    prevDistanceFromBottom: 200,
    currScrollTop: 3900,
    currScrollHeight: 4800,
    currClientHeight: 900,
  });

  assert.equal(res.distanceFromBottom, 0);
  assert.equal(res.isNearBottom, false);
});

test("actively scrolling down into reattach zone re-attaches sticky bottom", () => {
  const stillFar = resolveNearBottomAfterScroll({
    wasNearBottom: false,
    prevScrollTop: 3900,
    prevDistanceFromBottom: 200,
    currScrollTop: 4000,
    currScrollHeight: 5000,
    currClientHeight: 900,
  });
  assert.equal(stillFar.distanceFromBottom, 100);
  assert.equal(stillFar.isNearBottom, false);

  const enteredZone = resolveNearBottomAfterScroll({
    wasNearBottom: false,
    prevScrollTop: 4000,
    prevDistanceFromBottom: 100,
    currScrollTop: 4060,
    currScrollHeight: 5000,
    currClientHeight: 900,
  });
  assert.equal(enteredZone.distanceFromBottom, 40);
  assert.equal(enteredZone.isNearBottom, true);
});

test("non-overflowing container stays pinned with zero distance", () => {
  const res = resolveNearBottomAfterScroll({
    wasNearBottom: false,
    prevScrollTop: 0,
    prevDistanceFromBottom: 0,
    currScrollTop: 0,
    currScrollHeight: 700,
    currClientHeight: 900,
  });

  assert.deepEqual(res, { isNearBottom: true, distanceFromBottom: 0 });
});

test("computeAnchoredPrependScrollTop shifts accurately and avoids double compensation", () => {
  const shifted = computeAnchoredPrependScrollTop({
    currentScrollTop: 10,
    prevAnchorRelTop: 34,
    currAnchorRelTop: 9034,
  });
  assert.equal(shifted, 9010);

  const alreadyAnchored = computeAnchoredPrependScrollTop({
    currentScrollTop: 9010,
    prevAnchorRelTop: 34,
    currAnchorRelTop: 34.2,
  });
  assert.equal(alreadyAnchored, null);

  const netSmallerAfterButtonRemoved = computeAnchoredPrependScrollTop({
    currentScrollTop: 40,
    prevAnchorRelTop: 80,
    currAnchorRelTop: 500,
  });
  assert.equal(netSmallerAfterButtonRemoved, 460);

  const negativeClamped = computeAnchoredPrependScrollTop({
    currentScrollTop: 12,
    prevAnchorRelTop: 80,
    currAnchorRelTop: 40,
  });
  assert.equal(negativeClamped, 0);
});

test("native scroll anchoring growth above a detached user does not re-attach sticky bottom", () => {
  const res = resolveNearBottomAfterScroll({
    wasNearBottom: false,
    prevScrollTop: 4080,
    prevDistanceFromBottom: 20,
    currScrollTop: 4380,
    currScrollHeight: 5300,
    currClientHeight: 900,
  });

  assert.equal(res.distanceFromBottom, 20);
  assert.equal(res.isNearBottom, false);
});

test("genuine downward scroll from 20px to 5px re-attaches sticky bottom", () => {
  const res = resolveNearBottomAfterScroll({
    wasNearBottom: false,
    prevScrollTop: 4080,
    prevDistanceFromBottom: 20,
    currScrollTop: 4095,
    currScrollHeight: 5000,
    currClientHeight: 900,
  });

  assert.equal(res.distanceFromBottom, 5);
  assert.equal(res.isNearBottom, true);
});

test("shouldNestedContainerCaptureScroll respects overscroll-contain edges and overflow", () => {
  // Thinking panel at top with overscroll-contain blocks scroll chaining upward
  assert.equal(
    shouldNestedContainerCaptureScroll({
      direction: "up",
      scrollTop: 0,
      scrollHeight: 400,
      clientHeight: 112,
      overflowY: "auto",
      overscrollBehaviorY: "contain",
    }),
    true,
  );

  // Same panel at bottom edge blocks scroll chaining downward
  assert.equal(
    shouldNestedContainerCaptureScroll({
      direction: "down",
      scrollTop: 288,
      scrollHeight: 400,
      clientHeight: 112,
      overflowY: "auto",
      overscrollBehaviorY: "contain",
    }),
    true,
  );

  // Non-overflowing panel never captures outer scroll even with overscroll-contain
  assert.equal(
    shouldNestedContainerCaptureScroll({
      direction: "up",
      scrollTop: 0,
      scrollHeight: 80,
      clientHeight: 112,
      overflowY: "auto",
      overscrollBehaviorY: "contain",
    }),
    false,
  );

  // Standard overscroll-behavior: auto chains at edge (scrollTop === 0) but captures mid-scroll
  assert.equal(
    shouldNestedContainerCaptureScroll({
      direction: "up",
      scrollTop: 0,
      scrollHeight: 400,
      clientHeight: 112,
      overflowY: "auto",
      overscrollBehaviorY: "auto",
    }),
    false,
  );
  assert.equal(
    shouldNestedContainerCaptureScroll({
      direction: "up",
      scrollTop: 20,
      scrollHeight: 400,
      clientHeight: 112,
      overflowY: "auto",
      overscrollBehaviorY: "auto",
    }),
    true,
  );

  // Non-scrollable elements never capture
  for (const overflowY of ["visible", "hidden"]) {
    assert.equal(
      shouldNestedContainerCaptureScroll({
        direction: "up",
        scrollTop: 10,
        scrollHeight: 400,
        clientHeight: 112,
        overflowY,
        overscrollBehaviorY: "contain",
      }),
      false,
    );
  }
});

test("computeAnchoredPrependScrollTop compensates when provider separator shifts turn anchor", () => {
  const compensated = computeAnchoredPrependScrollTop({
    currentScrollTop: 0,
    prevAnchorRelTop: 40,
    currAnchorRelTop: 9076,
  });

  assert.equal(compensated, 9036);
});

test("detached user whose distance grows via stream re-attaches when scrolling down into bottom zone", () => {
  // User is detached at distanceFromBottom=20, stream adds 100px while scrollTop stays at 4080 ->
  // ResizeObserver syncs baseline distance to 120 via syncDetachedDistanceOnResize.
  const syncedDistance = syncDetachedDistanceOnResize({
    isNearBottom: false,
    prevScrollTop: 4080,
    prevDistanceFromBottom: 20,
    currScrollTop: 4080,
    currScrollHeight: 5100,
    currClientHeight: 900,
  });
  assert.equal(syncedDistance, 120);

  // User drags scrollbar down 90px to 4170 (distance 30px < 48px and < syncedDistance 120).
  const res = resolveNearBottomAfterScroll({
    wasNearBottom: false,
    prevScrollTop: 4080,
    prevDistanceFromBottom: syncedDistance,
    currScrollTop: 4170,
    currScrollHeight: 5100,
    currClientHeight: 900,
  });

  assert.equal(res.distanceFromBottom, 30);
  assert.equal(res.isNearBottom, true);

  // When scrollTop already moved ahead of onScroll handling (or sticky is active), keep old baseline.
  assert.equal(
    syncDetachedDistanceOnResize({
      isNearBottom: false,
      prevScrollTop: 4080,
      prevDistanceFromBottom: 20,
      currScrollTop: 4120,
      currScrollHeight: 5100,
      currClientHeight: 900,
    }),
    20,
  );
  assert.equal(
    syncDetachedDistanceOnResize({
      isNearBottom: true,
      prevScrollTop: 4080,
      prevDistanceFromBottom: 20,
      currScrollTop: 4080,
      currScrollHeight: 5100,
      currClientHeight: 900,
    }),
    20,
  );
});

test("doesJumpLandAtBottom distinguishes short last turns at bottom from tall or older turns", () => {
  // Short last turn already resting at the bottom (clamped target == maxScrollTop)
  assert.equal(
    doesJumpLandAtBottom({
      currentScrollTop: 4100,
      targetRelTop: 600,
      scrollMarginTop: 12,
      scrollHeight: 5000,
      clientHeight: 900,
    }),
    true,
  );

  // Tall last turn whose top sits above the viewport (scrolling to its start moves away from bottom)
  assert.equal(
    doesJumpLandAtBottom({
      currentScrollTop: 4100,
      targetRelTop: -1100,
      scrollMarginTop: 12,
      scrollHeight: 5000,
      clientHeight: 900,
    }),
    false,
  );

  // Older turn higher up in conversation
  assert.equal(
    doesJumpLandAtBottom({
      currentScrollTop: 4100,
      targetRelTop: -2500,
      scrollMarginTop: 12,
      scrollHeight: 5000,
      clientHeight: 900,
    }),
    false,
  );

  // Non-overflowing container always lands at bottom
  assert.equal(
    doesJumpLandAtBottom({
      currentScrollTop: 0,
      targetRelTop: 120,
      scrollMarginTop: 12,
      scrollHeight: 500,
      clientHeight: 900,
    }),
    true,
  );
});
