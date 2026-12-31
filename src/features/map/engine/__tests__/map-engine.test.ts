import { H3_DISPLAY_RES, resForZoom } from '../../core/cell-ladder';
import { createExplorationIndex } from '../../core/exploration-index';
import { createH3Grid, realH3 } from '../../core/h3-grid';
import { latLonToWorld } from '../../core/mercator';
import { computeRegionSpec, shouldPrefetchRegion } from '../../core/region';
import type { CameraState, Viewport, WorldPoint, WorldRect } from '../../core/types';
import { packGeometry, type PackedGeometry } from '../../tiles/packed-geometry';
import { EMPTY_GEOMETRY, type GeometrySource } from '../../tiles/geometry-source';
import { tileKeyOf, tilesCovering, type TileCoord } from '../../tiles/tile-math';
import { MapEngine, type MapRegion, type RegionRequest, type RegionTiming } from '../map-engine';
import type { ElevationRaster } from '../../core/terrain';

const UNIT_RECT: WorldRect = { minX: 0, minY: 0, maxX: 1, maxY: 1 };

const viewport: Viewport = { width: 100, height: 100 };
const camera: CameraState = { center: latLonToWorld({ lat: 47.6205, lon: -122.3169 }), zoom: 14 };
const grid = createH3Grid(realH3());
const dataZooms = { min: 0, max: 14 } as const;

const baseRequest: RegionRequest = {
  camera,
  viewport,
  exploration: createExplorationIndex([]),
  explorationVersion: 0,
};

/** A controllable fake source: records requests, resolves on demand. */
class FakeSource implements GeometrySource {
  requests: string[] = [];
  /** Every caller of a tile waits on it: two live builds can request the same one. */
  private pending: { key: string; resolve: (g: PackedGeometry) => void }[] = [];
  private failures = new Map<string, Error>();
  /** Keys reported as already cached by `has` (undefined ⇒ no `has` support). */
  cached?: Set<string>;
  auto = true;
  geometryFor: (tile: TileCoord) => PackedGeometry = () => EMPTY_GEOMETRY;

  failNext(key: string, error: Error) {
    this.failures.set(key, error);
  }

  has(tile: TileCoord): boolean {
    return this.cached?.has(tileKeyOf(tile.z, tile.x, tile.y)) ?? false;
  }

  getTile(tile: TileCoord): Promise<PackedGeometry> {
    const key = tileKeyOf(tile.z, tile.x, tile.y);
    this.requests.push(key);
    const failure = this.failures.get(key);
    if (failure) {
      this.failures.delete(key);
      return Promise.reject(failure);
    }
    if (this.auto) return Promise.resolve(this.geometryFor(tile));
    return new Promise((resolve) => this.pending.push({ key, resolve }));
  }

  resolveAll(geometry: PackedGeometry = EMPTY_GEOMETRY) {
    this.resolveWhere(() => true, geometry);
  }

  /** Resolve only the outstanding requests for `keys`. */
  resolveKeys(keys: readonly string[], geometry: PackedGeometry = EMPTY_GEOMETRY) {
    const wanted = new Set(keys);
    this.resolveWhere((key) => wanted.has(key), geometry);
  }

  private resolveWhere(pick: (key: string) => boolean, geometry: PackedGeometry) {
    const due = this.pending.filter((p) => pick(p.key));
    this.pending = this.pending.filter((p) => !pick(p.key));
    for (const { resolve } of due) resolve(geometry);
  }

  /** Tiles handed to prefetch, in order (deduped keys computed by the caller). */
  prefetched: string[] = [];
  async prefetch(tiles: readonly TileCoord[], signal?: AbortSignal): Promise<void> {
    for (const tile of tiles) {
      if (signal?.aborted) return;
      this.prefetched.push(tileKeyOf(tile.z, tile.x, tile.y));
    }
  }
}

/**
 * Every engine a test makes, released when the test ends: a region left with a tile that
 * never arrives retries for as long as it is the newest, which outlives the test.
 */
const engines: MapEngine[] = [];
class TestEngine extends MapEngine {
  constructor(options: ConstructorParameters<typeof MapEngine>[0]) {
    super(options);
    engines.push(this);
  }
}
afterEach(() => {
  for (const engine of engines.splice(0)) engine.release();
});

/** No waiting between partial pictures or retries: the tests step them by hand. */
const pacing = { coalesceMs: 0, pictureIntervalMs: 0, tileRetryMs: [0], elevationRetryMs: [0] };

function makeEngine(source: GeometrySource) {
  return new TestEngine({ source, grid, dataZooms, pacing });
}

/** Long enough for a partial picture to be assembled and published. */
const pictured = () => new Promise<void>((resolve) => setTimeout(resolve, 60));

/** `geometry` as the z13 overview tile of every parent of `tiles`. */
function overviewOf(tiles: readonly TileCoord[], geometry: PackedGeometry) {
  const parents = new Map<string, TileCoord>();
  for (const tile of tiles) {
    const parent = { z: 13, x: tile.x >> 1, y: tile.y >> 1 };
    parents.set(tileKeyOf(parent.z, parent.x, parent.y), parent);
  }
  return [...parents.values()].map((tile) => ({ tile, geometry }));
}

/** The tile keys a build for `c` requests. */
function keysFor(c: CameraState): string[] {
  const spec = computeRegionSpec(c, viewport, { dataZooms });
  return tilesCovering(spec.rect, spec.tileZoom).map((t) => tileKeyOf(t.z, t.x, t.y));
}
const elsewhere: CameraState = { center: [0.16, 0.357], zoom: 13 };
const further: CameraState = { center: [0.161, 0.358], zoom: 13 };

