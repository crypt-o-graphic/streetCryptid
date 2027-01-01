import {
  bundleKeyOf,
  bundleRequestFor,
  TILE_BUNDLE_MAX_ZOOM,
  validateTileBundleEntries,
  type EarlyEntry,
  type StagePart,
  type StreamStage,
  type TileBundleRequest,
  type TileBundleSource,
  type TileBundleEntry,
} from './tile-bundle';
import type {
  PreviewStageListener,
  PreviewTileBytes,
  SingleTileByteSource,
  StoredTile,
  TileByteSource,
  TileByteStore,
} from './tile-bytes';
import { tileKeyOf, type TileCoord, type TileKey } from './tile-math';
import {
  addMapPerfMetric,
  captureMapPerfMetricScope,
  perfNow,
  type MapPerfMetricScope,
} from '../perf/map-perf';

/**
 * Privacy-quantized tile fetching with one fixed-anchor bundle request. Fine
 * child coordinates never leave the app: a z11–14 miss requests the complete
 * descendant set under its `anchorZoom` ancestor and persists every member.
 * Coarse tiles at or below the anchor continue through ordinary XYZ requests.
 */
export interface BundleFetchOptions {
  readonly coarseUpstream: SingleTileByteSource;
  readonly bundleUpstream: TileBundleSource;
  readonly store: TileByteStore;
  /** Namespaces rows in the shared store across tileset revisions. */
  readonly sourceId: string;
  /** Earlier namespaces nothing reads any more; deleted once, in the background. */
  readonly retiredSourceIds?: readonly string[];
  /** Finest ancestor the server may learn (z10 → ~25 km around Seattle). */
  readonly anchorZoom: number;
  /** Persisted tiles older than this are refetched (whole bundle again). */
  readonly ttlMs: number;
  /**
   * How long a persisted "no tile here" stays trusted (defaults to `ttlMs`). A
   * 404 from a server whose route or bake is not live yet looks exactly like a
   * sparse tile, and at `ttlMs` that answer would blank the area for a month.
   */
  readonly emptyTtlMs?: number;
  /** Injectable clock for tests. */
  readonly now?: () => number;
}

/** A tile's decodable parts; `null` is a known-empty tile. */
type TileParts = readonly Uint8Array[] | null;

interface StoredParts {
  /** The parts held, all from one download. */
  readonly parts: TileParts;
  /**
   * Every part of the tile is here. Without it the rows are what a download left behind
   * when it stopped: a picture to draw while the tile is fetched, never the tile.
   */
  readonly complete: boolean;
  /** For a tile that is not complete: whether its buildings came as well as its ground. */
  readonly built: boolean;
  readonly fresh: boolean;
}

/** A stage of a bundle download: the overview that opens it, or a part of its own zoom. */
type StageName = 'overview' | StagePart;

/**
 * One bundle download in progress, and what of it can be read right now.
 *
 * A stage is readable in two ways. Once it is whole and its checksum has passed, its
 * entries are kept here (`done`). Before that, each entry is readable from the moment its
 * last byte arrived (`early`), straight out of the download's buffers: that is what puts a
 * street on screen while the stage it came in is still arriving. Early bytes are copied
 * out only for tiles someone asks for.
 */
class LiveBundle {
  private readonly done = new Map<StageName, readonly TileBundleEntry[]>();
  private readonly early = new Map<TileKey, EarlyEntry>();
  private earlyStage: StageName | null = null;
  /** Early bytes already copied out, so a second reader does not copy them again. */
  private readonly taken = new Map<string, Uint8Array | null>();
  private readonly watchers = new Set<() => void>();
  /** The parts of the bundle's own zoom, in the order the stream sends them. */
  private readonly order: StagePart[] = [];
  /** The stage the overview came as: `full` in SCB3, `ground` in SCB4. */
  overview: StreamStage | null = null;
  ended = false;

  constructor(private readonly request: TileBundleRequest) {}

