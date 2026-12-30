import { RADIUS_SCALE, TYPE_SCALE } from "@v2/tokens/scales";

/** Nearest type-scale step to a size in the scale's units. */
export function snapWordSize(value: number): keyof typeof TYPE_SCALE {
  const steps = Object.keys(TYPE_SCALE) as (keyof typeof TYPE_SCALE)[];
  return steps.reduce((best, k) =>
    Math.abs(TYPE_SCALE[k].size - value) < Math.abs(TYPE_SCALE[best].size - value) ? k : best,
  );
}

/** Nearest radius step to a value (exported for tests and the tile mapping). */
export function snapRadius(value: number): number {
  return Object.values(RADIUS_SCALE)
    .filter((v) => v < RADIUS_SCALE.pill)
    .reduce((best, v) => (Math.abs(v - value) < Math.abs(best - value) ? v : best));
}
