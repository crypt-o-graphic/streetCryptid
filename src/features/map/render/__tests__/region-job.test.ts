import { CryptidThemes } from '@/constants/cryptid-theme';

import type { MapGeometry } from '../../core/types';
import { packGeometry, type PackedTile } from '../../tiles/packed-geometry';
import { wrapScg1 } from '../../tiles/scg1';
import { buildRegionJob, encodeScg1, tileScg1 } from '../region-job';

const RECT = { minX: 0.25, minY: 0.5, maxX: 0.25 + 1 / 2 ** 14, maxY: 0.5 + 1 / 2 ** 14 };

function tile(): PackedTile {
  const at = (dx: number, dy: number): [number, number] => [RECT.minX + dx, RECT.minY + dy];
  const geometry: MapGeometry = {
    streets: [{ roadClass: 2, points: [at(0, 0), at(1e-5, 2e-5)] }],
    transit: [],
    rivers: [],
    water: [{ rings: [[at(0, 0), at(2e-5, 0), at(2e-5, 2e-5)]] }],
    parks: [],
    places: [],
  };
  return { ...packGeometry(geometry).parts[0], rect: RECT };
}

const spec = {
  rect: RECT,
  maskWidth: 64,
  maskHeight: 64,
  zoom: 15,
  tileZoom: 14,
  cellRes: null,
};

describe('region job', () => {
  it('writes a tile the SCG1 reader reads back, rebased on its own corner', () => {
    const read = wrapScg1(tileScg1(tile()));
    expect(read.originX).toBe(RECT.minX);
    expect(read.originY).toBe(RECT.minY);
    expect(read.streets.count).toBe(1);
    expect(Array.from(read.streets.roadClass)).toEqual([2]);
    expect(read.water.count).toBe(1);
    expect(read.streets.coords[2]).toBeCloseTo(1e-5, 6);
    expect(read.water.coords[2]).toBeCloseTo(2e-5, 6);
  });

  it('hands a tile the Rust decoder produced over as the buffer it came in', () => {
    const scg1 = encodeScg1(tile());
    const native = { ...wrapScg1(scg1), rect: RECT };
    expect(tileScg1(native)).toBe(native.scg1);
  });

  it('says where each part of the one buffer ends', () => {
    const metres = new Float32Array([1, 2, 3, 4, 5, 6]);
    const { job, data } = buildRegionJob({
      spec,
      palette: CryptidThemes.daybreak.canvas,
      geometry: { parts: [tile(), tile()], places: [] },
      elevation: { width: 3, height: 2, metres, rect: RECT },
      cellField: {
        res: 9,
        cells: [
          {
            boundary: [
              [0, 0],
              [1, 0],
              [1, 1],
            ],
            fraction: 0.5,
            jitter: 0.25,
            order: 0.75,
            frontier: true,
          },
        ],
      } as never,
      exploration: false,
      highways: true,
      transit: false,
      structures: true,
    });
    const parsed = JSON.parse(job);
    expect(parsed.tiles).toEqual([
      [14, 4096, 8192],
      [14, 4096, 8192],
    ]);
    expect(parsed.request.exploration).toBe(false);
    expect(parsed.elevationBytes).toBe(24);
    expect(parsed.cellBytes).toBe((5 + 6) * 8);
    const tiles = parsed.tileBytes.reduce((n: number, len: number) => n + len, 0);
    expect(data.byteLength).toBe(tiles + 24 + 88);
    const elevation = new Float32Array(data.slice(tiles, tiles + 24).buffer);
    expect(Array.from(elevation)).toEqual([1, 2, 3, 4, 5, 6]);
  });
});
