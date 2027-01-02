import {
  buildCellFieldWithTimingAsync,
  type CellFieldTiming,
  type RegionCellField,
} from '../core/cell-field';
import { H3_DISPLAY_RES } from '../core/cell-ladder';
import type { ExplorationIndex } from '../core/exploration-index';
import { createExplorationRollup, type ExplorationRollup } from '../core/exploration-rollup';
import type { H3Grid } from '../core/h3-grid';
import {
  computeRegionSpec,
  PREFETCH_ZOOM_DELTA,
  shouldPrefetchRegion,
  type RegionSpec,
} from '../core/region';
import type { ElevationRaster } from '../core/terrain';
import type { CameraState, Place, Viewport, WorldPoint, WorldRect } from '../core/types';
import { rasterServes, type ElevationSource } from '../tiles/elevation-source';
import type { GeometrySource } from '../tiles/geometry-source';
import type { PackedGeometry } from '../tiles/packed-geometry';
import { tileKeyOf, tilesCovering, type DataZoomRange, type TileCoord } from '../tiles/tile-math';
import { forgetTiles } from '../tiles/native-tile-store';
import { RegionGround, type TileId } from './region-ground';

/** Complete fields are large; retain only the camera regions most likely to be revisited. */
const CELL_FIELD_CACHE_CAPACITY = 8;

/** Everything a region build depends on besides the engine's own wiring. */
export interface RegionRequest {
  readonly camera: CameraState;
  readonly viewport: Viewport;
  readonly exploration: ExplorationIndex;
  /** Monotonic revision of the mutable exploration index. */
  readonly explorationVersion: number;
}

/**
 * A built data region: the textures + metadata the GPU dot-field shader needs
 * to render every frame without further CPU work. Palette-independent — theme
 * switches only swap the tiny LUT, never rebuild a region.
 */
export interface MapRegion {
  /** Monotonic within an engine, including previews; async callers can finish out of order. */
  readonly publication: number;
  readonly spec: RegionSpec;
  /**
   * Raw geometry for the region. The feature mask is now rasterized on the GPU
   * in the render layer (`buildMaskImage`) instead of on the JS thread, so the
   * region carries geometry rather than a packed pixel buffer.
   */
  readonly geometry: PackedGeometry;
  /**
   * The geometry the dot-field raster is drawn from, when it is not `geometry`
   * itself. A z14 build lands twice — the stream's `structure` stage, then the
   * full tile — and the second adds only house numbers and POIs, which are
   * labels, never pixels. Pointing it at the structure stage's geometry lets the
   * render cache recognise the raster it already has instead of drawing the
   * same bitmap again just to add names.
   */
  readonly rasterGeometry?: PackedGeometry;
  /**
   * Tiles of the region with nothing to draw yet, as `[z, x, y]`: still loading, or failed
   * and being tried again. The renderer leaves them clear, so whatever is under the region
   * (the outgoing one, the loading grid) shows there. Absent when there are none.
   */
  readonly holes?: readonly TileId[];
  /**
   * More of this region is still coming: tiles on the wire, or failed ones being retried.
   * A later publication of the same spec replaces it.
   */
  readonly partial?: boolean;
  /** Fixed-resolution exploration cells, empty below their render threshold. */
  readonly cellField: RegionCellField;
  /** Named places inside the region (island headline lookup). */
  readonly places: readonly Place[];
  /**
   * Native-resolution elevation with its own rect; it may cover only the overlap
   * with the previous region while the new DEM is loading.
   * Absent (or null) draws parkland with the canopy fallback instead of terrain.
   */
  readonly elevation?: ElevationRaster | null;
  /** Exploration revision represented by the immutable cell field. */
  readonly explorationVersion: number;
  /** Phase-level timings captured when this immutable region was built. */
  readonly timing: RegionTiming;
}

