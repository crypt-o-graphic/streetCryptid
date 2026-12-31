import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState } from 'react-native';

import type { CryptidTheme } from '@/constants/cryptid-theme';
import { withFixtureTrailStorage } from '@/features/dev/fixtures';
import type { LocationFix } from '@/features/social/core/types';
import { createPersistentTrailStorage } from '@/features/social/net/persistence';

import { CAMERA_INITIAL_ZOOM, createMapDataset, type MapDataset } from '../config';
import { applyViewTransform, clampCamera, scaleFor, type ViewTransform } from '../core/camera';
import { makeViewLimits, type ViewLimits } from '../core/gesture';
import { createH3Grid, realH3 } from '../core/h3-grid';
import { skeletonResForZoom } from '../core/cell-ladder';
import { measureHexLattice, type HexLattice } from '../core/hex-lattice';
import { createNativeH3Enumerator } from '../core/native-h3-enumerator';
import {
  coverageInView,
  coverageMeasurable,
  namedGrounds,
  placeNameAt,
  type NamedGround,
} from '../core/readout';
import {
  computeRegionSpec,
  coversView,
  needsNewRegion,
  shouldPrefetchRegion,
} from '../core/region';
import { NORTH_EPSILON_RAD, normalizeRotation } from '../core/rotation';
import type { CameraState, LatLon, Viewport, WorldPoint, WorldRect } from '../core/types';
import { latLonToWorld } from '../core/mercator';
import { MapEngine, type MapRegion } from '../engine/map-engine';
import { emitMapPerfEvent } from '../perf/map-perf';
import {
  createDemoExplorationSource,
  createLiveExplorationSource,
} from '../exploration/exploration-source';
import { sharedExplorationStore } from '../exploration/exploration-store';
import { useIsAppActive } from '@/hooks/use-is-app-active';
import { IdleCostMeter } from '../perf/idle-cost';
import { loadReport } from '../perf/map-load';
import { tileStoreReport } from '../tiles/native-tile-store';
import { registerMapMemory } from '../perf/map-memory';
import { CachedGeometrySource } from '../tiles/tile-cache';
import { DATA_ZOOM_FULL_DETAIL_ZOOM, type DataZoomRange } from '../tiles/tile-math';
import { createLiveReadoutStore, quantizeCoverage, type LiveReadoutStore } from './live-readout';
import { useMapTheme } from './use-map-theme';

/** How long the camera must sit still before idle neighbor prefetch kicks in. */
const PREFETCH_IDLE_MS = 1200;
const BUILD_RETRY_DELAYS_MS = [1000, 3000, 10_000] as const;
const UNCOVERED_RETRY_INTERVAL_MS = 30_000;

/**
 * A cold region build in flight over an area no retained layer covers — the
 * "3-second blank" window. Drives the loading skeleton (ghost lattice + shimmer)
 * so the user sees the hexes-to-be filling rather than bare background.
 */
export interface PendingLoad {
  readonly rect: WorldRect;
  readonly loaded: number;
  readonly total: number;
}