  private nameOf(stage: StreamStage): StageName {
    if (stage.tileZoom !== this.request.tileZoom) {
      this.overview ??= stage;
      return 'overview';
    }
    if (this.order.length && this.order[0] !== stage.part && opensTile(stage.part)) {
      // A different first part: the download was tried again and answered in the other
      // format (SCB4 gone, SCB3 instead). What the first try sent is not part of this tile.
      this.order.length = 0;
      for (const name of [...this.done.keys()]) if (name !== 'overview') this.done.delete(name);
      for (const key of [...this.taken.keys()]) {
        if (!key.startsWith('overview:')) this.taken.delete(key);
      }
    }
    if (!this.order.includes(stage.part)) this.order.push(stage.part);
    return stage.part;
  }

  /** Entries of the stage on the wire have arrived. */
  arrive(stage: StreamStage, entries: readonly EarlyEntry[]): void {
    const name = this.nameOf(stage);
    if (this.earlyStage !== name) {
      this.early.clear();
      this.earlyStage = name;
    }
    for (const entry of entries) {
      this.early.set(tileKeyOf(entry.tile.z, entry.tile.x, entry.tile.y), entry);
    }
    this.notify();
  }

  /** A stage is whole and verified. */
  finish(stage: StreamStage, entries: readonly TileBundleEntry[]): void {
    const name = this.nameOf(stage);
    this.done.set(name, entries);
    if (this.earlyStage === name) {
      this.early.clear();
      this.earlyStage = null;
    }
    this.notify();
  }

  /** Whether the bundle's last stage has been verified. */
  get complete(): boolean {
    return this.done.has('labels') || this.done.has('full');
  }

  end(): void {
    this.ended = true;
    this.notify();
  }

  /** `tile`'s bytes in a stage: `undefined` while they have not arrived, `null` when empty. */
  part(name: StageName, tile: TileCoord): Uint8Array | null | undefined {
    const tileKey = tileKeyOf(tile.z, tile.x, tile.y);
    const stage = this.done.get(name);
    if (stage) {
      // Entries are in the bundle's fixed row-major order.
      const d = tile.z - this.request.anchorZoom;
      const index =
        (tile.y - (this.request.anchorY << d)) * (1 << d) + (tile.x - (this.request.anchorX << d));
      const entry = stage[index];
      return entry && entry.tile.x === tile.x && entry.tile.y === tile.y && entry.tile.z === tile.z
        ? entry.bytes
        : undefined;
    }
    const takenKey = `${name}:${tileKey}`;
    if (this.taken.has(takenKey)) return this.taken.get(takenKey);
    if (this.earlyStage !== name) return undefined;
    const entry = this.early.get(tileKey);
    if (!entry) return undefined;
    const bytes = entry.read();
    this.taken.set(takenKey, bytes);
    return bytes;
  }

  /**
   * The parts of a tile of the bundle's own zoom that have arrived, in stream order: which
   * is the newest, and whether that is the whole tile. `undefined` before the first.
   */
  tile(
    tile: TileCoord
  ): { bytes: (Uint8Array | null)[]; latest: StagePart; whole: boolean } | undefined {
    const bytes: (Uint8Array | null)[] = [];
    let latest: StagePart | null = null;
    for (const name of this.order) {
      const part = this.part(name, tile);
      if (part === undefined) break;
      bytes.push(part);
      latest = name;
    }
    if (!latest) return undefined;
    // Every stream ends a tile with `labels`, or sends it as one `full` part.
    return { bytes, latest, whole: latest === 'labels' || latest === 'full' };
  }

  /** Call `fn` whenever something new can be read, and when the download ends. */
  watch(fn: () => void): () => void {
    this.watchers.add(fn);
    return () => {
      this.watchers.delete(fn);
    };
  }

  private notify(): void {
    for (const fn of [...this.watchers]) fn();
  }
}

/** Whether `part` is the first a stream sends of a tile. */
function opensTile(part: StagePart): boolean {
  return part === 'ground' || part === 'structure' || part === 'full';
}

function partsOf(...bytes: (Uint8Array | null | undefined)[]): TileParts {
  const parts = bytes.filter((b): b is Uint8Array => !!b && b.byteLength > 0);
  return parts.length ? parts : null;
}