/** Per-build timing breakdown, for dev logging / perf tracking. */
export interface RegionTiming {
  readonly tiles: number;
  readonly coldStart: boolean;
  readonly cellFieldCacheHit: boolean;
  /** Tile source work, including byte cache/network and decode. */
  readonly sourceMs: number;
  /** Struct-of-arrays concatenation after all tiles land. */
  readonly mergeMs: number;
  /** Time yielded to the UI/event loop before assembling the next region. */
  readonly yieldMs: number;
  /** H3 enumeration, immutable geometry lookup, and exploration annotation. */
  readonly cellFieldMs: number;
  readonly cellEnumerateMs: number;
  readonly cellCentersMs: number;
  readonly cellAnnotateMs: number;
  readonly totalMs: number;
  /** Backward-compatible aggregate: source + merge. */
  readonly fetchMs: number;
  /** Backward-compatible aggregate: H3 cell-field construction. */
  readonly buildMs: number;
}

/**
 * Live progress of one region build, for the loading reveal. Emitted once at
 * `loaded: 0` the moment the build starts (carrying `coldStart` + `rect` so the
 * caller can raise a skeleton over a would-be-blank area) and again as each tile
 * lands. `coldStart` is decided up front from the cache: false when every tile
 * is already decoded (a warm swap — the caller keeps the cheap crossfade), true
 * when at least one tile needs a fetch/decode (the reveal wipe is worth playing).
 */
export interface BuildProgress {
  readonly rect: WorldRect;
  readonly loaded: number;
  readonly total: number;
  readonly coldStart: boolean;
}

/** Notified as a build advances; see {@link BuildProgress}. */
export type BuildProgressListener = (progress: BuildProgress) => void;

export interface MapEngineOptions {
  readonly source: GeometrySource;
  /** Elevation for terrain shading. Optional: without it parks use the canopy fallback. */
  readonly elevation?: ElevationSource;
  readonly grid: H3Grid;
  /** The tileset's data zoom range. */
  readonly dataZooms: DataZoomRange;
  /** Called after each completed build. */
  readonly onTiming?: (timing: RegionTiming) => void;
  /** Pacing of partial pictures and retries; the defaults are for a phone. Tests shorten them. */
  readonly pacing?: Partial<EnginePacing>;
}

export interface EnginePacing {
  /**
   * How long tiles landing close together are gathered before a partial picture is drawn.
   * A picture is a full render of the region: drawn per tile, a bundle of seventy would
   * queue seventy of them.
   */
  readonly coalesceMs: number;
  /** The least time between two partial pictures. */
  readonly pictureIntervalMs: number;
  /** Waits between tries of the tiles a region is still missing; the last one repeats. */
  readonly tileRetryMs: readonly number[];
  /** Waits between tries of a region's elevation, after which it stays on the fallback. */
  readonly elevationRetryMs: readonly number[];
}

const DEFAULT_PACING: EnginePacing = {
  coalesceMs: 120,
  pictureIntervalMs: 600,
  tileRetryMs: [1_000, 2_000, 4_000, 8_000, 15_000, 30_000],
  elevationRetryMs: [1_500, 4_000, 10_000],
};

/** One region build in flight, and everyone waiting on it. */
interface Build {
  readonly request: RegionRequest;
  readonly spec: RegionSpec;
  /** Replaced before it landed: publishes nothing more, and its callers already have null. */
  detached: boolean;
  readonly waiters: {
    resolve: (region: MapRegion | null) => void;
    reject: (error: unknown) => void;
  }[];
  readonly progressListeners: BuildProgressListener[];
  readonly previewListeners: ((region: MapRegion) => void)[];
  /** Replayed to a caller who joins mid-build, so its skeleton starts where the build is. */
  lastProgress: BuildProgress | null;
}

/**
 * Region builder with at most two live builds: the HEAD, the oldest still in
 * flight, and the TAIL, the newest request, which starts the moment it is asked
 * for rather than waiting for the head to finish.
 *
 * - A newer request replaces the tail (which resolves null and stops
 *   publishing), never the head. So continuous movement, which requests regions
 *   faster than they build, still lands the head every build interval instead
 *   of starving every build in turn.
 * - Whichever lands first wins. A tail that publishes (a preview counts)
 *   retires the head, which could only step the map backwards, and becomes the
 *   head itself.
 * - A request whose view a live build already covers joins that build.
 *
 * This replaced a one-deep pipeline whose started build always ran to the end
 * before the next one began. A build waits on every tile of its rect, and a
 * tile can wait on a cold bundle download (tens of seconds on a weak
 * connection, minutes for a z14 bundle), so one slow fetch held every later
 * pan, even into ground already cached, behind it: the map sat on one bitmap
 * while the finger moved. A retired build's downloads are never cancelled
 * (they are shared, and persisted for the next visit); the bundle source serves
 * the newest waiter first so they do not stand in front of the tail either.
 * Failures degrade to the last good region instead of blanking the map.
 */