describe('MapEngine.buildRegion', () => {
  afterEach(() => jest.restoreAllMocks());

  it('paints a streamed remote coarse stage before the detailed tiles finish', async () => {
    const source = new FakeSource();
    source.auto = false;
    let resolvePreview!: (geometry: PackedGeometry) => void;
    const coarse = new Promise<PackedGeometry>((resolve) => {
      resolvePreview = resolve;
    });
    const engine = makeEngine({
      getTile: (tile) => source.getTile(tile),
      getPreview: async (tiles, onStage) => {
        const geometry = await coarse;
        await onStage({ tileZoom: 13, part: 'full' }, overviewOf(tiles, geometry));
      },
    });
    const destination = { ...baseRequest, camera: { center: [0.6, 0.4] as WorldPoint, zoom: 18 } };
    let publish!: (region: MapRegion) => void;
    const published = new Promise<MapRegion>((resolve) => {
      publish = resolve;
    });
    let complete = false;
    const detail = engine.buildRegion(destination, undefined, publish).then((built) => {
      complete = true;
      return built;
    });
    resolvePreview(EMPTY_GEOMETRY);
    const preview = await published;
    expect(complete).toBe(false);
    expect(preview.spec.tileZoom).toBe(13);
    expect(preview.spec.zoom).toBe(18);
    expect(engine.lastRegion).toBe(preview);
    source.resolveAll();
    const final = await detail;
    expect(final!.spec.tileZoom).toBe(14);
    expect(final!.publication).toBeGreaterThan(preview.publication);
  });

  it('draws the full z14 tile from its structure stage, which already had every pixel', async () => {
    const structure = packGeometry({
      streets: [],
      transit: [],
      rivers: [],
      water: [],
      parks: [],
      places: [],
    });
    let streamed!: () => void;
    const stagesDone = new Promise<void>((resolve) => (streamed = resolve));
    const engine = makeEngine({
      // The full tiles land after both stages, as they do on the wire.
      getTile: () => stagesDone.then(() => EMPTY_GEOMETRY),
      getPreview: async (tiles, onStage) => {
        await onStage({ tileZoom: 13, part: 'full' }, overviewOf(tiles, EMPTY_GEOMETRY));
        await pictured();
        await onStage(
          { tileZoom: 14, part: 'structure' },
          tiles.map((tile) => ({ tile, geometry: structure }))
        );
        await pictured();
        streamed();
      },
    });
    const previews: MapRegion[] = [];
    const destination = { ...baseRequest, camera: { center: [0.6, 0.4] as WorldPoint, zoom: 18 } };
    const final = (await engine.buildRegion(destination, undefined, (r) => previews.push(r)))!;
    expect(previews.map((p) => p.spec.tileZoom)).toEqual([13, 14]);
    expect(previews.every((p) => p.partial)).toBe(true);
    // Whole tiles now: drawn from those, and no longer marked as still loading.
    expect(final.rasterGeometry).toBeUndefined();
    expect(final.partial).toBeUndefined();
    expect(final.holes).toBeUndefined();
  });

  it('draws a ground-first stream as ground, then with buildings, then whole', async () => {
    const tagged = (name: string) => ({ ...EMPTY_GEOMETRY, places: [{ name } as never] });
    let streamed!: () => void;
    const stagesDone = new Promise<void>((resolve) => (streamed = resolve));
    const engine = makeEngine({
      getTile: () => stagesDone.then(() => tagged('whole')),
      getPreview: async (tiles, onStage) => {
        await onStage({ tileZoom: 13, part: 'ground' }, overviewOf(tiles, EMPTY_GEOMETRY));
        await pictured();
        await onStage(
          { tileZoom: 14, part: 'ground' },
          tiles.map((tile) => ({ tile, geometry: tagged('ground') }))
        );
        await pictured();
        await onStage(
          { tileZoom: 14, part: 'buildings' },
          tiles.map((tile) => ({ tile, geometry: tagged('built') }))
        );
        await pictured();
        streamed();
      },
    });
    const previews: MapRegion[] = [];
    const destination = { ...baseRequest, camera: { center: [0.6, 0.4] as WorldPoint, zoom: 18 } };
    const final = (await engine.buildRegion(destination, undefined, (r) => previews.push(r)))!;
    const names = (r: MapRegion) => [...new Set(r.places.map((p) => p.name))];
    // The buildings are a new picture of the same tiles, not a repeat of the ground.
    expect(previews.map((p) => [p.spec.tileZoom, ...names(p)])).toEqual([
      [13],
      [14, 'ground'],
      [14, 'built'],
    ]);
    expect(names(final)).toEqual(['whole']);
    expect(final.partial).toBeUndefined();
  });

  it('skips a zoom preview of far coarser data when the stream brings its own overview', async () => {
    const source = new FakeSource();
    const engine = new TestEngine({
      source: {
        getTile: (tile) => source.getTile(tile),
        has: () => false,
        getPreview: async () => {},
      },
      grid,
      dataZooms,
    });
    await engine.buildRegion({ ...baseRequest, camera: { ...camera, zoom: 11 } });
    const previews: MapRegion[] = [];
    await engine.buildRegion({ ...baseRequest, camera: { ...camera, zoom: 18 } }, undefined, (r) =>
      previews.push(r)
    );
    expect(previews).toEqual([]);
  });

  it('yields cached region work to a frame instead of chaining it through microtasks', async () => {
    let frame!: FrameRequestCallback;
    let scheduled!: () => void;
    const frameReady = new Promise<void>((resolve) => {
      scheduled = resolve;
    });
    jest.spyOn(global, 'requestAnimationFrame').mockImplementation((callback) => {
      frame = callback;
      scheduled();
      return 1;
    });
    const cellsInRectAsync = jest.fn(grid.cellsInRectAsync);
    const source = new FakeSource();
    const engine = new TestEngine({ source, grid: { ...grid, cellsInRectAsync }, dataZooms });
    const pending = engine.buildRegion(baseRequest);
    await frameReady;
    expect(source.requests.length).toBeGreaterThan(0);
    expect(cellsInRectAsync).not.toHaveBeenCalled();
    expect(engine.lastRegion).toBeNull();

    frame(16);
    const built = await pending;
    expect(cellsInRectAsync).toHaveBeenCalledTimes(1);
    expect(built).toBe(engine.lastRegion);
    expect(built!.timing.yieldMs).toBeGreaterThanOrEqual(0);
  });

  it('re-rasterizes covered vectors at z18 before the detail download completes', async () => {
    const source = new FakeSource();
    const engine = makeEngine(source);
    const coarse = await engine.buildRegion({ ...baseRequest, camera: { ...camera, zoom: 13 } });
    source.auto = false;
    const target = { ...baseRequest, camera: { ...camera, zoom: 18 } };
    let publishPreview!: (region: MapRegion) => void;
    const previewReady = new Promise<MapRegion>((resolve) => {
      publishPreview = resolve;
    });
    const detail = engine.buildRegion(target, undefined, publishPreview);
    const preview = await previewReady;
    expect(preview.spec.zoom).toBe(18);
    expect(preview.spec.tileZoom).toBe(12);
    expect(preview.publication).toBeGreaterThan(coarse!.publication);
    expect(preview.geometry).toBe(coarse!.geometry);
    expect(shouldPrefetchRegion(preview.spec, target.camera, viewport, dataZooms)).toBe(true);
    expect(preview.spec.rect).toEqual(
      computeRegionSpec(target.camera, viewport, { dataZooms }).rect
    );

    source.resolveAll();
    const full = await detail;
    expect(full!.spec.zoom).toBe(18);
    expect(full!.spec.tileZoom).toBe(14);
    expect(full!.publication).toBeGreaterThan(preview.publication);
    expect(full!.cellField).toBe(preview.cellField);
    expect(shouldPrefetchRegion(full!.spec, target.camera, viewport, dataZooms)).toBe(false);
  });

  it('keeps the sharp preview when no detail tile arrives, and retries detail later', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const source = new FakeSource();
    const engine = makeEngine(source);
    await engine.buildRegion({ ...baseRequest, camera: { ...camera, zoom: 13 } });
    const target = { ...baseRequest, camera: { ...camera, zoom: 18 } };
    const spec = computeRegionSpec(target.camera, viewport, { dataZooms });
    for (const tile of tilesCovering(spec.rect, spec.tileZoom)) {
      source.failNext(tileKeyOf(tile.z, tile.x, tile.y), new Error('detail timeout'));
    }
    const preview = jest.fn();
    const degraded = await engine.buildRegion(target, undefined, preview);
    expect(degraded).toBe(preview.mock.calls[0][0]);
    expect(degraded!.spec).toMatchObject({ zoom: 18, tileZoom: 12 });
    expect(warn).toHaveBeenCalled();
    const recovered = await engine.buildRegion(target);
    expect(recovered!.spec).toMatchObject({ zoom: 18, tileZoom: 14 });
  });

  it('does not build an extra preview when all detailed tiles are already cached', async () => {
    const source = new FakeSource();
    const engine = makeEngine(source);
    await engine.buildRegion(baseRequest);
    const target = { ...baseRequest, camera: { ...camera, zoom: 18 } };
    const spec = computeRegionSpec(target.camera, viewport, { dataZooms });
    source.cached = new Set(
      tilesCovering(spec.rect, spec.tileZoom).map((tile) => tileKeyOf(tile.z, tile.x, tile.y))
    );
    const preview = jest.fn();
    await engine.buildRegion(target, undefined, preview);
    expect(preview).not.toHaveBeenCalled();
  });

  it('never labels uncovered ground as a zoom preview', async () => {
    const source = new FakeSource();
    const engine = makeEngine(source);
    await engine.buildRegion(baseRequest);
    const preview = jest.fn();
    await engine.buildRegion(
      {
        ...baseRequest,
        camera: { center: [0.8, 0.4], zoom: 18 },
      },
      undefined,
      preview
    );
    expect(preview).not.toHaveBeenCalled();
  });

  it('fetches exactly the tiles covering the region at its selected data zoom', async () => {
    const source = new FakeSource();
    const engine = makeEngine(source);
    await engine.buildRegion(baseRequest);

    const spec = computeRegionSpec(camera, viewport, { dataZooms });
    const expected = tilesCovering(spec.rect, spec.tileZoom).map((t) => tileKeyOf(t.z, t.x, t.y));
    expect(source.requests.sort()).toEqual(expected.sort());
    expect(expected.length).toBeGreaterThan(0);
  });

  it('uses the same source for coarse globe geometry', async () => {
    const source = new FakeSource();
    const engine = makeEngine(source);
    const coarseRequest = {
      ...baseRequest,
      camera: { ...camera, zoom: 4 },
    };
    await engine.buildRegion(coarseRequest);

    const spec = computeRegionSpec(coarseRequest.camera, viewport, { dataZooms });
    expect(spec.tileZoom).toBe(3);
    const expected = tilesCovering(spec.rect, spec.tileZoom).map((t) => tileKeyOf(t.z, t.x, t.y));
    expect(source.requests.sort()).toEqual(expected.sort());
  });

  it('builds the fixed-resolution cell field and passes places through', async () => {
    const source = new FakeSource();
    source.geometryFor = () => ({
      ...EMPTY_GEOMETRY,
      places: [{ name: 'Regionville', world: camera.center, kind: 'suburb' }],
    });

    const engine = makeEngine(source);

    const region = await engine.buildRegion(baseRequest);
    expect(region).not.toBeNull();
    expect(region!.geometry).toBeDefined();
    expect(region!.cellField.res).toBe(resForZoom(camera.zoom));
    expect(region!.cellField.cells.length).toBeGreaterThan(0);
    expect(region!.places.some((p) => p.name === 'Regionville')).toBe(true);
    expect(engine.lastRegion).toBe(region);
  });

  it('skips cell enumeration below the exploration render threshold', async () => {
    const source = new FakeSource();
    const engine = makeEngine(source);
    const region = await engine.buildRegion({
      ...baseRequest,
      camera: { ...camera, zoom: 4 },
    });

    expect(region?.spec.cellRes).toBeNull();
    expect(region?.cellField.cells).toEqual([]);
    expect(region?.timing.cellEnumerateMs).toBe(0);
  });

  it('reports source, merge, cell-field, and total build timings', async () => {
    const source = new FakeSource();
    const timings: RegionTiming[] = [];
    const engine = new TestEngine({
      source,
      grid,
      dataZooms,
      onTiming: (timing) => timings.push(timing),
    });

    const region = await engine.buildRegion(baseRequest);
    expect(timings).toHaveLength(1);
    expect(region?.timing).toBe(timings[0]);
    expect(timings[0]).toMatchObject({
      tiles: expect.any(Number),
      coldStart: true,
      cellFieldCacheHit: false,
      sourceMs: expect.any(Number),
      mergeMs: expect.any(Number),
      yieldMs: expect.any(Number),
      cellFieldMs: expect.any(Number),
      cellEnumerateMs: expect.any(Number),
      cellCentersMs: expect.any(Number),
      cellAnnotateMs: expect.any(Number),
      totalMs: expect.any(Number),
    });

    expect(timings[0].fetchMs).toBeCloseTo(timings[0].sourceMs + timings[0].mergeMs, 6);
    expect(timings[0].buildMs).toBe(timings[0].cellFieldMs);
    expect(timings[0].totalMs).toBeCloseTo(
      timings[0].sourceMs + timings[0].mergeMs + timings[0].yieldMs + timings[0].cellFieldMs,
      6
    );
  });

  it('reuses an exact cell field for the same exploration revision', async () => {
    const source = new FakeSource();
    const timings: RegionTiming[] = [];
    const engine = new TestEngine({
      source,
      grid,
      dataZooms,
      onTiming: (timing) => timings.push(timing),
    });

    const first = await engine.buildRegion(baseRequest);
    const second = await engine.buildRegion(baseRequest);

    expect(first?.cellField).toBe(second?.cellField);
    expect(timings.map((timing) => timing.cellFieldCacheHit)).toEqual([false, true]);
  });

  it('rebuilds the cell field when exploration advances', async () => {
    const source = new FakeSource();
    const engine = makeEngine(source);
    const exploration = createExplorationIndex([]);
    const first = await engine.buildRegion({ ...baseRequest, exploration });
    exploration.add(grid.cellAt(camera.center, H3_DISPLAY_RES));
    const second = await engine.buildRegion({
      ...baseRequest,
      exploration,
      explorationVersion: 1,
    });

    expect(first?.cellField).not.toBe(second?.cellField);
    expect(second?.cellField.cells.some((cell) => cell.fraction > 0)).toBe(true);
    expect(second?.timing.cellFieldCacheHit).toBe(false);
  });

  it('marks exploration in the cell field', async () => {
    const source = new FakeSource();
    const engine = makeEngine(source);
    const home = grid.cellAt(camera.center, H3_DISPLAY_RES);
    const region = await engine.buildRegion({
      ...baseRequest,
      exploration: createExplorationIndex([home]),
    });

    const cell = region!.cellField.cells.find((c) => c.cell === home);
    expect(cell).toBeDefined();
    expect(cell!.fraction).toBe(1); // discovered
    expect(cell!.frontier).toBe(true); // lone cell → frontier
    expect(region!.cellField.cells.filter((c) => c.fraction > 0)).toHaveLength(1);
  });

  it('starts a newer request at once instead of queueing it behind a build on the network', async () => {
    const source = new FakeSource();
    source.auto = false;
    const engine = makeEngine(source);

    const stuck = engine.buildRegion(baseRequest); // its tiles never arrive
    const next = engine.buildRegion({ ...baseRequest, camera: elsewhere });
    for (const key of keysFor(elsewhere)) expect(source.requests).toContain(key);

    source.resolveKeys(keysFor(elsewhere));
    const built = await next;
    expect(built).not.toBeNull();
    expect(engine.lastRegion).toBe(built);
    // The older camera landing now would step the map backwards.
    await expect(stuck).resolves.toBeNull();
  });

  it('still lands the older build when it finishes first', async () => {
    const source = new FakeSource();
    source.auto = false;
    const engine = makeEngine(source);

    const first = engine.buildRegion(baseRequest);
    const second = engine.buildRegion({ ...baseRequest, camera: elsewhere });

    source.resolveKeys(keysFor(camera));
    const builtFirst = await first;
    expect(builtFirst).not.toBeNull();
    expect(engine.lastRegion).toBe(builtFirst);

    source.resolveAll();
    const builtSecond = await second;
    expect(builtSecond).not.toBeNull();
    expect(builtSecond!.publication).toBeGreaterThan(builtFirst!.publication);
    expect(engine.lastRegion).toBe(builtSecond);
  });

  it('a newer request replaces the newest build, never the oldest', async () => {
    const source = new FakeSource();
    source.auto = false;
    const engine = makeEngine(source);

    const first = engine.buildRegion(baseRequest); // the head: always lands
    const second = engine.buildRegion({ ...baseRequest, camera: elsewhere });
    const third = engine.buildRegion({ ...baseRequest, camera: further }); // replaces second

    await expect(second).resolves.toBeNull();

    source.resolveKeys(keysFor(camera));
    expect(await first).not.toBeNull();

    source.resolveAll();
    const builtThird = await third;
    expect(builtThird).not.toBeNull();
    expect(engine.lastRegion).toBe(builtThird);
  });

  it.each([10, 15])('joins a live build covering the camera at z%s', async (zoom) => {
    const source = new FakeSource();
    source.auto = false;
    const timings: RegionTiming[] = [];
    const engine = new TestEngine({
      source,
      grid,
      dataZooms,
      onTiming: (timing) => timings.push(timing),
    });
    const at = { ...baseRequest, camera: { ...camera, zoom } };
    const spec = computeRegionSpec(at.camera, viewport, { dataZooms });

    const first = engine.buildRegion(at);
    const coveredQueued = engine.buildRegion(at);
    source.resolveAll();

    const built = await first;
    await expect(coveredQueued).resolves.toBe(built);
    expect(timings).toHaveLength(1);
    expect(source.requests).toHaveLength(tilesCovering(spec.rect, spec.tileZoom).length);
  });

  it('does not join a build of an older exploration revision', async () => {
    const source = new FakeSource();
    source.auto = false;
    const engine = makeEngine(source);
    const home = grid.cellAt(camera.center, H3_DISPLAY_RES);

    const first = engine.buildRegion(baseRequest);
    const updated = engine.buildRegion({
      ...baseRequest,
      exploration: createExplorationIndex([home]),
      explorationVersion: 1,
    });
    source.resolveAll();
    await first;
    source.resolveAll();

    const built = await updated;
    expect(built?.explorationVersion).toBe(1);
    expect(built?.cellField.cells.some((cell) => cell.fraction > 0)).toBe(true);
  });

  it('degrades to the last good region when every fetch fails', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const source = new FakeSource();
    const engine = makeEngine(source);

    const good = await engine.buildRegion(baseRequest);
    expect(good).not.toBeNull();

    const moved = { ...camera, zoom: 14.4 };
    for (const key of keysFor(moved)) source.failNext(key, new Error('network down'));
    const degraded = await engine.buildRegion({ ...baseRequest, camera: moved });
    expect(degraded).toBe(good);
    expect(warn).toHaveBeenCalled();
  });

  it('rethrows a fetch failure when nothing landed and there is no region to fall back to', async () => {
    const source = new FakeSource();
    const engine = makeEngine(source);
    for (const key of keysFor(camera)) source.failNext(key, new Error('boom'));

    await expect(engine.buildRegion(baseRequest)).rejects.toThrow('boom');
    expect(engine.lastRegion).toBeNull();
  });

  it('draws the tiles that landed around one that failed, and fills it in when a retry lands', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    const source = new FakeSource();
    const engine = makeEngine(source);
    const keys = keysFor(camera);
    expect(keys.length).toBeGreaterThan(1);
    const spec = computeRegionSpec(camera, viewport, { dataZooms });
    const lost = tilesCovering(spec.rect, spec.tileZoom)[0];
    source.failNext(keys[0], new Error('503'));

    const published: MapRegion[] = [];
    const built = (await engine.buildRegion(baseRequest, undefined, (r) => published.push(r)))!;
    // One tile failing used to fail the region: every tile that had landed was thrown away.
    expect(built.spec.tileZoom).toBe(spec.tileZoom);
    expect(built.holes).toEqual([[lost.z, lost.x, lost.y]]);
    expect(built.partial).toBe(true);

    // The engine asks for the missing tile again on its own; the caller does nothing.
    await pictured();
    const filled = published.at(-1)!;
    expect(filled.publication).toBeGreaterThan(built.publication);
    expect(filled.holes).toBeUndefined();
    expect(filled.partial).toBeUndefined();
    expect(engine.lastRegion).toBe(filled);
    expect(source.requests.filter((key) => key === keys[0])).toHaveLength(2);
  });

  it('stops retrying a missing tile once a newer region has replaced this one', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    const source = new FakeSource();
    const engine = makeEngine(source);
    const keys = keysFor(camera);
    // Fails on the first try and on the retry that would follow.
    source.failNext(keys[0], new Error('503'));
    const listener = jest.fn();
    const built = (await engine.buildRegion(baseRequest, undefined, listener))!;
    expect(built.partial).toBe(true);
    await engine.buildRegion({ ...baseRequest, camera: elsewhere });
    const asked = source.requests.filter((key) => key === keys[0]).length;
    await pictured();
    expect(source.requests.filter((key) => key === keys[0])).toHaveLength(asked);
    expect(listener).not.toHaveBeenCalled();
  });

  it('says which tiles it wants when it builds a region, and again when it retries one', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    const source = new FakeSource();
    const keys = keysFor(camera);
    const wanted: string[][] = [];
    let asked = 0;
    const engine = makeEngine({
      getTile: (tile) => {
        const key = tileKeyOf(tile.z, tile.x, tile.y);
        // Said before anything is asked for: a download for it may be waiting for a slot.
        if (asked++ === 0) expect(wanted).toHaveLength(1);
        if (key === keys[0] && wanted.length === 1) return Promise.reject(new Error('503'));
        return source.getTile(tile);
      },
      has: () => false,
      want: (tiles) => wanted.push(tiles.map((t) => tileKeyOf(t.z, t.x, t.y))),
    });
    const built = (await engine.buildRegion(baseRequest, undefined, () => {}))!;
    expect(built.partial).toBe(true);
    expect(wanted).toEqual([keys]);
    await pictured();
    // The retry wants the whole region again, not the missing tile alone: the region's
    // other downloads must not be the ones that make room for it.
    expect(wanted).toEqual([keys, keys]);
  });

  it('stops retrying a missing tile once the map that owns the engine is gone', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    const source = new FakeSource();
    const keys = keysFor(camera);
    const getTile = source.getTile.bind(source);
    // A tile that never arrives: every try fails.
    source.getTile = (tile) => {
      if (tileKeyOf(tile.z, tile.x, tile.y) !== keys[0]) return getTile(tile);
      source.requests.push(keys[0]);
      return Promise.reject(new Error('503'));
    };
    const asked = () => source.requests.filter((key) => key === keys[0]).length;
    const engine = makeEngine(source);
    const built = (await engine.buildRegion(baseRequest, undefined, () => {}))!;
    expect(built.partial).toBe(true);
    await pictured();
    // Nothing replaced the region, so it was still trying, and would for good.
    const before = asked();
    expect(before).toBeGreaterThan(2);
    engine.release();
    await pictured();
    expect(asked()).toBe(before);
    // The engine is not broken by it: a build asked for afterwards runs.
    expect(await engine.buildRegion({ ...baseRequest, camera: elsewhere })).not.toBeNull();
  });

  it('shows the tiles that have landed while the rest are still on the wire', async () => {
    const source = new FakeSource();
    source.auto = false;
    const engine = makeEngine(source);
    const keys = keysFor(camera);
    expect(keys.length).toBeGreaterThan(1);
    const published: MapRegion[] = [];
    let done = false;
    const building = engine
      .buildRegion(baseRequest, undefined, (r) => published.push(r))
      .then((r) => {
        done = true;
        return r;
      });
    source.resolveKeys([keys[0]]);
    await pictured();
    // A build used to wait for its slowest tile before drawing any of them.
    expect(done).toBe(false);
    expect(published).toHaveLength(1);
    expect(published[0].partial).toBe(true);
    expect(published[0].holes).toHaveLength(keys.length - 1);
    source.resolveAll();
    const final = (await building)!;
    expect(final.holes).toBeUndefined();
    expect(final.partial).toBeUndefined();
    expect(final.publication).toBeGreaterThan(published[0].publication);
  });

  it('draws one bundle of a street-zoom region from its structure stage beside the overview of the rest', async () => {
    const source = new FakeSource();
    source.auto = false;
    const target = { ...baseRequest, camera: { center: [0.6, 0.4] as WorldPoint, zoom: 18 } };
    const spec = computeRegionSpec(target.camera, viewport, { dataZooms });
    const tiles = tilesCovering(spec.rect, spec.tileZoom);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const engine = makeEngine({
      getTile: (tile) => source.getTile(tile),
      has: () => false,
      getPreview: async (wanted, onStage) => {
        // The overview of every parent, then the structure part of the first tile only:
        // the bundle the others are in has not got that far.
        await onStage({ tileZoom: 13, part: 'full' }, overviewOf(wanted, EMPTY_GEOMETRY));
        await pictured();
        await onStage({ tileZoom: 14, part: 'structure' }, [
          { tile: wanted[0], geometry: EMPTY_GEOMETRY },
        ]);
        await held;
      },
    });
    const published: MapRegion[] = [];
    const building = engine.buildRegion(target, undefined, (r) => published.push(r));
    await pictured();
    await pictured();
    expect(published[0].spec.tileZoom).toBe(13);
    expect(published[0].holes).toBeUndefined();
    if (tiles.length > 1) {
      // A parent whose children are not all in stays on its overview tile, whole.
      expect(published.at(-1)!.holes).toBeUndefined();
    }
    release();
    source.resolveAll();
    expect((await building)!.spec.tileZoom).toBe(14);
  });

  it('draws from whole tiles once a retry has filled the last hole', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    /** A one-tile geometry that can be told apart by `key`, as a Rust-held decode is. */
    const keyed = (key: number): PackedGeometry =>
      ({
        parts: [{ native: { key, restore: async () => {} } }],
        places: [],
      }) as unknown as PackedGeometry;
    const drawnFrom = (g: PackedGeometry | null | undefined) =>
      g?.parts.map((part) => part.native!.key) ?? null;
    const target = { ...baseRequest, camera: { center: [0.6, 0.4] as WorldPoint, zoom: 18 } };
    const spec = computeRegionSpec(target.camera, viewport, { dataZooms });
    const tiles = tilesCovering(spec.rect, spec.tileZoom);
    const indexOf = (tile: TileCoord) =>
      tiles.findIndex((t) => t.x === tile.x && t.y === tile.y && t.z === tile.z);
    let failing = true;
    const engine = makeEngine({
      // Whole tiles are keyed 100 and up, and the first is missing on the first try.
      getTile: (tile) =>
        indexOf(tile) === 0 && failing
          ? Promise.reject(new Error('503'))
          : Promise.resolve(keyed(100 + indexOf(tile))),
      has: () => false,
      // Every tile's ground and buildings come ahead of it, keyed 1 and up.
      getPreview: async (wanted, onStage) => {
        await onStage(
          { tileZoom: 14, part: 'buildings' },
          wanted.map((tile) => ({ tile, geometry: keyed(1 + indexOf(tile)) }))
        );
      },
    });
    const published: MapRegion[] = [];
    const built = (await engine.buildRegion(target, undefined, (r) => published.push(r)))!;
    expect(built.partial).toBe(true);
    failing = false;
    await pictured();
    await pictured();
    const whole = published.at(-1)!;
    expect(whole.partial).toBeFalsy();
    expect(drawnFrom(whole.geometry)).toEqual(tiles.map((_, index) => 100 + index));
    // The stage decodes are let go as soon as the region is whole. A picture that still
    // named them was drawn from keys Rust no longer held.
    expect(whole.rasterGeometry ?? null).toBeNull();
  });

  it('degrades to the last good region when cell-field construction fails', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    let failCells = false;
    const flakyGrid = {
      ...grid,
      cellsInRectAsync: (rect: WorldRect, resolution: number) =>
        failCells
          ? Promise.reject(new Error('h3 unavailable'))
          : grid.cellsInRectAsync(rect, resolution),
    };
    const source = new FakeSource();
    const engine = new TestEngine({ source, grid: flakyGrid, dataZooms });
    const good = await engine.buildRegion(baseRequest);
    failCells = true;

    const degraded = await engine.buildRegion({
      ...baseRequest,
      camera: { ...camera, zoom: 13 },
    });
    expect(degraded).toBe(good);
    expect(warn).toHaveBeenCalled();
  });
});