export interface MapEngineState {
  readonly theme: CryptidTheme;
  readonly dataZooms: DataZoomRange;
  /** The latest built data region (shader textures). */
  readonly region: MapRegion | null;
  /** What {@link placeNameAt} reads names from: `region`, and what it is still loading over. */
  readonly named: readonly NamedGround[];
  /**
   * A build is in flight over a not-yet-covered area — drives the loading
   * skeleton. Null whenever a retained layer still covers the view (no blank to
   * paper over) or nothing is building.
   */
  readonly pending: PendingLoad | null;
  /** The committed DATA camera — what regions are built for. Never drives the view. */
  readonly camera: CameraState;
  /**
   * The fixed session anchor camera. The view's live transform is expressed
   * relative to it (identity transform ⇔ camera === anchor), and all layers are
   * drawn in its screen space.
   */
  readonly anchor: CameraState;
  /** Zoom/bounds limits in anchor-space pixels, for the UI-thread clamps. */
  readonly limits: ViewLimits | null;
  /**
   * The exploration grid as the layer is currently drawing it — one real H3 cell's size and
   * orientation, measured at the committed camera. The loading skeleton tiles the plane with it so
   * unloaded ground carries the same grid the tiles will land on. Below the ladder, where the
   * layer draws no cells, it carries the ladder on down (`skeletonResForZoom`): the skeleton is
   * also how the map says it is loading, and without one a view of a continent that had not
   * loaded yet was a plain dark screen.
   */
  readonly hexLattice: HexLattice | null;
  /**
   * Commit the view's current ABSOLUTE transform (anchor → now) as the data
   * camera. Called at gesture/fling end. Absolute, so repeated or reordered
   * commits are idempotent — there is no fold base to race against.
   */
  readonly commit: (t: ViewTransform, rotation?: number) => void;
  /**
   * Report a live (mid-gesture/fling) transform for the readouts only: the `readouts` store is
   * re-measured at it; nothing is built, the committed camera does not move, and nothing here
   * re-renders. The measurement runs a macrotask later, coalesced (the newest camera wins), so the
   * gesture's own JS hop — which also moves the labels and starts the prefetch — does not wait on
   * it. A `commit` supersedes a measurement still pending. The caller still throttles the calls.
   */
  readonly track: (t: ViewTransform, rotation?: number) => void;
  /**
   * Build the region for a live (mid-gesture/fling) transform and swap it in
   * without advancing the committed camera — keeps long pans loading ahead of
   * the finger. No-op while the current region still has headroom.
   */
  readonly prefetchAt: (t: ViewTransform, rotation?: number) => Promise<void>;
}

/**
 * Owns the map's DATA state for one screen: dataset selection, exploration,
 * the engine lifecycle, and region rebuilds on commit/viewport changes. It
 * never writes the visual transform — the view owns that on the UI thread — so
 * nothing here (build latency, region swaps, re-renders) can ever move the map
 * under the user's finger.
 */
