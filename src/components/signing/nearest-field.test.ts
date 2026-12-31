import assert from "node:assert/strict";
import { test } from "node:test";

import { findNearestBox } from "./nearest-field.ts";

const box = (left: number, top: number, width = 100, height = 8) => ({
  bottom: top + height,
  left,
  right: left + width,
  top,
});

test("a tap just beside a thin box means that box", () => {
  const boxes = [box(50, 100), box(50, 120)];

  // On a box, below the first, and above the second.
  assert.equal(findNearestBox(boxes, { x: 80, y: 104 }), 0);
  assert.equal(findNearestBox(boxes, { x: 80, y: 112 }), 0);
  assert.equal(findNearestBox(boxes, { x: 80, y: 117 }), 1);
  // Beside it, left and right.
  assert.equal(findNearestBox(boxes, { x: 40, y: 104 }), 0);
  assert.equal(findNearestBox(boxes, { x: 160, y: 124 }), 1);
});

test("a tap further away than a finger misses by means nothing", () => {
  const boxes = [box(50, 100)];

  assert.equal(findNearestBox(boxes, { x: 80, y: 120 }), 0);
  assert.equal(findNearestBox(boxes, { x: 80, y: 121 }), null);
  // Off a corner, it is the straight distance that counts.
  assert.equal(findNearestBox(boxes, { x: 160, y: 117 }), null);
  assert.equal(findNearestBox([], { x: 80, y: 104 }), null);
});
