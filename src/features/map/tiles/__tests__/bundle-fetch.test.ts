import { BundleFetchByteSource } from '../bundle-fetch';
import {
  bundleRequestFor,
  type StreamStage,
  bundleTiles,
  MartinTileBundleSource,
  TILE_BUNDLE_MEDIA_TYPE,
  TILE_BUNDLE_VERSION,
  type TileBundleEntry,
  type TileBundleRequest,
  type TileBundleSource,
} from '../tile-bundle';
import type { StoredTile, TileByteSource, TileByteStore } from '../tile-bytes';
import { tileKeyOf, type TileCoord } from '../tile-math';

class FakeCoarseSource implements TileByteSource {
  readonly requested: TileCoord[] = [];
  failing = false;

  constructor(private readonly bytesFor: (tile: TileCoord) => Uint8Array | null) {}

  async getTileBytes(tile: TileCoord): Promise<Uint8Array | null> {
    this.requested.push(tile);
    if (this.failing) throw new Error('network down');
    return this.bytesFor(tile);
  }
}

class FakeBundleSource implements TileBundleSource {
  readonly requested: TileBundleRequest[] = [];
  failing = false;

  constructor(private readonly bytesFor: (tile: TileCoord) => Uint8Array | null) {}

  async getBundle(request: TileBundleRequest): Promise<readonly TileBundleEntry[]> {
    this.requested.push(request);
    if (this.failing) throw new Error('network down');
    return bundleTiles(request).map((tile) => ({ tile, bytes: this.bytesFor(tile) }));
  }
}

class FakeStore implements TileByteStore {
  private readonly rows = new Map<string, StoredTile>();
  putCount = 0;
  lastPutSize = 0;
  readonly deleted: string[] = [];

  async deleteSource(sourceId: string): Promise<void> {
    this.deleted.push(sourceId);
    for (const key of [...this.rows.keys()]) {
      if (key.startsWith(sourceId + '|')) this.rows.delete(key);
    }
  }

  async get(sourceId: string, tile: TileCoord): Promise<StoredTile | null> {
    return this.rows.get(sourceId + '|' + tileKeyOf(tile.z, tile.x, tile.y)) ?? null;
  }

  async putMany(
    sourceId: string,
    entries: readonly { tile: TileCoord; bytes: Uint8Array | null }[],
    fetchedAt: number
  ): Promise<void> {
    this.putCount++;
    this.lastPutSize = entries.length;
    for (const { tile, bytes } of entries) {
      this.rows.set(sourceId + '|' + tileKeyOf(tile.z, tile.x, tile.y), {
        bytes,
        fetchedAt,
      });
    }
  }
}

function tagBytes(tile: TileCoord): Uint8Array {
  return new Uint8Array([tile.z, tile.x % 251, tile.y % 251]);
}

function makeSource(opts?: {
  coarse?: FakeCoarseSource;
  bundles?: TileBundleSource;
  store?: FakeStore;
  ttlMs?: number;
  now?: () => number;
}) {
  const coarse = opts?.coarse ?? new FakeCoarseSource(tagBytes);
  const bundles = opts?.bundles ?? new FakeBundleSource(tagBytes);
  const store = opts?.store ?? new FakeStore();
  const source = new BundleFetchByteSource({
    coarseUpstream: coarse,
    bundleUpstream: bundles,
    store,
    sourceId: 'planet-z10-v1',
    retiredSourceIds: ['planet-z10-v0'],
    anchorZoom: 10,
    ttlMs: opts?.ttlMs ?? 1000,
    now: opts?.now ?? (() => 0),
  });
  return { coarse, bundles, store, source };
}

const T13: TileCoord = { z: 13, x: 1313, y: 2861 };