export function useMapEngine(
  viewport: Viewport | null,
  initialCenter: LatLon | null = null,
  selfFix: LocationFix | null = null,
  /**
   * Friend locations (world space) to warm during idle, pre-ordered/capped by
   * the caller (selected first, then nearest). Empty by default.
   */
  friendTargets: readonly WorldPoint[] = [],
  /**
   * Where the coverage / place readouts are written (`live-readout.ts`). Owned by the caller so
   * the chrome can subscribe to it without the map re-rendering; a private one if omitted.
   */
  readouts?: LiveReadoutStore
): MapEngineState {
  const theme = useMapTheme();
  const [ownReadouts] = useState(createLiveReadoutStore);
  const sink = readouts ?? ownReadouts;

  const dataset = useMemo(() => createMapDataset(), []);
  // `map.memory`: the decoded tiles this map holds (`map-memory.ts`).
  useEffect(() => {
    const source = dataset.source;
    if (!(source instanceof CachedGeometrySource)) return;
    const unregister = registerMapMemory('tiles', () => source.memoryReport());
    return () => {
      unregister();
      // The decoded tiles, in JS and in Rust's store, go with the map.
      source.release();
    };
  }, [dataset]);
  const [idleCost] = useState(() => new IdleCostMeter());
  const appActive = useIsAppActive();
  // The drawn half of every tile lives in Rust now, out of sight of the JS-side count above
  // (`map.store.*`), and how long regions took to appear rides the same span (`map.load.*`).
  useEffect(() => {
    const store = registerMapMemory('store', () => ({ ...tileStoreReport() }));
    const load = registerMapMemory('load', loadReport);
    const idle = registerMapMemory('idle', () => idleCost.report());
    return () => {
      store();
      load();
      idle();
    };
  }, [idleCost]);
  const requestedHome = useMemo(
    () => (initialCenter ? latLonToWorld(initialCenter) : null),
    [initialCenter]
  );
  const home = useMemo(
    () =>
      requestedHome && pointInside(requestedHome, dataset.bounds) ? requestedHome : dataset.home,
    [dataset, requestedHome]
  );
  const grid = useMemo(() => createH3Grid(realH3(), createNativeH3Enumerator()), []);
  const exploration = useMemo(
    () =>
      dataset.explorationMode === 'live'
        ? createLiveExplorationSource(
            grid,
            sharedExplorationStore(),
            // Identity outside a screenshot run; see `@/features/dev/fixtures`.
            // Exploration scans persisted storage rather than the trail the UI
            // holds, so this is where a demo walk has to enter for the reveal
            // layer to have anything to reveal.
            withFixtureTrailStorage(createPersistentTrailStorage())
          )
        : createDemoExplorationSource(grid, dataset.home),
    [grid, dataset]
  );

  useEffect(() => () => exploration.dispose(), [exploration]);

  /** Bumps when cells are added — regions and readouts re-key on it. */
  const [explorationVersion, setExplorationVersion] = useState(0);
  useEffect(
    () => exploration.subscribe(() => setExplorationVersion(exploration.version())),
    [exploration]
  );

  // Live fixes fold in as they arrive; a foreground return re-scans the trail
  // for fixes the background task published while the app was asleep.
  useEffect(() => {
    if (selfFix) exploration.noteSelfFix(selfFix);
  }, [exploration, selfFix]);
  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') void exploration.backfill();
    });
    return () => sub.remove();
  }, [exploration]);
  const engine = useMemo(
    () =>
      new MapEngine({
        source: dataset.source,
        elevation: dataset.elevation,
        grid,
        dataZooms: dataset.dataZooms,
        onTiming: __DEV__
          ? (t) => {
              console.log(
                `[map] region: source ${t.sourceMs.toFixed(0)} ms + merge ${t.mergeMs.toFixed(
                  0
                )} ms + cells ${t.cellFieldMs.toFixed(0)} ms (${t.tiles} tiles)`
              );
              emitMapPerfEvent('region-engine', { ...t });
            }
          : undefined,
      }),
    [dataset, grid]
  );

  // An engine retries the tiles a region is missing for as long as that region is its newest.
  // Nothing else ends that, so the map going away has to.
  useEffect(() => () => engine.release(), [engine]);

  const anchor = useMemo<CameraState>(() => ({ center: home, zoom: CAMERA_INITIAL_ZOOM }), [home]);
  const constraints = useMemo(
    () => ({ bounds: dataset.bounds, minZoom: dataset.minZoom, maxZoom: dataset.maxZoom }),
    [dataset]
  );
  const limits = useMemo(
    () => (viewport ? makeViewLimits(anchor, viewport, constraints) : null),
    [anchor, viewport, constraints]
  );

  /** Camera to build regions for next (advances on every commit). */
  const [target, setTarget] = useState<CameraState>(anchor);
  /** Camera whose region is on screen (advances when its build lands). */
  const [camera, setCamera] = useState<CameraState>(anchor);
  /**
   * Camera the readouts are measured at: the newest of a commit and a live `track`. Not `camera`,
   * which waits for a build to land (a cold area can hold it for seconds), and not `target`
   * alone, which only moves when a gesture ends. A ref, not state: it changes mid-gesture, and
   * nothing that renders here depends on it.
   */
  const readoutCameraRef = useRef<CameraState>(anchor);
  /**
   * The current `measure` (declared below, once the region and exploration it reads exist).
   * `commit` and `track` are handed to worklets and gesture callbacks; reading it through a ref
   * keeps them stable across region publications.
   */
  const measureRef = useRef<(settle: boolean) => void>(() => {});
  /** Whether `readoutCameraRef` is a committed camera rather than a live one from `track`. */
  const readoutSettledRef = useRef(true);
  /** The coalesced live measurement `track` has scheduled, if any. */
  const pendingTrackRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [{ region, named }, setShown] = useState<Pick<MapEngineState, 'region' | 'named'>>({
    region: null,
    named: [],
  });
  /** A build in flight over an uncovered area (drives the skeleton). */
  const [pending, setPending] = useState<PendingLoad | null>(null);
  const [retryTick, setRetryTick] = useState(0);
  const retryRef = useRef({ target, attempts: 0 });
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryEpochRef = useRef(0);
  const cancelRetry = useCallback(() => {
    retryEpochRef.current++;
    if (retryTimerRef.current !== null) clearTimeout(retryTimerRef.current);
    retryTimerRef.current = null;
  }, []);
  const publishRegion = useCallback((built: MapRegion) => {
    setShown((current) =>
      current.region === built || (current.region && current.region.publication > built.publication)
        ? current
        : { region: built, named: namedGrounds(built, current.named) }
    );
  }, []);

  // Read the live region imperatively so the build effect can decide to reuse it
  // without taking it as a dependency (which would re-run on every rebuild).
  const regionRef = useRef<MapRegion | null>(null);
  useEffect(() => {
    regionRef.current = region;
  }, [region]);

  /** Exploration version the on-screen region was built with. */
  const builtVersionRef = useRef(-1);

  useEffect(() => {
    if (!viewport) return;
    if (retryRef.current.target !== target) retryRef.current = { target, attempts: 0 };
    const current = regionRef.current;
    const covers = current ? coversView(current.spec, target, viewport) : false;
    // No retained layer covers the target → this swap would flash blank, so it
    // gets the skeleton + hex reveal. Independent of cache state: a fast fling or
    // recenter into cached ground is uncovered too (the prefetch didn't lead it).
    // A picture of a region that is still loading carries that region's final spec, so by its
    // spec alone it needs nothing. But the listeners that would have completed it die with
    // this effect: without a build of its own, a nudge during a download left the map on
    // that picture, holes and all, with the loading grid off.
    const loading = current?.partial === true;
    const uncovered = !covers || loading;
    const rebuild =
      !current ||
      loading ||
      shouldPrefetchRegion(current.spec, target, viewport, dataset.dataZooms) ||
      builtVersionRef.current !== explorationVersion;

    // The data camera follows immediately whenever the region still covers the
    // view; readouts (coverage/place) update without waiting on a build.
    if (covers) setCamera(target);
    if (!rebuild) {
      setPending(null); // nothing loading — clear any stale skeleton
      return;
    }

    if (uncovered) {
      const spec = computeRegionSpec(target, viewport, { dataZooms: dataset.dataZooms });
      setPending({ rect: spec.rect, loaded: 0, total: 0 });
    }
    let live = true;
    /** The build has answered; what comes after is this region being completed. */
    let landed = false;
    const retryEpoch = retryEpochRef.current;
    const retry = () => {
      const delay =
        BUILD_RETRY_DELAYS_MS[retryRef.current.attempts] ??
        (uncovered ? UNCOVERED_RETRY_INTERVAL_MS : undefined);
      if (!live || retryEpoch !== retryEpochRef.current || delay === undefined) return;
      retryRef.current.attempts++;
      retryTimerRef.current = setTimeout(() => {
        retryTimerRef.current = null;
        if (retryEpoch === retryEpochRef.current) setRetryTick((tick) => tick + 1);
      }, delay);
    };
    engine
      .buildRegion(
        {
          camera: target,
          viewport,
          exploration: exploration.index(),
          explorationVersion,
        },
        (progress) => {
          if (!live) return;
          // Skeleton while an uncovered build is outstanding (cold fetch, or a warm
          // rebuild that would otherwise flash blank), tracking its tile progress.
          // A covered rebuild (e.g. exploration changed) never blanks → no skeleton.
          setPending(
            uncovered
              ? { rect: progress.rect, loaded: progress.loaded, total: progress.total }
              : null
          );
        },
        (preview) => {
          if (!live) return;
          publishRegion(preview);
          setCamera(target);
          // The last missing tile of a region that landed with holes has come in.
          if (landed && !preview.partial && coversView(preview.spec, target, viewport)) {
            setPending(null);
          }
        }
      )
      .then((built) => {
        if (!live || !built) return; // superseded builds resolve null
        builtVersionRef.current = built.explorationVersion;
        landed = true;
        // A region with tiles still missing keeps the loading grid moving under its holes.
        if (built.partial) {
          setPending({ rect: built.spec.rect, loaded: 0, total: 0 });
        } else if (coversView(built.spec, target, viewport)) setPending(null);
        publishRegion(built);
        setCamera(target);
        if (
          needsNewRegion(built.spec, target, viewport, dataset.dataZooms) ||
          built.explorationVersion !== explorationVersion
        )
          retry();
        else retryRef.current.attempts = 0;
      })
      .catch((error) => {
        if (live && !uncovered) setPending(null);
        console.warn('[map] region build failed:', error);
        retry();
      });
    return () => {
      live = false;
      cancelRetry();
    };
  }, [
    engine,
    target,
    viewport,
    exploration,
    explorationVersion,
    dataset,
    retryTick,
    publishRegion,
    cancelRetry,
  ]);

  // At rest until the next camera, region, download or trip off screen (`map.idle.*`).
  useEffect(() => {
    idleCost.setResting(region !== null && !region.partial && pending === null && appActive);
    return () => idleCost.setResting(false);
  }, [idleCost, camera, region, pending, appActive]);

  // Idle prefetch: once the on-screen camera has held still for a beat, warm the
  // neighboring regions so the next pan/zoom lands on a cache hit instead of a
  // blank fetch. Any camera change cancels it (aborting the in-flight warm),
  // so it only ever runs while the user is paused — never competing with an
  // active build or the tile they're actually waiting on.
  useEffect(() => {
    if (!viewport) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      // Neighbors first (the likeliest next pan), then friends — so a friend
      // never delays warming the ground the user is about to reach. One shared
      // signal: any camera change (or friends update) aborts the whole chain.
      void (async () => {
        // Idle warming must not fill the connection with 256-tile detail bundles
        // (~22 MiB each): warm the z13 stage below the full-detail threshold.
        const warmCamera = {
          ...camera,
          zoom: Math.min(camera.zoom, DATA_ZOOM_FULL_DETAIL_ZOOM - 1),
        };
        await engine.prefetchAround(warmCamera, viewport, controller.signal);
        await engine.prefetchPoints(friendTargets, warmCamera.zoom, viewport, controller.signal);
      })();
    }, PREFETCH_IDLE_MS);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [engine, camera, viewport, friendTargets]);

  const commit = useCallback(
    (t: ViewTransform, rotation = 0) => {
      if (!viewport) return;
      const next = clampCamera(
        applyViewTransform(anchor, viewport, t, rotation),
        viewport,
        constraints
      );
      // Absolute commits are idempotent — dedupe to skip identical rebuild churn
      // (pan and pinch each finalize the same gesture).
      setTarget((prev) => (cameraAlmostEqual(prev, next, viewport) ? prev : next));
      if (pendingTrackRef.current !== null) {
        clearTimeout(pendingTrackRef.current);
        pendingTrackRef.current = null;
      }
      readoutCameraRef.current = next;
      readoutSettledRef.current = true;
      idleCost.moved();
      measureRef.current(true);
    },
    [viewport, anchor, constraints, idleCost]
  );

  const track = useCallback(
    (t: ViewTransform, rotation = 0) => {
      if (!viewport) return;
      const live = clampCamera(
        applyViewTransform(anchor, viewport, t, rotation),
        viewport,
        constraints
      );
      // The last frame of a flight or a fling commits, and then reports itself like any other. The
      // map is at rest there: taken for a move, it left the settled name as it was at the commit,
      // before any tile of the new place had landed, until somebody touched the map.
      if (readoutSettledRef.current && cameraAlmostEqual(readoutCameraRef.current, live, viewport))
        return;
      readoutCameraRef.current = live;
      readoutSettledRef.current = false;
      idleCost.moved();
      if (pendingTrackRef.current !== null) return;
      pendingTrackRef.current = setTimeout(() => {
        pendingTrackRef.current = null;
        measureRef.current(false);
      }, 0);
    },
    [viewport, anchor, constraints, idleCost]
  );
  useEffect(
    () => () => {
      if (pendingTrackRef.current !== null) clearTimeout(pendingTrackRef.current);
      pendingTrackRef.current = null;
    },
    []
  );

  const prefetchAt = useCallback(
    (t: ViewTransform, rotation = 0): Promise<void> => {
      if (!viewport) return Promise.resolve();
      // Live movement supersedes recovery for the old gesture-end camera,
      // including retries scheduled by an old build that is still in flight.
      cancelRetry();
      const live = clampCamera(
        applyViewTransform(anchor, viewport, t, rotation),
        viewport,
        constraints
      );
      const current = regionRef.current;
      if (current && !shouldPrefetchRegion(current.spec, live, viewport, dataset.dataZooms)) {
        return Promise.resolve();
      }
      return engine
        .buildRegion(
          {
            camera: live,
            viewport,
            exploration: exploration.index(),
            explorationVersion,
          },
          undefined,
          publishRegion
        )
        .then((built) => {
          if (!built) return;
          // Ahead-of-the-finger prefetch swaps reveal like any other: the shader
          // masks off whatever the current layer already covered, so only the new
          // leading strip hex-loads in and covered ground stays put.
          publishRegion(built); // region only — the committed camera is untouched
        })
        .catch(() => {
          /* a superseded/failed prefetch is harmless; the current layer stays */
        });
    },
    [
      viewport,
      anchor,
      constraints,
      engine,
      exploration,
      explorationVersion,
      dataset,
      publishRegion,
      cancelRetry,
    ]
  );

  // Measure the readouts at `readoutCameraRef` into the store. `settle` also advances
  // `settledCoverage` and `settledPlaceName`, the copies for consumers that must not re-render
  // mid-gesture.
  const measure = useCallback(
    (settle: boolean) => {
      const cam = readoutCameraRef.current;
      const coverage = viewport
        ? quantizeCoverage(coverageInView(exploration.index(), grid, cam, viewport))
        : 0;
      const placeName = placeNameAt(named, cam.center, cam.zoom);
      sink.set({
        coverage,
        ...(settle ? { settledCoverage: coverage, settledPlaceName: placeName } : null),
        // The same cutoff `coverageInView` uses to bail — read it directly so the chrome can tell
        // "0% explored" apart from "no number means anything here". NOT the same as whether the
        // layer draws: the ladder keeps drawing coarse rungs far below this.
        sectorsVisible: coverageMeasurable(cam.zoom),
        // Zoom-aware: a neighbourhood when the map shows one, the STATE once pulled back past a
        // county (`headlineTiers` in `readout.ts`). Null over ground with no tile yet: a jump to
        // somewhere new, or the leading edge of a fling the prefetch has not kept ahead of.
        placeName,
      });
    },
    [viewport, exploration, grid, named, sink]
  );
  useEffect(() => {
    measureRef.current = measure;
  }, [measure]);
  // A newly published region only changes the place name. It settles only while the readouts sit
  // at a committed camera: the build a commit started lands after it, and the settled name has to
  // come from that region, while a prefetch landing mid-gesture must not re-render the screen.
  // New exploration or a resize changes what the settled number should say.
  useEffect(() => measureRef.current(readoutSettledRef.current), [named]);
  useEffect(
    () => measureRef.current(true),
    // explorationVersion re-keys it: the index is identity-stable but mutable.
    [exploration, explorationVersion, viewport, sink]
  );

  // Keyed on the COMMITTED camera, exactly like the region it has to match: the ladder rung only
  // changes when a build does, so re-measuring mid-gesture would resize the skeleton at a moment
  // nothing else on the map moves.
  const hexLattice = useMemo(
    () => measureHexLattice(grid, camera.center, skeletonResForZoom(camera.zoom)),
    [grid, camera]
  );

  return {
    theme,
    dataZooms: dataset.dataZooms,
    region,
    named,
    pending,
    camera,
    anchor,
    limits,
    hexLattice,
    commit,
    track,
    prefetchAt,
  };
}

function pointInside(point: WorldPoint, bounds: MapDataset['bounds']): boolean {
  return (
    point[0] >= bounds.minX &&
    point[0] <= bounds.maxX &&
    point[1] >= bounds.minY &&
    point[1] <= bounds.maxY
  );
}

/** Same view to within half a screen pixel, a hair of zoom and a hair of rotation. */
function cameraAlmostEqual(a: CameraState, b: CameraState, viewport: Viewport): boolean {
  if (Math.abs(a.zoom - b.zoom) > 1e-4) return false;
  if (Math.abs(normalizeRotation((a.rotation ?? 0) - (b.rotation ?? 0))) > NORTH_EPSILON_RAD)
    return false;
  const s = scaleFor(Math.max(a.zoom, b.zoom));
  return (
    Math.abs(a.center[0] - b.center[0]) * s < 0.5 && Math.abs(a.center[1] - b.center[1]) * s < 0.5
  );
}