export class MapEngine {
  private readonly source: GeometrySource;
  private readonly elevation?: ElevationSource;
  private readonly grid: H3Grid;
  private readonly dataZooms: DataZoomRange;
  private readonly onTiming?: (timing: RegionTiming) => void;
  private readonly pacing: EnginePacing;

  /**
   * Coarse-rung occupancy, owned for the engine's lifetime so its per-resolution
   * ancestor sets are built once and then extended by newly explored cells only
   * — not re-derived on every region build. Assigned in the constructor, not as a
   * field initializer: those run before the constructor body sets `this.grid`.
   */
  private readonly rollup: ExplorationRollup;

  private head: Build | null = null;
  private tail: Build | null = null;
  private readonly quietWaiters: (() => void)[] = [];
  private last: MapRegion | null = null;
  /** Advances on `release`: a retry loop belongs to the epoch it started in. */
  private epoch = 0;
  private publication = 0;
  private readonly cellFieldCache = new Map<string, RegionCellField>();

  constructor(options: MapEngineOptions) {
    this.source = options.source;
    this.elevation = options.elevation;
    this.grid = options.grid;
    this.dataZooms = options.dataZooms;
    this.onTiming = options.onTiming;
    this.pacing = { ...DEFAULT_PACING, ...options.pacing };
    this.rollup = createExplorationRollup(options.grid);
  }

  get lastRegion(): MapRegion | null {
    return this.last;
  }

  /**
   * Build a region for `request`. Resolves with the built region, the last good
   * region on failure, or null if a newer build replaced this one before it
   * landed; `onProgress` stops firing once it is replaced. On cold zoom-ins,
   * `onPreview` can publish a sharper raster of already-covered geometry before
   * new tiles arrive; its spec retains the actual (possibly coarser) data zoom.
   */
  buildRegion(
    request: RegionRequest,
    onProgress?: BuildProgressListener,
    onPreview?: (region: MapRegion) => void
  ): Promise<MapRegion | null> {
    const joined = this.joinable(request);
    if (joined) {
      // Back over the head's ground: wherever the tail was going, it is not here.
      if (joined === this.head && this.tail) {
        this.detach(this.tail);
        this.tail = null;
      }
      return this.attach(joined, onProgress, onPreview);
    }
    if (this.tail) this.detach(this.tail);
    const build: Build = {
      request,
      spec: computeRegionSpec(request.camera, request.viewport, { dataZooms: this.dataZooms }),
      detached: false,
      waiters: [],
      progressListeners: [],
      previewListeners: [],
      lastProgress: null,
    };
    if (this.head) this.tail = build;
    else this.head = build;
    const result = this.attach(build, onProgress, onPreview);
    this.run(build);
    return result;
  }

  /** A live build whose region already serves `request`, newest first. */
  private joinable(request: RegionRequest): Build | null {
    for (const build of [this.tail, this.head]) {
      if (
        build &&
        build.request.explorationVersion === request.explorationVersion &&
        !shouldPrefetchRegion(build.spec, request.camera, request.viewport, this.dataZooms)
      ) {
        return build;
      }
    }
    return null;
  }

  private attach(
    build: Build,
    onProgress?: BuildProgressListener,
    onPreview?: (region: MapRegion) => void
  ): Promise<MapRegion | null> {
    if (onProgress) {
      build.progressListeners.push(onProgress);
      if (build.lastProgress) onProgress(build.lastProgress);
    }
    if (onPreview) build.previewListeners.push(onPreview);
    return new Promise((resolve, reject) => build.waiters.push({ resolve, reject }));
  }

  /** Retire a build: its callers get null now, and nothing it finishes is published. */
  private detach(build: Build): void {
    build.detached = true;
    build.progressListeners.length = 0;
    build.previewListeners.length = 0;
    for (const waiter of build.waiters.splice(0)) waiter.resolve(null);
  }

