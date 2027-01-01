import type { SkImage } from '@shopify/react-native-skia';

import type { MapRegion } from '../../engine/map-engine';
import {
  advanceLayers,
  coveredBy,
  isWhole,
  NO_LAYERS,
  settleLayers,
  STAND_IN_ZOOMS,
  wholeUnder,
  type RegionLayers,
} from '../region-layers';
import type { RegionBundle } from '../use-region-bundle';

let publication = 0;
function bundle(
  opts: {
    holes?: number;
    drawn?: boolean;
    rect?: [number, number, number, number];
    zoom?: number;
  } = {}
): RegionBundle {
  const [minX, minY, maxX, maxY] = opts.rect ?? [0, 0, 1, 1];
  const holes = Array.from({ length: opts.holes ?? 0 }, (_, i) => [14, i, 0] as const);
  return {
    region: {
      publication: ++publication,
      spec: { rect: { minX, minY, maxX, maxY }, zoom: opts.zoom ?? 12 },
      ...(holes.length ? { holes, partial: true } : {}),
    } as unknown as MapRegion,
    image: opts.drawn === false ? null : ({} as SkImage),
    cellImage: opts.drawn === false ? null : ({} as SkImage),
    timing: { cacheHit: false, maskMs: 0, cellTextureMs: 0, rasterMs: 0, totalMs: 0 },
  };
}

function after(...bundles: RegionBundle[]): RegionLayers {
  return bundles.reduce(advanceLayers, NO_LAYERS);
}

describe('isWhole', () => {
  it('is a drawn picture with no tile missing', () => {
    expect(isWhole(bundle())).toBe(true);
    expect(isWhole(bundle({ holes: 2 }))).toBe(false);
    expect(isWhole(bundle({ drawn: false }))).toBe(false);
    expect(isWhole(null)).toBe(false);
  });
});

describe('advanceLayers', () => {
  it('keeps the outgoing picture under the new one', () => {
    const a = bundle();
    const b = bundle();
    expect(after(a, b)).toEqual({ cur: b, prev: a, base: null });
  });

  // The regression: a region arrives as several pictures, and the second of them used to push
  // the last whole map off a two-deep stack, leaving the loading grid with a few tiles on it.
  it('keeps the last whole map under a region that arrives in pieces, however many', () => {
    const whole = bundle();
    const pieces = [bundle({ holes: 30 }), bundle({ holes: 20 }), bundle({ holes: 9 })];
    let layers = after(whole);
    for (const piece of pieces) {
      layers = advanceLayers(layers, piece);
      expect(wholeUnder(layers)).toBe(whole);
      expect(layers.cur).toBe(piece);
    }
    expect(layers).toEqual({ cur: pieces[2], prev: pieces[1], base: whole });
  });

  it('holds on to the whole map until the region is whole AND has arrived', () => {
    const whole = bundle();
    const piece = bundle({ holes: 4 });
    const done = bundle();
    const landing = after(whole, piece, done);
    // While `done` is still fading and wiping in, the old map is what shows through it.
    expect(landing).toEqual({ cur: done, prev: piece, base: whole });
    expect(settleLayers(landing)).toEqual({ cur: done, prev: piece, base: null });
  });

  it('never keeps more than one picture besides the newest two', () => {
    const first = bundle();
    const second = bundle();
    const layers = after(first, bundle({ holes: 3 }), second, bundle({ holes: 2 }), bundle());
    // `second` was whole, so `first` went when it was replaced.
    expect(wholeUnder(layers)).toBe(second);
    expect([layers.cur, layers.prev, layers.base]).not.toContain(first);
  });

  // From a continent to a street, the old map is one colour: the grid says more.
  it('lets the whole map go when the region over it is too many zooms away', () => {
    const far = bundle({ zoom: 5 });
    const first = bundle({ zoom: 14, holes: 8 });
    const second = bundle({ zoom: 14, holes: 3 });
    // It is still the outgoing picture for the first piece, as it always was.
    expect(after(far, first)).toEqual({ cur: first, prev: far, base: null });
    expect(after(far, first, second)).toEqual({ cur: second, prev: first, base: null });

    const near = bundle({ zoom: 14 - STAND_IN_ZOOMS });
    expect(after(near, first, second).base).toBe(near);
  });

  it('does not let a picture that failed to draw replace what is under it', () => {
    const whole = bundle();
    const failed = bundle({ drawn: false });
    const next = bundle({ holes: 1 });
    expect(after(whole, failed, next)).toEqual({ cur: next, prev: whole, base: null });
  });
});

describe('settleLayers', () => {
  it('leaves a region that is still loading on the map under it', () => {
    const layers = after(bundle(), bundle({ holes: 5 }), bundle({ holes: 1 }));
    expect(layers.base).not.toBeNull();
    expect(settleLayers(layers)).toBe(layers);
  });

  it('carries whatever else the caller keeps beside the layers', () => {
    const layers = { ...after(bundle(), bundle({ holes: 1 }), bundle()), seq: 7 };
    expect(settleLayers(layers)).toMatchObject({ base: null, seq: 7 });
  });
});

describe('coveredBy', () => {
  const wide = bundle({ rect: [0, 0, 10, 10] });

  it('is a region wholly inside the picture under it: a zoom-in, a relief upgrade', () => {
    expect(coveredBy(wide, bundle({ rect: [2, 2, 5, 5] }))).toBe(true);
    expect(coveredBy(wide, bundle({ rect: [0, 0, 10, 10] }))).toBe(true);
  });

  it('is not a region that reaches past it: a pan, a zoom-out', () => {
    expect(coveredBy(wide, bundle({ rect: [5, 5, 12, 9] }))).toBe(false);
    expect(coveredBy(wide, bundle({ rect: [-5, -5, 15, 15] }))).toBe(false);
    expect(coveredBy(null, bundle())).toBe(false);
  });
});
