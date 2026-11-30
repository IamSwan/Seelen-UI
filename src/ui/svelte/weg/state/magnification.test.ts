import assert from "node:assert/strict";
import { test } from "node:test";
import { computeMagnification, magnifyFalloff, type MagnifyItem } from "./magnification.ts";

const SIZE = 40;
const GAP = 8;
const STEP = SIZE + GAP;
const RADIUS = 3 * STEP;
const MAX = 1.6;

/** `count` items laid out edge to edge and centered on 0 */
const strip = (count: number, size = SIZE): MagnifyItem[] =>
  Array.from({ length: count }, (_, i) => ({ center: (i - (count - 1) / 2) * (size + GAP), size }));

const at = <T>(list: readonly T[], i: number): T => {
  const value = list[i];
  assert.ok(value !== undefined, `no item at ${i}`);
  return value;
};

const near = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} !~ ${b}`);

test("falloff is 1 on the cursor, 0 from the radius on, and never increases", () => {
  assert.equal(magnifyFalloff(0, RADIUS), 1);
  assert.equal(magnifyFalloff(RADIUS, RADIUS), 0);
  assert.equal(magnifyFalloff(-RADIUS * 2, RADIUS), 0);
  let prev = 1;
  for (let d = 0; d <= RADIUS; d += 1) {
    const f = magnifyFalloff(d, RADIUS);
    assert.ok(f <= prev + 1e-12);
    prev = f;
  }
});

test("no cursor: everything stays at rest", () => {
  const { scales, shifts, spread } = computeMagnification(strip(5), null, MAX, RADIUS);
  assert.deepEqual(scales, [1, 1, 1, 1, 1]);
  assert.deepEqual(shifts, [0, 0, 0, 0, 0]);
  assert.equal(spread, 0);
});

test("disabled by a max scale of 1 or an empty radius", () => {
  assert.deepEqual(computeMagnification(strip(3), 0, 1, RADIUS).scales, [1, 1, 1]);
  assert.deepEqual(computeMagnification(strip(3), 0, MAX, 0).scales, [1, 1, 1]);
  assert.deepEqual(computeMagnification([], 0, MAX, RADIUS).scales, []);
});

test("cursor on an item: it gets the max scale and neighbors decrease symmetrically", () => {
  const items = strip(7);
  const { scales } = computeMagnification(items, at(items, 3).center, MAX, RADIUS);
  near(at(scales, 3), MAX);
  for (let k = 1; k <= 3; k++) {
    near(at(scales, 3 - k), at(scales, 3 + k));
  }
  assert.ok(at(scales, 3) > at(scales, 2) && at(scales, 2) > at(scales, 1) && at(scales, 1) > at(scales, 0));
  assert.ok(at(scales, 0) >= 1);
});

test("items farther than the radius are untouched", () => {
  const items = strip(9);
  const { scales } = computeMagnification(items, at(items, 0).center, MAX, RADIUS);
  assert.equal(at(scales, 3), 1);
  assert.equal(at(scales, 8), 1);
});

test("fixed items (separators) keep scale 1 but are still pushed", () => {
  const items = strip(5);
  items[3] = { ...at(items, 3), fixed: true };
  const { scales, shifts } = computeMagnification(items, at(items, 2).center, MAX, RADIUS);
  assert.equal(at(scales, 3), 1);
  assert.ok(at(shifts, 3) > 0);
});

test("cursor on the middle item: shifts are antisymmetric and sum to 0", () => {
  const items = strip(7);
  const { shifts } = computeMagnification(items, at(items, 3).center, MAX, RADIUS);
  near(at(shifts, 3), 0);
  for (let k = 1; k <= 3; k++) {
    near(at(shifts, 3 - k), -at(shifts, 3 + k));
  }
  near(shifts.reduce((a, b) => a + b, 0), 0);
  assert.ok(at(shifts, 0) < 0 && at(shifts, 6) > 0);
});

test("neighbors never overlap and keep the resting gap, whatever the cursor and sizes", () => {
  // mixed sizes, like items with a title or a media session
  const sizes = [40, 40, 120, 40, 1, 40, 40, 80, 40];
  let x = 0;
  const items: MagnifyItem[] = sizes.map((size) => {
    const item = { center: x + size / 2, size };
    x += size + GAP;
    return item;
  });

  for (let cursor = -50; cursor <= x + 50; cursor += 7) {
    const { scales, shifts } = computeMagnification(items, cursor, 2, RADIUS);
    for (let i = 0; i < items.length - 1; i++) {
      const a = at(items, i);
      const b = at(items, i + 1);
      const aEnd = a.center + at(shifts, i) + (at(scales, i) * a.size) / 2;
      const bStart = b.center + at(shifts, i + 1) - (at(scales, i + 1) * b.size) / 2;
      near(bStart - aEnd, GAP, 1e-6);
    }
  }
});

test("the strip grows by `spread` on both ends and stays centered", () => {
  const items = strip(7);
  const first = at(items, 0);
  const last = at(items, 6);
  for (const cursor of [at(items, 3).center, at(items, 1).center + 5, first.center - 30]) {
    const { scales, shifts, spread } = computeMagnification(items, cursor, MAX, RADIUS);
    const left = first.center + at(shifts, 0) - (at(scales, 0) * first.size) / 2;
    const right = last.center + at(shifts, 6) + (at(scales, 6) * last.size) / 2;
    near(left, first.center - first.size / 2 - spread, 1e-6);
    near(right, last.center + last.size / 2 + spread, 1e-6);
    assert.ok(spread > 0);
  }
});