  private run(build: Build): void {
    this.buildNow(build).then(
      (region) => {
        this.finish(build);
        for (const waiter of build.waiters.splice(0)) waiter.resolve(region);
      },
      (error: unknown) => {
        this.finish(build);
        for (const waiter of build.waiters.splice(0)) waiter.reject(error);
      }
    );
  }

  private finish(build: Build): void {
    if (this.head === build) {
      this.head = this.tail;
      this.tail = null;
    } else if (this.tail === build) {
      this.tail = null;
    }
    if (!this.head) for (const resume of this.quietWaiters.splice(0)) resume();
  }

  /**
   * Resolves once no region build is on the network, or `signal` aborts. Idle warming
   * waits here: it starts when the camera has been still for a moment, and a camera is
   * still for the whole of a dense city's download. Its streams then shared the link
   * with the one the screen was waiting for.
   */
  /**
   * The map that owns this engine has gone (unmounted, or released off screen): stop
   * everything that repeats on a timer for it. A region with a tile that never arrives
   * tries again every 30 s for as long as it is the newest region, and with nothing to
   * end that an unmounted map kept its engine, its region and a download loop alive for
   * the life of the process, in a pocket included. Downloads already running finish and
   * fill the cache, as a retired build's do. The engine still builds if asked again.
   */
  release(): void {
    this.epoch += 1;
  }

