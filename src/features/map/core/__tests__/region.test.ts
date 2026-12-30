import { scaleFor, visibleWorldRect } from '../camera';
import {
  computeRegionSpec,
  coversView,
  needsNewRegion,
  padFor,
  PREFETCH_MARGIN,
  shouldPrefetchRegion,
} from '../region';
import { H3_DISPLAY_RES, H3_MIN_RENDER_ZOOM, resForZoom } from '../cell-ladder';
import type { CameraState, Viewport } from '../types';

const viewport: Viewport = { width: 390, height: 780 };
const camera: CameraState = { center: [0.1596, 0.3565], zoom: 15 };
const dataZooms = { min: 12, max: 14 };

describe('computeRegionSpec', () => {
  it('covers the symmetric pad, rounding outward by less than one mask pixel per edge', () => {
    const spec = computeRegionSpec(camera, viewport, { dataZooms, pad: 0.75 });
    const view = visibleWorldRect(camera, viewport);
    const vw = view.maxX - view.minX;
    const pixel = 1 / (scaleFor(camera.zoom) * 0.4);
    expect(spec.rect.minX).toBeLessThanOrEqual(view.minX - vw * 0.75);
    expect(spec.rect.maxX).toBeGreaterThanOrEqual(view.maxX + vw * 0.75);
    expect(spec.rect.maxX - spec.rect.minX).toBeLessThan(vw * 2.5 + 2 * pixel);
    expect(Math.abs((spec.rect.minX + spec.rect.maxX) / 2 - camera.center[0])).toBeLessThan(pixel);
    expect(spec.zoom).toBe(15);
  });

  it('sizes masks by viewport × factor, capped at maxDim', () => {
    const spec = computeRegionSpec(camera, viewport, { dataZooms, pad: 0.75, maskScale: 1 });
    expect(spec.maskWidth).toBeGreaterThanOrEqual(390 * 2.5);
    expect(spec.maskWidth).toBeLessThanOrEqual(390 * 2.5 + 2);
    expect(spec.maskHeight).toBeGreaterThanOrEqual(780 * 2.5);
    expect(spec.maskHeight).toBeLessThanOrEqual(780 * 2.5 + 2);

    const capped = computeRegionSpec(camera, viewport, {
      dataZooms,
      pad: 0.75,
      maskScale: 4,
      maxDim: 2048,
    });
    expect(Math.max(capped.maskWidth, capped.maskHeight)).toBeLessThanOrEqual(2048);
    // aspect preserved
    expect(capped.maskWidth / capped.maskHeight).toBeCloseTo(390 / 780, 2);
  });

  it('keeps the mask pixel grid and square pixels fixed across arbitrary pans', () => {
    const first = computeRegionSpec(camera, viewport, { dataZooms });
    const pixel = (first.rect.maxX - first.rect.minX) / first.maskWidth;
    for (const dx of [-93.6, -0.2, 0.1, 80.75, 395]) {
      const shifted = computeRegionSpec(
        {
          ...camera,
          center: [camera.center[0] + dx / scaleFor(camera.zoom), camera.center[1]],
        },
        viewport,
        { dataZooms }
      );
      const shift = (shifted.rect.minX - first.rect.minX) / pixel;
      expect(shift).toBeCloseTo(Math.round(shift), 6);
      expect((shifted.rect.maxX - shifted.rect.minX) / shifted.maskWidth).toBeCloseTo(pixel, 14);
      expect((shifted.rect.maxY - shifted.rect.minY) / shifted.maskHeight).toBeCloseTo(pixel, 14);
      expect(
        coversView(
          shifted,
          {
            ...camera,
            center: [camera.center[0] + dx / scaleFor(camera.zoom), camera.center[1]],
          },
          viewport
        )
      ).toBe(true);
    }
  });
});

describe('needsNewRegion', () => {
  const spec = computeRegionSpec(camera, viewport, { dataZooms });

  it('is false for the camera it was built for', () => {
    expect(needsNewRegion(spec, camera, viewport, dataZooms)).toBe(false);
  });

  it('is false for small pans inside the padding', () => {
    const view = visibleWorldRect(camera, viewport);
    const nudged: CameraState = {
      center: [camera.center[0] + (view.maxX - view.minX) * 0.3, camera.center[1]],
      zoom: camera.zoom,
    };
    expect(needsNewRegion(spec, nudged, viewport, dataZooms)).toBe(false);
  });

  it('is true when the view exits the region', () => {
    const view = visibleWorldRect(camera, viewport);
    const far: CameraState = {
      center: [camera.center[0] + (view.maxX - view.minX) * 2, camera.center[1]],
      zoom: camera.zoom,
    };
    expect(needsNewRegion(spec, far, viewport, dataZooms)).toBe(true);
  });

  it('is true when zoom leaves the resolution band', () => {
    expect(needsNewRegion(spec, { ...camera, zoom: 15.9 }, viewport, dataZooms)).toBe(true);
    expect(needsNewRegion(spec, { ...camera, zoom: 15.3 }, viewport, dataZooms)).toBe(false);
  });
});

describe('coversView', () => {
  const spec = computeRegionSpec(camera, viewport, { dataZooms });

  it('is true for the build camera and small in-region pans', () => {
    expect(coversView(spec, camera, viewport)).toBe(true);
    const view = visibleWorldRect(camera, viewport);
    const nudged: CameraState = {
      center: [camera.center[0] + (view.maxX - view.minX) * 0.1, camera.center[1]],
      zoom: camera.zoom,
    };
    expect(coversView(spec, nudged, viewport)).toBe(true);
  });

  it('is false once the view pokes outside the region rect', () => {
    const view = visibleWorldRect(camera, viewport);
    const far: CameraState = {
      center: [camera.center[0] + (view.maxX - view.minX) * 2, camera.center[1]],
      zoom: camera.zoom,
    };
    expect(coversView(spec, far, viewport)).toBe(false);
  });

  it('ignores the zoom band (a zoom change only scales the bitmap)', () => {
    expect(coversView(spec, { ...camera, zoom: 15.9 }, viewport)).toBe(true);
  });
});

