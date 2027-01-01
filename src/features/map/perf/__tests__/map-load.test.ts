import { loadReport, noteRegionDrawn, resetMapLoadForTesting } from '../map-load';
import type { MapRegion } from '../../engine/map-engine';

const mockSpans: { name: string; attributes: Record<string, unknown> }[] = [];
let mockThrows = false;
jest.mock('@/features/dev/telemetry', () => ({
  getTelemetry: () => ({
    startSpan: (name: string, options: { attributes: Record<string, unknown> }) => {
      if (mockThrows) throw new Error('telemetry is down');
      mockSpans.push({ name, attributes: options.attributes });
      return { end: () => {} };
    },
  }),
}));

function region(
  over: { partial?: boolean; coldStart?: boolean; relief?: boolean; zoom?: number } = {}
): MapRegion {
  return {
    partial: over.partial,
    elevation: over.relief ? {} : null,
    spec: {
      zoom: over.zoom ?? 15.96,
      tileZoom: 14,
      maskWidth: 10,
      maskHeight: 20,
      rect: { minX: 0, minY: 0, maxX: 1, maxY: 1 },
    },
    timing: {
      tiles: 8,
      coldStart: over.coldStart ?? true,
      sourceMs: 1200.4,
      cellFieldMs: 3,
      totalMs: 1300,
    },
  } as unknown as MapRegion;
}

beforeEach(() => {
  mockSpans.length = 0;
  mockThrows = false;
  resetMapLoadForTesting();
});

it('records one span for a cold region drawn whole, with the whole load time', () => {
  noteRegionDrawn(region({ relief: true }), { packMs: 4.4, renderMs: 250.2, drawn: true });
  expect(mockSpans).toEqual([
    {
      name: 'map.region',
      attributes: {
        'map.zoom': 16,
        'map.tile_zoom': 14,
        'map.tiles': 8,
        'map.mask_px': 200,
        'map.source_ms': 1200,
        'map.cells_ms': 3,
        'map.pack_ms': 4,
        'map.render_ms': 250,
        'map.load_ms': 1555,
        'map.relief': true,
        'map.drawn': true,
        'map.redraw': false,
      },
    },
  ]);
  expect(loadReport()).toMatchObject({ renders: 1, cold: 1, partial: 0, failed: 0 });
});

it('counts warm redraws and partial pictures without a span each', () => {
  noteRegionDrawn(region({ coldStart: false }), { packMs: 1, renderMs: 100, drawn: true });
  noteRegionDrawn(region({ partial: true }), { packMs: 1, renderMs: 300, drawn: true });
  noteRegionDrawn(region({ partial: true }), { packMs: 1, renderMs: 50, drawn: false });
  expect(mockSpans).toEqual([]);
  expect(loadReport()).toEqual({
    renders: 3,
    render_ms_sum: 450,
    render_ms_max: 300,
    cold: 0,
    partial: 2,
    redrawn: 0,
    failed: 1,
  });
});

it('resets the max on a read and keeps the totals', () => {
  noteRegionDrawn(region({ coldStart: false }), { packMs: 1, renderMs: 100, drawn: true });
  loadReport();
  noteRegionDrawn(region({ coldStart: false }), { packMs: 1, renderMs: 40, drawn: true });
  expect(loadReport()).toMatchObject({ renders: 2, render_ms_sum: 140, render_ms_max: 40 });
});

it('counts the same ground drawn whole twice, and says so on the span', () => {
  noteRegionDrawn(region(), { packMs: 1, renderMs: 100, drawn: true });
  noteRegionDrawn(region({ relief: true }), { packMs: 1, renderMs: 100, drawn: true });
  noteRegionDrawn(region({ zoom: 14 }), { packMs: 1, renderMs: 100, drawn: true });
  expect(mockSpans.map((span) => span.attributes['map.redraw'])).toEqual([false, true, false]);
  expect(loadReport()).toMatchObject({ renders: 3, redrawn: 1 });
});

it('never lets a telemetry failure reach the render path', () => {
  mockThrows = true;
  expect(() => noteRegionDrawn(region(), { packMs: 1, renderMs: 1, drawn: true })).not.toThrow();
  expect(loadReport().cold).toBe(1);
});
