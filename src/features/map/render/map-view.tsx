'use no memo'; // react-compiler: keep it away from Skia/Reanimated JSI objects

import {
  Canvas,
  Circle,
  Group,
  ImageShader,
  Path,
  Rect,
  Shader,
  Skia,
} from '@shopify/react-native-skia';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { StyleSheet, View, type LayoutChangeEvent } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import {
  cancelAnimation,
  Easing,
  runOnJS,
  useAnimatedReaction,
  useDerivedValue,
  useReducedMotion,
  useSharedValue,
  withDecay,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';
import { scheduleOnUI } from 'react-native-worklets';

import {
  applyViewTransform,
  centerBeside,
  drawAnchorFor,
  drawOriginFor,
  scaleFor,
  viewTransformFor,
  visibleWorldRect,
  worldToScreen,
  ZERO_DRAW_ORIGIN,
  type DrawOrigin,
  type ViewTransform,
} from '../core/camera';
import { rgbToHex } from '../core/color';
import {
  applyPan,
  applyPinch,
  clampTranslation,
  hasScaleMotion,
  shouldPrefetchScaleMotion,
  shouldTrackScaleMotion,
  transformDistanceSq,
  translationRange,
  turnedLimits,
} from '../core/gesture';
import {
  NORTH_EPSILON_RAD,
  NORTH_SNAP_RAD,
  furthestZoom,
  normalizeRotation,
  ROTATE_STRIDE_RAD,
  rotateAbout,
  rotationEngages,
  unrotatePoint,
  unrotateVector,
} from '../core/rotation';
import type { LocationFix } from '@/features/social/core/types';

import type {
  CameraState,
  FriendPlace,
  LatLon,
  Rgb,
  ScreenPoint,
  Viewport,
  WorldPoint,
  WorldRect,
} from '../core/types';
import { projectHexLattice } from '../core/hex-lattice';
import { frameCamera, LOCATE_STREET_ZOOM, locateCamera } from '../core/locate-camera';
import { clusterMarkers } from '../core/marker-clusters';
import { PLACED_OCEAN_CRYPTIDS } from '../core/ocean-cryptids';
import type { LiveReadoutStore } from '../hooks/live-readout';
import { useMapEngine } from '../hooks/use-map-engine';
import { latLonToWorld } from '../core/mercator';
import { placeNameInRegion } from '../core/readout';
import { useMapPerfRunner } from '../perf/use-map-perf-runner';
import { FriendLocator } from './friend-locator';
import { FriendClusterPuck } from './friend-cluster-puck';
import { FriendLocatorStack } from './friend-locator-stack';
import { MapLabelLayer, useStableMapLabels } from './map-labels';
import { OceanCryptidLayer } from './ocean-cryptid-layer';
import { regionImageLayout } from './shader-uniforms';
import { getRevealMaskEffect } from './reveal-mask-shader';
import { prevRectUniform, REVEAL_TARGET } from './reveal-mask';
import { useCameraAnimation } from './use-camera-animation';
import { useMapRotation, useNorthAnimation } from './use-map-rotation';
import {
  advanceLayers,
  coveredBy,
  isWhole,
  NO_LAYERS,
  settleLayers,
  wholeUnder,
  type RegionLayers,
} from './region-layers';
import { useRegionBundle } from './use-region-bundle';
import { clipLatticeFor, hexClipInner, hexClipUniforms } from './hex-clip';
import { HexClippedImage } from './hex-clipped-image';
import { YouLocator } from './you-locator';
import { LoadingHexGrid } from './loading-hex-grid';
import { useLoadingStalled } from './use-loading-stalled';
import { SunlightLayer } from './sunlight-layer';

/**
 * Crossfade duration (ms): how long new detail takes to replace what was showing under it —
 * a sharper zoom over a stretched one, buildings on their streets, relief over the canopy.
 */
const CROSSFADE_MS = 260;
/**
 * Hex-by-hex load-in duration (ms) for a region swap. The shader swaps in
 * whatever the previous layer already covered instantly and hex-loads only the
 * newly-exposed ground around it, each hex flaring as it appears — so covered
 * panning stays seamless and only new territory animates. Long enough that the
 * per-hex pop reads.
 */
const REVEAL_MS = 640;
/** Movement (screen px, pan-equivalent) between mid-gesture prefetch checks. */
const PREFETCH_STRIDE_PX = 90;
/**
 * How far ahead of the motion to aim a prefetch build, in frames of current
 * velocity ≈ one build latency (~300 ms) — so a build lands roughly where the
 * camera IS by then, not where it was when the build started.
 */
const PREFETCH_LEAD_FRAMES = 18;
const PREFETCH_LEAD_MAX_PX = 900;
/** Fling below this speed (px/s) settles immediately instead of decaying. */
const MIN_FLING_SPEED = 50;
/**
 * How many friend locations to warm during idle (selected + nearest). Bounded so
 * the tile LRU isn't thrashed out of the region the user is actually looking at.
 */
const FRIEND_PREFETCH_MAX = 4;
/** Double-tap zoom-in factor and animation length. */
const DOUBLE_TAP_FACTOR = 2;
const DOUBLE_TAP_MS = 260;
/**
 * One-finger zoom (iOS / Google Maps): tap, then touch again and drag — down zooms in, up zooms
 * out, about the second touch. The second touch must land within this long and this close to the
 * first tap, and the first must have been a tap (short).
 */
const QUICK_ZOOM_TAP_MS = 250;
const QUICK_ZOOM_GAP_MS = 300;
const QUICK_ZOOM_SLOP_PX = 40;
/**
 * How far the first touch may wander and still count as a tap. Android reports a move for a
 * resting finger's jitter, so "any move is not a tap" never recorded one there.
 */
const QUICK_ZOOM_TAP_DRIFT_PX = 12;
/** Vertical travel of the second touch that commits to zooming. */
const QUICK_ZOOM_ACTIVATE_PX = 6;
/** Vertical drag that doubles (or halves) the scale. */
const QUICK_ZOOM_DOUBLING_PX = 150;

/** Wall clock for gesture worklets (touch events carry no timestamp). */
function gestureNow(): number {
  'worklet';
  return Date.now();
}
/**
 * Screen-space distance (logical px) within which two locators are considered
 * overlapping. Converted into anchor-space before clustering — markers are drawn
 * at `x·k + tx`, so a fixed anchor-space budget silently stops working the moment
 * the camera leaves the anchor zoom, which is why zoomed-out pins used to pile up
 * without ever grouping.
 */
const CLUSTER_OVERLAP_PX = 44;
/**
 * Largest group still worth drawing as a full stack of avatars and name rows.
 * Past this it collapses to one `FriendClusterPuck` — a dozen stacked ASCII
 * panels is taller than the viewport and reads as noise.
 */
const CLUSTER_STACK_MAX = 4;
/**
 * How far apart a cluster's members must land after a puck tap, as a multiple of
 * the overlap budget — enough to actually break the group up rather than
 * re-cluster one zoom level in.
 */
const CLUSTER_SEPARATION_FACTOR = 2.2;
/** Bounds on that zoom, so a degenerate (co-located) cluster still does something sane. */
const CLUSTER_ZOOM_MIN_FACTOR = 1.5;
const CLUSTER_ZOOM_MAX_FACTOR = 8;
/** Locate-me camera animation length. */
const LOCATE_ME_MS = 360;
/** Turning back to north, from the compass or on letting go close to it. */
const NORTH_MS = 280;
/** Camera easings, built once: worklets capture them rather than rebuilding one per animation. */
const EASE_OUT_CUBIC = Easing.out(Easing.cubic);
const EASE_IN_OUT_CUBIC = Easing.inOut(Easing.cubic);
/**
 * Extra view-fractions per side for the loading skeleton's rect. 3.5 makes it 8× the committed
 * view on each axis — three zoom levels of head-room, which is more than one pinch can cover
 * before the gesture ends and the rect is recomputed.
 */
const LOADING_VIEW_PAD = 3.5;
/**
 * Default `onInteraction`. A module constant rather than an optional call, so the touch-down
 * worklet always has a real function to hop to — `runOnJS(undefined)` is fatal on the UI runtime.
 */
const noInteraction = () => {};

interface ScreenRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * A locator on the map: a friend's current position, or our own. No trail comes with it —
 * friends' location history is not retained (FORWARD-SECRECY.md §4.4), and our own trail is
 * passed separately as `selfHistory`.
 */
export interface MapFriendLocation {
  id: string;
  handle: string;
  sigil: string;
  cryptidName?: string;
  color: string;
  location: LatLon;
  latestTs: number;
  stale?: boolean;
  /**
   * The friend told us they have stopped. Distinct from {@link stale}, which means we have lost
   * them — these used to be the same rendering and that was the bug: a settled friend and a dead
   * phone both froze at a position and both faded.
   */
  parked?: boolean;
}

export interface MapTrailLocation {
  readonly id: string;
  readonly location: LatLon;
}

/**
 * On-screen rect (logical px) of a world rect as seen from a fixed anchor camera.
 * All layers are drawn in this single anchor space, so the shared live transform
 * places every one of them consistently — no per-region re-anchoring.
 */
function anchorRect(rect: WorldRect, anchor: CameraState, viewport: Viewport): ScreenRect {
  const [x, y] = worldToScreen(anchor, viewport, [rect.minX, rect.minY]);
  const s = scaleFor(anchor.zoom);
  return { x, y, width: (rect.maxX - rect.minX) * s, height: (rect.maxY - rect.minY) * s };
}

/**
 * The canvas layers under the live view transform, drawn relative to `origin`. Keyed by the origin
 * in `MapView`: a new origin mounts a new group with its layers, so the two change in the same
 * frame, where updating a mounted group's transform would land a frame after its children moved.
 */
function WorldLayers({
  origin,
  k,
  tx,
  ty,
  children,
}: {
  origin: DrawOrigin;
  k: SharedValue<number>;
  tx: SharedValue<number>;
  ty: SharedValue<number>;
  children: ReactNode;
}) {
  // In doubles, where the origin cancels the translation: Skia only sees what is left.
  const transform = useDerivedValue(() => [
    { translateX: tx.value + k.value * origin.x },
    { translateY: ty.value + k.value * origin.y },
    { scale: k.value },
  ]);
  return <Group transform={transform}>{children}</Group>;
}

/** The view a region was built around (its rect minus the pad), in anchor space. */
function regionViewRect(
  spec: { readonly rect: WorldRect; readonly zoom: number; readonly rotation?: number },
  anchor: CameraState,
  viewport: Viewport
): ScreenRect {
  const center: [number, number] = [
    (spec.rect.minX + spec.rect.maxX) / 2,
    (spec.rect.minY + spec.rect.maxY) / 2,
  ];
  const camera = { center, zoom: spec.zoom, rotation: spec.rotation };
  return anchorRect(visibleWorldRect(camera, viewport), anchor, viewport);
}

/**
 * The full-bleed interactive map.
 *
 * Rendering model: every region is rasterized ONCE (GPU dot-field shader) into a
 * static bitmap, drawn in one fixed session-anchor space. The whole visual state
 * is a single anchor-space transform p′ = k·p + t held in Reanimated shared
 * values and mutated ONLY on the UI thread: gestures compose into it exactly
 * (see core/gesture.ts), flings decay it, and double-taps animate it. A second value turns
 * that whole north-up picture about the middle of the viewport (see core/rotation.ts). React
 * never writes it back — commits flow one way (UI → JS) purely to decide which
 * data region to build. So a build landing, a prefetch swap, or any re-render
 * physically cannot move the map under the user's finger.
 *
 * Two layers are kept during a rebuild — the incoming region hex-loads in over
 * the retained outgoing one (a UI-thread wipe that swaps covered ground in
 * instantly and only animates newly-exposed area; no re-rasterization) — so a
 * region swap reads as the world drawing itself in and the map is never blank.
 */
export function MapView({
  readouts,
  onFriendPlace,
  initialCenter = null,
  selfLocation = null,
  selfFix = null,
  selfHistory = [],
  selfSelected = false,
  selfColor = null,
  friends = [],
  selectedFriendId = null,
  explorationEnabled = true,
  highwaysEnabled = true,
  transitEnabled = false,
  structuresEnabled = true,
  peaksEnabled = true,
  accessibilityLabel,
  onSelectSelf,
  onSelectFriend,
  onInteraction = noInteraction,
  locateTarget = null,
  obscuredLeft = 0,
  rotation: sharedRotation,
  northRequestId = 0,
}: {
  /**
   * Where the camera-centred readouts (coverage, place name, `sectorsVisible`) are written, live
   * through gestures. The map never reads it back, so updating it re-renders only its subscribers.
   */
  readouts?: LiveReadoutStore;
  /** The selected friend's place name, resolved at their fix. */
  onFriendPlace?: (place: FriendPlace | null) => void;
  initialCenter?: LatLon | null;
  selfLocation?: LatLon | null;
  /** The full live self fix (accuracy + ts) — feeds live exploration. */
  selfFix?: LocationFix | null;
  selfHistory?: readonly MapTrailLocation[];
  selfSelected?: boolean;
  /**
   * Your own signal color. Falls back to the theme accent (amber) when you have
   * no profile yet — but once you have chosen one, YOU reads in your color
   * everywhere, exactly as friends do. Amber then belongs only to the frontier rim.
   */
  selfColor?: Rgb | null;
  friends?: readonly MapFriendLocation[];
  selectedFriendId?: string | null;
  explorationEnabled?: boolean;
  /** Draw motorways (default true) — the widest strokes on the map. */
  highwaysEnabled?: boolean;
  transitEnabled?: boolean;
  /** Draw building footprints and aeroway surfaces (default true). */
  structuresEnabled?: boolean;
  /** Name summits with their elevations (default true). */
  peaksEnabled?: boolean;
  accessibilityLabel?: string;
  onSelectSelf?: () => void;
  onSelectFriend?: (friendId: string) => void;
  /**
   * A finger landed on the canvas — a tap, a pan, or a pinch. Fired once per gesture at touch
   * down, before it is known whether the map will move, so floating chrome over the map can get
   * out of the way without the map having to give up the gesture to say so.
   *
   * Keep it stable (a `useCallback`): it is a dependency of the composed gesture, so a fresh
   * closure every render rebuilds the pan/pinch handlers.
   */
  onInteraction?: () => void;
  /**
   * Where to fly. With `frame`, the camera is set to hold all of those places (a group of
   * friends opened together) instead of centring on `location`.
   */
  locateTarget?: {
    readonly requestId: number;
    readonly location: LatLon;
    readonly frame?: readonly LatLon[];
    /** Land at street zoom at least, not at the town-wide floor: a link from outside the app. */
    readonly street?: boolean;
  } | null;
  /**
   * Screen px on the leading edge that chrome covers (a wide window's island column). Anything the
   * map centres on is centred in the rest, and when this changes the map pans by half the change,
   * so the point in the middle of what you can see stays there.
   */
  obscuredLeft?: number;
  /**
   * The live rotation, radians clockwise, for chrome that follows it (the compass). The map owns
   * the value and writes it on the UI thread; it is put back to north when the map unmounts.
   */
  rotation?: SharedValue<number>;
  /** Bump to turn the map back to north. */
  northRequestId?: number;
}) {
  const [viewport, setViewport] = useState<Viewport | null>(null);
  const reducedMotion = useReducedMotion();

  // Friend locations to warm during idle: the selected friend first, then the
  // nearest fresh friends (the `friends` prop already arrives nearest-first),
  // capped and stale-filtered so tapping through to a friend lands warm without
  // evicting the region in view. Mapped to world space for the engine.
  const friendTargets = useMemo<readonly WorldPoint[]>(() => {
    const out: WorldPoint[] = [];
    const selected =
      selectedFriendId != null
        ? friends.find((f) => f.id === selectedFriendId && !f.stale)
        : undefined;
    if (selected) out.push(latLonToWorld(selected.location));
    for (const friend of friends) {
      if (out.length >= FRIEND_PREFETCH_MAX) break;
      if (friend.stale || friend.id === selectedFriendId) continue;
      out.push(latLonToWorld(friend.location));
    }
    return out;
  }, [friends, selectedFriendId]);

  const {
    theme,
    dataZooms,
    region,
    pending,
    camera,
    anchor,
    limits,
    hexLattice,
    commit: commitCamera,
    track: trackCamera,
    prefetchAt,
  } = useMapEngine(viewport, initialCenter, selfFix, friendTargets, readouts);
  // Everything on the canvas is laid out against this (see `DRAW_ORIGIN_RANGE_PX`); overlays
  // outside it stay on `anchor`, because they add the transform in doubles before it reaches a view.
  const [drawOrigin, setDrawOrigin] = useState(ZERO_DRAW_ORIGIN);
  const nextDrawOrigin = drawOriginFor(anchor, camera, drawOrigin);
  if (nextDrawOrigin !== drawOrigin) setDrawOrigin(nextDrawOrigin);
  const drawAnchor = useMemo(() => drawAnchorFor(anchor, nextDrawOrigin), [anchor, nextDrawOrigin]);
  const [labelCamera, setLabelCamera] = useState<CameraState | null>(null);
  const commit = useCallback(
    (t: ViewTransform, turned: number) => {
      if (viewport) setLabelCamera(applyViewTransform(anchor, viewport, t, turned));
      return commitCamera(t, turned);
    },
    [commitCamera, viewport, anchor]
  );
  // Your chosen signal, with the theme accent as the pre-profile fallback.
  const selfInk = selfColor ?? theme.canvas.accent;

  // ── The one live view transform (anchor space → screen), UI-thread-owned ──
  const k = useSharedValue(1);
  const tx = useSharedValue(0);
  const ty = useSharedValue(0);
  // Outside (k, tx, ty): it turns the picture those make, about the middle of the viewport.
  const ownRotation = useSharedValue(0);
  const rotation = sharedRotation ?? ownRotation;
  useEffect(
    () => () => {
      rotation.value = 0;
    },
    [rotation]
  );
  const mapRotation = useMapRotation(rotation, viewport);
  const rotationTransform = useDerivedValue(() => [{ rotate: rotation.value }]);
  const { animateNorth, stopNorth } = useNorthAnimation(k, tx, ty, rotation);
  /** This two-finger gesture has turned far enough to be a rotation. */
  const rotating = useSharedValue(false);
  /** How far these fingers have pinched at the furthest (`furthestZoom`). */
  const pinchedBy = useSharedValue(0);
  const {
    animate: animateCamera,
    stop: stopCameraAnimation,
    locating,
  } = useCameraAnimation(k, tx, ty);
  /** Outstanding fling decay animations (x + y); commit when the last ends. */
  const decaysLeft = useSharedValue(0);
  // One-finger zoom bookkeeping: the last tap, and the touch that may turn into a zoom.
  const lastTapAt = useSharedValue(0);
  const lastTapX = useSharedValue(0);
  const lastTapY = useSharedValue(0);
  const touchDownAt = useSharedValue(0);
  const quickZoomArmed = useSharedValue(false);
  const quickZoomX = useSharedValue(0);
  const quickZoomY = useSharedValue(0);
  const quickZoomFrom = useSharedValue<ViewTransform>({ k: 1, tx: 0, ty: 0 });
  const quickZooming = useSharedValue(false);
  /** Transform at the last prefetch check, to gate by movement. */
  const lastPrefetch = useSharedValue<ViewTransform>({ k: 1, tx: 0, ty: 0 });
  const lastPrefetchRotation = useSharedValue(0);
  /** Resets the pan stride origin on the first frame after scale motion ends. */
  const wasScaling = useSharedValue(false);
  /** UI-side backpressure: never enqueue a second JS prefetch behind a blocked build. */
  const prefetchInFlight = useSharedValue(false);
  const cameraUpdateInFlight = useSharedValue(false);
  /** Pinch-only readout updates: the transform last measured, and one JS hop at a time. */
  const lastTracked = useSharedValue<ViewTransform>({ k: 1, tx: 0, ty: 0 });
  const trackInFlight = useSharedValue(false);
  /** Worklet: stop every camera motion — a fling's decays and any camera animation — where it is. */
  const stopMotion = useCallback(() => {
    'worklet';
    cancelAnimation(tx);
    cancelAnimation(ty);
    decaysLeft.value = 0;
    stopCameraAnimation();
  }, [tx, ty, decaysLeft, stopCameraAnimation]);
  const trailStrokeWidth = useDerivedValue(() => 2.5 / Math.max(0.001, k.value));
  const trailDotRadius = useDerivedValue(() => 2.8 / Math.max(0.001, k.value));

  // The pictures on screen, bottom to top (`region-layers.ts`), and how the newest got there.
  const [track, setTrack] = useState<
    RegionLayers & {
      seq: number;
      /** This swap uncovers ground: play the hex reveal, not the crossfade alone. */
      reveal: boolean;
    }
  >({ ...NO_LAYERS, seq: 0, reveal: false });

  // Every layer drawn keeps its bitmap, the whole map under a loading region included.
  const drawnLayers = useMemo(
    () => [track.cur, track.prev, track.base],
    [track.cur, track.prev, track.base]
  );
  // The newest region, rasterized off the render path (see `use-region-bundle.ts`).
  const curBundle = useRegionBundle(
    region,
    {
      palette: theme.canvas,
      explorationEnabled,
      highwaysEnabled,
      transitEnabled,
      structuresEnabled,
    },
    drawnLayers
  );

  const visibleLabels = useStableMapLabels(
    curBundle?.region.geometry ?? null,
    labelCamera ?? anchor,
    viewport,
    { highwaysEnabled, transitEnabled, peaksEnabled }
  );

  const animateProfileCamera = useCallback(
    (
      to: ViewTransform,
      index: number,
      durationMs: number,
      onFinished: (finishedIndex: number) => void
    ) => {
      // Never shortened by reduced motion: the bench measures this exact flight.
      scheduleOnUI(() => {
        'worklet';
        animateCamera(to, durationMs, EASE_IN_OUT_CUBIC, () => runOnJS(onFinished)(index));
      });
    },
    [animateCamera]
  );

  // The bench's flights are north-up.
  const commitProfileCamera = useCallback((t: ViewTransform) => commit(t, 0), [commit]);
  useMapPerfRunner({
    viewport,
    dataZooms,
    anchor,
    current: curBundle,
    animate: animateProfileCamera,
    commit: commitProfileCamera,
  });

  // Region transition (derive-state pattern). A new picture arrives over the ones under it in
  // one of two ways, both UI-thread tweens over bitmaps that are never re-rendered:
  // - Where a picture is already showing, it crossfades (`CROSSFADE_MS`).
  // - Where there is none (the loading grid), it hex-loads (`REVEAL_MS`).
  // The layers under it are RETAINED as the coverage fallback, exactly like a tile map keeps
  // stale tiles under fresh ones: the outgoing picture, and under a region that is still
  // arriving in pieces, the last whole map (`region-layers.ts`).
  const curOpacity = useSharedValue(1);
  // Reveal wipe front (uReveal): 1 = fully shown. Dropped to 0 when a picture with new ground
  // lands, then animated to REVEAL_TARGET so its hexes fill in.
  const revealFront = useSharedValue(REVEAL_TARGET);
  // Crossfade over shown ground during a reveal (uFade).
  const revealFade = useSharedValue(1);
  // Whether the current layer is mid-reveal — while true it draws through the
  // reveal shader (one cheap GPU pass); on completion it hands back to a plain
  // <Image>, so there is zero residual cost once settled. Set here in the
  // derive-during-render block (not an effect) alongside `track`.
  const [revealing, setRevealing] = useState(false);
  const loadingStalled = useLoadingStalled(pending);
  /** The swap has finished on screen: the reveal hands back, and a whole picture lets `base` go. */
  // The tick is a state change per completed swap: it guarantees the canvas paints the final
  // (fully opaque) frame even where shared-value updates alone don't schedule a web repaint —
  // without it a freshly loaded map can sit blank until the first user input.
  const [, setFadeTick] = useState(0);
  const endSwap = () => {
    setRevealing(false);
    setTrack((t) => settleLayers(t));
    setFadeTick((n) => n + 1);
  };
  if (curBundle !== track.cur) {
    const next = advanceLayers(track, curBundle);
    // A picture that lands wholly on a map already showing uncovers nothing: it only
    // crossfades. That is every zoom-in over known ground, every relief upgrade and every
    // stage of a region streaming in over the last whole map. The reveal shader and the
    // full-screen grid under it run only when there is bare ground to fill.
    const reveal =
      Boolean(curBundle?.image && curBundle?.cellImage) && !coveredBy(wholeUnder(next), curBundle);
    if (reveal) {
      revealFront.value = 0; // hexes start hidden; the wipe fills them in
      revealFade.value = 0;
      curOpacity.value = 1; // image is fully opaque — the mask controls visibility
      setRevealing(true);
    } else {
      curOpacity.value = 0; // start hidden this frame (no flash); tween starts post-commit
      setRevealing(false);
    }
    setTrack({ ...next, seq: track.seq + 1, reveal });
  }

  useEffect(() => {
    if (!track.cur) return;
    const fadeMs = reducedMotion ? 0 : CROSSFADE_MS;
    if (track.reveal) {
      curOpacity.value = 1;
      // Cancel any prior wipe so its (finished=false) callback can't end this
      // one — overlapping cold reveals are rare but must not cross-cancel.
      cancelAnimation(revealFront);
      revealFade.value = withTiming(1, { duration: fadeMs });
      revealFront.value = withTiming(
        REVEAL_TARGET,
        { duration: reducedMotion ? 0 : REVEAL_MS },
        (fin) => {
          if (fin) runOnJS(endSwap)();
        }
      );
    } else {
      curOpacity.value = withTiming(1, { duration: fadeMs }, (fin) => {
        if (fin) runOnJS(endSwap)();
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [track.seq]);

  // Already-built bitmaps — the outgoing layer reuses the bundle it was rendered
  // with, so no region is ever rasterized a second time.
  const curImage = track.cur?.image ?? null;
  const prevImage = track.prev?.image ?? null;
  const baseImage = track.base?.image ?? null;
  /** Tiles of the current region are still missing: its bitmap is clear there. */
  const curHasHoles = (track.cur?.region.holes?.length ?? 0) > 0;
  const prevHasHoles = (track.prev?.region.holes?.length ?? 0) > 0;
  /** Current region's cell texture — sampled by the reveal wipe for its alpha. */
  const curCellImage = track.cur?.cellImage ?? null;

  const revealEffect = useMemo(() => getRevealMaskEffect(), []);

  const curRect = useMemo(
    () =>
      track.cur && viewport ? anchorRect(track.cur.region.spec.rect, drawAnchor, viewport) : null,
    [track.cur, drawAnchor, viewport]
  );
  // Cell state follows the data rect; the bitmap has its own pixel-aligned bounds.
  const curRectSk = useMemo(
    () => (curRect ? Skia.XYWHRect(curRect.x, curRect.y, curRect.width, curRect.height) : null),
    [curRect]
  );
  const prevRect = useMemo(
    () =>
      track.prev && viewport ? anchorRect(track.prev.region.spec.rect, drawAnchor, viewport) : null,
    [track.prev, drawAnchor, viewport]
  );
  const baseRect = useMemo(
    () =>
      track.base && viewport ? anchorRect(track.base.region.spec.rect, drawAnchor, viewport) : null,
    [track.base, drawAnchor, viewport]
  );
  const baseImageRect = useMemo(
    () =>
      track.base && viewport
        ? anchorRect(regionImageLayout(track.base.region.spec).rect, drawAnchor, viewport)
        : null,
    [track.base, drawAnchor, viewport]
  );
  const curImageRect = useMemo(
    () =>
      track.cur && viewport
        ? anchorRect(regionImageLayout(track.cur.region.spec).rect, drawAnchor, viewport)
        : null,
    [track.cur, drawAnchor, viewport]
  );
  const prevImageRect = useMemo(
    () =>
      track.prev && viewport
        ? anchorRect(regionImageLayout(track.prev.region.spec).rect, drawAnchor, viewport)
        : null,
    [track.prev, drawAnchor, viewport]
  );
  const curImageRectSk = useMemo(
    () =>
      curImageRect
        ? Skia.XYWHRect(curImageRect.x, curImageRect.y, curImageRect.width, curImageRect.height)
        : null,
    [curImageRect]
  );
  const prevImageRectSk = useMemo(
    () =>
      prevImageRect
        ? Skia.XYWHRect(prevImageRect.x, prevImageRect.y, prevImageRect.width, prevImageRect.height)
        : null,
    [prevImageRect]
  );
  const baseImageRectSk = useMemo(
    () =>
      baseImageRect
        ? Skia.XYWHRect(baseImageRect.x, baseImageRect.y, baseImageRect.width, baseImageRect.height)
        : null,
    [baseImageRect]
  );
  // The areas the layers underneath already show — the reveal shader crossfades over
  // them and only hex-loads the newly-exposed ground around them.
  const prevRectVec = useMemo(
    () => prevRectUniform(prevImage ? prevRect : null),
    [prevImage, prevRect]
  );
  const baseRectVec = useMemo(
    () => prevRectUniform(baseImage ? baseRect : null),
    [baseImage, baseRect]
  );

  const selfAnchor = useMemo(
    () =>
      viewport && selfLocation
        ? worldToScreen(anchor, viewport, latLonToWorld(selfLocation))
        : null,
    [anchor, viewport, selfLocation]
  );
  const locatorAnchors = useMemo(() => {
    if (!viewport) return [];
    const anchoredFriends = friends.map((friend) => ({
      ...friend,
      kind: 'friend' as const,
      anchor: worldToScreen(anchor, viewport, latLonToWorld(friend.location)),
    }));
    return selfAnchor
      ? [
          ...anchoredFriends,
          {
            id: 'self',
            kind: 'self' as const,
            anchor: selfAnchor,
            color: rgbToHex(selfInk),
          },
        ]
      : anchoredFriends;
  }, [anchor, friends, selfAnchor, selfInk, viewport]);
  /**
   * Anchor-space px per screen px at the COMMITTED camera. Every overlay is laid
   * out in anchor space and only translated by the live UI-thread transform, so
   * a screen-space budget has to be divided by this to mean anything. It follows
   * the committed camera (gesture end), exactly like the region layer does —
   * clusters resettle when the pinch does.
   */
  const committedScale = Math.pow(2, camera.zoom - anchor.zoom);
  /**
   * Where the loading skeleton is drawn: the committed view, padded by {@link LOADING_VIEW_PAD}
   * per side. It is deliberately far larger than anything on screen — a pinch can outrun the
   * committed camera by a couple of zoom levels before the gesture ends and a new rect is
   * computed, and the whole point of the skeleton is to be ALREADY there when the view arrives.
   * Skia clips it to the canvas, so the extra area costs nothing but the numbers.
   */
  const loadingRect = useMemo(() => {
    if (!viewport) return null;
    const [cx, cy] = worldToScreen(drawAnchor, viewport, camera.center);
    const width = (viewport.width / committedScale) * (1 + 2 * LOADING_VIEW_PAD);
    const height = (viewport.height / committedScale) * (1 + 2 * LOADING_VIEW_PAD);
    return { x: cx - width / 2, y: cy - height / 2, width, height };
  }, [drawAnchor, camera, viewport, committedScale]);
  const loadingLattice = useMemo(
    () =>
      hexLattice && viewport ? projectHexLattice(hexLattice, drawAnchor, camera, viewport) : null,
    [hexLattice, drawAnchor, camera, viewport]
  );
  /**
   * The lattice the built map's edge is cut along (`hex-clip.ts`), so the loaded area ends on the
   * skeleton's cells instead of as a rectangle in the hex field. Only while the skeleton is drawn.
   *
   * Neither depends on the exploration layer: the skeleton is how the map says it is still
   * loading. It used to mount only with exploration on, so hiding your explored cells also hid
   * every sign that a region was on its way.
   *
   * Decided per region, and null when its cells are too big for its pad (`clipLatticeFor`).
   */
  const curClipLattice = useMemo(
    () =>
      track.cur && curRect && viewport
        ? clipLatticeFor(
            curRect,
            regionViewRect(track.cur.region.spec, drawAnchor, viewport),
            loadingLattice
          )
        : null,
    [track.cur, curRect, drawAnchor, viewport, loadingLattice]
  );
  const prevClipLattice = useMemo(
    () =>
      track.prev && prevRect && viewport
        ? clipLatticeFor(
            prevRect,
            regionViewRect(track.prev.region.spec, drawAnchor, viewport),
            loadingLattice
          )
        : null,
    [track.prev, prevRect, drawAnchor, viewport, loadingLattice]
  );
  const baseClipLattice = useMemo(
    () =>
      track.base && baseRect && viewport
        ? clipLatticeFor(
            baseRect,
            regionViewRect(track.base.region.spec, drawAnchor, viewport),
            loadingLattice
          )
        : null,
    [track.base, baseRect, drawAnchor, viewport, loadingLattice]
  );
  // A picture with tiles still missing is cut around them along the same cells (`hex-clip.ts`).
  const curHoleLattice = curHasHoles ? loadingLattice : null;
  const prevHoleLattice = prevHasHoles ? loadingLattice : null;
  // The skeleton may skip only what a clipped bitmap is sure to cover: the newest picture
  // once it is whole and has arrived, and until then the whole map under it.
  const curCovered = useMemo(
    () => (curRect && curClipLattice ? hexClipInner(curRect, curClipLattice) : curRect),
    [curRect, curClipLattice]
  );
  const underCovered = useMemo(() => {
    const under = wholeUnder(track);
    if (!under) return null;
    const [rect, lattice] =
      under === track.prev ? [prevRect, prevClipLattice] : [baseRect, baseClipLattice];
    return rect && lattice ? hexClipInner(rect, lattice) : rect;
  }, [track, prevRect, prevClipLattice, baseRect, baseClipLattice]);
  const gridCovered = !revealing && isWhole(track.cur) ? curCovered : underCovered;
  const revealHexUniforms = useMemo(
    () =>
      curRect
        ? hexClipUniforms(curRect, curClipLattice, curHoleLattice)
        : hexClipUniforms(ZERO_RECT, null),
    [curRect, curClipLattice, curHoleLattice]
  );
  const revealUniforms = useDerivedValue(
    () => ({
      uReveal: revealFront.value,
      uFade: revealFade.value,
      uPrevRect: prevRectVec,
      uBaseRect: baseRectVec,
      ...revealHexUniforms,
    }),
    [prevRectVec, baseRectVec, revealHexUniforms]
  );
  const locatorClusters = useMemo(
    () => clusterMarkers(locatorAnchors, CLUSTER_OVERLAP_PX / committedScale),
    [locatorAnchors, committedScale]
  );
  const selfTrailPoints = useMemo(
    () =>
      viewport
        ? selfHistory.map(({ id, location }) => ({
            id,
            screen: worldToScreen(drawAnchor, viewport, latLonToWorld(location)),
          }))
        : [],
    [drawAnchor, selfHistory, viewport]
  );
  // Only our own trail is ever drawn: a friend is a single dot at their last known position with
  // nothing behind it to draw (FORWARD-SECRECY.md §4.4), so selecting one highlights their locator.
  const selectedTrail = useMemo(() => {
    if (!viewport || !selfSelected) return null;
    return buildTrail(selfTrailPoints, `rgb(${selfInk.join(', ')})`);
  }, [selfInk, selfSelected, selfTrailPoints, viewport]);
  useEffect(() => {
    const path = selectedTrail?.path;
    return () => path?.dispose();
  }, [selectedTrail]);

  const friendPlace = useMemo(() => {
    const friend = friends.find((candidate) => candidate.id === selectedFriendId);
    if (!friend) return null;
    return {
      id: friend.id,
      location: friend.location,
      name:
        region && region.spec.tileZoom >= 10
          ? placeNameInRegion(region.places, region.spec.rect, friend.location)
          : null,
    };
  }, [friends, region, selectedFriendId]);
  useEffect(() => {
    onFriendPlace?.(friendPlace);
  }, [friendPlace, onFriendPlace]);

  // Viewport resize (rotation, window resize): anchor-space px depend on the
  // viewport, so re-express the current camera in the new space. The only place
  // React ever writes the transform — gestures don't survive a resize anyway.
  const prevViewportRef = useRef<Viewport | null>(null);
  useEffect(() => {
    if (!viewport) return;
    const prev = prevViewportRef.current;
    prevViewportRef.current = viewport;
    if (!prev) return;
    scheduleOnUI(stopCameraAnimation);
    const cam = applyViewTransform(anchor, prev, { k: k.value, tx: tx.value, ty: ty.value });
    const t = viewTransformFor(anchor, viewport, cam);
    k.value = t.k;
    tx.value = t.tx;
    ty.value = t.ty;
    commitCamera(t, rotation.value);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewport, anchor]);

  // What the camera is framed beside. Starts at 0, so the opening camera — centred on the whole
  // viewport by the engine — is moved into the uncovered part on the first viewport. A locate reads
  // it rather than depending on `obscuredLeft`: a change in what is obscured is a pan of its own,
  // never a reason to fly to the last locate target again. This effect is declared first, so in a
  // render that changes both, the locate already sees the new value.
  const framedBesideRef = useRef(0);
  useEffect(() => {
    if (!viewport) return;
    const delta = obscuredLeft - framedBesideRef.current;
    if (delta === 0) return;
    framedBesideRef.current = obscuredLeft;
    scheduleOnUI(stopCameraAnimation);
    const current = applyViewTransform(
      anchor,
      viewport,
      { k: k.value, tx: tx.value, ty: ty.value },
      rotation.value
    );
    const moved = viewTransformFor(anchor, viewport, centerBeside(current, delta));
    const t = limits ? clampTranslation(moved, turnedLimits(limits, rotation.value)) : moved;
    k.value = t.k;
    tx.value = t.tx;
    ty.value = t.ty;
    commit(t, rotation.value);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [obscuredLeft, viewport, anchor]);

  useEffect(() => {
    if (!viewport || !limits || !locateTarget) return;
    scheduleOnUI(stopMotion);

    const turned = rotation.value;
    const current = applyViewTransform(
      anchor,
      viewport,
      { k: k.value, tx: tx.value, ty: ty.value },
      turned
    );
    // A floor on the fly-to, never a snap: someone looking at the whole region is taken in to
    // town-wide, and someone already closer than that keeps the zoom they chose. The dataset's
    // own limits still win — `limits` carries them as k, so they come back as zooms here.
    const zoomCeiling = anchor.zoom + Math.log2(limits.kMax);
    const zoomFloor = anchor.zoom + Math.log2(limits.kMin);
    const to = clampTranslation(
      viewTransformFor(
        anchor,
        viewport,
        centerBeside(
          locateTarget.frame && locateTarget.frame.length > 1
            ? {
                ...frameCamera(
                  locateTarget.frame.map(latLonToWorld),
                  viewport,
                  zoomFloor,
                  Math.max(zoomCeiling, zoomFloor)
                ),
                // Like any locate: which way up the map is stays the user's.
                rotation: current.rotation,
              }
            : locateCamera(
                current,
                latLonToWorld(locateTarget.location),
                viewport,
                region?.spec ?? null,
                zoomFloor,
                Math.max(zoomCeiling, zoomFloor),
                locateTarget.street ? LOCATE_STREET_ZOOM : undefined
              ),
          framedBesideRef.current
        )
      ),
      turnedLimits(limits, turned)
    );
    const durationMs = reducedMotion ? 0 : LOCATE_ME_MS;
    // Start destination demand now, not after an animation callback crosses the bridge.
    commitCamera(to, turned);
    lastPrefetch.value = to;
    scheduleOnUI(() => {
      'worklet';
      animateCamera(
        to,
        durationMs,
        EASE_OUT_CUBIC,
        () => runOnJS(commit)(to, rotation.value),
        true
      );
    });
    // Shared values are stable references; requestId intentionally retriggers
    // when the user taps locate again at the same coordinates.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [locateTarget?.requestId, viewport, anchor, limits, reducedMotion, commit]);

  // Back to north, about the middle of the map you can see: beside a column that is not the middle
  // of the viewport.
  useEffect(() => {
    if (!viewport || !limits || northRequestId === 0) return;
    const pivotX = (viewport.width + framedBesideRef.current) / 2;
    const durationMs = reducedMotion ? 0 : NORTH_MS;
    scheduleOnUI(() => {
      'worklet';
      if (rotation.value === 0) return;
      stopMotion();
      animateNorth(
        viewport,
        pivotX,
        durationMs,
        EASE_OUT_CUBIC,
        (t, angle) => clampTranslation(t, turnedLimits(limits, angle)),
        () => runOnJS(commit)({ k: k.value, tx: tx.value, ty: ty.value }, 0)
      );
    });
    // Only a new request turns the map.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [northRequestId]);

  /**
   * Zoom in on a cluster until its members separate. Reuses the double-tap path
   * exactly — `applyPinch` around the puck's own screen position, one shared
   * timing curve for (k, tx, ty) so the tapped point stays fixed — rather than
   * introducing a second way to move the camera. The factor is derived from the
   * group's actual anchor-space spread, so a tight pair gets a big push and a
   * loose group gets a small one; a co-located group falls back to the floor.
   */
  const separateCluster = useCallback(
    (cluster: readonly { readonly anchor: ScreenPoint }[]) => {
      if (!limits) return;
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const { anchor: point } of cluster) {
        minX = Math.min(minX, point[0]);
        maxX = Math.max(maxX, point[0]);
        minY = Math.min(minY, point[1]);
        maxY = Math.max(maxY, point[1]);
      }
      const spreadAnchor = Math.max(maxX - minX, maxY - minY);
      const centerX = (minX + maxX) / 2;
      const centerY = (minY + maxY) / 2;
      const durationMs = reducedMotion ? 0 : DOUBLE_TAP_MS;

      // On the UI thread, from the transform on screen there and then: a focal point computed on JS
      // from a frame that has since moved on would not be where the puck is.
      scheduleOnUI(() => {
        'worklet';
        stopMotion();
        const from: ViewTransform = { k: k.value, tx: tx.value, ty: ty.value };
        const spreadScreen = spreadAnchor * from.k;
        const wanted = CLUSTER_SEPARATION_FACTOR * CLUSTER_OVERLAP_PX;
        const factor = Math.min(
          CLUSTER_ZOOM_MAX_FACTOR,
          Math.max(CLUSTER_ZOOM_MIN_FACTOR, wanted / Math.max(spreadScreen, 1))
        );
        // Pinch around where the puck actually sits on screen, so the group stays
        // under the finger while the map opens up around it.
        const to = applyPinch(
          from,
          factor,
          centerX * from.k + from.tx,
          centerY * from.k + from.ty,
          turnedLimits(limits, rotation.value)
        );
        animateCamera(to, durationMs, EASE_OUT_CUBIC, () => runOnJS(commit)(to, rotation.value));
      });
    },
    // Shared values are stable refs; `limits`/`commit` are the real inputs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [limits, commit, reducedMotion, stopMotion, animateCamera]
  );

  // A pending download must not stop the displayed camera advancing for labels.
  const requestPrefetch = useCallback(
    (future: ViewTransform | null, current: ViewTransform, turned: number) => {
      if (viewport) setLabelCamera(applyViewTransform(anchor, viewport, current, turned));
      // The island's readouts ride the same throttled hop as the labels.
      trackCamera(current, turned);
      cameraUpdateInFlight.value = false;
      if (!future) return;
      void prefetchAt(future, turned).finally(() => {
        prefetchInFlight.value = false;
      });
    },
    [prefetchAt, prefetchInFlight, cameraUpdateInFlight, viewport, anchor, trackCamera]
  );
  const trackReadout = useCallback(
    (t: ViewTransform, turned: number) => {
      trackCamera(t, turned);
      trackInFlight.value = false;
    },
    [trackCamera, trackInFlight]
  );

  // Mid-pan/fling prefetch: request a region about one build latency ahead of
  // translation. Scale motion keeps transforming the padded retained bitmap and
  // coalesces to one edge-coverage request plus the final commit; building at
  // every scale stride starved Hermes long after a pinch had visually ended.
  useAnimatedReaction(
    () => ({ k: k.value, tx: tx.value, ty: ty.value, rotation: rotation.value }),
    (t, prev) => {
      if (!limits || !prev || locating.value) return;
      // A turn uncovers ground too, and is never quite free of scale motion.
      const turnedFar =
        Math.abs(normalizeRotation(t.rotation - lastPrefetchRotation.value)) >= ROTATE_STRIDE_RAD;
      if (hasScaleMotion(t, prev)) {
        wasScaling.value = true;
        if (!trackInFlight.value && shouldTrackScaleMotion(t, lastTracked.value)) {
          lastTracked.value = t;
          trackInFlight.value = true;
          runOnJS(trackReadout)(t, t.rotation);
        }
        if (turnedFar || shouldPrefetchScaleMotion(t, prev, lastPrefetch.value)) {
          lastPrefetch.value = t;
          lastPrefetchRotation.value = t.rotation;
          if (!cameraUpdateInFlight.value) {
            cameraUpdateInFlight.value = true;
            const future = prefetchInFlight.value
              ? null
              : clampTranslation(t, turnedLimits(limits, t.rotation));
            if (future) prefetchInFlight.value = true;
            runOnJS(requestPrefetch)(future, t, t.rotation);
          }
        } else if (t.k > prev.k) {
          // Zoom-in can never expose an outer edge; track it only to reset the
          // cumulative ratio for a later zoom-out.
          lastPrefetch.value = t;
        }
        return;
      }
      if (wasScaling.value) {
        wasScaling.value = false;
        lastPrefetch.value = t;
        return;
      }
      if (
        !turnedFar &&
        transformDistanceSq(t, lastPrefetch.value) < PREFETCH_STRIDE_PX * PREFETCH_STRIDE_PX
      )
        return;
      lastPrefetch.value = t;
      lastPrefetchRotation.value = t.rotation;
      if (cameraUpdateInFlight.value) return;
      cameraUpdateInFlight.value = true;
      if (prefetchInFlight.value) {
        runOnJS(requestPrefetch)(null, t, t.rotation);
        return;
      }
      prefetchInFlight.value = true;
      let dx = (t.tx - prev.tx) * PREFETCH_LEAD_FRAMES;
      let dy = (t.ty - prev.ty) * PREFETCH_LEAD_FRAMES;
      const lead = Math.hypot(dx, dy);
      if (lead > PREFETCH_LEAD_MAX_PX) {
        dx *= PREFETCH_LEAD_MAX_PX / lead;
        dy *= PREFETCH_LEAD_MAX_PX / lead;
      }
      runOnJS(requestPrefetch)(
        clampTranslation(
          { k: t.k, tx: t.tx + dx, ty: t.ty + dy },
          turnedLimits(limits, t.rotation)
        ),
        t,
        t.rotation
      );
    },
    [requestPrefetch, trackReadout, limits]
  );

  const composedGesture = useMemo(() => {
    if (!limits) return Gesture.Tap().enabled(false);

    const stopFling = stopMotion;
    const centerX = limits.viewW / 2;
    const centerY = limits.viewH / 2;
    /** A touch in the north-up space the gesture math composes in. */
    const northUp = (x: number, y: number) => {
      'worklet';
      return unrotatePoint(x, y, rotation.value, centerX, centerY);
    };

    // Touch down, before activation: the map has not claimed the gesture yet, so a tap that only
    // dismisses a popover still reaches whatever it was meant for.
    const beginTouch = () => {
      'worklet';
      stopFling();
      // Here and not when the rotation begins: iOS begins that only once it recognises a turn,
      // which is part-way through the pinch it has to be judged against.
      pinchedBy.value = 0;
      runOnJS(onInteraction)();
    };

    const commitNow = () => {
      'worklet';
      runOnJS(commit)({ k: k.value, tx: tx.value, ty: ty.value }, rotation.value);
    };

    const pan = Gesture.Pan()
      .maxPointers(2)
      .onBegin(beginTouch)
      .onChange((e) => {
        const d = unrotateVector(e.changeX, e.changeY, rotation.value);
        const t = applyPan(
          { k: k.value, tx: tx.value, ty: ty.value },
          d.x,
          d.y,
          turnedLimits(limits, rotation.value)
        );
        tx.value = t.tx;
        ty.value = t.ty;
      })
      .onEnd((e) => {
        const speed = Math.hypot(e.velocityX, e.velocityY);
        if (speed < MIN_FLING_SPEED) {
          commitNow();
          return;
        }
        const v = unrotateVector(e.velocityX, e.velocityY, rotation.value);
        const kNow = k.value;
        const lim = turnedLimits(limits, rotation.value);
        const [txLo, txHi] = translationRange(
          kNow,
          lim.boundsX,
          lim.boundsW,
          lim.viewW,
          lim.insetX
        );
        const [tyLo, tyHi] = translationRange(
          kNow,
          lim.boundsY,
          lim.boundsH,
          lim.viewH,
          lim.insetY
        );
        const onDecayEnd = (finished?: boolean) => {
          'worklet';
          decaysLeft.value -= 1;
          if (finished && decaysLeft.value === 0) commitNow();
        };
        decaysLeft.value = 2;
        tx.value = withDecay({ velocity: v.x, clamp: [txLo, txHi] }, onDecayEnd);
        ty.value = withDecay({ velocity: v.y, clamp: [tyLo, tyHi] }, onDecayEnd);
      });

    const pinch = Gesture.Pinch()
      .onBegin(beginTouch)
      .onChange((e) => {
        pinchedBy.value = furthestZoom(pinchedBy.value, e.scale);
        const focal = northUp(e.focalX, e.focalY);
        const t = applyPinch(
          { k: k.value, tx: tx.value, ty: ty.value },
          e.scaleChange,
          focal.x,
          focal.y,
          turnedLimits(limits, rotation.value)
        );
        k.value = t.k;
        tx.value = t.tx;
        ty.value = t.ty;
      })
      .onEnd(commitNow);

    const rotate = Gesture.Rotation()
      .onBegin(() => {
        rotating.value = false;
      })
      .onChange((e) => {
        if (!rotating.value) {
          // The turn it took to get here is dropped, not caught up on: the map starts from still.
          if (!rotationEngages(e.rotation, pinchedBy.value)) return;
          rotating.value = true;
          stopNorth();
          return;
        }
        const from = rotation.value;
        const to = normalizeRotation(from + e.rotationChange);
        const t = clampTranslation(
          rotateAbout(
            { k: k.value, tx: tx.value, ty: ty.value },
            from,
            to,
            e.anchorX,
            e.anchorY,
            centerX,
            centerY
          ),
          turnedLimits(limits, to)
        );
        rotation.value = to;
        tx.value = t.tx;
        ty.value = t.ty;
      })
      .onEnd(() => {
        if (!rotating.value) return;
        rotating.value = false;
        const off = Math.abs(rotation.value);
        if (off > NORTH_SNAP_RAD) {
          commitNow();
          return;
        }
        // Nearly north is meant as north. About the middle, so a finger still panning is left be.
        animateNorth(
          { width: limits.viewW, height: limits.viewH },
          centerX,
          reducedMotion || off < NORTH_EPSILON_RAD ? 0 : NORTH_MS,
          EASE_OUT_CUBIC,
          (t, angle) => clampTranslation(t, turnedLimits(limits, angle)),
          commitNow
        );
      });

    const doubleTap = Gesture.Tap()
      .numberOfTaps(2)
      .maxDuration(260)
      .onEnd((e, success) => {
        if (!success) return;
        stopFling();
        const from: ViewTransform = { k: k.value, tx: tx.value, ty: ty.value };
        const focal = northUp(e.x, e.y);
        const to = applyPinch(
          from,
          DOUBLE_TAP_FACTOR,
          focal.x,
          focal.y,
          turnedLimits(limits, rotation.value)
        );
        // Linear interpolation of (k, tx, ty) on ONE clock keeps the tapped point exactly fixed
        // for the whole animation (see `useCameraAnimation`). Reduced motion lands at once, as
        // `withTiming`'s system default did.
        animateCamera(to, reducedMotion ? 0 : DOUBLE_TAP_MS, EASE_OUT_CUBIC, () =>
          runOnJS(commit)(to, rotation.value)
        );
      });

    // Tap, then touch-hold-drag. RNGH has no such gesture, so this one stays undecided while it
    // watches: it records each short touch as a tap, arms when a touch lands right after one, and
    // activates (beating the double tap and the pan in the race) only once that armed touch moves.
    // Undecided, it never holds up an ordinary pan or pinch: whichever activates first cancels it.
    //
    // The scale is driven from the touch's own view-relative position against a snapshot taken
    // when it landed, not from the pan's accumulated translation: one source of coordinates for
    // the anchor and the drag, and the zoom is a pure function of where the finger is.
    const quickZoom = Gesture.Pan()
      .manualActivation(true)
      .maxPointers(1)
      .onTouchesDown((e, manager) => {
        const touch = e.allTouches[0];
        if (e.numberOfTouches !== 1 || !touch) {
          manager.fail();
          return;
        }
        const now = gestureNow();
        touchDownAt.value = now;
        quickZooming.value = false;
        quickZoomArmed.value =
          now - lastTapAt.value < QUICK_ZOOM_GAP_MS &&
          Math.hypot(touch.x - lastTapX.value, touch.y - lastTapY.value) < QUICK_ZOOM_SLOP_PX;
        quickZoomX.value = touch.x;
        quickZoomY.value = touch.y;
        // A tap only ever arms the touch right after it.
        if (quickZoomArmed.value) {
          lastTapAt.value = 0;
          stopFling();
          quickZoomFrom.value = { k: k.value, tx: tx.value, ty: ty.value };
        }
      })
      .onTouchesMove((e, manager) => {
        const touch = e.allTouches[0];
        if (e.numberOfTouches !== 1 || !touch) {
          manager.fail();
          return;
        }
        const dy = touch.y - quickZoomY.value;
        if (!quickZoomArmed.value) {
          // Still possibly the first tap; fail only once it is clearly a drag.
          if (Math.hypot(touch.x - quickZoomX.value, dy) > QUICK_ZOOM_TAP_DRIFT_PX) manager.fail();
          return;
        }
        if (!quickZooming.value) {
          if (Math.abs(dy) <= QUICK_ZOOM_ACTIVATE_PX) return;
          quickZooming.value = true;
          manager.activate();
        }
        // Down zooms in, up zooms out, about where the second touch landed.
        const focal = northUp(quickZoomX.value, quickZoomY.value);
        const t = applyPinch(
          quickZoomFrom.value,
          Math.pow(2, dy / QUICK_ZOOM_DOUBLING_PX),
          focal.x,
          focal.y,
          turnedLimits(limits, rotation.value)
        );
        k.value = t.k;
        tx.value = t.tx;
        ty.value = t.ty;
      })
      .onTouchesUp((e, manager) => {
        const touch = e.changedTouches[0];
        if (
          !quickZoomArmed.value &&
          touch &&
          gestureNow() - touchDownAt.value < QUICK_ZOOM_TAP_MS &&
          Math.hypot(touch.x - quickZoomX.value, touch.y - quickZoomY.value) <
            QUICK_ZOOM_TAP_DRIFT_PX
        ) {
          lastTapAt.value = gestureNow();
          lastTapX.value = touch.x;
          lastTapY.value = touch.y;
        }
        manager.end();
      })
      .onTouchesCancelled((_e, manager) => manager.fail())
      .onEnd(commitNow);

    return Gesture.Race(quickZoom, doubleTap, Gesture.Simultaneous(pan, pinch, rotate));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    limits,
    commit,
    prefetchAt,
    onInteraction,
    stopMotion,
    animateCamera,
    animateNorth,
    stopNorth,
    rotation,
    reducedMotion,
  ]);

  // Derived (not the raw shared value): Skia's prop binding tracks derived
  // values reliably on every platform.
  const curOpacityValue = useDerivedValue(() => curOpacity.value);

  const onLayout = (e: LayoutChangeEvent) => {
    const { width, height } = e.nativeEvent.layout;
    if (width > 0 && height > 0) {
      setViewport((v) => (v && v.width === width && v.height === height ? v : { width, height }));
    }
  };

  return (
    <View
      style={[styles.fill, { backgroundColor: theme.chrome.bg }]}
      onLayout={onLayout}
      testID="map-view"
    >
      {/* Everything touchable lives inside this detector. The locators used to be
          siblings AFTER it, which put them outside the gesture tree entirely — a
          finger landing on the YOU marker never reached the map's pan/pinch, so
          the gesture simply did not happen. Nested here, RNGH lets the pan claim
          the touch once the finger moves (the Pressable cancels its own press),
          while a clean tap still selects.

          The locators are siblings OF the accessible canvas view, not children of
          it: `accessible` collapses descendants into one element, which would hide
          every locator button from screen readers. */}
      <GestureDetector gesture={composedGesture}>
        <View style={styles.fill}>
          <View
            accessible={Boolean(accessibilityLabel)}
            accessibilityLabel={accessibilityLabel}
            accessibilityRole="image"
            accessibilityState={{ busy: Boolean(pending) }}
            style={styles.fill}
          >
            {viewport && (
              <Canvas style={styles.fill}>
                <Group
                  origin={{ x: viewport.width / 2, y: viewport.height / 2 }}
                  transform={rotationTransform}
                >
                  <WorldLayers
                    key={`${nextDrawOrigin.x},${nextDrawOrigin.y}`}
                    origin={nextDrawOrigin}
                    k={k}
                    tx={tx}
                    ty={ty}
                  >
                    {/* Under the region layers, always: the grid only shows where the map has
                        nothing yet — and the reveal wipe uncovers the real tiles over it rather
                        than flashing them onto bare background. The bitmaps are opaque, so it is
                        cut around the one that is currently covering, and draws no pixel that
                        something else is about to paint over. */}
                    {loadingRect && loadingLattice && (
                      <LoadingHexGrid
                        rect={loadingRect}
                        covered={gridCovered}
                        lattice={loadingLattice}
                        loading={Boolean(pending) || revealing}
                        stalled={loadingStalled && !revealing}
                        reducedMotion={reducedMotion}
                        ink={theme.canvas.streetLabel}
                      />
                    )}
                    {/* Retained coverage layers, under the newest picture: the last whole map
                        while a region is still arriving in pieces, then the outgoing picture.
                        The reveal crossfades over what they show and hex-loads the rest. */}
                    {baseImage && baseRect && baseImageRect && (
                      <HexClippedImage
                        image={baseImage}
                        rect={baseRect}
                        imageRect={baseImageRect}
                        lattice={baseClipLattice}
                      />
                    )}
                    {prevImage && prevRect && prevImageRect && (
                      <HexClippedImage
                        image={prevImage}
                        rect={prevRect}
                        imageRect={prevImageRect}
                        lattice={prevClipLattice}
                        holes={prevHoleLattice}
                      />
                    )}
                    {curImage &&
                      curRect &&
                      curImageRect &&
                      (revealing && revealEffect && curCellImage && curRectSk && curImageRectSk ? (
                        // Hex load-in: paint the finished bitmap through the reveal
                        // wipe (one cheap GPU pass). Bounded to curRect; hands back to
                        // <Image> the instant the wipe completes.
                        <Rect
                          x={curRect.x}
                          y={curRect.y}
                          width={curRect.width}
                          height={curRect.height}
                        >
                          <Shader source={revealEffect} uniforms={revealUniforms}>
                            <ImageShader image={curImage} rect={curImageRectSk} fit="fill" />
                            <ImageShader image={curCellImage} rect={curRectSk} fit="fill" />
                            {/* Only their alpha is read, and only inside uPrevRect / uBaseRect;
                                with no such layer that rect is empty and any image will do. */}
                            <ImageShader
                              image={prevImage ?? curImage}
                              rect={(prevImage && prevImageRectSk) || curImageRectSk}
                              fit="fill"
                            />
                            <ImageShader
                              image={baseImage ?? curImage}
                              rect={(baseImage && baseImageRectSk) || curImageRectSk}
                              fit="fill"
                            />
                          </Shader>
                        </Rect>
                      ) : (
                        <HexClippedImage
                          image={curImage}
                          rect={curRect}
                          imageRect={curImageRect}
                          lattice={curClipLattice}
                          holes={curHoleLattice}
                          opacity={curOpacityValue}
                        />
                      ))}
                    {selectedTrail ? (
                      <>
                        <Path
                          color={selectedTrail.color}
                          opacity={0.72}
                          path={selectedTrail.path}
                          strokeCap="round"
                          strokeJoin="round"
                          strokeWidth={trailStrokeWidth}
                          style="stroke"
                        />
                        {selectedTrail.points.map(({ id, screen }, index) => (
                          <Circle
                            color={selectedTrail.color}
                            cx={screen[0]}
                            cy={screen[1]}
                            key={id}
                            opacity={0.34 + (0.5 * (index + 1)) / selectedTrail.points.length}
                            r={trailDotRadius}
                          />
                        ))}
                      </>
                    ) : null}
                  </WorldLayers>
                  <SunlightLayer
                    anchor={anchor}
                    viewport={viewport}
                    scale={k}
                    translateX={tx}
                    translateY={ty}
                  />
                </Group>
              </Canvas>
            )}
          </View>

          {viewport && mapRotation ? (
            <OceanCryptidLayer
              anchor={anchor}
              cryptids={PLACED_OCEAN_CRYPTIDS}
              palette={theme.canvas}
              reducedMotion={reducedMotion}
              scale={k}
              translateX={tx}
              translateY={ty}
              rotation={mapRotation}
              viewport={viewport}
            />
          ) : null}

          {viewport && region && mapRotation ? (
            <MapLabelLayer
              anchor={anchor}
              chipColor={theme.chrome.island}
              labels={visibleLabels}
              palette={theme.canvas}
              scale={k}
              translateX={tx}
              translateY={ty}
              rotation={mapRotation}
              viewport={viewport}
            />
          ) : null}

          {mapRotation
            ? locatorClusters.map((cluster) => {
                if (cluster.length === 1) {
                  const locator = cluster[0];
                  if (locator.kind === 'self') {
                    return (
                      <YouLocator
                        accent={selfInk}
                        key="self"
                        onPress={() => onSelectSelf?.()}
                        panelColor={theme.chrome.island}
                        scale={k}
                        selected={selfSelected}
                        translateX={tx}
                        translateY={ty}
                        rotation={mapRotation}
                        x={locator.anchor[0]}
                        y={locator.anchor[1]}
                      />
                    );
                  }
                  return (
                    <FriendLocator
                      color={locator.color}
                      handle={locator.handle}
                      key={locator.id}
                      onPress={() => onSelectFriend?.(locator.id)}
                      panelColor={theme.chrome.island}
                      parked={locator.parked}
                      scale={k}
                      selected={locator.id === selectedFriendId}
                      sigil={locator.sigil}
                      stale={locator.stale}
                      translateX={tx}
                      translateY={ty}
                      rotation={mapRotation}
                      x={locator.anchor[0]}
                      y={locator.anchor[1]}
                    />
                  );
                }

                const anchorSum = cluster.reduce(
                  (sum, locator) => [sum[0] + locator.anchor[0], sum[1] + locator.anchor[1]],
                  [0, 0]
                );
                const clusterKey = cluster
                  .map((locator) => `${locator.kind}:${locator.id}`)
                  .join(':');

                // Too many to stack: one puck with the count, tap to zoom until
                // the group breaks apart again.
                if (cluster.length > CLUSTER_STACK_MAX) {
                  return (
                    <FriendClusterPuck
                      inkColor={theme.chrome.ink}
                      key={clusterKey}
                      members={cluster.map((locator) => ({
                        id: locator.id,
                        color: locator.color,
                        self: locator.kind === 'self',
                      }))}
                      onPress={() => separateCluster(cluster)}
                      panelColor={theme.chrome.island}
                      scale={k}
                      translateX={tx}
                      translateY={ty}
                      rotation={mapRotation}
                      x={anchorSum[0] / cluster.length}
                      y={anchorSum[1] / cluster.length}
                    />
                  );
                }

                return (
                  <FriendLocatorStack
                    friends={cluster.map((locator) =>
                      locator.kind === 'self'
                        ? {
                            id: locator.id,
                            handle: 'YOU',
                            sigil: '',
                            color: locator.color,
                            selected: selfSelected,
                            self: true,
                          }
                        : {
                            ...locator,
                            selected: locator.id === selectedFriendId,
                          }
                    )}
                    key={clusterKey}
                    onPress={(friendId) => onSelectFriend?.(friendId)}
                    onPressSelf={() => onSelectSelf?.()}
                    panelColor={theme.chrome.island}
                    scale={k}
                    translateX={tx}
                    translateY={ty}
                    rotation={mapRotation}
                    x={anchorSum[0] / cluster.length}
                    y={anchorSum[1] / cluster.length}
                  />
                );
              })
            : null}
        </View>
      </GestureDetector>
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
});

interface TrailScreenPoint {
  readonly id: string;
  readonly screen: ScreenPoint;
}

function buildTrail(points: readonly TrailScreenPoint[], color: string) {
  if (points.length === 0) return null;
  const builder = Skia.PathBuilder.Make();
  builder.moveTo(points[0].screen[0], points[0].screen[1]);
  for (const { screen } of points.slice(1)) builder.lineTo(screen[0], screen[1]);
  return { color, path: builder.detach(), points };
}

const ZERO_RECT = { x: 0, y: 0, width: 0, height: 0 };
