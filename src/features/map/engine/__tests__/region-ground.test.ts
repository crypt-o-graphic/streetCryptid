import { RegionGround } from '../region-ground';
import type { PackedGeometry, PackedTile } from '../../tiles/packed-geometry';

const mockForgotten: number[] = [];
jest.mock('../../tiles/native-tile-store', () => ({
  forgetTiles: (geometry: PackedGeometry) => {
    for (const part of geometry.parts) if (part.native) mockForgotten.push(part.native.key);
  },
}));

/** A one-tile geometry that can be told apart by `key`. */
function geo(key: number): PackedGeometry {
  const part = { native: { key, restore: async () => {} } } as unknown as PackedTile;
  return { parts: [part], places: [] };
}
const keys = (g: PackedGeometry | null) => g?.parts.map((p) => p.native!.key) ?? null;

// Four z14 tiles: the first three share one z13 parent, the fourth has another.
const tiles = [
  { z: 14, x: 100, y: 200 },
  { z: 14, x: 101, y: 200 },
  { z: 14, x: 100, y: 201 },
  { z: 14, x: 102, y: 200 },
];
const parentA = { z: 13, x: 50, y: 100 };
const parentB = { z: 13, x: 51, y: 100 };
const OVERVIEW = { tileZoom: 13, part: 'full' } as const;
const STRUCTURE = { tileZoom: 14, part: 'structure' } as const;

beforeEach(() => (mockForgotten.length = 0));