/**
 * Fresh store hit → zero network; fine miss/stale → one bundle request, validate
 * and persist ALL descendants (including empties), serve the requested tile.
 * Coarse misses use one ordinary XYZ request. Failures fall back to a stale copy
 * when one exists. Concurrent requests within one bundle share the same fetch.
 *
 * A z14 tile is stored as the rows its stream sent it in: what is drawn first under
 * `sourceId` (SCB4's `ground`, SCB3's `structure`), SCB4's `buildings` under
 * `${sourceId}#buildings`, and the `labels` under `${sourceId}#labels`. It is a hit only
 * when the labels row, which every stream sends last, is at least as new as the first row:
 * a decoded z14 tile is then always complete, and a refresh that stopped part way reads as
 * the stale tile it is. A buildings row older than the first row belongs to an earlier
 * download and is not read. A z14 stage that arrives whole lands in the first row beside
 * an empty labels row.
 */
export class BundleFetchByteSource implements TileByteSource {
  private readonly inFlight = new Map<string, Promise<Map<TileKey, TileParts>>>();
  private readonly now: () => number;
  private readonly live = new Map<string, LiveBundle>();
  private readonly labelsSourceId: string;
  private readonly buildingsSourceId: string;
  private retired = false;

  constructor(private readonly opts: BundleFetchOptions) {
    this.now = opts.now ?? Date.now;
    this.labelsSourceId = `${opts.sourceId}#labels`;
    this.buildingsSourceId = `${opts.sourceId}#buildings`;
  }

  // `signal` is accepted but not honored: bundle members are shared across
  // callers and worth persisting even if the original requester left —
  // the same reasoning as CachedGeometrySource not forwarding its signal.
  async getTileBytes(tile: TileCoord): Promise<TileParts> {
    this.retireOldSources();
    const metrics = captureMapPerfMetricScope();
    const storeStarted = metrics ? perfNow() : 0;
    const stored = await this.readStored(tile);
    if (metrics) addMapPerfMetric('storeReadMs', perfNow() - storeStarted, metrics);
    if (stored?.fresh) {
      addMapPerfMetric('storeFreshHits', 1, metrics);
      return stored.parts;
    }
    addMapPerfMetric(stored ? 'storeStaleHits' : 'storeMisses', 1, metrics);

    try {
      const fetched =
        tile.z <= this.opts.anchorZoom ? await this.fetchCoarseTile(tile, metrics) : null;
      if (fetched) return fetched.get(tileKeyOf(tile.z, tile.x, tile.y)) ?? null;
      return await this.fetchBundleTile(tile, metrics);
    } catch (e) {
      // Stale beats blank when the network is down. Only a whole tile, though: the ground
      // a stopped download left would be decoded and cached as the tile, and nothing
      // would ask for its buildings or labels again. Those rows are drawn as a preview
      // (`getPreviewTiles`) while the tile itself stays missing and is tried again.
      if (stored?.complete) return stored.parts;
      throw e;
    }
  }

  /**
   * The map wants these tiles now: their bundles go ahead of, and may stop, downloads for
   * ground it has left (`TileBundleSource.want`). Said whether or not a bundle is on the
   * wire yet, and for tiles that are in the store too: it costs nothing to be wrong.
   */
  wantTiles(tiles: readonly TileCoord[]): void {
    const seen = new Set<string>();
    for (const tile of tiles) {
      if (tile.z <= this.opts.anchorZoom) continue;
      const request = bundleRequestFor(tile, this.opts.anchorZoom);
      const key = bundleKeyOf(request);
      if (seen.has(key)) continue;
      seen.add(key);
      this.opts.bundleUpstream.want?.(request);
    }
  }

  private retireOldSources() {
    if (this.retired) return;
    this.retired = true;
    for (const id of this.opts.retiredSourceIds ?? []) {
      // Nothing reads these rows; deleting them only returns space to the LRU cap.
      void this.opts.store.deleteSource?.(id).catch(() => {});
    }
  }

  private isFresh(stored: StoredTile): boolean {
    return this.now() - stored.fetchedAt <= this.opts.ttlMs;
  }

  /** A structure row: an empty one is trusted only for `emptyTtlMs`. */
  private isFreshStructure(stored: StoredTile): boolean {
    if (stored.bytes || this.opts.emptyTtlMs === undefined) return this.isFresh(stored);
    return this.now() - stored.fetchedAt <= this.opts.emptyTtlMs;
  }

