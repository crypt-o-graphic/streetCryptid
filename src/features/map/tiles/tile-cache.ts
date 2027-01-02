import type { GeometrySource, PreviewListener } from './geometry-source';
import { forgetTiles } from './native-tile-store';
import type { PackedGeometry } from './packed-geometry';
import { tileKeyOf, type TileCoord, type TileKey } from './tile-math';
import { typedArrayBytes } from '../perf/map-memory';
import { addMapPerfMetric } from '../perf/map-perf';

/**
 * LRU cache + in-flight de-duplication around any {@link GeometrySource}.
 * Decoded tiles are immutable, so sharing them between callers is safe.
 * Failed fetches are not cached; the next request retries.
 */
export class CachedGeometrySource implements GeometrySource {
  private readonly cache = new Map<TileKey, PackedGeometry>();
  private readonly inFlight = new Map<TileKey, Promise<PackedGeometry>>();

  constructor(
    private readonly upstream: GeometrySource,
    private readonly capacity = 64
  ) {}

  /**
   * What this cache holds, for `map.memory`: decoded tiles, downloads in flight, and the bytes
   * behind the decoded tiles' typed arrays (each native buffer counted once).
   */
  memoryReport(): { entries: number; in_flight: number; capacity: number; bytes: number } {
    const seen = new Set<ArrayBufferLike>();
    let bytes = 0;
    for (const geometry of this.cache.values()) {
      for (const part of geometry.parts) bytes += typedArrayBytes(part, seen);
    }
    return {
      entries: this.cache.size,
      in_flight: this.inFlight.size,
      capacity: this.capacity,
      bytes,
    };
  }

  has(tile: TileCoord): boolean {
    return this.cache.has(tileKeyOf(tile.z, tile.x, tile.y));
  }

  want(tiles: readonly TileCoord[]): void {
    const missing = tiles.filter((tile) => !this.has(tile));
    if (missing.length) this.upstream.want?.(missing);
  }

  getPreview(tiles: readonly TileCoord[], onStage: PreviewListener): Promise<void> {
    return this.upstream.getPreview?.(tiles, onStage) ?? Promise.resolve();
  }

  /** Advances on `release`: a tile belongs to the epoch it was asked for in. */
  private epoch = 0;

  /**
   * The map this cache serves has gone: let go of every tile, here and in Rust. The Rust
   * store belongs to the process, and tiles are only ever forgotten one eviction at a time,
   * so an unmounted map left up to its whole budget (48 MiB) behind for the life of the
   * process: the memory the off-screen release exists to give back.
   */
  release(): void {
    this.epoch += 1;
    for (const geometry of this.cache.values()) forgetTiles(geometry);
    this.cache.clear();
  }

  /** The warm whose download is still on the wire, aborted or not. */
  private warming: Promise<void> | null = null;

  /**
   * Idle prefetch: warm the cache one tile at a time so at most one bundle is
   * ever in flight (kind to a weak connection), skipping tiles already cached
   * or in flight. Best-effort — failures are swallowed — and it stops at the
   * next tile once the signal aborts (e.g. the user starts panning again).
   *
   * An abort cannot recall the tile already requested: the download below is
   * shared and deliberately never cancelled. So a warm counts as running until
   * that download settles, and a new one is refused while it does. Resolving at
   * the abort instead let every idle pause start another bundle, until warms of
   * ground nobody went to held every stream slot a real build needed.
   */
  prefetch(tiles: readonly TileCoord[], signal?: AbortSignal): Promise<void> {
    if (this.warming || signal?.aborted) return Promise.resolve();
    const warm = (async () => {
      for (const tile of tiles) {
        if (signal?.aborted) return;
        if (this.has(tile)) continue;
        try {
          await this.getTile(tile);
        } catch {
          // A failed warm is harmless; the real request will retry.
        }
      }
    })().finally(() => {
      this.warming = null;
    });
    this.warming = warm;
    return warm;
  }

  getTile(tile: TileCoord, signal?: AbortSignal): Promise<PackedGeometry> {
    if (signal?.aborted) return Promise.reject(abortError());
    const key = tileKeyOf(tile.z, tile.x, tile.y);

    const hit = this.cache.get(key);
    if (hit) {
      addMapPerfMetric('memoryCacheHits');
      // Map iteration order is insertion order; re-inserting marks it recently used.
      this.cache.delete(key);
      this.cache.set(key, hit);
      return Promise.resolve(hit);
    }

    const pending = this.inFlight.get(key);
    if (pending) {
      addMapPerfMetric('memoryInFlightHits');
      return signal ? abortable(pending, signal) : pending;
    }
    addMapPerfMetric('memoryCacheMisses');

    // Deliberately not passing `signal` upstream: several viewports may await the
    // same tile, and a decoded tile is worth caching even if its requester left.
    const epoch = this.epoch;
    const request = this.upstream
      .getTile(tile)
      .then((geometry) => {
        if (epoch !== this.epoch) {
          // Asked for before `release`: whoever is waiting still gets it, and nothing keeps it.
          forgetTiles(geometry);
          return geometry;
        }
        this.cache.set(key, geometry);
        if (this.cache.size > this.capacity) {
          const oldest = this.cache.keys().next().value;
          if (oldest !== undefined) {
            const dropped = this.cache.get(oldest);
            this.cache.delete(oldest);
            // What Rust kept for it goes too. A region still showing the tile can bring it
            // back (`NativeTileRef.restore`); nothing else will ask for it.
            if (dropped) forgetTiles(dropped);
          }
        }
        return geometry;
      })
      .finally(() => {
        this.inFlight.delete(key);
      });

    this.inFlight.set(key, request);

    if (!signal) return request;
    return abortable(request, signal);
  }
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      }
    );
  });
}

function abortError(): Error {
  const e = new Error('Aborted');
  e.name = 'AbortError';
  return e;
}
