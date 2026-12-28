// THROWAWAY (stage 2): the bundle the iOS widget extension runs. Defines one global,
// __scRender(dir, dark), which draws the fixed Seattle case with the app's own
// region raster and returns the SkImage. The native side reads its pixels.
import './prelude';

import { makeCellStateImage, makeLutImage, makeRegionTextures, renderRegionImage } from '@app/features/map/render/region-shader';
import { BUILT_IN_MAP_COLOR_SCHEMES, DEFAULT_MAP_COLOR_SCHEME_ID } from '@app/features/map/theme/map-color-schemes';
import { mergePacked, packedTileToGeometry, withTileRect } from '@app/features/map/tiles/packed-geometry';
import { wrapScg1 } from '@app/features/map/tiles/scg1';
import { tileWorldRect } from '@app/features/map/tiles/tile-math';

const g = globalThis as any;
const h = g.__h;
const scheme = BUILT_IN_MAP_COLOR_SCHEMES.find((s) => s.id === DEFAULT_MAP_COLOR_SCHEME_ID)!;

g.__scRender = (dir: string, dark: boolean) => {
  const c = JSON.parse(h.readText(`${dir}/app-map-case.json`));
  const palette = (scheme as any)[dark ? 'dark' : 'light'];
  const parts = c.tiles.map((t: any) =>
    withTileRect(
      packedTileToGeometry(wrapScg1(new Uint8Array(h.readFile(`${dir}/${t.file}`)))),
      tileWorldRect(t)
    )
  );
  const geometry = mergePacked(parts);
  const region: any = {
    publication: 1,
    spec: c.spec,
    geometry,
    cellField: { res: c.spec.cellRes ?? 0, cells: [] },
    places: geometry.places,
    elevation: null,
    explorationVersion: 0,
    timing: {},
  };
  const lutImage = makeLutImage(palette);
  const textures = makeRegionTextures(region, { highways: false });
  const cellImage = makeCellStateImage(region);
  try {
    if (!textures.mask || !textures.ground || !textures.terrain || !cellImage || !lutImage)
      throw new Error('a texture failed to build');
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
      transitEnabled: false,
      structuresEnabled: true,
      quality: c.quality,
    });
    if (!image) throw new Error('renderRegionImage returned null');
    return image;
  } finally {
    textures.mask?.dispose();
    textures.ground?.dispose();
    textures.terrain?.dispose();
    cellImage?.dispose();
    lutImage?.dispose();
  }
};
