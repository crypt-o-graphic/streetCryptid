import { scaleFor, viewExtent, visibleWorldRect } from './camera';
import { resForZoom } from './cell-ladder';
import { clamp } from './color';
import type { CameraState, Viewport, WorldRect } from './types';
import { dataZoomFor, type DataZoomRange } from '../tiles/tile-math';

/**
 * A world-space data region: the patch of world the GPU dot-field shader can
 * render without any CPU help. Rebuilt only when the camera nears its edge or
 * leaves its zoom band — pans and pinches inside it are pure uniform updates.
 */
export interface RegionSpec {
  readonly rect: WorldRect;
  /** Feature-mask texture size, px. */
  readonly maskWidth: number;
  readonly maskHeight: number;
  /** Camera zoom the mask resolution was anchored to. */
  readonly zoom: number;
  /** Unrounded padded size: raster density must not change with mask-grid rounding during a pan. */
  readonly nominalSize?: Viewport;
  /** (Overzoomed) tile zoom the geometry was fetched at — see `dataZoomFor`. */
  readonly tileZoom: number;
  /** Fixed H3 exploration resolution, or null when the layer is disabled. */
  readonly cellRes: number | null;
  /** Rotation of the view it was built around. The pixels are north-up and do not depend on it. */
  readonly rotation?: number;
}

export interface RegionOptions {
  /**
   * Extra view fractions on each side (1.0 → region is 3× the viewport).
   * This is the map's pan headroom: a region must hold out for at least one
   * build latency of fast panning from rest (~1300 px/s × 300 ms ≈ one
   * viewport), or a hard drag outruns the loader into blank. Defaults to
   * {@link padFor}(zoom) — full headroom at street/hood zoom, tapered when
   * zoomed out to keep the tile count sane.
   */
  readonly pad?: number;
  /** Mask pixels per logical viewport pixel (lower = coarser/faster). */
  readonly maskScale?: number;
  readonly maxDim?: number;
  /** The tileset's data zoom range, for the fetch-zoom clamp. */
  readonly dataZooms: DataZoomRange;
}

/**
 * Region pan-headroom padding (view fractions per side), tapered by zoom. Full
 * 1.0 (region = 3× the view) at street/hood zoom, shrinking to 0.2 by city zoom:
 * a zoomed-out region spans far more world, so at full padding it would need
 * hundreds of z12 tiles — the taper keeps each region within a sane tile
 * budget. Below that the pad grows again: the planet's z≤7 tiles are so
 * coarse that a huge pad costs a handful of tiles and saves globe-pan rebuilds.
 */
export function padFor(zoom: number): number {
  const cityTaper = clamp(1.0 - (13 - zoom) * 0.4, 0.2, 1.0);
  const globeGrow = clamp(1.0 - (zoom - 6) * 0.2, 0.2, 1.0);
  return Math.max(cityTaper, globeGrow);
}

/** The least pan headroom a rotated region keeps, view fractions per side. */
const MIN_ROTATED_PAD = 0.2;

/**
 * Padding for a view whose bounds are `extent`. A phone turned 45° has bounds 2.3× its own area, and
 * padding those in full would make the region bitmap 2.3× as big too: the map is already what gets
 * the app killed for memory (`perf/map-release.ts`). So a turned view spends headroom instead: the
 * region keeps the area it has north-up, down to {@link MIN_ROTATED_PAD}.
 */
function rotatedPad(pad: number, viewport: Viewport, extent: Viewport): number {
  const growth = (extent.width * extent.height) / (viewport.width * viewport.height);
  if (growth <= 1) return pad;
  const sameArea = ((1 + 2 * pad) / Math.sqrt(growth) - 1) / 2;
  return Math.max(Math.min(pad, MIN_ROTATED_PAD), sameArea);
}

export function computeRegionSpec(
  camera: CameraState,
  viewport: Viewport,
  { pad, maskScale = 0.4, maxDim = 2400, dataZooms }: RegionOptions
): RegionSpec {
  const extent = viewExtent(camera, viewport);
  const padValue = rotatedPad(pad ?? padFor(camera.zoom), viewport, extent);
  const view = visibleWorldRect(camera, viewport);
  const w = view.maxX - view.minX;
  const h = view.maxY - view.minY;
  let rect: WorldRect = {
    minX: view.minX - w * padValue,
    minY: view.minY - h * padValue,
    maxX: view.maxX + w * padValue,
    maxY: view.maxY + h * padValue,
  };
  const factor = (1 + 2 * padValue) * maskScale;
  const shrink = Math.min(
    1,
    Math.max(1, maxDim - 2) / (extent.width * factor),
    Math.max(1, maxDim - 2) / (extent.height * factor)
  );
  let maskWidth = Math.max(1, Math.round(extent.width * factor * shrink));
  let maskHeight = Math.max(1, Math.round(extent.height * factor * shrink));
  if (maxDim >= 3) {
    // One global pixel grid: a region replacement must not shift polygon edges
    // through a different set of coverage samples. Reserve two pixels for rounding.
    const pixelsPerWorld = scaleFor(camera.zoom) * maskScale * shrink;
    const x0 = Math.floor(rect.minX * pixelsPerWorld);
    const y0 = Math.floor(rect.minY * pixelsPerWorld);
    maskWidth = Math.max(1, Math.ceil(rect.maxX * pixelsPerWorld) - x0);
    maskHeight = Math.max(1, Math.ceil(rect.maxY * pixelsPerWorld) - y0);
    rect = {
      minX: x0 / pixelsPerWorld,
      minY: y0 / pixelsPerWorld,
      maxX: (x0 + maskWidth) / pixelsPerWorld,
      maxY: (y0 + maskHeight) / pixelsPerWorld,
    };
  }
  return {
    rect,
    maskWidth,
    maskHeight,
    zoom: camera.zoom,
    nominalSize: {
      width: extent.width * (1 + 2 * padValue),
      height: extent.height * (1 + 2 * padValue),
    },
    tileZoom: dataZoomFor(camera.zoom, dataZooms),
    cellRes: resForZoom(camera.zoom),
    ...(camera.rotation ? { rotation: camera.rotation } : null),
  };
}

