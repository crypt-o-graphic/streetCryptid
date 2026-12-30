import type { MapRegion } from '../../engine/map-engine';
import type { PackedTile } from '../../tiles/packed-geometry';

const mockMade: { bytes: Uint8Array; width: number; height: number }[] = [];
let mockPending: Uint8Array | null = null;
jest.mock('@shopify/react-native-skia', () => ({
  AlphaType: { Premul: 1 },
  ColorType: { RGBA_8888: 4 },
  Skia: {
    Data: {
      // What RN Skia 2.14 does: the whole buffer under the view, whatever the view covers.
      fromBytes: (view: Uint8Array) => {
        mockPending = new Uint8Array(view.buffer.slice(0));
        return { dispose: () => {} };
      },
    },
    Image: {
      MakeImage: (info: { width: number; height: number }) => {
        mockMade.push({ bytes: mockPending!, width: info.width, height: info.height });
        return { width: () => info.width, height: () => info.height, dispose: () => {} };
      },
    },
  },
}));

const mockNative: Record<string, jest.Mock | undefined> = {};
jest.mock('iroh-location', () => ({ tryGetIrohLocation: () => mockNative }));

const mockStored: { tiles: number; bytes: number; evicted: number }[] = [];
jest.mock('../../tiles/native-tile-store', () => ({
  noteTileStore: (report: { tiles: number; bytes: number; evicted: number }) =>
    mockStored.push(report),
}));

// eslint-disable-next-line import/first
import { CryptidThemes } from '@/constants/cryptid-theme';
// eslint-disable-next-line import/first
import { drawRegion, exactBytes, unpackRegionImages } from '../region-image';

const RECT = { minX: 0.25, minY: 0.5, maxX: 0.25 + 1 / 2 ** 14, maxY: 0.5 + 1 / 2 ** 14 };

function region(parts: PackedTile[], holes?: MapRegion['holes']): MapRegion {
  return {
    spec: { rect: RECT, maskWidth: 2, maskHeight: 2, zoom: 15, tileZoom: 14, cellRes: null },
    geometry: { parts, places: [] },
    elevation: null,
    cellField: { res: null, cells: [] },
    holes,
  } as unknown as MapRegion;
}

function keyedTile(key: number, restore = jest.fn(async () => {})): PackedTile {
  return { rect: RECT, native: { key, restore } } as unknown as PackedTile;
}

const options = {
  palette: CryptidThemes.daybreak.canvas,
  exploration: false,
  highways: true,
  transit: false,
  structures: true,
};

const picture = (n: number, fill: number) => new Uint8Array(n * 4).fill(fill);

beforeEach(() => {
  mockMade.length = 0;
  mockStored.length = 0;
  for (const key of Object.keys(mockNative)) delete mockNative[key];
});

describe('exactBytes', () => {
  it('leaves a view of exactly its own buffer alone', () => {
    const whole = new Uint8Array(8);
    expect(exactBytes(whole)).toBe(whole);
  });

  it('copies a window out of a bigger buffer, because Skia would read the whole buffer', () => {
    const answer = new Uint8Array(32).map((_, i) => i);
    const window = answer.subarray(16, 24);
    const exact = exactBytes(window);
    expect(exact.buffer.byteLength).toBe(8);
    expect(Array.from(exact)).toEqual([16, 17, 18, 19, 20, 21, 22, 23]);
  });

  it('takes an ArrayBuffer as it is, with no copy', () => {
    const buffer = new ArrayBuffer(8);
    expect(exactBytes(buffer).buffer).toBe(buffer);
  });
});

describe('the one-buffer answer of an older binary', () => {
  it('builds the cell texture from its own bytes, not from the top of the bitmap', () => {
    // 2x2 bitmap of 7s, then a 1x1 cell texture of 9s.
    const answer = new Uint8Array(16 + 16 + 4);
    const header = new DataView(answer.buffer);
    [2, 2, 1, 1].forEach((n, i) => header.setUint32(i * 4, n, true));
    answer.fill(7, 16, 32);
    answer.fill(9, 32);
    const { image, cellImage } = unpackRegionImages(answer);
    expect(image).not.toBeNull();
    expect(cellImage).not.toBeNull();
    // Until 2026-12-30 both were the first bytes of the answer: the header and the bitmap.
    expect(Array.from(mockMade[0].bytes)).toEqual(Array(16).fill(7));
    expect(Array.from(mockMade[1].bytes)).toEqual(Array(4).fill(9));
  });
});

