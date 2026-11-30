/** An item of the dock along the dock axis, measured without any magnification applied. */
export interface MagnifyItem {
  /** center of the item, relative to any origin shared with the cursor */
  center: number;
  /** length of the item along the dock axis */
  size: number;
  /** items that must keep scale 1 (separators); they still get pushed by their neighbors */
  fixed?: boolean;
}

export interface MagnifyResult {
  /** scale of each item, 1 means untouched */
  scales: number[];
  /** translation of each item along the axis in px, keeps the gap between neighbors as at rest */
  shifts: number[];
  /** how much the whole strip grows on EACH end, in px (the strip stays centered) */
  spread: number;
}

/** Smooth bell: 1 at the cursor, 0 at (and beyond) `radius`, zero slope at both ends. */
export function magnifyFalloff(distance: number, radius: number): number {
  if (radius <= 0) return 0;
  const t = Math.abs(distance) / radius;
  if (t >= 1) return 0;
  return Math.cos(t * Math.PI / 2) ** 2;
}

/**
 * Scale and translation of every item for a cursor over the dock (macOS Dock like).
 *
 * The scale only depends on the distance between the cursor and the item's ORIGINAL center.
 * The translation makes room for the grown items using the original centers too, so no
 * layout value is ever read back from the transformed items:
 * `shift = (extra size of the items before - extra size of the items after) / 2`.
 * That keeps the strip centered and the gap between two neighbors exactly as at rest.
 */
export function computeMagnification(
  items: readonly MagnifyItem[],
  cursor: number | null,
  maxScale: number,
  radius: number,
): MagnifyResult {
  const idle: MagnifyResult = {
    scales: items.map(() => 1),
    shifts: items.map(() => 0),
    spread: 0,
  };
  if (cursor === null || !Number.isFinite(cursor) || !(maxScale > 1) || !(radius > 0)) {
    return idle;
  }

  const scales = items.map((item) =>
    item.fixed ? 1 : 1 + (maxScale - 1) * magnifyFalloff(cursor - item.center, radius)
  );
  const extras = items.map((item, i) => ((scales[i] ?? 1) - 1) * item.size);
  const total = extras.reduce((sum, e) => sum + e, 0);

  let before = 0;
  const shifts = extras.map((extra) => {
    const after = total - before - extra;
    const shift = (before - after) / 2;
    before += extra;
    return shift;
  });

  return { scales, shifts, spread: total / 2 };
}