describe('shouldPrefetchRegion', () => {
  const spec = computeRegionSpec(camera, viewport, { dataZooms });

  it('is false deep inside the region', () => {
    expect(shouldPrefetchRegion(spec, camera, viewport, dataZooms)).toBe(false);
  });

  it('never requests a replacement of a freshly centred region at any zoom or pad', () => {
    const planet = { min: 0, max: 14 };
    for (let zoom = 1; zoom <= 18; zoom += 0.25) {
      const at = { ...camera, zoom };
      for (const pad of [undefined, 0, 0.05, 0.2, 0.75, 1]) {
        const built = computeRegionSpec(at, viewport, { dataZooms: planet, pad });
        expect(shouldPrefetchRegion(built, at, viewport, planet)).toBe(false);
      }
    }
  });

  it('still prefetches before exhausting the small range-view pad', () => {
    const at = { ...camera, zoom: 10 };
    const built = computeRegionSpec(at, viewport, { dataZooms });
    const near = {
      ...at,
      center: [at.center[0] + (viewport.width * 0.16) / scaleFor(at.zoom), at.center[1]] as const,
    };
    expect(shouldPrefetchRegion(built, near, viewport, dataZooms)).toBe(true);
    expect(coversView(built, near, viewport)).toBe(true);
  });

  it('fires before the edge, while the view is still covered (compute-ahead)', () => {
    const view = visibleWorldRect(camera, viewport);
    // Pad defaults to 1.0, so ~0.75 view of pan leaves < PREFETCH_MARGIN headroom
    // but the view still lies inside the region rect.
    const nearEdge: CameraState = {
      center: [camera.center[0] + (view.maxX - view.minX) * 0.75, camera.center[1]],
      zoom: camera.zoom,
    };
    expect(shouldPrefetchRegion(spec, nearEdge, viewport, dataZooms)).toBe(true);
    expect(coversView(spec, nearEdge, viewport)).toBe(true);
  });

  it('fires on a zoom drift before the rebuild band (compute-ahead for zoom-out)', () => {
    // Below the 0.75 rebuild band but past PREFETCH_ZOOM_DELTA → prefetch, not rebuild.
    const drifted: CameraState = { ...camera, zoom: camera.zoom - 0.5 };
    expect(needsNewRegion(spec, drifted, viewport, dataZooms)).toBe(false);
    expect(shouldPrefetchRegion(spec, drifted, viewport, dataZooms)).toBe(true);
  });

  it('subsumes needsNewRegion (stale zoom band)', () => {
    expect(shouldPrefetchRegion(spec, { ...camera, zoom: 15.9 }, viewport, dataZooms)).toBe(true);
  });

  it('exposes a sane prefetch margin', () => {
    expect(PREFETCH_MARGIN).toBeGreaterThan(0);
    expect(PREFETCH_MARGIN).toBeLessThan(0.4); // less than the region pad, so it can fire in-region
  });
});

describe('data zooms + fixed exploration resolution in region specs', () => {
  const planet = { min: 0, max: 14 };

  it('stamps the fixed cell resolution and tile zoom', () => {
    const spec = computeRegionSpec(camera, viewport, { dataZooms: planet });
    expect(spec.cellRes).toBe(resForZoom(camera.zoom));
    expect(spec.tileZoom).toBe(14); // z15 camera: past the full-detail zoom, no bias

    const globe = computeRegionSpec({ center: [0.6, 0.6], zoom: 3 }, viewport, {
      dataZooms: planet,
    });
    expect(globe.cellRes).toBeNull();
    expect(globe.tileZoom).toBe(2); // z3 → floor 3 − bias
  });

  it('needsNewRegion fires when exploration crosses its render threshold', () => {
    const spec = computeRegionSpec({ ...camera, zoom: H3_MIN_RENDER_ZOOM + 0.1 }, viewport, {
      dataZooms,
    });
    expect(spec.cellRes).toBe(H3_DISPLAY_RES);
    expect(
      needsNewRegion(spec, { ...camera, zoom: H3_MIN_RENDER_ZOOM - 0.1 }, viewport, dataZooms)
    ).toBe(true);
  });

  it('needsNewRegion fires when the data zoom steps within the planet range', () => {
    // z8.9 → data z7, z9.2 → data z8; exploration is disabled at both zooms.
    // The 0.3 delta is < 0.75, so only tileZoom can trigger this rebuild.
    const spec = computeRegionSpec({ ...camera, zoom: 8.9 }, viewport, { dataZooms: planet });
    expect(needsNewRegion(spec, { ...camera, zoom: 9.2 }, viewport, planet)).toBe(true);
  });
});

describe('padFor across the full zoom range', () => {
  it('keeps the city taper and regrows headroom at globe zooms', () => {
    expect(padFor(14)).toBeCloseTo(1.0, 12); // street: full headroom
    expect(padFor(11)).toBeCloseTo(0.2, 12); // city: tile budget pinch
    expect(padFor(7)).toBeCloseTo(0.8, 12); // coarse planet tiles: cheap, grow again
    expect(padFor(3)).toBeCloseTo(1.0, 12); // globe: max headroom
  });
});
