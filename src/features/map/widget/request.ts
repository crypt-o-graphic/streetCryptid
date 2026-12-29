/**
 * What a home screen widget asks its map to be drawn from, and how that becomes a region the
 * app's raster understands.
 *
 * The request is written by the core (`modules/iroh-location/rust/src/widget_scene.rs`,
 * `WidgetMap.request`), the same on an iPhone and an Android phone. It is a camera and a size,
 * the tiles the view covers (as SCG1 buffers beside it), the hexes under it when the picture
 * shows the fog, and the colours and layers the app is set to. Everything here is pure, so
 * it is tested without Skia.
 */
import { scaleFor } from '../core/camera';
import { buildCellField, type RegionCellField } from '../core/cell-field';
import { createExplorationIndex } from '../core/exploration-index';
import type { CellIndex, H3Grid } from '../core/h3-grid';
import { DEFAULT_MAP_LAYERS, type MapLayerToggles } from '../core/map-layers';
import { computeRegionSpec, type RegionSpec } from '../core/region';
import { BUILDING_TILE_ZOOM } from '../core/structure-lod';
import type { MapPalette, WorldPoint, WorldRect } from '../core/types';
import {
  BUILT_IN_MAP_COLOR_SCHEMES,
  DEFAULT_MAP_COLOR_SCHEME_ID,
} from '../theme/map-color-schemes';

/** One hex under the picture, in world coordinates. */
export interface WidgetMapCell {
  readonly id: CellIndex;
  readonly center: WorldPoint;
  readonly boundary: readonly WorldPoint[];
  readonly neighbors: readonly CellIndex[];
}

export interface WidgetMapRequest {
  /** The camera: the centre in world coordinates, and the app's zoom for this view. */
  readonly center: WorldPoint;
  readonly zoom: number;
  /** The picture's size in points, and how many pixels a point is. */
  readonly width: number;
  readonly height: number;
  readonly scale: number;
  readonly dark: boolean;
  /** Whether ground we have not walked is fogged (our own map) or not (a friend's). */
  readonly fog: boolean;
  /** `[z, x, y]` of each tile, in the order of the buffers handed over with the request. */
  readonly tiles: readonly (readonly [number, number, number])[];
  /** The hexes under the picture. Present when `fog` is. */
  readonly cells?: {
    readonly res: number;
    readonly list: readonly WidgetMapCell[];
    readonly walked: readonly CellIndex[];
  } | null;
  /** The app's palette for this appearance. Absent until the app has written one. */
  readonly palette?: MapPalette | null;
  readonly layers?: Partial<MapLayerToggles> | null;
}

/**
 * The palette to draw with: the app's, or the default scheme's when the app has not written
 * its own yet (a widget placed before the app was next opened).
 */
export function widgetPalette(request: WidgetMapRequest): MapPalette {
  if (request.palette) return request.palette;
  const scheme =
    BUILT_IN_MAP_COLOR_SCHEMES.find((s) => s.id === DEFAULT_MAP_COLOR_SCHEME_ID) ??
    BUILT_IN_MAP_COLOR_SCHEMES[0];
  return request.dark ? scheme.dark : scheme.light;
}

export function widgetLayers(request: WidgetMapRequest): MapLayerToggles {
  return { ...DEFAULT_MAP_LAYERS, ...(request.layers ?? {}) };
}

/**
 * The region the raster draws: the view itself, with none of the pan headroom the app keeps
 * around a region, because a widget's picture never moves.
 */
export function widgetRegionSpec(request: WidgetMapRequest): RegionSpec {
  const spec = computeRegionSpec(
    { center: request.center, zoom: request.zoom },
    { width: request.width, height: request.height },
    { pad: 0, dataZooms: { min: 0, max: BUILDING_TILE_ZOOM } }
  );
  // The tiles in hand decide what can be drawn (buildings come from z14 only), and they may
  // be coarser than the view asks for while a bundle is still arriving.
  const tileZoom = request.tiles.length > 0 ? request.tiles[0][0] : spec.tileZoom;
  return { ...spec, tileZoom, cellRes: request.cells ? request.cells.res : spec.cellRes };
}

/**
 * The fog's cell field, built by the app's own `buildCellField` over the hexes the core
 * listed. The app asks H3 for them; a widget has no H3 of its own, so the grid here answers
 * from the list.
 */
export function widgetCellField(request: WidgetMapRequest, spec: RegionSpec): RegionCellField {
  const cells = request.cells;
  if (!cells) return { res: spec.cellRes ?? 0, cells: [] };
  const byId = new Map(cells.list.map((cell) => [cell.id, cell]));
  const known = (id: CellIndex): WidgetMapCell => {
    const cell = byId.get(id);
    // The message reaches the device log, and a hex is a place: it does not name the hex.
    if (!cell) throw new Error('widget map: a hex was not listed');
    return cell;
  };
  const unsupported = (): never => {
    throw new Error('widget map: not available without H3');
  };
  const grid: H3Grid = {
    cellAt: unsupported,
    centerWorld: (id) => known(id).center,
    boundaryWorld: (id) => known(id).boundary as WorldPoint[],
    neighborsOf: (id) => known(id).neighbors as CellIndex[],
    cellsInRect: () => cells.list.map((cell) => cell.id),
    cellsInRectAsync: async () => cells.list.map((cell) => cell.id),
    parentOf: unsupported,
    childrenSize: unsupported,
    resolutionOf: () => cells.res,
  };
  const index = createExplorationIndex(cells.walked);
  return buildCellField(grid, spec.rect, cells.res, index, {
    occupancyAt: (explored, cell) => explored.fractionAt(cell),
  });
}

/** Where the view sits inside a picture of `rect` drawn at `pixelRatio`, in whole pixels. */
export function widgetCrop(
  request: WidgetMapRequest,
  rect: WorldRect,
  pixelRatio: number,
  image: { readonly width: number; readonly height: number }
): { readonly x: number; readonly y: number; readonly width: number; readonly height: number } {
  const perWorld = scaleFor(request.zoom) * pixelRatio;
  const width = Math.min(image.width, Math.round(request.width * request.scale));
  const height = Math.min(image.height, Math.round(request.height * request.scale));
  const left = (request.center[0] - rect.minX) * perWorld - (request.width * pixelRatio) / 2;
  const top = (request.center[1] - rect.minY) * perWorld - (request.height * pixelRatio) / 2;
  const within = (v: number, room: number) => Math.max(0, Math.min(room, Math.round(v)));
  return {
    x: within(left, image.width - width),
    y: within(top, image.height - height),
    width,
    height,
  };
}