describe('MapEngine build progress', () => {
  const specOf = (c: CameraState = camera) => computeRegionSpec(c, viewport, { dataZooms });
  const tileKeys = (c: CameraState = camera) => {
    const spec = specOf(c);
    return tilesCovering(spec.rect, spec.tileZoom).map((t) => tileKeyOf(t.z, t.x, t.y));
  };

  it('emits an initial 0/total then one step per landed tile', async () => {
    const source = new FakeSource();
    const engine = makeEngine(source);
    const total = tileKeys().length;
    const progress: number[] = [];

    await engine.buildRegion(baseRequest, (p) => {
      expect(p.total).toBe(total);
      expect(p.rect).toEqual(specOf().rect);
      progress.push(p.loaded);
    });

    expect(progress[0]).toBe(0);
    expect(progress[progress.length - 1]).toBe(total);
    // Monotonic non-decreasing, one emission per tile plus the initial.
    expect(progress).toHaveLength(total + 1);
    for (let i = 1; i < progress.length; i++) expect(progress[i]).toBeGreaterThan(progress[i - 1]);
  });

  it('reports coldStart when a tile is not cached, warm when all are', async () => {
    const source = new FakeSource();
    const engine = makeEngine(source);

    let cold: boolean | null = null;
    await engine.buildRegion(baseRequest, (p) => {
      cold = p.coldStart;
    });
    expect(cold).toBe(true); // nothing cached yet

    // Mark every tile of the region as cached → the next build is warm.
    source.cached = new Set(tileKeys());
    cold = null;
    await engine.buildRegion(baseRequest, (p) => {
      cold = p.coldStart;
    });
    expect(cold).toBe(false);
  });

  it('is cold when only some tiles are cached (a partial warm still reveals)', async () => {
    const source = new FakeSource();
    const engine = makeEngine(source);
    // A wide viewport spans many tiles, so "all but one cached" is a real case.
    const wideViewport: Viewport = { width: 800, height: 800 };
    const wideRequest = { ...baseRequest, viewport: wideViewport };
    const spec = computeRegionSpec(camera, wideViewport, { dataZooms });
    const keys = tilesCovering(spec.rect, spec.tileZoom).map((t) => tileKeyOf(t.z, t.x, t.y));
    expect(keys.length).toBeGreaterThan(1);
    source.cached = new Set(keys.slice(1)); // all but the first

    let cold: boolean | null = null;
    await engine.buildRegion(wideRequest, (p) => {
      cold = p.coldStart;
    });
    expect(cold).toBe(true);
  });

  it('stops emitting progress for a request replaced before it lands', async () => {
    const source = new FakeSource();
    source.auto = false;
    const engine = makeEngine(source);

    const first = engine.buildRegion(baseRequest); // in flight
    const secondProgress: number[] = [];
    const second = engine.buildRegion(
      { ...baseRequest, camera: { center: [0.16, 0.357], zoom: 13 } },
      (p) => secondProgress.push(p.loaded)
    );
    const third = engine.buildRegion({
      ...baseRequest,
      camera: { center: [0.161, 0.358], zoom: 13 },
    }); // replaces second

    await expect(second).resolves.toBeNull();
    expect(secondProgress).toEqual([0]); // the start, and nothing after
    source.resolveAll();
    await first;
    source.resolveAll();
    await third;
    expect(secondProgress).toEqual([0]);
  });

  it('replays the current progress to a caller who joins mid-build', async () => {
    const source = new FakeSource();
    source.auto = false;
    const engine = makeEngine(source);

    const first = engine.buildRegion(baseRequest);
    const seen: number[] = [];
    const joined = engine.buildRegion(baseRequest, (p) => seen.push(p.total));
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBe(keysFor(camera).length);
    source.resolveAll();
    expect(await joined).toBe(await first);
  });
});

