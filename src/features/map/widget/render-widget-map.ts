/**
 * One widget map, drawn by the app's own region raster.
 *
 * This is the path a region takes in the app (`render/use-region-bundle.ts`): tiles to
 * packed geometry, geometry to the mask, ground and terrain textures, the cell field to its
 * texture, and all of it through `renderRegionImage`. Nothing here draws anything itself.
 * What differs from the app is only what a widget is: one still view, so no pan headroom
 * and no cache, and no GPU, which `render/offscreen.ts` allows for.
 *
 * Text is not part of the raster. The widget lays its own names and markers over the
 * picture.
 */
import type { SkImage } from '@shopify/react-native-skia';

import type { MapRegion } from '../engine/map-engine';
import {
  makeCellStateImage,
  makeLutImage,
  makeRegionTextures,
  renderRegionImage,
} from '../render/region-shader';
import { regionImageLayout } from '../render/shader-uniforms';
import {
  EMPTY_PACKED,
  mergePacked,
  packedTileToGeometry,
  withTileRect,
} from '../tiles/packed-geometry';
import { wrapScg1 } from '../tiles/scg1';
import { tileWorldRect } from '../tiles/tile-math';
import {
  widgetCrop,
  widgetLayers,
  widgetPalette,
  widgetRegionSpec,
  type WidgetMapRequest,
} from './request';

export interface WidgetMapPicture {
  /** The raster. The view is the `width` by `height` pixels at (`x`, `y`) in it. */
  readonly image: SkImage;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/**
 * Draw `request` from `tiles` (one SCG1 buffer per entry of `request.tiles`). The caller
 * owns the picture's image and disposes it. Throws when Skia cannot draw it.
 */
export function renderWidgetMap(
  request: WidgetMapRequest,
  tiles: readonly ArrayBuffer[]
): WidgetMapPicture {
  const spec = widgetRegionSpec(request);
  const palette = widgetPalette(request);
  const layers = widgetLayers(request);
  const parts = request.tiles
    .slice(0, tiles.length)
    .map(([z, x, y], i) =>
      withTileRect(
        packedTileToGeometry(wrapScg1(new Uint8Array(tiles[i]))),
        tileWorldRect({ z, x, y })
      )
    );
  const geometry = parts.length > 0 ? mergePacked(parts) : EMPTY_PACKED;
  const region: MapRegion = {
    publication: 1,
    spec,
    geometry,
    // No fog: a widget shows the whole map, so there is no hex to draw.
    cellField: { res: spec.cellRes ?? 0, cells: [] },
    places: geometry.places,
    elevation: null,
    explorationVersion: 0,
    timing: {
      tiles: parts.length,
      coldStart: true,
      cellFieldCacheHit: false,
      sourceMs: 0,
      mergeMs: 0,
      yieldMs: 0,
      cellFieldMs: 0,
      cellEnumerateMs: 0,
      cellCentersMs: 0,
      cellAnnotateMs: 0,
      totalMs: 0,
      fetchMs: 0,
      buildMs: 0,
    },
  };
  // The raster's density is its own (`regionImageLayout`); a widget names the one it wants.
  const quality = request.scale / regionImageLayout(spec, 1).pixelRatio;
  const layout = regionImageLayout(spec, quality);

  const lutImage = makeLutImage(palette);
  const textures = makeRegionTextures(region, { highways: layers.highways });
  const cellImage = makeCellStateImage(region);
  try {
    if (!textures.mask || !textures.ground || !textures.terrain || !cellImage || !lutImage) {
      throw new Error('widget map: a texture could not be built');
    }
    const image = renderRegionImage({
      region,
      palette,
      maskImage: textures.mask,
      groundImage: textures.ground,
      terrainImage: textures.terrain,
      hasElevation: textures.hasElevation,
      cellImage,
      lutImage,
      explorationEnabled: false,
      transitEnabled: layers.transit,
      structuresEnabled: layers.structures,
      quality,
    });
    if (!image) throw new Error('widget map: the raster could not be drawn');
    return {
      image,
      ...widgetCrop(request, layout.rect, layout.pixelRatio, {
        width: image.width(),
        height: image.height(),
      }),
    };
  } finally {
    textures.mask?.dispose();
    textures.ground?.dispose();
    textures.terrain?.dispose();
    cellImage?.dispose();
    lutImage?.dispose();
  }
}