  private async readStored(tile: TileCoord): Promise<StoredParts | null> {
    const split = tile.z === TILE_BUNDLE_MAX_ZOOM;
    const [first, buildings, labels] = await Promise.all([
      this.opts.store.get(this.opts.sourceId, tile),
      split ? this.opts.store.get(this.buildingsSourceId, tile) : null,
      split ? this.opts.store.get(this.labelsSourceId, tile) : null,
    ]);
    if (!first) return null;
    // Rows of one download are stamped alike, and an older download's first row is
    // replaced before its later rows are.
    const ours = (row: StoredTile | null) => (row && row.fetchedAt >= first.fetchedAt ? row : null);
    // Without its labels row a tile is something to draw meanwhile, never the tile.
    const complete = !split || ours(labels) !== null;
    const built = ours(buildings);
    return {
      // Labels an older download left do not go with this ground.
      parts: partsOf(first.bytes, built?.bytes, complete ? labels?.bytes : null),
      complete,
      built: built !== null,
      fresh: complete && this.isFreshStructure(first) && (!labels || this.isFresh(labels)),
    };
  }

  /**
   * One tile of a bundle, as soon as the tile itself has arrived. The bundle goes on
   * downloading and is persisted when it is whole; a caller used to wait for that, which
   * for the first tile of a dense city's stream was the whole 41 MB.
   */
  private fetchBundleTile(tile: TileCoord, metrics: MapPerfMetricScope | null): Promise<TileParts> {
    const whole = this.fetchBundle(tile, metrics);
    const request = bundleRequestFor(tile, this.opts.anchorZoom);
    const live = this.live.get(`bundle:${bundleKeyOf(request)}`);
    const tileKey = tileKeyOf(tile.z, tile.x, tile.y);
    if (!live) return whole.then((tiles) => tiles.get(tileKey) ?? null);
    return new Promise<TileParts>((resolve, reject) => {
      const look = () => {
        const have = live.tile(tile);
        if (!have?.whole) return;
        stop();
        resolve(partsOf(...have.bytes));
      };
      const stop = live.watch(look);
      whole.then(
        (tiles) => {
          stop();
          resolve(tiles.get(tileKey) ?? null);
        },
        (error: unknown) => {
          stop();
          reject(error);
        }
      );
      look();
    });
  }