describe('MapEngine.prefetchPoints', () => {
  const farFriend: WorldPoint = latLonToWorld({ lat: 40.7128, lon: -74.006 }); // NYC
  const nearFriend: WorldPoint = latLonToWorld({ lat: 47.63, lon: -122.34 }); // near Seattle

  it('warms the tiles covering each friend location at the current zoom', async () => {
    const source = new FakeSource();
    const engine = makeEngine(source);
    await engine.prefetchPoints([farFriend], camera.zoom, viewport);

    const spec = computeRegionSpec({ center: farFriend, zoom: camera.zoom }, viewport, {
      dataZooms,
    });
    const expected = tilesCovering(spec.rect, spec.tileZoom).map((t) => tileKeyOf(t.z, t.x, t.y));
    expect(expected.length).toBeGreaterThan(0);
    expect(source.prefetched.sort()).toEqual(expected.sort());
  });

  it('holds idle warming until the region on screen has finished downloading', async () => {
    const source = new FakeSource();
    source.auto = false;
    const engine = makeEngine(source);
    const building = engine.buildRegion(baseRequest);
    const warming = engine.prefetchAround(camera, viewport);
    await pictured();
    // The camera is still, and the view's own tiles are still on the wire.
    expect(source.prefetched).toHaveLength(0);
    source.resolveAll();
    await building;
    await warming;
    expect(source.prefetched.length).toBeGreaterThan(0);
  });

  it('does not warm at all when cancelled while it waited for the build', async () => {
    const source = new FakeSource();
    source.auto = false;
    const engine = makeEngine(source);
    const building = engine.buildRegion(baseRequest);
    const controller = new AbortController();
    const warming = engine.prefetchAround(camera, viewport, controller.signal);
    controller.abort();
    await warming;
    source.resolveAll();
    await building;
    expect(source.prefetched).toHaveLength(0);
  });

  it('dedupes tiles shared by overlapping friend points', async () => {
    const source = new FakeSource();
    const engine = makeEngine(source);
    // Two points at the same location must not warm the same tile twice.
    await engine.prefetchPoints([nearFriend, nearFriend], camera.zoom, viewport);
    expect(source.prefetched.length).toBe(new Set(source.prefetched).size);
  });

  it('is a no-op for an empty point list', async () => {
    const source = new FakeSource();
    const engine = makeEngine(source);
    await engine.prefetchPoints([], camera.zoom, viewport);
    expect(source.prefetched).toHaveLength(0);
  });

  it('does nothing when the source cannot prefetch', async () => {
    const noPrefetch: GeometrySource = { getTile: () => Promise.resolve(EMPTY_GEOMETRY) };
    const engine = makeEngine(noPrefetch);
    await expect(
      engine.prefetchPoints([nearFriend], camera.zoom, viewport)
    ).resolves.toBeUndefined();
  });

  it('stops early once the signal aborts', async () => {
    const source = new FakeSource();
    const engine = makeEngine(source);
    const controller = new AbortController();
    controller.abort();
    await engine.prefetchPoints([nearFriend, farFriend], camera.zoom, viewport, controller.signal);
    expect(source.prefetched).toHaveLength(0);
  });
});

