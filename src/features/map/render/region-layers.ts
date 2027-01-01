import type { RegionBundle } from './use-region-bundle';

/**
 * The region pictures the map draws, bottom to top: `base`, `prev`, `cur`.
 *
 * `cur` is the newest picture and `prev` the one it replaced, as before. `base` is the last
 * WHOLE picture, kept while the pictures above it are of a region still loading.
 *
 * The map used to keep exactly one outgoing layer. That was enough while a region arrived as
 * one picture. A region now arrives as several, each with more of its tiles, and the second
 * of them pushed the last whole map off the bottom of a two-deep stack: the screen went to
 * the loading grid with a few tiles on it, for every region, where the old map should have
 * stayed until the new one covered it.
 */
export interface RegionLayers {
  readonly cur: RegionBundle | null;
  readonly prev: RegionBundle | null;
  /** Only when it is neither `cur` nor `prev`. */
  readonly base: RegionBundle | null;
}

export const NO_LAYERS: RegionLayers = { cur: null, prev: null, base: null };

/** A picture with every tile of its region drawn. */
export function isWhole(bundle: RegionBundle | null): bundle is RegionBundle {
  return !!bundle && bundle.image !== null && !(bundle.region.holes && bundle.region.holes.length);
}

/**
 * How many zoom levels a whole picture may be from the one over it and still stand in for it.
 * Past that it is a smear (magnified eight times or more) or a stamp in the middle of the
 * screen, and says less about what is loading than the grid does.
 */
export const STAND_IN_ZOOMS = 3;

function standsIn(whole: RegionBundle | null, next: RegionBundle | null): RegionBundle | null {
  if (!whole || !next) return whole;
  const apart = Math.abs(next.region.spec.zoom - whole.region.spec.zoom);
  return apart <= STAND_IN_ZOOMS ? whole : null;
}

/** The layers once `next` has become the newest picture. */
export function advanceLayers(layers: RegionLayers, next: RegionBundle | null): RegionLayers {
  const outgoing = layers.cur;
  // A picture that was never drawn (its render failed) covers nothing: what is under it stays.
  if (!outgoing || outgoing.image === null) {
    return { cur: next, prev: layers.prev, base: layers.base };
  }
  if (isWhole(outgoing)) return { cur: next, prev: outgoing, base: null };
  // The outgoing picture is of a region still loading. The whole map under it is not
  // replaced by it, however many of these come.
  const whole = isWhole(layers.prev) ? layers.prev : layers.base;
  return { cur: next, prev: outgoing, base: standsIn(whole, next) };
}

/**
 * The layers once `cur` has finished arriving on screen. A whole `cur` covers its region by
 * itself, so `base` (a full-screen bitmap) is let go; `prev` stays as the ground around it,
 * as it always did.
 */
export function settleLayers<T extends RegionLayers>(layers: T): T {
  return isWhole(layers.cur) && layers.base ? { ...layers, base: null } : layers;
}

/** The whole picture under `cur`, if there is one: what the map shows where `cur` has nothing. */
export function wholeUnder(layers: RegionLayers): RegionBundle | null {
  if (isWhole(layers.prev)) return layers.prev;
  return isWhole(layers.base) ? layers.base : null;
}

/**
 * Whether every part of `next`'s region already has a whole picture under it. Such a swap
 * uncovers no ground: it is a crossfade (a sharper zoom, relief, buildings arriving), and
 * needs neither the hex wipe nor the loading grid under it.
 */
export function coveredBy(under: RegionBundle | null, next: RegionBundle | null): boolean {
  if (!under || !next) return false;
  const a = under.region.spec.rect;
  const b = next.region.spec.rect;
  return b.minX >= a.minX && b.minY >= a.minY && b.maxX <= a.maxX && b.maxY <= a.maxY;
}