describe('drawRegion by key', () => {
  it('sends tile keys, not tiles, and takes the two pictures as their own buffers', async () => {
    mockNative.mapRegionRender = jest.fn(async () =>
      JSON.stringify({
        picture: 5,
        width: 2,
        height: 2,
        cellWidth: 1,
        cellHeight: 1,
        storeTiles: 3,
        storeBytes: 99,
        storeEvicted: 1,
      })
    );
    mockNative.mapRegionTake = jest.fn(async (_id: number, part: number) =>
      part === 0 ? picture(4, 7).buffer : picture(1, 9).buffer
    );
    const { images } = drawRegion(region([keyedTile(41), keyedTile(42)], [[14, 1, 2]]), options);
    const { image, cellImage } = await images;
    expect(image).not.toBeNull();
    expect(cellImage).not.toBeNull();

    const [job, data] = mockNative.mapRegionRender.mock.calls[0];
    const parsed = JSON.parse(job);
    expect(parsed.tileKeys).toEqual([41, 42]);
    // Lengths are listed only for tiles sent inline; these two are in the store.
    expect(parsed.tileBytes).toEqual([]);
    expect(parsed.holes).toEqual([[14, 1, 2]]);
    // No tile bytes cross: with no elevation and no cells the buffer is empty.
    expect(data.byteLength).toBe(0);
    expect(mockNative.mapRegionTake.mock.calls).toEqual([
      [5, 0],
      [5, 1],
    ]);
    expect(Array.from(mockMade[0].bytes)).toEqual(Array(16).fill(7));
    expect(Array.from(mockMade[1].bytes)).toEqual(Array(4).fill(9));
    expect(mockStored).toEqual([{ tiles: 3, bytes: 99, evicted: 1 }]);
  });

  it('puts back the tiles the store dropped and draws once more', async () => {
    const restore = jest.fn(async () => {});
    const kept = jest.fn(async () => {});
    mockNative.mapRegionRender = jest
      .fn()
      .mockResolvedValueOnce(JSON.stringify({ missing: [42] }))
      .mockResolvedValue(
        JSON.stringify({ picture: 6, width: 2, height: 2, cellWidth: 1, cellHeight: 1 })
      );
    mockNative.mapRegionTake = jest.fn(async (_id: number, part: number) =>
      part === 0 ? picture(4, 1).buffer : picture(1, 2).buffer
    );
    const { images } = drawRegion(region([keyedTile(41, kept), keyedTile(42, restore)]), options);
    expect((await images).image).not.toBeNull();
    expect(restore).toHaveBeenCalledTimes(1);
    expect(kept).not.toHaveBeenCalled();
    expect(mockNative.mapRegionRender).toHaveBeenCalledTimes(2);
  });

  it('gives no picture, and does not loop, when a tile cannot be put back', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    mockNative.mapRegionRender = jest.fn(async () => JSON.stringify({ missing: [42] }));
    mockNative.mapRegionTake = jest.fn();
    const { images } = drawRegion(region([keyedTile(42)]), options);
    expect(await images).toEqual({ image: null, cellImage: null });
    expect(mockNative.mapRegionRender).toHaveBeenCalledTimes(2);
    expect(mockNative.mapRegionTake).not.toHaveBeenCalled();
  });

  it('uses the one-buffer call on a binary without the keyed one', async () => {
    const answer = new Uint8Array(16 + 16 + 4);
    const header = new DataView(answer.buffer);
    [2, 2, 1, 1].forEach((n, i) => header.setUint32(i * 4, n, true));
    mockNative.renderMapRegion = jest.fn(async () => answer);
    const { images } = drawRegion(region([]), options);
    expect((await images).image).not.toBeNull();
    expect(mockNative.renderMapRegion).toHaveBeenCalledTimes(1);
  });
});