describe('RegionGround', () => {
  it('has nothing to draw until something lands', () => {
    expect(new RegionGround(tiles).view()).toBeNull();
  });

  it('draws the tiles that have landed and names the rest as holes', () => {
    const ground = new RegionGround(tiles);
    ground.land(1, geo(11));
    const view = ground.view()!;
    expect(keys(view.geometry)).toEqual([11]);
    expect(view.tileZoom).toBe(14);
    expect(view.holes).toEqual([
      [14, 100, 200],
      [14, 100, 201],
      [14, 102, 200],
    ]);
  });

  it('draws a z13 parent in place of its children until every one of them has landed', () => {
    const ground = new RegionGround(tiles);
    ground.stage(OVERVIEW, parentA, geo(1));
    ground.stage(OVERVIEW, parentB, geo(2));
    let view = ground.view()!;
    expect(keys(view.geometry)).toEqual([1, 2]);
    expect(view.tileZoom).toBe(13);
    expect(view.holes).toEqual([]);

    // One child of A: the parent still stands in, or it would be drawn over that child.
    ground.land(0, geo(10));
    expect(keys(ground.view()!.geometry)).toEqual([1, 2]);

    // B's only child in the region: B is done with, A is not.
    ground.land(3, geo(13));
    view = ground.view()!;
    expect(keys(view.geometry)).toEqual([1, 13]);
    expect(view.tileZoom).toBe(14);

    ground.land(1, geo(11));
    ground.land(2, geo(12));
    view = ground.view()!;
    expect(keys(view.geometry)).toEqual([10, 11, 12, 13]);
    expect(view.holes).toEqual([]);
  });

  it('ignores an overview tile that is no parent of the region, and a second copy of one', () => {
    const ground = new RegionGround(tiles);
    ground.stage(OVERVIEW, { z: 13, x: 9, y: 9 }, geo(1));
    expect(ground.view()).toBeNull();
    ground.stage(OVERVIEW, parentA, geo(2));
    const revision = ground.view()!.revision;
    ground.stage(OVERVIEW, parentA, geo(3));
    expect(ground.view()!.revision).toBe(revision);
    expect(keys(ground.view()!.geometry)).toEqual([2]);
  });

  it('keeps drawing pixels from the structure part after the whole tile lands, until asked for the whole', () => {
    const ground = new RegionGround([tiles[3]]);
    ground.stage(STRUCTURE, tiles[3], geo(30));
    const structure = ground.view()!;
    expect(keys(structure.geometry)).toEqual([30]);
    expect(structure.rasterGeometry).toBeNull();

    ground.land(0, geo(31));
    const labelled = ground.view()!;
    // Labels read the whole tile; the pixels are the ones already drawn.
    expect(keys(labelled.geometry)).toEqual([31]);
    expect(keys(labelled.rasterGeometry)).toEqual([30]);
    expect(labelled.revision).toBeGreaterThan(structure.revision);

    const whole = ground.view(true)!;
    expect(keys(whole.geometry)).toEqual([31]);
    expect(whole.rasterGeometry).toBeNull();
  });

  it('does not take a structure part for a tile that has already landed whole', () => {
    const ground = new RegionGround([tiles[3]]);
    ground.land(0, geo(31));
    const revision = ground.view()!.revision;
    ground.stage(STRUCTURE, tiles[3], geo(30));
    expect(ground.view()!.revision).toBe(revision);
    expect(ground.view()!.rasterGeometry).toBeNull();
  });

  it('lets the stage tiles go in Rust once the whole tiles have replaced them', () => {
    const ground = new RegionGround(tiles);
    ground.stage(OVERVIEW, parentA, geo(1));
    ground.stage(STRUCTURE, tiles[3], geo(30));
    ground.stage(STRUCTURE, tiles[0], geo(40));
    ground.land(3, geo(31));
    ground.releaseStages();
    // The structure part of a tile that has not landed whole is still what draws it.
    expect(mockForgotten.sort()).toEqual([1, 30]);
    expect(keys(ground.view(true)!.geometry)).toEqual([40, 31]);
  });

  it('lets go of a stage decode it does not keep', () => {
    const ground = new RegionGround(tiles);
    ground.stage(OVERVIEW, { z: 13, x: 9, y: 9 }, geo(1)); // no parent of the region
    ground.stage(OVERVIEW, parentA, geo(2));
    ground.stage(OVERVIEW, parentA, geo(3)); // a second copy
    ground.stage(STRUCTURE, tiles[3], geo(30));
    ground.stage(STRUCTURE, tiles[3], geo(32)); // no better than what is there
    ground.land(0, geo(41));
    ground.stage(STRUCTURE, tiles[0], geo(40)); // the tile has already landed whole
    // Each sat in Rust's tile store under its own key, and nothing else knew the key.
    expect(mockForgotten.sort((a, b) => a - b)).toEqual([1, 3, 32, 40]);
  });

  it('lets every stage decode go when the region itself is finished with', () => {
    const ground = new RegionGround(tiles);
    ground.stage(OVERVIEW, parentA, geo(1));
    ground.stage(STRUCTURE, tiles[3], geo(30));
    ground.stage(STRUCTURE, tiles[0], geo(40));
    ground.land(3, geo(31));
    ground.releaseStages(true);
    // The stage of a tile that never landed whole too. The whole tile is the cache's.
    expect(mockForgotten.sort((a, b) => a - b)).toEqual([1, 30, 40]);
  });

  it('draws a tile from its ground, then with its buildings, then whole', () => {
    const GROUND = { tileZoom: 14, part: 'ground' } as const;
    const BUILDINGS = { tileZoom: 14, part: 'buildings' } as const;
    const ground = new RegionGround([tiles[3]]);
    ground.stage(GROUND, tiles[3], geo(30));
    let view = ground.view()!;
    expect(keys(view.geometry)).toEqual([30]);
    expect(view.rasterGeometry).toBeNull();
    const first = view.revision;

    // The buildings change the pixels: this is a new picture, drawn from the fuller decode.
    ground.stage(BUILDINGS, tiles[3], geo(31));
    view = ground.view()!;
    expect(view.revision).not.toBe(first);
    expect(keys(view.geometry)).toEqual([31]);
    // A ground decode arriving late does not put the tile back.
    ground.stage(GROUND, tiles[3], geo(32));
    expect(keys(ground.view()!.geometry)).toEqual([31]);

    // The whole tile adds labels only, so pixels stay on the decode that drew them.
    ground.land(0, geo(33));
    view = ground.view()!;
    expect(keys(view.geometry)).toEqual([33]);
    expect(keys(view.rasterGeometry)).toEqual([31]);
    expect(keys(ground.view(true)!.rasterGeometry)).toBeNull();
    ground.releaseStages();
    // The late ground decode went when it was turned away.
    expect(mockForgotten.sort()).toEqual([30, 31, 32]);
  });

  it('draws a whole tile over its ground when the buildings never came as a stage', () => {
    const ground = new RegionGround([tiles[3]]);
    ground.stage({ tileZoom: 14, part: 'ground' }, tiles[3], geo(30));
    ground.land(0, geo(33));
    const view = ground.view()!;
    // The ground alone is not every pixel of the tile.
    expect(keys(view.geometry)).toEqual([33]);
    expect(view.rasterGeometry).toBeNull();
  });

  it('is one slot per tile below street zoom, with no parents', () => {
    const coarse = [
      { z: 12, x: 10, y: 20 },
      { z: 12, x: 11, y: 20 },
    ];
    const ground = new RegionGround(coarse);
    ground.stage(OVERVIEW, { z: 11, x: 5, y: 10 }, geo(1));
    expect(ground.view()).toBeNull();
    ground.land(0, geo(5));
    expect(ground.view()!.holes).toEqual([[12, 11, 20]]);
  });
});
