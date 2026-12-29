import { scaleFor } from './camera';
import type { CameraState, Viewport, WorldPoint } from './types';
import { coversView, type RegionSpec } from './region';

export const LOCATE_MIN_ZOOM = 13;
const COLD_LOCATE_MAX_ZOOM = 15;
/** Where a link from outside the app lands: the street, whatever the map was showing. */
export const LOCATE_STREET_ZOOM = COLD_LOCATE_MAX_ZOOM;

/**
 * Cold destinations open at street zoom; nearby/covered locates preserve detail. `floorZoom`
 * is the least a locate may leave the map at: town-wide for a press inside the app, the street
 * for a link, which often lands on a map that has only just mounted at its opening zoom.
 */
export function locateCamera(
  current: CameraState,
  center: WorldPoint,
  viewport: Viewport,
  region: RegionSpec | null,
  minZoom: number,
  maxZoom: number,
  floorZoom: number = LOCATE_MIN_ZOOM
): CameraState {
  const zoom = Math.max(minZoom, Math.min(maxZoom, Math.max(current.zoom, floorZoom)));
  // A locate moves the map; which way up it is stays the user's.
  const target = { ...current, center, zoom };
  return region && coversView(region, target, viewport)
    ? target
    : { ...target, zoom: Math.max(minZoom, Math.min(zoom, COLD_LOCATE_MAX_ZOOM)) };
}

/** The share of the view a framed group may span: the rest is room for names and the drawer. */
const FRAME_FILL = 0.5;

/**
 * A camera that holds every point, for a group of friends opened together. Never closer than
 * a cold locate (a group standing in one spot is a street, not a doorway), and as far out as
 * the points need.
 */
export function frameCamera(
  points: readonly WorldPoint[],
  viewport: Viewport,
  minZoom: number,
  maxZoom: number
): CameraState {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of points) {
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }
  const center: WorldPoint = [(minX + maxX) / 2, (minY + maxY) / 2];
  // World units per screen point the span needs, on the tighter axis.
  const perPoint = Math.max(
    (maxX - minX) / (viewport.width * FRAME_FILL),
    (maxY - minY) / (viewport.height * FRAME_FILL)
  );
  const fit = perPoint > 0 ? Math.log2(1 / (perPoint * scaleFor(0))) : COLD_LOCATE_MAX_ZOOM;
  const zoom = Math.max(minZoom, Math.min(maxZoom, COLD_LOCATE_MAX_ZOOM, fit));
  return { center, zoom };
}