  async getPreviewTiles(tiles: readonly TileCoord[], onStage: PreviewStageListener): Promise<void> {
    if (!tiles.length || tiles.some((t) => t.z !== TILE_BUNDLE_MAX_ZOOM)) return;
    const stored = await Promise.all(tiles.map((tile) => this.readStored(tile)));
    // Only the bundles with something to fetch. A bundle whose tiles are all fresh in the
    // store used to be downloaded again whenever the view also touched one that was not.
    const bundles = new Map<string, TileCoord[]>();
    tiles.forEach((tile, i) => {
      if (stored[i]?.fresh) return;
      const key = `bundle:${bundleKeyOf(bundleRequestFor(tile, this.opts.anchorZoom))}`;
      bundles.set(key, [...(bundles.get(key) ?? []), tile]);
    });
    // What a stopped download left of a tile is drawn at once, from the store: its ground,
    // and its buildings if they came. The tile is still fetched, and offline this is the
    // difference between streets and a hole.
    const kept = new Map<StagePart, PreviewTileBytes[]>();
    /** Per tile: how many of its parts the store had. */
    const held = new Map<TileCoord, number>();
    tiles.forEach((tile, i) => {
      const have = stored[i];
      if (!have || have.complete || !have.parts) return;
      const part: StagePart = have.built ? 'buildings' : 'ground';
      kept.set(part, [...(kept.get(part) ?? []), { tile, parts: have.parts }]);
      held.set(tile, have.built ? 2 : 1);
    });
    for (const [part, entries] of kept) {
      await Promise.resolve(onStage({ tileZoom: TILE_BUNDLE_MAX_ZOOM, part }, entries)).catch(
        () => {}
      );
    }
    // Each bundle hands over what the view needs of it tile by tile, as the tiles arrive:
    // first the z13 parents out of the overview, then each tile with as much of it as has
    // come (its ground, then its buildings too). They used to come a whole stage at a time,
    // and before that only once every covering bundle had caught up.
    await Promise.all(
      [...bundles].map(async ([key, wanted]) => {
        // Shared detail requests continue even if only the preview is currently useful.
        void this.fetchBundle(wanted[0], captureMapPerfMetricScope()).catch(() => {});
        const live = this.live.get(key);
        if (!live) return;
        const parents = new Map<TileKey, TileCoord>();
        for (const tile of wanted) {
          const parent = { z: tile.z - 1, x: tile.x >> 1, y: tile.y >> 1 };
          parents.set(tileKeyOf(parent.z, parent.x, parent.y), parent);
        }
        let overview = [...parents.values()];
        /** Per wanted tile: how many of its parts were last handed over. */
        const sent = new Map<TileCoord, number>(wanted.map((tile) => [tile, held.get(tile) ?? 0]));
        let waiting = [...wanted];
        let delivering: Promise<void> = Promise.resolve();
        const deliver = (stage: StreamStage, entries: PreviewTileBytes[]) => {
          delivering = delivering.then(() => onStage(stage, entries)).catch(() => {});
        };
        const drain = () => {
          const coarse: PreviewTileBytes[] = [];
          overview = overview.filter((tile) => {
            const bytes = live.part('overview', tile);
            if (bytes === undefined) return true;
            coarse.push({ tile, parts: partsOf(bytes) });
            return false;
          });
          if (coarse.length && live.overview) deliver(live.overview, coarse);
          const byPart = new Map<StagePart, PreviewTileBytes[]>();
          waiting = waiting.filter((tile) => {
            const have = live.tile(tile);
            if (!have) return true;
            // The whole tile goes to whoever asked for the tile, not here.
            if (have.whole) return false;
            if ((sent.get(tile) ?? 0) < have.bytes.length) {
              sent.set(tile, have.bytes.length);
              const entries = byPart.get(have.latest) ?? [];
              entries.push({ tile, parts: partsOf(...have.bytes) });
              byPart.set(have.latest, entries);
            }
            return true;
          });
          for (const [part, entries] of byPart) deliver({ tileZoom: wanted[0].z, part }, entries);
        };
        await new Promise<void>((resolve) => {
          const look = () => {
            drain();
            if (!live.ended && (overview.length || waiting.length)) return;
            stop();
            resolve();
          };
          const stop = live.watch(look);
          look();
        });
        await delivering;
      })
    );
  }

  private fetchCoarseTile(
    tile: TileCoord,
    metrics: MapPerfMetricScope | null
  ): Promise<Map<TileKey, TileParts>> {
    const tileKey = tileKeyOf(tile.z, tile.x, tile.y);
    const key = `tile:${tileKey}`;
    const pending = this.inFlight.get(key);
    if (pending) return pending;
    addMapPerfMetric('coarseRequests', 1, metrics);

    // The tile is the answer the moment it has arrived; the store gets it beside that, not
    // in front of it. A write waits its turn behind every other write to the store, and a
    // z8 tile used to sit there while a dense city's bundle was being put away.
    const request = this.opts.coarseUpstream.getTileBytes(tile).then(
      (bytes) => {
        const storeStarted = metrics ? perfNow() : 0;
        void this.opts.store
          .putMany(this.opts.sourceId, [{ tile, bytes }], this.now())
          .then(() => {
            if (metrics) addMapPerfMetric('storeWriteMs', perfNow() - storeStarted, metrics);
          })
          .catch(() => {})
          // Until it is stored, a second asker shares this answer rather than fetching again.
          .finally(() => {
            if (this.inFlight.get(key) === request) this.inFlight.delete(key);
          });
        return new Map([[tileKey, partsOf(bytes)]]);
      },
      (error: unknown) => {
        if (this.inFlight.get(key) === request) this.inFlight.delete(key);
        throw error;
      }
    );

    this.inFlight.set(key, request);
    return request;
  }

