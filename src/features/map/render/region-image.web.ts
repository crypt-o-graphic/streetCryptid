import type { SkImage } from '@shopify/react-native-skia';

import type { MapPalette } from '../core/types';
import type { MapRegion } from '../engine/map-engine';
import type { RegionDraw, RegionImageOptions, RegionImages } from './region-image';
import {
  makeCellStateImage,
  makeLutImage,
  makeRegionTextures,
  renderRegionImage,
} from './region-shader';

export type { RegionDraw, RegionImageOptions, RegionImages } from './region-image';
export { unpackRegionImages } from './region-image';

const luts = new WeakMap<MapPalette, SkImage | null>();

function lutFor(palette: MapPalette): SkImage | null {
  let lut = luts.get(palette);
  if (lut === undefined) {
    lut = makeLutImage(palette);
    luts.set(palette, lut);
  }
  return lut;
}

/**
 * The web build still draws regions with the TypeScript renderer, on the GPU through CanvasKit.
 *
 * The Rust renderer runs here too, as wasm (`renderMapRegion` on the web module), and draws the
 * same picture, but on the main thread it took four to five times as long per region as this
 * does (`just map-bench`, 2026-12-29: 4.9 s of rendering over the run against 25 s, the longest
 * task 317 ms against 2.3 s). Phones and widgets use the Rust renderer; this file goes when the
 * web build can use it without the map getting slower.
 *
 * The feature textures are one task and the bitmap the next, so input, network callbacks and
 * tile decodes interleave.
 */
export function drawRegion(region: MapRegion, options: RegionImageOptions): RegionDraw {
  const started = performance.now();
  const textures = makeRegionTextures(region, { highways: options.highways });
  const cellImage = makeCellStateImage(region);
  const packMs = performance.now() - started;
  const images = new Promise<RegionImages>((resolve) => {
    setTimeout(() => {
      const lutImage = lutFor(options.palette);
      let image: SkImage | null = null;
      try {
        image =
          textures.mask && textures.ground && textures.terrain && cellImage && lutImage
            ? renderRegionImage({
                region,
                palette: options.palette,
                maskImage: textures.mask,
                groundImage: textures.ground,
                terrainImage: textures.terrain,
                hasElevation: textures.hasElevation,
                cellImage,
                lutImage,
                explorationEnabled: options.exploration,
                transitEnabled: options.transit,
                structuresEnabled: options.structures,
              })
            : null;
      } catch (error) {
        console.warn('[map] region render failed', error);
      }
      // The feature textures are inputs to that one raster and nothing else.
      textures.mask?.dispose();
      textures.ground?.dispose();
      textures.terrain?.dispose();
      resolve({ image, cellImage });
    }, 0);
  });
  return { packMs, images };
}