  private quiet(signal?: AbortSignal): Promise<void> {
    if (!this.head || signal?.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      this.quietWaiters.push(resolve);
      signal?.addEventListener('abort', () => resolve(), { once: true });
    });
  }

  private emitProgress(build: Build, progress: BuildProgress): void {
    if (build.detached) return;
    build.lastProgress = progress;
    for (const listener of build.progressListeners) listener(progress);
  }

  /**
   * Make `region` the engine's current one on behalf of `build`; null when the
   * build was replaced. A tail publishing retires the head: the head's camera is
   * older, so anything it landed afterwards would step the map backwards.
   */
  private publish(build: Build, region: MapRegion): MapRegion | null {
    if (build.detached) return null;
    if (build === this.tail && this.head) {
      this.detach(this.head);
      this.head = build;
      this.tail = null;
    }
    return this.commit(region);
  }

  /**
   * Numbered here, not when assembled: two live builds can assemble out of
   * order, and the render side keeps whichever publication is higher.
   */
  private commit(region: MapRegion): MapRegion {
    if (region === this.last) return region;
    const published = { ...region, publication: ++this.publication };
    this.last = published;
    return published;
  }

  private emitPreview(build: Build, region: MapRegion): void {
    const published = this.publish(build, region);
    if (!published) return;
    for (const listener of build.previewListeners) listener(published);
  }

  /**
   * Idle prefetch: warm the tile cache for the regions just beyond the current
   * view (the four cardinal neighbors, one region-step out) so a pan lands on a
   * cache hit instead of a blank fetch. Bounded and cancellable via `signal`;
   * a no-op when the source can't prefetch (offline fixtures). Runs outside the
   * build pipeline and waits for it ({@link quiet}), so it never delays an
   * on-demand region build or takes bandwidth from one.
   */
  async prefetchAround(
    camera: CameraState,
    viewport: Viewport,
    signal?: AbortSignal
  ): Promise<void> {
    if (!this.source.prefetch) return;
    const spec = computeRegionSpec(camera, viewport, { dataZooms: this.dataZooms });
    const w = spec.rect.maxX - spec.rect.minX;
    const h = spec.rect.maxY - spec.rect.minY;
    const [cx, cy] = camera.center;

    const seen = new Set<string>();
    for (const t of tilesCovering(spec.rect, spec.tileZoom)) seen.add(tileKeyOf(t.z, t.x, t.y));

    const tiles: TileCoord[] = [];
    for (const [dx, dy] of [
      [w, 0],
      [-w, 0],
      [0, h],
      [0, -h],
    ] as const) {
      const center: WorldPoint = [cx + dx, cy + dy];
      const nSpec = computeRegionSpec({ ...camera, center }, viewport, {
        dataZooms: this.dataZooms,
      });
      for (const t of tilesCovering(nSpec.rect, nSpec.tileZoom)) {
        const key = tileKeyOf(t.z, t.x, t.y);
        if (!seen.has(key)) {
          seen.add(key);
          tiles.push(t);
        }
      }
    }
    await this.quiet(signal);
    if (signal?.aborted) return;
    await this.source.prefetch(tiles, signal);
  }

  /**
   * Idle prefetch of specific world points (friends' locations) at the current
   * zoom, so tapping through to a friend — which remounts the map centered on
   * them — lands on a cache hit instead of a cold fetch. `points` is expected
   * pre-ordered/capped by the caller (selected friend first, then nearest);
   * tiles are deduped across points so overlapping friends cost nothing extra.
   * Shares `prefetchAround`'s guarantees: one bundle in flight, cancels on
   * `signal`, a no-op when the source can't prefetch.
   */
  async prefetchPoints(
    points: readonly WorldPoint[],
    zoom: number,
    viewport: Viewport,
    signal?: AbortSignal
  ): Promise<void> {
    if (!this.source.prefetch || points.length === 0) return;

    const seen = new Set<string>();
    const tiles: TileCoord[] = [];
    for (const center of points) {
      if (signal?.aborted) return;
      const spec = computeRegionSpec({ center, zoom }, viewport, { dataZooms: this.dataZooms });
      for (const t of tilesCovering(spec.rect, spec.tileZoom)) {
        const key = tileKeyOf(t.z, t.x, t.y);
        if (!seen.has(key)) {
          seen.add(key);
          tiles.push(t);
        }
      }
    }
    await this.quiet(signal);
    if (signal?.aborted) return;
    await this.source.prefetch(tiles, signal);
  }

  private async buildNow(build: Build): Promise<MapRegion | null> {
    const { request, spec } = build;
    const wantsPreview = () => build.previewListeners.length > 0;
    const tiles = tilesCovering(spec.rect, spec.tileZoom);

    // Cold vs warm is a cache question, decided before any fetch: a swap is warm
    // (no reveal, keep the crossfade) only when every tile is already decoded.
    // A source that can't answer `has` is treated as cold.
    const total = tiles.length;
    const coldStart = this.source.has ? !tiles.every((t) => this.source.has!(t)) : true;
    // Before anything is asked for: what this region needs goes ahead of, and may stop,
    // downloads for ground the map has left.
    this.source.want?.(tiles);
    let loaded = 0;
    this.emitProgress(build, { rect: spec.rect, loaded, total, coldStart });

    const previous = this.last;
    // The z14 stream opens with its own z13 overview. Geometry much coarser than
    // that, re-rasterized at street zoom, is not a preview of the street — it is
    // a wrong picture, and a full render the overview then has to wait behind.
    const streams = coldStart && spec.tileZoom === 14 && wantsPreview() && !!this.source.getPreview;
    if (
      coldStart &&
      previous &&
      !(streams && previous.spec.tileZoom < MIN_ZOOM_PREVIEW_TILE_ZOOM) &&
      spec.zoom - previous.spec.zoom >= PREFETCH_ZOOM_DELTA &&
      spec.rect.minX >= previous.spec.rect.minX &&
      spec.rect.minY >= previous.spec.rect.minY &&
      spec.rect.maxX <= previous.spec.rect.maxX &&
      spec.rect.maxY <= previous.spec.rect.maxY
    ) {
      // Re-rasterize known vectors at the NEW zoom while the larger detail
      // bundle downloads. Never pretend these are finer tiles: retaining the
      // actual data zoom lets queued requests/retries still request detail.
      const preview = await this.buildFromGeometry(
        request,
        { ...spec, tileZoom: previous.spec.tileZoom },
        previous.geometry,
        { tiles: previous.timing.tiles, coldStart: false, sourceMs: 0, mergeMs: 0 },
        // A raster carries its own rect, and the previous one covers this region:
        // keep the terrain rather than flashing the canopy fallback until relief lands.
        { elevation: previous.elevation ?? null, holes: previous.holes, partial: true }
      );
      this.emitPreview(build, preview);
    }

    const t0 = now();
    // Elevation loads beside the vectors and never fails a build: a region
    // without it draws parkland with the canopy fallback.
    const elevation = this.loadElevation(build);
    // Whatever relief has landed so far: a picture drawn after it arrives should
    // already be terrain, or the map redraws in a different style when detail lands.
    let elevationNow: ElevationRaster | null = null;
    void elevation.then((raster) => {
      elevationNow = raster;
    });

    // What each tile of the region can be drawn from, best first: the tile itself, as much
    // of it as its stream has sent (its ground, then its buildings too), or its z13 parent
    // from the stream's overview. A tile with none of them is a hole.
    const ground = new RegionGround(tiles);
    // Set once every tile has settled: nothing after it publishes a picture in between.
    let settled = false;
    const sourceTiming = () => ({
      tiles: tiles.length,
      coldStart,
      sourceMs: now() - t0,
      mergeMs: 0,
    });

    // Pictures of what has landed so far, while the rest is still on the wire. One at a
    // time, and not more often than they can be drawn.
    let picturing: Promise<void> = Promise.resolve();
    let pictureTimer: ReturnType<typeof setTimeout> | null = null;
    let lastPictureAt = -Infinity;
    const picture = async () => {
      pictureTimer = null;
      if (settled || build.detached || !wantsPreview()) return;
      const view = ground.view();
      // Nothing to show yet, or nothing the last picture did not already show.
      if (!view || view.revision === ground.pictured) return;
      ground.pictured = view.revision;
      lastPictureAt = now();
      const region = await this.buildFromGeometry(
        request,
        view.tileZoom === spec.tileZoom ? spec : { ...spec, tileZoom: view.tileZoom },
        view.geometry,
        sourceTiming(),
        {
          elevation: elevationNow ?? previous?.elevation ?? null,
          rasterGeometry: view.rasterGeometry,
          holes: view.holes,
          partial: true,
        }
      );
      if (settled) return;
      this.emitPreview(build, region);
    };
    const touch = () => {
      if (settled || build.detached || pictureTimer !== null || !coldStart) return;
      const wait = Math.max(
        this.pacing.coalesceMs,
        lastPictureAt + this.pacing.pictureIntervalMs - now()
      );
      pictureTimer = setTimeout(() => {
        picturing = picturing.then(picture).catch((error: unknown) => {
          console.warn('[map] partial region failed:', error);
        });
      }, wait);
    };

    const streamed = streams
      ? this.source.getPreview!(tiles, async (stage, landed) => {
          if (settled || build.detached) {
            // Decoded for a build that no longer draws from stages: each sits in Rust's
            // tile store under a key of its own until someone lets go of it.
            for (const { geometry } of landed) forgetTiles(geometry);
            return;
          }
          for (const { tile, geometry } of landed) ground.stage(stage, tile, geometry);
          touch();
        }).catch((error: unknown) => {
          console.warn('[map] streamed preview unavailable; waiting for detail:', error);
        })
      : Promise.resolve();

    // Every tile on its own. One that fails, or sits behind a slow bundle, used to take
    // the whole region with it: nothing was drawn until the last tile had landed, and one
    // rejection threw away every tile that had.
    let lastError: unknown = null;
    const load = (index: number) =>
      this.source.getTile(tiles[index]).then(
        (geometry) => {
          ground.land(index, geometry);
          loaded++;
          this.emitProgress(build, { rect: spec.rect, loaded, total, coldStart });
          touch();
          return true;
        },
        (error: unknown) => {
          lastError = error;
          return false;
        }
      );
    const results = await Promise.all(tiles.map((_, index) => load(index)));
    settled = true;
    if (pictureTimer !== null) clearTimeout(pictureTimer);
    await streamed;
    await picturing;
    // Replaced while its tiles were on the wire: they are cached; the region is not wanted.
    if (build.detached) {
      ground.releaseStages(true);
      return null;
    }
    const failed = results.flatMap((ok, index) => (ok ? [] : [index]));
    const view = ground.view();
    if (!view) {
      ground.releaseStages(true);
      // Nothing of this region came at all.
      if (this.last) {
        console.warn('[map] tile load failed; retaining available geometry:', lastError);
        return this.last;
      }
      throw lastError ?? new Error('Region has no tiles');
    }
    if (failed.length > 0) {
      console.warn(`[map] ${failed.length} of ${total} tiles failed; drawing the rest:`, lastError);
    }
    const t1 = now();

    // A zoom in over ground whose relief is already here (from z13 up it is all DEM z12) has
    // nothing to wait for, and nothing to be drawn again for when its own crop arrives.
    const held = previous?.elevation;
    const freshElevation =
      elevationNow ??
      (held && rasterServes(held, spec) ? held : null) ??
      (await withDeadline(elevation, ELEVATION_GRACE_MS));
    const assemble = (raster: ElevationRaster | null, timing: RegionTiming | null) => {
      // Once the picture is of whole tiles, their partial decodes are no longer drawn from.
      // Asked each time: a retry that fills the last hole makes the region whole, and the
      // stage decodes are let go straight after, so a picture must not name them.
      const now_ = ground.view(failed.length === 0)!;
      return this.buildFromGeometry(
        request,
        now_.tileZoom === spec.tileZoom ? spec : { ...spec, tileZoom: now_.tileZoom },
        now_.geometry,
        timing ?? { tiles: tiles.length, coldStart, sourceMs: t1 - t0, mergeMs: now() - t1 },
        {
          elevation: raster,
          rasterGeometry: now_.rasterGeometry,
          holes: now_.holes,
          partial: failed.length > 0,
        }
      );
    };
    let relief = freshElevation ?? previous?.elevation ?? null;
    const region = this.publish(build, await assemble(relief, null));
    if (!region) return null;
    this.onTiming?.(region.timing);
    if (failed.length === 0) ground.releaseStages();

    // What follows the first whole answer: relief that was still loading, and tiles that
    // failed. Each lands as a newer picture of the same region, for as long as this region
    // is still the one on the map.
    let current = region;
    const republish = async () => {
      const upgraded = await assemble(relief, region.timing);
      if (this.last !== current) return false;
      current = this.commit(upgraded);
      for (const listener of build.previewListeners) listener(current);
      return true;
    };
    let republishing: Promise<unknown> = Promise.resolve();
    const upgrade = () => {
      republishing = republishing.then(republish).catch((error: unknown) => {
        console.warn('[map] region upgrade failed:', error);
      });
    };
    if (!freshElevation && wantsPreview()) {
      // A retained raster is only a fallback: new relief still upgrades it after
      // the grace window, unless a newer region has replaced this one.
      void elevation.then((raster) => {
        if (!raster || this.last !== current) return;
        relief = raster;
        upgrade();
      });
    }
    if (failed.length > 0 && wantsPreview()) {
      const epoch = this.epoch;
      const wanted = () => this.last === current && this.epoch === epoch;
      void (async () => {
        for (let attempt = 0; failed.length > 0; attempt++) {
          const waits = this.pacing.tileRetryMs;
          await sleep(waits[Math.min(attempt, waits.length - 1)]);
          // Replaced, or its map gone: the stage decodes its holes were drawn from go too.
          if (!wanted()) return ground.releaseStages(true);
          // The whole region, not the missing tiles alone: its other downloads are
          // still wanted, and must not be the ones that make room for these.
          this.source.want?.(tiles);
          const again = await Promise.all(failed.map((index) => load(index)));
          if (!wanted()) return ground.releaseStages(true);
          const before = failed.length;
          for (let i = again.length - 1; i >= 0; i--) if (again[i]) failed.splice(i, 1);
          if (failed.length === before) continue;
          upgrade();
          await republishing;
          if (failed.length === 0) ground.releaseStages();
        }
      })();
    }
    return region;
  }

  /**
   * The region's elevation, tried again when it fails. A terrain bundle that answered 503
   * once used to leave the region on the canopy fallback for as long as it was on screen.
   */
  private async loadElevation(build: Build): Promise<ElevationRaster | null> {
    if (!this.elevation) return null;
    const epoch = this.epoch;
    const dropped = () => build.detached || this.epoch !== epoch;
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.elevation.elevationFor(build.spec);
      } catch (error) {
        const delay = this.pacing.elevationRetryMs[attempt];
        if (delay === undefined || dropped()) {
          console.warn('[map] elevation unavailable:', error);
          return null;
        }
        await sleep(delay);
        if (dropped()) return null;
      }
    }
  }

  private async buildFromGeometry(
    request: RegionRequest,
    spec: RegionSpec,
    geometry: PackedGeometry,
    sourceTiming: Pick<RegionTiming, 'tiles' | 'coldStart' | 'sourceMs' | 'mergeMs'>,
    extra: {
      readonly elevation?: ElevationRaster | null;
      readonly rasterGeometry?: PackedGeometry | null;
      readonly holes?: readonly TileId[];
      readonly partial?: boolean;
    } = {}
  ): Promise<MapRegion> {
    const { elevation = null, rasterGeometry = null, holes, partial } = extra;
    const queuedAt = now();
    // Cached tile promises otherwise chain region builds/renders through
    // microtasks for seconds, starving JS input and animation-frame callbacks.
    if (typeof requestAnimationFrame === 'function') {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    }
    const t2 = now();
    const cellKey = cellFieldKey(spec, request.explorationVersion);
    let cellField = this.cellFieldCache.get(cellKey);
    const cellFieldCacheHit = cellField !== undefined;
    let cellTiming: CellFieldTiming = { enumerateMs: 0, centersMs: 0, annotateMs: 0 };
    if (cellField) {
      this.cellFieldCache.delete(cellKey);
      this.cellFieldCache.set(cellKey, cellField);
    } else {
      let built;
      if (spec.cellRes === null) {
        built = {
          field: { res: H3_DISPLAY_RES, cells: [] },
          timing: { enumerateMs: 0, centersMs: 0, annotateMs: 0 },
        };
      } else {
        try {
          built = await buildCellFieldWithTimingAsync(
            this.grid,
            spec.rect,
            spec.cellRes,
            request.exploration,
            this.rollup
          );
        } catch (error) {
          if (this.last) {
            console.warn('[map] cell field failed; retaining available region:', error);
            return this.last;
          }
          throw error;
        }
      }
      cellField = built.field;
      cellTiming = built.timing;
      this.cellFieldCache.set(cellKey, cellField);
      if (this.cellFieldCache.size > CELL_FIELD_CACHE_CAPACITY) {
        const oldest = this.cellFieldCache.keys().next().value;
        if (oldest !== undefined) this.cellFieldCache.delete(oldest);
      }
    }
    const t3 = now();

    const timing: RegionTiming = {
      ...sourceTiming,
      yieldMs: t2 - queuedAt,
      cellFieldCacheHit,
      cellFieldMs: t3 - t2,
      cellEnumerateMs: cellTiming.enumerateMs,
      cellCentersMs: cellTiming.centersMs,
      cellAnnotateMs: cellTiming.annotateMs,
      totalMs: sourceTiming.sourceMs + sourceTiming.mergeMs + t3 - queuedAt,
      fetchMs: sourceTiming.sourceMs + sourceTiming.mergeMs,
      buildMs: t3 - t2,
    };

    const region: MapRegion = {
      publication: 0, // numbered by `commit` when published
      spec,
      geometry,
      ...(rasterGeometry ? { rasterGeometry } : {}),
      ...(holes && holes.length > 0 ? { holes } : {}),
      ...(partial ? { partial } : {}),
      cellField,
      places: geometry.places,
      elevation,
      explorationVersion: request.explorationVersion,
      timing,
    };

    return region;
  }
}

/**
 * Coarsest data a zoom-in preview may re-rasterize when a streamed z13 overview
 * is coming anyway (see `buildNow`).
 */
const MIN_ZOOM_PREVIEW_TILE_ZOOM = 12;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * How long a finished vector build waits for elevation that is still loading.
 * Elevation only shades parkland, so it must never hold a map hostage: past this
 * the region lands with the canopy fallback and is upgraded when relief arrives.
 */
const ELEVATION_GRACE_MS = 300;

function withDeadline<T>(promise: Promise<T | null>, ms: number): Promise<T | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(null);
      }
    );
  });
}

function now(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function cellFieldKey(spec: RegionSpec, explorationVersion: number): string {
  const { rect } = spec;
  return `${explorationVersion}|${spec.cellRes}|${rect.minX},${rect.minY},${rect.maxX},${rect.maxY}`;
}
