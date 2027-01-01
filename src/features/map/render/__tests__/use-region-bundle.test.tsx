import type { SkImage } from '@shopify/react-native-skia';
import { useEffect } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { runOnUI } from 'react-native-worklets';

import { CryptidThemes } from '@/constants/cryptid-theme';

import type { MapRegion } from '../../engine/map-engine';
import { EMPTY_PACKED } from '../../tiles/packed-geometry';
import { useRegionBundle, type RegionBundle } from '../use-region-bundle';

let mockPlatform = 'ios';
const mockUIJobs: (() => void)[] = [];

function mockImage(): SkImage {
  let disposed = false;
  const dispose = jest.fn(() => {
    disposed = true;
  });
  const size = () => {
    if (disposed) throw new Error('Cannot draw a deleted image');
    return 1;
  };
  const unexpected = () => {
    throw new Error('Unexpected image operation in lifetime test');
  };
  return {
    __typename__: 'Image',
    dispose,
    [Symbol.dispose]: dispose,
    width: size,
    height: size,
    getImageInfo: unexpected,
    getNativeTextureUnstable: unexpected,
    makeShaderOptions: unexpected,
    makeShaderCubic: unexpected,
    encodeToBytes: unexpected,
    encodeToBase64: unexpected,
    readPixels: unexpected,
    makeNonTextureImage: unexpected,
  };
}

jest.mock('react-native', () => ({
  Platform: {
    get OS() {
      return mockPlatform;
    },
  },
}));
jest.mock('react-native-worklets', () => ({
  runOnUI: jest.fn((work: () => void) => () => mockUIJobs.push(work)),
}));
/** Regions handed to the renderer, in order, and (when held) how to finish each. */
const mockDrawn: number[] = [];
let mockHold = false;
const mockFinish: (() => void)[] = [];
jest.mock('../region-image', () => ({
  drawRegion: (at: { publication: number }) => {
    mockDrawn.push(at.publication);
    const images = { image: mockImage(), cellImage: mockImage() };
    return {
      packMs: 0,
      images: mockHold
        ? new Promise((resolve) => mockFinish.push(() => resolve(images)))
        : Promise.resolve(images),
    };
  },
}));
jest.mock('../../perf/map-perf', () => ({
  emitMapPerfEvent: jest.fn(),
  isMapPerfRunEnabled: () => false,
  perfNow: () => 0,
}));

function region(publication: number): MapRegion {
  return {
    publication,
    spec: {
      rect: { minX: 0.1, minY: 0.2, maxX: 0.3, maxY: 0.4 },
      maskWidth: 100,
      maskHeight: 200,
      zoom: 15,
      tileZoom: 14,
      cellRes: 9,
    },
    geometry: EMPTY_PACKED,
    cellField: { res: 9, cells: [] },
    places: [],
    explorationVersion: 0,
    timing: {
      tiles: 0,
      coldStart: false,
      cellFieldCacheHit: false,
      sourceMs: 0,
      mergeMs: 0,
      yieldMs: 0,
      cellFieldMs: 0,
      cellEnumerateMs: 0,
      cellCentersMs: 0,
      cellAnnotateMs: 0,
      totalMs: 0,
      fetchMs: 0,
      buildMs: 0,
    },
  };
}

const options = {
  palette: CryptidThemes.daybreak.canvas,
  explorationEnabled: true,
  highwaysEnabled: true,
  transitEnabled: true,
  structuresEnabled: true,
};
let latest: RegionBundle | null = null;
let held: readonly (RegionBundle | null)[] = [];
function Harness({ at }: { at: MapRegion | null }) {
  const bundle = useRegionBundle(at, options, held);
  useEffect(() => {
    latest = bundle;
  }, [bundle]);
  return null;
}

let root: ReactTestRenderer;
beforeEach(async () => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  mockPlatform = 'ios';
  mockUIJobs.length = 0;
  mockDrawn.length = 0;
  mockFinish.length = 0;
  mockHold = false;
  latest = null;
  held = [];
  await act(async () => {
    root = create(<Harness at={null} />);
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  jest.useRealTimers();
});

async function draw(publication: number): Promise<RegionBundle> {
  await act(async () => root.update(<Harness at={region(publication)} />));
  await act(async () => {
    jest.runAllTimers();
  });
  expect(latest?.region.publication).toBe(publication);
  return latest!;
}

it.each(['ios', 'android'])('keeps immediate wrapper release on %s', async (platform) => {
  mockPlatform = platform;
  const first = await draw(1);
  await draw(2);
  const outgoing = await draw(3);
  const current = await draw(4);
  expect(runOnUI).not.toHaveBeenCalled();
  expect(first.image?.dispose).toHaveBeenCalledTimes(1);
  expect(first.cellImage?.dispose).toHaveBeenCalledTimes(1);
  for (const bundle of [outgoing, current]) {
    expect(bundle.image?.dispose).not.toHaveBeenCalled();
    expect(bundle.cellImage?.dispose).not.toHaveBeenCalled();
  }
});

// The map keeps the last whole picture under a region that is still loading, for as many
// publications as that takes. Released under it, the map would draw a freed image.
it('does not release a bitmap the map still draws as a layer', async () => {
  const whole = await draw(1);
  held = [whole];
  for (let publication = 2; publication <= 6; publication++) await draw(publication);
  expect(whole.image?.dispose).not.toHaveBeenCalled();
  expect(whole.cellImage?.dispose).not.toHaveBeenCalled();

  // Let go of, it is released at the next swap like any other.
  held = [];
  await draw(7);
  expect(whole.image?.dispose).toHaveBeenCalledTimes(1);
});

it('draws one region at a time and, of those that arrive meanwhile, only the newest', async () => {
  mockHold = true;
  const show = async (publication: number) => {
    await act(async () => root.update(<Harness at={region(publication)} />));
    await act(async () => {
      jest.runAllTimers();
    });
  };
  await show(1);
  await show(2);
  await show(3);
  // The first is with the renderer; 2 was replaced by 3 before it started.
  expect(mockDrawn).toEqual([1]);

  await act(async () => mockFinish.shift()!());
  // The one being drawn is shown even though a newer region is waiting, and 3 starts.
  expect(latest?.region.publication).toBe(1);
  expect(mockDrawn).toEqual([1, 3]);

  await act(async () => mockFinish.shift()!());
  expect(latest?.region.publication).toBe(3);
  expect(mockDrawn).toEqual([1, 3]);
});