async function flush() {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

function labelBytes(tile: TileCoord): Uint8Array {
  return new Uint8Array([0xee, tile.x % 251, tile.y % 251]);
}

/** An SCB3-shaped source: z13 overview, z14 structure, then resolves with z14 labels. */
class SplitBundleSource implements TileBundleSource {
  readonly requested: TileBundleRequest[] = [];
  gate: Promise<void> = Promise.resolve();

  async getBundle(
    request: TileBundleRequest,
    onStage?: Parameters<TileBundleSource['getBundle']>[1]
  ): Promise<readonly TileBundleEntry[]> {
    this.requested.push(request);
    if (request.tileZoom !== 14) {
      return bundleTiles(request).map((tile) => ({ tile, bytes: tagBytes(tile) }));
    }
    const overview = { ...request, tileZoom: 13 };
    await onStage?.(
      overview,
      bundleTiles(overview).map((tile) => ({ tile, bytes: tagBytes(tile) })),
      { tileZoom: 13, part: 'full' }
    );
    const structure = bundleTiles(request).map((tile) => ({ tile, bytes: tagBytes(tile) }));
    await onStage?.(request, structure, { tileZoom: 14, part: 'structure' });
    await this.gate;
    // Even columns carry no labels: an empty labels part is the empty sentinel.
    const labels = bundleTiles(request).map((tile) => ({
      tile,
      bytes: tile.x % 2 ? labelBytes(tile) : null,
    }));
    await onStage?.(request, labels, { tileZoom: 14, part: 'labels' });
    return labels;
  }
}
const T14: TileCoord = { z: 14, x: 2625, y: 5723 };

describe('BundleFetchByteSource — privacy contract', () => {
  it('answers a coarse tile without waiting for the store to take it', async () => {
    const { store, source } = makeSource();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const put = store.putMany.bind(store);
    // The store is busy: a dense bundle is being put away in front of this write.
    jest.spyOn(store, 'putMany').mockImplementation(async (...args) => {
      await held;
      return put(...args);
    });
    const tile = { z: 8, x: 40, y: 98 };

    await expect(source.getTileBytes(tile)).resolves.toEqual([tagBytes(tile)]);
    expect(await store.get('planet-z10-v1', tile)).toBeNull();

    release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect((await store.get('planet-z10-v1', tile))?.bytes).toEqual(tagBytes(tile));
  });

  it('shares one answer between askers while a coarse tile is being stored', async () => {
    const { coarse, store, source } = makeSource();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const put = store.putMany.bind(store);
    jest.spyOn(store, 'putMany').mockImplementation(async (...args) => {
      await held;
      return put(...args);
    });
    const tile = { z: 8, x: 40, y: 98 };

    await source.getTileBytes(tile);
    // Not in the store yet, and not fetched a second time either.
    await expect(source.getTileBytes(tile)).resolves.toEqual([tagBytes(tile)]);
    expect(coarse.requested).toHaveLength(1);
    release();
  });

  it('shares one detail stream with its complete, durably stored coarse preview', async () => {
    let publish!: NonNullable<Parameters<TileBundleSource['getBundle']>[1]>;
    let finish!: (entries: readonly TileBundleEntry[]) => void;
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    const bundles: TileBundleSource = {
      getBundle: (_request, onStage) => {
        publish = onStage!;
        started();
        return new Promise((r) => {
          finish = r;
        });
      },
    };
    let detailDone = false;
    const { source, store } = makeSource({ bundles });
    const previews: { stage: StreamStage; count: number }[] = [];
    const preview = source.getPreviewTiles([T14], async (stage, entries) => {
      previews.push({ stage, count: entries.length });
    });
    const detail = source.getTileBytes(T14).then((bytes) => {
      detailDone = true;
      return bytes;
    });
    await ready;
    const request = { ...bundleRequestFor(T14, 10), tileZoom: 13 };
    const entries = bundleTiles(request).map((tile) => ({ tile, bytes: tagBytes(tile) }));
    await publish(request, entries, { tileZoom: 13, part: 'full' });
    await flush();
    expect(previews).toEqual([{ stage: { tileZoom: 13, part: 'full' }, count: 1 }]);
    expect(store.lastPutSize).toBe(64);
    expect(detailDone).toBe(false);
    expect(await store.get('planet-z10-v1', entries[0].tile)).not.toBeNull();
    const detailRequest = bundleRequestFor(T14, 10);
    const full = bundleTiles(detailRequest).map((tile) => ({ tile, bytes: tagBytes(tile) }));
    await publish(detailRequest, full, { tileZoom: 14, part: 'full' });
    finish(full);
    expect(await detail).toEqual([tagBytes(T14)]);
    await preview;
    // A whole z14 stage has no structure preview; the detail itself is complete.
    expect(previews).toHaveLength(1);
    // The tile was handed over as it arrived; the store catches up behind it.
    await flush();
    // Its labels row is written empty so the stored tile counts as complete.
    expect(await store.get('planet-z10-v1#labels', T14)).toEqual({ bytes: null, fetchedAt: 0 });
    expect(await source.getTileBytes(T14)).toEqual([tagBytes(T14)]);
  });

  it('turns one z13 tile miss into one complete z10 bundle request', async () => {
    const { coarse, bundles, store, source } = makeSource();

    expect(await source.getTileBytes(T13)).toEqual([tagBytes(T13)]);

    expect(coarse.requested).toEqual([]);
    expect((bundles as FakeBundleSource).requested).toEqual([bundleRequestFor(T13, 10)]);
    expect(store.putCount).toBe(1);
    expect(store.lastPutSize).toBe(64);
  });

  it('turns one z14 tile miss into one 256-entry z10 bundle request', async () => {
    const { bundles, store, source } = makeSource();

    expect(await source.getTileBytes(T14)).toEqual([tagBytes(T14)]);

    expect((bundles as FakeBundleSource).requested).toEqual([bundleRequestFor(T14, 10)]);
    expect(store.lastPutSize).toBe(256);
  });

  it('serves any warm sibling in the same bundle with zero network', async () => {
    const { coarse, bundles, source } = makeSource();
    await source.getTileBytes(T13);

    const sibling = { z: 13, x: 1319, y: 2856 };
    expect(await source.getTileBytes(sibling)).toEqual([tagBytes(sibling)]);
    expect(coarse.requested).toEqual([]);
    expect((bundles as FakeBundleSource).requested).toHaveLength(1);
  });

  it('persists empty descendants so they are not re-probed', async () => {
    const bundles = new FakeBundleSource((tile) => (tile.x % 2 === 0 ? null : tagBytes(tile)));
    const { source } = makeSource({ bundles });

    await source.getTileBytes(T13);
    expect(await source.getTileBytes({ z: 13, x: 1312, y: 2856 })).toBeNull();
    expect(bundles.requested).toHaveLength(1);
  });

  it('uses ordinary single-tile requests at or below z10', async () => {
    const { coarse, bundles, store, source } = makeSource();
    const tile = { z: 10, x: 164, y: 357 };

    expect(await source.getTileBytes(tile)).toEqual([tagBytes(tile)]);
    expect(coarse.requested).toEqual([tile]);
    expect((bundles as FakeBundleSource).requested).toEqual([]);
    expect(store.lastPutSize).toBe(1);
  });

  it('rejects an incomplete bundle instead of persisting a privacy-shaped success', async () => {
    const bundles: TileBundleSource = {
      getBundle: async (request) =>
        bundleTiles(request)
          .slice(1)
          .map((tile) => ({ tile, bytes: tagBytes(tile) })),
    };
    const { source, store } = makeSource({ bundles });

    await expect(source.getTileBytes(T13)).rejects.toThrow('entry count mismatch');
    expect(store.putCount).toBe(0);
  });
});

describe('BundleFetchByteSource — TTL and failure', () => {
  it('refetches the entire bundle when the requested tile is stale', async () => {
    let now = 0;
    const { bundles, source } = makeSource({ ttlMs: 100, now: () => now });

    await source.getTileBytes(T13);
    expect((bundles as FakeBundleSource).requested).toHaveLength(1);

    now = 50;
    await source.getTileBytes(T13);
    expect((bundles as FakeBundleSource).requested).toHaveLength(1);

    now = 200;
    await source.getTileBytes(T13);
    expect((bundles as FakeBundleSource).requested).toHaveLength(2);
  });

  it('serves stale bytes when a bundle refresh fails', async () => {
    let now = 0;
    const bundles = new FakeBundleSource(tagBytes);
    const { source } = makeSource({ bundles, ttlMs: 100, now: () => now });
    await source.getTileBytes(T13);

    now = 200;
    bundles.failing = true;
    expect(await source.getTileBytes(T13)).toEqual([tagBytes(T13)]);
  });

  it('trusts a stored "no tile" only for emptyTtlMs, and real bytes for ttlMs', async () => {
    let now = 0;
    let live = false;
    const coarse = new FakeCoarseSource((tile) => (live ? tagBytes(tile) : null));
    const store = new FakeStore();
    const source = new BundleFetchByteSource({
      coarseUpstream: coarse,
      bundleUpstream: new FakeBundleSource(tagBytes),
      store,
      sourceId: 'terrain-v2',
      anchorZoom: 10,
      ttlMs: 1000,
      emptyTtlMs: 10,
      now: () => now,
    });
    const T7: TileCoord = { z: 7, x: 21, y: 44 };

    // A server whose route is not live yet answers 404 → persisted as empty.
    expect(await source.getTileBytes(T7)).toBeNull();
    now = 5;
    expect(await source.getTileBytes(T7)).toBeNull();
    expect(coarse.requested).toHaveLength(1);

    // Past emptyTtlMs the empty answer is asked again, long before ttlMs.
    live = true;
    now = 20;
    expect(await source.getTileBytes(T7)).toEqual([tagBytes(T7)]);
    expect(coarse.requested).toHaveLength(2);
    now = 500;
    await source.getTileBytes(T7);
    expect(coarse.requested).toHaveLength(2);
  });

  it('rejects a bundle failure when nothing is stored', async () => {
    const bundles = new FakeBundleSource(tagBytes);
    bundles.failing = true;
    const { source } = makeSource({ bundles });

    await expect(source.getTileBytes(T13)).rejects.toThrow('network down');
  });
});

describe('BundleFetchByteSource — in-flight dedup', () => {
  it('concurrent child requests in one z10 bundle share one HTTP bundle fetch', async () => {
    let resolveBundle: ((entries: readonly TileBundleEntry[]) => void) | undefined;
    const requested: TileBundleRequest[] = [];
    const bundles: TileBundleSource = {
      getBundle: (request) => {
        requested.push(request);
        return new Promise((resolve) => {
          resolveBundle = resolve;
        });
      },
    };
    const store = new FakeStore();
    const { source } = makeSource({ bundles, store });

    const p1 = source.getTileBytes(T13);
    const sibling = { z: 13, x: 1319, y: 2856 };
    const p2 = source.getTileBytes(sibling);
    await flush();

    expect(requested).toHaveLength(1);
    resolveBundle!(
      bundleTiles(requested[0]).map((tile) => ({
        tile,
        bytes: tagBytes(tile),
      }))
    );

    expect(await p1).toEqual([tagBytes(T13)]);
    expect(await p2).toEqual([tagBytes(sibling)]);
    expect(store.putCount).toBe(1);
  });

  it('releases a timed-out shared bundle for retry, serves stale offline, and ignores a late body', async () => {
    jest.useFakeTimers();
    const realFetch = global.fetch;
    try {
      const request = bundleRequestFor(T13, 10);
      const tiles = bundleTiles(request);
      const emptyBundle = new Uint8Array(20 + tiles.length * 4);
      emptyBundle.set([0x53, 0x43, 0x42, 0x31]);
      const view = new DataView(emptyBundle.buffer);
      view.setUint8(4, TILE_BUNDLE_VERSION);
      view.setUint8(5, request.anchorZoom);
      view.setUint8(6, request.tileZoom);
      view.setUint32(8, request.anchorX);
      view.setUint32(12, request.anchorY);
      view.setUint32(16, tiles.length);
      for (let offset = 20; offset < emptyBundle.length; offset += 4) {
        view.setUint32(offset, 0xffffffff);
      }
      let finishLateBody!: (bytes: ArrayBuffer) => void;
      const lateBody = new Promise<ArrayBuffer>((resolve) => {
        finishLateBody = resolve;
      });
      const response = {
        ok: true,
        status: 200,
        headers: {
          get: (name: string) => (name === 'content-type' ? TILE_BUNDLE_MEDIA_TYPE : null),
        },
      };
      global.fetch = jest
        .fn()
        .mockResolvedValueOnce({ ...response, arrayBuffer: () => lateBody })
        .mockResolvedValueOnce({
          ...response,
          arrayBuffer: async () => emptyBundle.buffer,
        });
      const { source, store, coarse } = makeSource({
        bundles: new MartinTileBundleSource('http://tiles.test'),
        ttlMs: 100,
        now: () => 200,
      });
      await store.putMany('planet-z10-v1', [{ tile: T13, bytes: tagBytes(T13) }], 0);
      const stale = source.getTileBytes(T13);
      const sibling = source.getTileBytes(tiles[0]).catch((error: Error) => error.name);

      await jest.advanceTimersByTimeAsync(60_000);
      expect(await stale).toEqual([tagBytes(T13)]);
      expect(await sibling).toBe('TimeoutError');
      expect(global.fetch).toHaveBeenCalledTimes(1);
      expect(store.putCount).toBe(1);

      await expect(source.getTileBytes(T13)).resolves.toBeNull();
      expect(global.fetch).toHaveBeenCalledTimes(2);
      expect(store.putCount).toBe(2);
      expect(store.lastPutSize).toBe(64);
      expect(coarse.requested).toEqual([]);
      expect(global.fetch).toHaveBeenLastCalledWith(
        'http://tiles.test/bundle/v1/164/357/13',
        expect.anything()
      );

      finishLateBody(emptyBundle.buffer);
      await jest.advanceTimersByTimeAsync(0);
      expect(store.putCount).toBe(2);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      global.fetch = realFetch;
      jest.useRealTimers();
    }
  });
});

describe('BundleFetchByteSource — split z14 stages (SCB3)', () => {
  it('stores structure and labels as two rows and serves both parts', async () => {
    const bundles = new SplitBundleSource();
    const { source, store } = makeSource({ bundles });

    expect(await source.getTileBytes(T14)).toEqual([tagBytes(T14), labelBytes(T14)]);
    const even = { ...T14, x: T14.x + 1 };
    expect(await source.getTileBytes(even)).toEqual([tagBytes(even)]);
    expect(await store.get('planet-z10-v1', T14)).toEqual({ bytes: tagBytes(T14), fetchedAt: 0 });
    expect(await store.get('planet-z10-v1#labels', T14)).toEqual({
      bytes: labelBytes(T14),
      fetchedAt: 0,
    });
    expect(bundles.requested).toHaveLength(1);
  });

  it('treats a z14 tile whose labels row is missing as a miss', async () => {
    const bundles = new SplitBundleSource();
    const { source, store } = makeSource({ bundles });
    await store.putMany('planet-z10-v1', [{ tile: T14, bytes: tagBytes(T14) }], 0);

    expect(await source.getTileBytes(T14)).toEqual([tagBytes(T14), labelBytes(T14)]);
    expect(bundles.requested).toHaveLength(1);
  });

  it('draws a structure-only copy offline, without calling it the tile', async () => {
    const bundles = new FakeBundleSource(tagBytes);
    bundles.failing = true;
    const { source, store } = makeSource({ bundles });
    await store.putMany('planet-z10-v1', [{ tile: T14, bytes: tagBytes(T14) }], 0);

    // Returned as the tile, it was decoded and cached as one, and its labels were never
    // asked for again. It stays missing, so whoever wants it keeps trying.
    await expect(source.getTileBytes(T14)).rejects.toThrow();
    // What is stored is still there to be drawn meanwhile.
    const drawn: { stage: StreamStage; parts: unknown }[] = [];
    await source.getPreviewTiles([T14], async (stage, entries) => {
      for (const { parts } of entries) drawn.push({ stage, parts });
    });
    expect(drawn).toEqual([{ stage: { tileZoom: 14, part: 'ground' }, parts: [tagBytes(T14)] }]);
  });

  it('previews the z13 overview, then the z14 structure, before the labels land', async () => {
    const bundles = new SplitBundleSource();
    let release!: () => void;
    bundles.gate = new Promise((resolve) => {
      release = resolve;
    });
    const { source } = makeSource({ bundles });
    const stages: { stage: StreamStage; tiles: string[] }[] = [];
    const preview = source.getPreviewTiles([T14], async (stage, entries) => {
      stages.push({ stage, tiles: entries.map(({ tile }) => tileKeyOf(tile.z, tile.x, tile.y)) });
    });
    let detailDone = false;
    const detail = source.getTileBytes(T14).then((parts) => {
      detailDone = true;
      return parts;
    });
    await flush();
    expect(stages).toEqual([
      { stage: { tileZoom: 13, part: 'full' }, tiles: [tileKeyOf(13, T14.x >> 1, T14.y >> 1)] },
      { stage: { tileZoom: 14, part: 'structure' }, tiles: [tileKeyOf(14, T14.x, T14.y)] },
    ]);
    expect(detailDone).toBe(false);
    release();
    expect(await detail).toEqual([tagBytes(T14), labelBytes(T14)]);
    await preview;
    expect(stages).toHaveLength(2);
  });

  /**
   * A stream that reports each tile as it arrives, then the whole stage, and stops where
   * the test tells it to: how the real source behaves while a dense bundle is on the wire.
   */
  class TrickleSource implements TileBundleSource {
    readonly steps: (() => void)[] = [];
    private wait(): Promise<void> {
      return new Promise((resolve) => this.steps.push(resolve));
    }
    /** Let the stream run to its next stopping point. */
    async step() {
      this.steps.shift()?.();
      await flush();
    }

    async getBundle(
      request: TileBundleRequest,
      onStage?: Parameters<TileBundleSource['getBundle']>[1],
      onEntries?: Parameters<TileBundleSource['getBundle']>[2]
    ): Promise<readonly TileBundleEntry[]> {
      const early = (tile: TileCoord, bytes: Uint8Array | null) => ({ tile, read: () => bytes });
      const overview = { ...request, tileZoom: 13 };
      const parents = bundleTiles(overview);
      const tiles = bundleTiles(request);
      // The overview arrives in two halves.
      const half = parents.length / 2;
      onEntries?.(
        overview,
        { tileZoom: 13, part: 'full' },
        parents.slice(0, half).map((t) => early(t, tagBytes(t)))
      );
      await this.wait();
      onEntries?.(
        overview,
        { tileZoom: 13, part: 'full' },
        parents.slice(half).map((t) => early(t, tagBytes(t)))
      );
      await onStage?.(
        overview,
        parents.map((tile) => ({ tile, bytes: tagBytes(tile) })),
        {
          tileZoom: 13,
          part: 'full',
        }
      );
      // The structure part of every tile up to and including T14, then the rest.
      const at = tiles.findIndex((t) => t.x === T14.x && t.y === T14.y) + 1;
      await this.wait();
      onEntries?.(
        request,
        { tileZoom: 14, part: 'structure' },
        tiles.slice(0, at).map((t) => early(t, tagBytes(t)))
      );
      await this.wait();
      await onStage?.(
        request,
        tiles.map((tile) => ({ tile, bytes: tagBytes(tile) })),
        {
          tileZoom: 14,
          part: 'structure',
        }
      );
      // Labels: again up to T14 first.
      await this.wait();
      onEntries?.(
        request,
        { tileZoom: 14, part: 'labels' },
        tiles.slice(0, at).map((t) => early(t, labelBytes(t)))
      );
      await this.wait();
      const labels = tiles.map((tile) => ({ tile, bytes: labelBytes(tile) }));
      await onStage?.(request, labels, { tileZoom: 14, part: 'labels' });
      return labels;
    }
  }

  it('hands a tile over the moment its own bytes are in, while the bundle is still arriving', async () => {
    const bundles = new TrickleSource();
    const { source, store } = makeSource({ bundles });
    const stages: string[] = [];
    void source.getPreviewTiles([T14], async (stage, entries) => {
      for (const { tile } of entries)
        stages.push(`${stage.tileZoom}:${stage.part}:${tile.x}/${tile.y}`);
    });
    let whole: unknown;
    void source.getTileBytes(T14).then((parts) => (whole = parts));
    await flush();
    const parent = `13:full:${T14.x >> 1}/${T14.y >> 1}`;
    const structure = `14:structure:${T14.x}/${T14.y}`;
    // T14's parent is in the second half of the overview.
    const firstHalf = bundleTiles({
      anchorZoom: 10,
      anchorX: T14.x >> 4,
      anchorY: T14.y >> 4,
      tileZoom: 13,
    })
      .slice(0, 32)
      .some((t) => t.x === T14.x >> 1 && t.y === T14.y >> 1);
    expect(stages).toEqual(firstHalf ? [parent] : []);
    await bundles.step();
    expect(stages).toEqual([parent]);

    // The structure part arrives before its stage ends: the preview has it at once.
    await bundles.step();
    expect(stages).toEqual([parent, structure]);
    expect(whole).toBeUndefined();
    // Nothing of an unfinished stage is persisted.
    expect(await store.get('planet-z10-v1', T14)).toBeNull();

    await bundles.step(); // structure stage whole
    await bundles.step(); // T14's labels arrive, the stage does not end
    expect(whole).toEqual([tagBytes(T14), labelBytes(T14)]);
    expect(bundles.steps).toHaveLength(1);

    await bundles.step();
    expect((await store.get('planet-z10-v1', T14))?.bytes).toEqual(tagBytes(T14));
    // A second reader is now answered from the store, with the same parts.
    expect(await source.getTileBytes(T14)).toEqual([tagBytes(T14), labelBytes(T14)]);
  });

  it('answers a tile that had already gone by when it was asked for', async () => {
    const bundles = new TrickleSource();
    const { source } = makeSource({ bundles });
    const first = bundleTiles({
      anchorZoom: 10,
      anchorX: T14.x >> 4,
      anchorY: T14.y >> 4,
      tileZoom: 14,
    })[0];
    void source.getTileBytes(T14).catch(() => {});
    await flush();
    await bundles.step();
    await bundles.step(); // structure up to T14 is in; `first` went by long ago
    const stages: string[] = [];
    void source.getPreviewTiles([first], async (stage, entries) => {
      for (const { tile } of entries)
        stages.push(`${stage.tileZoom}:${stage.part}:${tile.x}/${tile.y}`);
    });
    await flush();
    expect(stages).toEqual([
      `13:full:${first.x >> 1}/${first.y >> 1}`,
      `14:structure:${first.x}/${first.y}`,
    ]);
  });

  function buildingBytes(tile: TileCoord): Uint8Array {
    return new Uint8Array([0xbb, tile.x % 251, tile.y % 251]);
  }

  /** An SCB4-shaped source: z13 ground, z14 ground, z14 buildings, then z14 labels. */
  class GroundFirstSource implements TileBundleSource {
    gates: Promise<void>[] = [];
    /** Stop the stream after stage `index` until the returned function is called. */
    hold(index: number): () => void {
      let release!: () => void;
      this.gates[index] = new Promise((resolve) => {
        release = resolve;
      });
      return release;
    }

    async getBundle(
      request: TileBundleRequest,
      onStage?: Parameters<TileBundleSource['getBundle']>[1]
    ): Promise<readonly TileBundleEntry[]> {
      const overview = { ...request, tileZoom: 13 };
      const of = (r: TileBundleRequest, bytes: (tile: TileCoord) => Uint8Array | null) =>
        bundleTiles(r).map((tile) => ({ tile, bytes: bytes(tile) }));
      await onStage?.(overview, of(overview, tagBytes), { tileZoom: 13, part: 'ground' });
      await this.gates[0];
      await onStage?.(request, of(request, tagBytes), { tileZoom: 14, part: 'ground' });
      await this.gates[1];
      // Odd rows have no buildings.
      const buildings = of(request, (tile) => (tile.y % 2 ? null : buildingBytes(tile)));
      await onStage?.(request, buildings, { tileZoom: 14, part: 'buildings' });
      await this.gates[2];
      const labels = of(request, labelBytes);
      await onStage?.(request, labels, { tileZoom: 14, part: 'labels' });
      return labels;
    }
  }

  it('previews a ground-first stream as ground, then ground with buildings', async () => {
    const bundles = new GroundFirstSource();
    const afterGround = bundles.hold(1);
    const afterBuildings = bundles.hold(2);
    const { source, store } = makeSource({ bundles });
    const built: TileCoord = T14.y % 2 ? { ...T14, y: T14.y + 1 } : T14;
    const stages: { part: string; z: number; parts: number }[] = [];
    const preview = source.getPreviewTiles([built], async (stage, entries) => {
      for (const { parts } of entries) {
        stages.push({
          part: stage.part,
          z: stage.tileZoom,
          parts: parts instanceof Uint8Array ? 1 : (parts?.length ?? 0),
        });
      }
    });
    let whole: unknown;
    const detail = source.getTileBytes(built).then((parts) => (whole = parts));
    await flush();
    expect(stages).toEqual([
      { part: 'ground', z: 13, parts: 1 },
      { part: 'ground', z: 14, parts: 1 },
    ]);
    // The overview is the ground of the z13 tiles, not the tiles: it is not kept as them.
    expect(
      await store.get('planet-z10-v1', { z: 13, x: built.x >> 1, y: built.y >> 1 })
    ).toBeNull();
    afterGround();
    await flush();
    expect(stages[2]).toEqual({ part: 'buildings', z: 14, parts: 2 });
    expect(whole).toBeUndefined();
    afterBuildings();
    expect(await detail).toEqual([tagBytes(built), buildingBytes(built), labelBytes(built)]);
    await preview;
    expect(stages).toHaveLength(3);
    await flush();
    // Stored as three rows, and read back as the same tile.
    expect((await store.get('planet-z10-v1#buildings', built))?.bytes).toEqual(
      buildingBytes(built)
    );
    const again = makeSource({ bundles: new FakeBundleSource(() => null), store });
    expect(await again.source.getTileBytes(built)).toEqual([
      tagBytes(built),
      buildingBytes(built),
      labelBytes(built),
    ]);
  });

  it('does not take a refresh that stopped part way for a whole tile', async () => {
    let clock = 1_000;
    const store = new FakeStore();
    // An earlier download, complete: structure (with its buildings) and labels.
    await store.putMany('planet-z10-v1', [{ tile: T14, bytes: tagBytes(T14) }], clock);
    await store.putMany('planet-z10-v1#labels', [{ tile: T14, bytes: labelBytes(T14) }], clock);
    // A later one that got as far as the ground.
    clock += 10;
    await store.putMany('planet-z10-v1', [{ tile: T14, bytes: new Uint8Array([7]) }], clock);
    const bundles = new FakeBundleSource(() => {
      throw new Error('offline');
    });
    bundles.failing = true;
    const { source } = makeSource({ bundles, store, now: () => clock });
    // Not fresh, so the bundle is asked for. Offline, the new ground is not the tile, and
    // the old labels do not go with it.
    await expect(source.getTileBytes(T14)).rejects.toThrow();
    expect(bundles.requested).toHaveLength(1);
    const drawn: unknown[] = [];
    await source.getPreviewTiles([T14], async (stage, entries) => {
      for (const { parts } of entries) drawn.push([stage.part, parts]);
    });
    expect(drawn).toEqual([['ground', [new Uint8Array([7])]]]);
  });

  it('draws the ground and buildings a stopped download left, then only what is new', async () => {
    const bundles = new GroundFirstSource();
    const afterGround = bundles.hold(1);
    const afterBuildings = bundles.hold(2);
    const store = new FakeStore();
    const built: TileCoord = T14.y % 2 ? { ...T14, y: T14.y + 1 } : T14;
    // An earlier download stopped after this tile's buildings.
    await store.putMany('planet-z10-v1', [{ tile: built, bytes: tagBytes(built) }], 0);
    await store.putMany(
      'planet-z10-v1#buildings',
      [{ tile: built, bytes: buildingBytes(built) }],
      0
    );
    const { source } = makeSource({ bundles, store });
    const drawn: [string, number][] = [];
    const preview = source.getPreviewTiles([built], async (stage, entries) => {
      for (const { parts } of entries) {
        drawn.push([`${stage.tileZoom}/${stage.part}`, Array.isArray(parts) ? parts.length : 0]);
      }
    });
    await flush();
    // From the store at once, then the overview; the stream's ground adds nothing to it.
    expect(drawn).toEqual([
      ['14/buildings', 2],
      ['13/ground', 1],
    ]);
    afterGround();
    await flush();
    afterBuildings();
    await preview;
    // Nor do its buildings: the store had both.
    expect(drawn).toHaveLength(2);
    expect(await source.getTileBytes(built)).toHaveLength(3);
  });

  /** A stream as a download that was tried again sees it: stages it already had, twice. */
  function replaying(
    script: (
      of: (
        r: TileBundleRequest,
        bytes: (tile: TileCoord) => Uint8Array | null
      ) => TileBundleEntry[],
      request: TileBundleRequest
    ) => [TileBundleRequest, TileBundleEntry[], StreamStage][]
  ): TileBundleSource {
    return {
      async getBundle(request, onStage) {
        const of = (r: TileBundleRequest, bytes: (tile: TileCoord) => Uint8Array | null) =>
          bundleTiles(r).map((tile) => ({ tile, bytes: bytes(tile) }));
        const stages = script(of, request);
        for (const [r, entries, stage] of stages) await onStage?.(r, entries, stage);
        return stages.at(-1)![1];
      },
    };
  }

  it('reads each stage once when a retry replays the ones it already had', async () => {
    const bundles = replaying((of, request) => [
      [request, of(request, tagBytes), { tileZoom: 14, part: 'ground' }],
      // The connection dropped here. The retry replays its journal through a new decoder.
      [request, of(request, tagBytes), { tileZoom: 14, part: 'ground' }],
      [request, of(request, buildingBytes), { tileZoom: 14, part: 'buildings' }],
      [request, of(request, labelBytes), { tileZoom: 14, part: 'labels' }],
    ]);
    const { source, store } = makeSource({ bundles });
    const writes = jest.spyOn(store, 'putMany');
    // The ground used to be in the tile twice.
    expect(await source.getTileBytes(T14)).toEqual([
      tagBytes(T14),
      buildingBytes(T14),
      labelBytes(T14),
    ]);
    // And was written to the store twice. (The tile is handed over ahead of the writes.)
    await flush();
    expect(writes.mock.calls.map(([sourceId]) => sourceId)).toEqual([
      'planet-z10-v1',
      'planet-z10-v1#buildings',
      'planet-z10-v1#labels',
    ]);
  });

  it('keeps only the second format when a retry is answered in SCB3 after SCB4', async () => {
    const bundles = replaying((of, request) => [
      [request, of(request, () => new Uint8Array([7])), { tileZoom: 14, part: 'ground' }],
      [request, of(request, buildingBytes), { tileZoom: 14, part: 'buildings' }],
      // The v4 route answered 404 on the second try, and the stream starts over as v3.
      [request, of(request, tagBytes), { tileZoom: 14, part: 'structure' }],
      [request, of(request, labelBytes), { tileZoom: 14, part: 'labels' }],
    ]);
    const { source, store } = makeSource({ bundles });
    // The structure has the buildings in it: beside the v4 buildings they were drawn twice.
    expect(await source.getTileBytes(T14)).toEqual([tagBytes(T14), labelBytes(T14)]);
    await flush();
    expect((await store.get('planet-z10-v1#buildings', T14))?.bytes ?? null).toBeNull();
    // Read back from the store, it is the same tile.
    const { source: later } = makeSource({ bundles: new FakeBundleSource(() => null), store });
    expect(await later.getTileBytes(T14)).toEqual([tagBytes(T14), labelBytes(T14)]);
  });

  it('ignores a buildings row left by a download older than the tile it sits beside', async () => {
    const store = new FakeStore();
    await store.putMany('planet-z10-v1#buildings', [{ tile: T14, bytes: buildingBytes(T14) }], 5);
    // A v3 download since: its structure row has the buildings in it.
    await store.putMany('planet-z10-v1', [{ tile: T14, bytes: tagBytes(T14) }], 9);
    await store.putMany('planet-z10-v1#labels', [{ tile: T14, bytes: labelBytes(T14) }], 9);
    const bundles = new FakeBundleSource(() => null);
    const { source } = makeSource({ bundles, store, now: () => 10 });
    expect(await source.getTileBytes(T14)).toEqual([tagBytes(T14), labelBytes(T14)]);
    expect(bundles.requested).toHaveLength(0);
  });

  it('says it wants each bundle of the tiles the map wants, once', async () => {
    const wanted: TileBundleRequest[] = [];
    const bundles = Object.assign(new FakeBundleSource(tagBytes), {
      want: (request: TileBundleRequest) => wanted.push(request),
    });
    const { source } = makeSource({ bundles });
    const neighbour = { ...T14, x: T14.x + 1 };
    // Two tiles of one bundle, and one below the anchor zoom, which is in no bundle.
    source.wantTiles([T14, neighbour, { z: 9, x: 82, y: 178 }]);
    expect(wanted).toEqual([bundleRequestFor(T14, 10)]);
  });

  it('deletes retired namespaces once, without blocking reads', async () => {
    const store = new FakeStore();
    await store.putMany('planet-z10-v0', [{ tile: T13, bytes: tagBytes(T13) }], 0);
    const { source } = makeSource({ store });

    await source.getTileBytes(T13);
    await source.getTileBytes(T13);
    expect(store.deleted).toEqual(['planet-z10-v0']);
    expect(await store.get('planet-z10-v0', T13)).toBeNull();
  });
});