  private fetchBundle(
    tile: TileCoord,
    metrics: MapPerfMetricScope | null
  ): Promise<Map<TileKey, TileParts>> {
    const bundleRequest = bundleRequestFor(tile, this.opts.anchorZoom);
    const key = `bundle:${bundleKeyOf(bundleRequest)}`;
    const pending = this.inFlight.get(key);
    if (pending) return pending;
    addMapPerfMetric('bundleRequests', 1, metrics);

    const live = new LiveBundle(bundleRequest);
    this.live.set(key, live);
    // Every row of this download carries one stamp: it is how a tile's rows are known to
    // belong together (`readStored`).
    const fetchedAt = this.now();
    // Stages are persisted beside the download, not in its way: a stage's tiles are on
    // their way to the screen before the store has them, and the stream keeps reading.
    // One write after another, so the labels rows, which say a tile is complete, are never
    // in the store before the rows they complete.
    let writing: Promise<void> = Promise.resolve();
    const persist = (
      sourceId: string,
      entries: readonly { tile: TileCoord; bytes: Uint8Array | null }[]
    ) => {
      writing = writing.then(() => this.opts.store.putMany(sourceId, entries, fetchedAt));
      writing.catch(() => {});
    };
    const empty = (entries: readonly TileBundleEntry[]) =>
      entries.map(({ tile }) => ({ tile, bytes: null }));
    /**
     * The stages of the bundle's own zoom before its last, as verified, in stream order.
     * By part, because a download that is tried again replays the stages it already had.
     */
    const earlier = new Map<StagePart, readonly TileBundleEntry[]>();
    let overviewStored = false;
    let buildingsStored = false;
    const request = this.opts.bundleUpstream
      .getBundle(
        bundleRequest,
        async (stageRequest, entries, stage) => {
          if (stage.tileZoom !== bundleRequest.tileZoom) {
            // The z13 overview that opens a z14 stream.
            validateTileBundleEntries(stageRequest, entries);
            live.finish(stage, entries);
            // SCB3's overview is the z13 tiles themselves. SCB4's is their ground alone,
            // which must not be kept as if it were the tile.
            if (stage.part === 'full' && !overviewStored) persist(this.opts.sourceId, entries);
            overviewStored = true;
            return;
          }
          validateTileBundleEntries(bundleRequest, entries);
          live.finish(stage, entries);
          // A replayed stage is the bytes it was the first time, and is stored already.
          const replayed = earlier.has(stage.part);
          if (stage.part === 'structure' || stage.part === 'ground') {
            // The other first part: a retry answered in the other format (`LiveBundle`).
            if (!replayed) earlier.clear();
            earlier.set(stage.part, entries);
            if (!replayed) persist(this.opts.sourceId, entries);
          } else if (stage.part === 'buildings') {
            earlier.set(stage.part, entries);
            if (!replayed) persist(this.buildingsSourceId, entries);
            buildingsStored = true;
          }
          // The last stage (`full`, or `labels`) is persisted below.
        },
        (_stageRequest, stage, entries) => live.arrive(stage, entries)
      )
      .then(async (entries) => {
        validateTileBundleEntries(bundleRequest, entries);
        // A source that reports no stages has sent the whole zoom at once.
        if (!live.complete)
          live.finish({ tileZoom: bundleRequest.tileZoom, part: 'full' }, entries);
        const storeStarted = metrics ? perfNow() : 0;
        if (earlier.size) {
          // Buildings rows from a first try in SCB4, beside a structure row that has the
          // buildings in it: the tile would be read with them twice.
          if (buildingsStored && !earlier.has('buildings')) {
            persist(this.buildingsSourceId, empty(entries));
          }
          persist(this.labelsSourceId, entries);
        } else {
          persist(this.opts.sourceId, entries);
          if (bundleRequest.tileZoom === TILE_BUNDLE_MAX_ZOOM) {
            // A whole z14 stage: its first row is the entire tile.
            persist(this.labelsSourceId, empty(entries));
          }
        }
        // The bundle is "fetched" for everyone waiting on all of it only once it is stored.
        await writing;
        if (metrics) addMapPerfMetric('storeWriteMs', perfNow() - storeStarted, metrics);
        return new Map(
          entries.map((e, i) => [
            tileKeyOf(e.tile.z, e.tile.x, e.tile.y),
            partsOf(...[...earlier.values()].map((stage) => stage[i].bytes), e.bytes),
          ])
        );
      })
      .finally(() => {
        live.end();
        this.live.delete(key);
        this.inFlight.delete(key);
      });

    this.inFlight.set(key, request);
    return request;
  }
}