/**
 * True when `camera`'s view is no longer comfortably served by `spec`: the
 * visible rect pokes outside the region, the mask resolution is a zoom band
 * off, the data zoom changed, or exploration crosses its render threshold.
 */
export function needsNewRegion(
  spec: RegionSpec,
  camera: CameraState,
  viewport: Viewport,
  dataZooms: DataZoomRange
): boolean {
  if (Math.abs(camera.zoom - spec.zoom) >= 0.75) return true;
  if (resForZoom(camera.zoom) !== spec.cellRes) return true;
  if (dataZoomFor(camera.zoom, dataZooms) !== spec.tileZoom) return true;
  const view = visibleWorldRect(camera, viewport);
  return (
    view.minX < spec.rect.minX ||
    view.minY < spec.rect.minY ||
    view.maxX > spec.rect.maxX ||
    view.maxY > spec.rect.maxY
  );
}

/**
 * True when `camera`'s visible rect still lies fully inside `spec.rect`, so the
 * region bitmap can be displayed for it without blank edges (independent of zoom
 * band — a zoom change only scales the bitmap, it doesn't uncover blank).
 */
export function coversView(spec: RegionSpec, camera: CameraState, viewport: Viewport): boolean {
  const view = visibleWorldRect(camera, viewport);
  return (
    view.minX >= spec.rect.minX &&
    view.minY >= spec.rect.minY &&
    view.maxX <= spec.rect.maxX &&
    view.maxY <= spec.rect.maxY
  );
}

/** Recenter earlier than this fraction of view headroom remaining to an edge. */
export const PREFETCH_MARGIN = 0.35;

/**
 * Zoom delta at which to start prefetching, ahead of the 0.75 rebuild band. This
 * matters most zooming OUT: the view grows, so a region can stop covering before
 * the band is reached — leading the rebuild keeps the next region ready in time.
 */
export const PREFETCH_ZOOM_DELTA = 0.45;

/**
 * True when the region should be rebuilt ahead of actually needing it: it is
 * already stale (`needsNewRegion`), the zoom has drifted far enough that the
 * next band is coming, or the view has consumed most of its pan headroom and
 * sits within `PREFETCH_MARGIN` (of a view size) of an edge. Rebuilding here —
 * while the current padding still covers — is what keeps a boundary crossing
 * from ever revealing blank tiles.
 */
export function shouldPrefetchRegion(
  spec: RegionSpec,
  camera: CameraState,
  viewport: Viewport,
  dataZooms: DataZoomRange
): boolean {
  if (needsNewRegion(spec, camera, viewport, dataZooms)) return true;
  if (Math.abs(camera.zoom - spec.zoom) >= PREFETCH_ZOOM_DELTA) return true;
  const view = visibleWorldRect(camera, viewport);
  const vw = view.maxX - view.minX;
  const vh = view.maxY - view.minY;
  const scale = scaleFor(spec.zoom);
  const extent = viewExtent(camera, viewport);
  // At range zoom the entire pad is only 0.2 views. A fixed 0.35 threshold
  // marked even a just-built, centred region stale and defeated request joining.
  const rw = spec.rect.maxX - spec.rect.minX;
  const rh = spec.rect.maxY - spec.rect.minY;
  const mx = Math.min(
    PREFETCH_MARGIN * vw,
    Math.max(0, (rw - extent.width / scale - (2 * rw) / spec.maskWidth) / 4)
  );
  const my = Math.min(
    PREFETCH_MARGIN * vh,
    Math.max(0, (rh - extent.height / scale - (2 * rh) / spec.maskHeight) / 4)
  );
  return (
    view.minX - spec.rect.minX < mx ||
    spec.rect.maxX - view.maxX < mx ||
    view.minY - spec.rect.minY < my ||
    spec.rect.maxY - view.maxY < my
  );
}
