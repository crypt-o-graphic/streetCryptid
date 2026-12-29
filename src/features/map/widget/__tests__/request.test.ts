import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { visibleWorldRect } from '../../core/camera';
import { cellHash } from '../../core/cell-field';
import { latLonToWorld } from '../../core/mercator';
import { regionImageLayout } from '../../render/shader-uniforms';
import {
  BUILT_IN_MAP_COLOR_SCHEMES,
  DEFAULT_MAP_COLOR_SCHEME_ID,
} from '../../theme/map-color-schemes';
import {
  widgetCellField,
  widgetCrop,
  widgetLayers,
  widgetPalette,
  widgetRegionSpec,
  type WidgetMapRequest,
} from '../request';

const center = latLonToWorld({ lat: 47.6245, lon: -122.3175 });

function request(over: Partial<WidgetMapRequest> = {}): WidgetMapRequest {
  return {
    center,
    zoom: 14.4,
    width: 158,
    height: 106,
    scale: 2,
    dark: false,
    fog: false,
    tiles: [[14, 2624, 5720]],
    ...over,
  };
}

describe('a widget map request', () => {
  it('becomes a region that is the view and nothing around it', () => {
    const req = request();
    const spec = widgetRegionSpec(req);
    const view = visibleWorldRect(
      { center: req.center, zoom: req.zoom },
      { width: req.width, height: req.height }
    );
    // The region holds the view, and is larger by the mask grid's rounding only.
    expect(spec.rect.minX).toBeLessThanOrEqual(view.minX);
    expect(spec.rect.maxY).toBeGreaterThanOrEqual(view.maxY);
    const slack = (view.maxX - view.minX) * 0.05;
    expect(view.minX - spec.rect.minX).toBeLessThan(slack);
    expect(spec.rect.maxX - view.maxX).toBeLessThan(slack);
    expect(spec.zoom).toBe(14.4);
    expect(spec.tileZoom).toBe(14);
  });

  it('draws what the tiles in hand allow, not what the view would like', () => {
    // The street stage has not arrived: z13 tiles, so no buildings.
    expect(widgetRegionSpec(request({ tiles: [[13, 1312, 2860]] })).tileZoom).toBe(13);
    // No tiles at all: the zoom the app would ask for.
    expect(widgetRegionSpec(request({ tiles: [] })).tileZoom).toBe(14);
  });

  it('finds the view inside the picture, at the size asked for', () => {
    const req = request();
    const spec = widgetRegionSpec(req);
    const quality = req.scale / regionImageLayout(spec, 1).pixelRatio;
    const layout = regionImageLayout(spec, quality);
    expect(layout.pixelRatio).toBe(2);
    const crop = widgetCrop(req, layout.rect, layout.pixelRatio, layout);
    expect(crop.width).toBe(316);
    expect(crop.height).toBe(212);
    expect(crop.x).toBeGreaterThanOrEqual(0);
    expect(crop.x + crop.width).toBeLessThanOrEqual(layout.width);
    expect(crop.y + crop.height).toBeLessThanOrEqual(layout.height);
    // The centre of the crop is the camera's centre, to within a pixel.
    const perWorld = 256 * 2 ** req.zoom * layout.pixelRatio;
    const centreX = (req.center[0] - layout.rect.minX) * perWorld;
    expect(Math.abs(crop.x + crop.width / 2 - centreX)).toBeLessThanOrEqual(1);
    // A picture smaller than asked is never read past its edge.
    const small = widgetCrop(req, layout.rect, layout.pixelRatio, { width: 300, height: 100 });
    expect(small).toEqual({ x: 0, y: 0, width: 300, height: 100 });
  });

  it('uses the colours and layers the app wrote, and the default scheme before it has', () => {
    const seattle = BUILT_IN_MAP_COLOR_SCHEMES.find((s) => s.id === DEFAULT_MAP_COLOR_SCHEME_ID);
    expect(widgetPalette(request())).toBe(seattle?.light);
    expect(widgetPalette(request({ dark: true }))).toBe(seattle?.dark);
    const kyoto = BUILT_IN_MAP_COLOR_SCHEMES[1].dark;
    expect(widgetPalette(request({ dark: true, palette: kyoto }))).toBe(kyoto);
    expect(widgetLayers(request())).toMatchObject({
      highways: true,
      transit: false,
      structures: true,
    });
    expect(widgetLayers(request({ layers: { transit: true } })).transit).toBe(true);
  });

  it('builds the fog from the hexes the core listed', () => {
    const hex = (id: string, dx: number, neighbors: string[]) => ({
      id,
      center: [center[0] + dx, center[1]] as [number, number],
      boundary: Array.from({ length: 6 }, (_, i) => [
        center[0] + dx + Math.cos((i * Math.PI) / 3) * 1e-6,
        center[1] + Math.sin((i * Math.PI) / 3) * 1e-6,
      ]) as [number, number][],
      neighbors,
    });
    const req = request({
      fog: true,
      cells: {
        res: 9,
        list: [hex('a', 0, ['b', 'c']), hex('b', 2e-6, ['a', 'c']), hex('c', 4e-6, ['a', 'b'])],
        walked: ['a', 'b'],
      },
    });
    const spec = widgetRegionSpec(req);
    expect(spec.cellRes).toBe(9);
    const field = widgetCellField(req, spec);
    expect(field.res).toBe(9);
    expect(field.cells.map((cell) => [cell.cell, cell.fraction, cell.frontier])).toEqual([
      ['a', 1, true],
      ['b', 1, true],
      ['c', 0, false],
    ]);
    expect(field.cells[0].boundary).toHaveLength(6);
    expect(field.cells[0].jitter).toBe(cellHash('a'));
    // Without the fog there is no field to draw.
    expect(widgetCellField(request(), widgetRegionSpec(request())).cells).toEqual([]);
  });

  it('puts no value into an error, because a widget logs its errors', () => {
    // A failed draw's message goes to the device log. A hex, a tile or a centre in it
    // would say where somebody is, so the messages here are fixed text.
    const dir = join(__dirname, '..');
    for (const file of readdirSync(dir).filter((name) => name.endsWith('.ts'))) {
      const source = readFileSync(join(dir, file), 'utf8');
      expect([file, source.match(/new Error\(\s*`[^`]*\$\{/g)]).toEqual([file, null]);
    }
  });
});