describe('MapEngine elevation', () => {
  it('retains known relief on a pan and still upgrades when the new raster arrives', async () => {
    jest.useFakeTimers({ doNotFake: ['requestAnimationFrame', 'performance'] });
    try {
      const old = { width: 1, height: 1, metres: new Float32Array([2000]), rect: UNIT_RECT };
      const fresh = { ...old, metres: new Float32Array([2100]) };
      let land!: (raster: ElevationRaster) => void;
      let calls = 0;
      const engine = new TestEngine({
        source: new FakeSource(),
        elevation: {
          elevationFor: () =>
            ++calls === 1
              ? Promise.resolve(old)
              : new Promise((resolve) => {
                  land = resolve;
                }),
        },
        grid,
        dataZooms,
      });
      const initial = engine.buildRegion(baseRequest);
      await jest.advanceTimersByTimeAsync(100);
      await initial;
      const previews: MapRegion[] = [];
      const moved = engine.buildRegion(
        {
          ...baseRequest,
          camera: { ...camera, center: [camera.center[0] + 0.001, camera.center[1]] },
        },
        undefined,
        (region) => previews.push(region)
      );
      await jest.advanceTimersByTimeAsync(5000);
      const region = (await moved)!;
      expect(region.elevation).toBe(old);
      land(fresh);
      await jest.advanceTimersByTimeAsync(100);
      expect(previews.at(-1)?.elevation).toBe(fresh);
      expect(previews.at(-1)?.publication).toBeGreaterThan(region.publication);
    } finally {
      jest.useRealTimers();
    }
  });

  it('neither waits nor redraws for relief the raster in hand already holds', async () => {
    jest.useFakeTimers({ doNotFake: ['requestAnimationFrame', 'performance'] });
    try {
      // DEM z12 is the finest there is: every camera from z13 up reads the same pixels.
      const held = {
        width: 1,
        height: 1,
        metres: new Float32Array([2000]),
        rect: UNIT_RECT,
        zoom: 12,
      };
      let land!: (raster: ElevationRaster) => void;
      let calls = 0;
      const engine = new TestEngine({
        source: new FakeSource(),
        elevation: {
          elevationFor: () =>
            ++calls === 1 ? Promise.resolve(held) : new Promise((resolve) => (land = resolve)),
        },
        grid,
        dataZooms,
      });
      const first = engine.buildRegion(baseRequest);
      await jest.advanceTimersByTimeAsync(100);
      await first;
      const previews: MapRegion[] = [];
      let closer: MapRegion | null = null;
      void engine
        .buildRegion({ ...baseRequest, camera: { ...camera, zoom: 15 } }, undefined, (region) =>
          previews.push(region)
        )
        .then((region) => (closer = region));
      // Well inside the time a region gives relief that is still on its way.
      await jest.advanceTimersByTimeAsync(100);
      expect(closer).toMatchObject({ elevation: held, spec: { zoom: 15 } });
      const drawn = previews.length;
      land({ ...held });
      await jest.advanceTimersByTimeAsync(1000);
      expect(previews).toHaveLength(drawn);
      expect(engine.lastRegion).toBe(closer);
    } finally {
      jest.useRealTimers();
    }
  });

  it('carries the elevation for the built spec on the region', async () => {
    const raster = { width: 1, height: 1, metres: new Float32Array([420]), rect: UNIT_RECT };
    const elevationFor = jest.fn(async () => raster);
    const engine = new TestEngine({
      source: new FakeSource(),
      elevation: { elevationFor },
      grid,
      dataZooms,
    });
    const region = (await engine.buildRegion(baseRequest))!;
    expect(region.elevation).toBe(raster);
    expect(elevationFor).toHaveBeenCalledWith(region.spec);
  });

  it('never fails a build over elevation', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    const engine = new TestEngine({
      source: new FakeSource(),
      elevation: { elevationFor: () => Promise.reject(new Error('terrain down')) },
      grid,
      dataZooms,
      pacing,
    });
    const region = (await engine.buildRegion(baseRequest))!;
    expect(region.elevation).toBeNull();
    expect(region.geometry).toBeDefined();
  });

  it('lands without elevation that is still loading past the grace period', async () => {
    jest.useFakeTimers({ doNotFake: ['requestAnimationFrame', 'performance'] });
    try {
      const engine = new TestEngine({
        source: new FakeSource(),
        elevation: { elevationFor: () => new Promise(() => {}) },
        grid,
        dataZooms,
      });
      const built = engine.buildRegion(baseRequest);
      await jest.advanceTimersByTimeAsync(5000);
      const region = (await built)!;
      expect(region.elevation).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });
  it('republishes the region with relief that lands after the grace period', async () => {
    jest.useFakeTimers({ doNotFake: ['requestAnimationFrame', 'performance'] });
    try {
      let land!: (r: ElevationRaster) => void;
      const engine = new TestEngine({
        source: new FakeSource(),
        elevation: { elevationFor: () => new Promise((resolve) => (land = resolve)) },
        grid,
        dataZooms,
      });
      const previews: MapRegion[] = [];
      const built = engine.buildRegion(baseRequest, undefined, (r) => previews.push(r));
      await jest.advanceTimersByTimeAsync(5000);
      const region = (await built)!;
      expect(region.elevation).toBeNull();
      const raster = { width: 1, height: 1, metres: new Float32Array(1), rect: UNIT_RECT };
      land(raster);
      await jest.advanceTimersByTimeAsync(100);
      expect(previews).toHaveLength(1);
      expect(previews[0].elevation).toBe(raster);
      expect(previews[0].publication).toBeGreaterThan(region.publication);
      expect(previews[0].spec).toBe(region.spec);
    } finally {
      jest.useRealTimers();
    }
  });
});
