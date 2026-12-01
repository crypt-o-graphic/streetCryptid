import { AppState, type AppStateStatus } from 'react-native';

import { CachedGeometrySource } from '../../tiles/tile-cache';
import type { GeometrySource } from '../../tiles/geometry-source';
import type { PackedGeometry } from '../../tiles/packed-geometry';
import {
  imageBytes,
  mapMemorySnapshot,
  registerMapMemory,
  resetMapMemoryForTesting,
  typedArrayBytes,
} from '../map-memory';
import { resetMapMemoryProbeForTesting, startMapMemoryProbe } from '../map-memory-probe';

afterEach(() => {
  resetMapMemoryForTesting();
  resetMapMemoryProbeForTesting();
  jest.restoreAllMocks();
  jest.useRealTimers();
});

describe('mapMemorySnapshot', () => {
  it('prefixes each owner, sums two maps, and forgets an unmounted one', () => {
    const first = registerMapMemory('tiles', () => ({ entries: 3, bytes: 100 }));
    registerMapMemory('tiles', () => ({ entries: 2, bytes: 50 }));
    registerMapMemory('regions', () => ({ images: 4 }));
    expect(mapMemorySnapshot()).toEqual({
      'map.mounted': 3,
      'map.tiles.entries': 5,
      'map.tiles.bytes': 150,
      'map.regions.images': 4,
    });
    first();
    expect(mapMemorySnapshot()['map.tiles.entries']).toBe(2);
  });

  it('counts a reporter that throws instead of failing the sample', () => {
    registerMapMemory('regions', () => {
      throw new Error('disposed');
    });
    expect(mapMemorySnapshot()).toEqual({ 'map.mounted': 1, 'map.reporter_errors': 1 });
  });
});

describe('typedArrayBytes', () => {
  it('counts a buffer shared by several views once', () => {
    const buffer = new ArrayBuffer(64);
    const tile = {
      streets: { coords: new Float32Array(buffer, 0, 8), pointOff: new Uint32Array(buffer, 32, 4) },
      water: { coords: new Float32Array(16) },
      names: ['a'],
    };
    expect(typedArrayBytes(tile, new Set())).toBe(64 + 64);
  });
});

describe('imageBytes', () => {
  it('is RGBA, and zero for a disposed wrapper', () => {
    expect(imageBytes({ width: () => 10, height: () => 20 })).toBe(800);
    expect(
      imageBytes({
        width: () => {
          throw new Error('disposed');
        },
        height: () => 0,
      })
    ).toBe(0);
  });
});

describe('CachedGeometrySource.memoryReport', () => {
  it('reports decoded tiles and the bytes behind them', async () => {
    const geometry = {
      parts: [{ streets: { coords: new Float32Array(10) } }],
      places: [],
    } as unknown as PackedGeometry;
    const upstream: GeometrySource = { getTile: async () => geometry };
    const source = new CachedGeometrySource(upstream, 8);
    await source.getTile({ z: 14, x: 1, y: 2 });
    expect(source.memoryReport()).toEqual({ entries: 1, in_flight: 0, capacity: 8, bytes: 40 });
  });
});

describe('startMapMemoryProbe', () => {
  function driveAppState() {
    const listeners = new Map<string, (state: AppStateStatus) => void>();
    const setState = (state: AppStateStatus) => {
      (AppState as unknown as { currentState: string }).currentState = state;
    };
    setState('active');
    jest.spyOn(AppState, 'addEventListener').mockImplementation((type, listener) => {
      listeners.set(type, listener as (state: AppStateStatus) => void);
      return { remove: () => listeners.delete(type) };
    });
    return {
      go(state: AppStateStatus) {
        setState(state);
        listeners.get('change')?.(state);
      },
      warn() {
        listeners.get('memoryWarning')?.('background');
      },
    };
  }

  it('samples off screen, after settling, on a warning and on return, with Hermes heap', () => {
    jest.useFakeTimers();
    const app = driveAppState();
    registerMapMemory('tiles', () => ({ entries: 7 }));
    const seen: [string, Record<string, number | string>][] = [];
    startMapMemoryProbe({
      record: (trigger, attributes) => seen.push([trigger, attributes]),
      hermesStats: () => ({ js_heapSize: 1234, js_numGCs: 5 }),
    });

    app.go('background');
    jest.advanceTimersByTime(15_000);
    app.warn();
    app.go('active');

    expect(seen.map(([trigger]) => trigger)).toEqual([
      'background',
      'background_settled',
      'memory_warning',
      'foreground',
    ]);
    expect(seen[0][1]).toMatchObject({
      'memory.trigger': 'background',
      'map.tiles.entries': 7,
      'hermes.heap_bytes': 1234,
      'hermes.gcs': 5,
    });
  });

  it('does not tick while off screen, and drops the settle sample if the app came back', () => {
    jest.useFakeTimers();
    const app = driveAppState();
    const seen: string[] = [];
    startMapMemoryProbe({ record: (trigger) => seen.push(trigger), hermesStats: () => undefined });

    jest.advanceTimersByTime(5 * 60 * 1000);
    expect(seen).toEqual(['pulse']);

    app.go('background');
    app.go('active');
    jest.advanceTimersByTime(15_000);
    app.go('background');
    jest.advanceTimersByTime(60 * 60 * 1000);
    expect(seen).toEqual(['pulse', 'background', 'foreground', 'background', 'background_settled']);
  });
});
