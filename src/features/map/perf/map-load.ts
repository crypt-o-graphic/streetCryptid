import { getTelemetry } from '@/features/dev/telemetry';

import type { MapRegion } from '../engine/map-engine';

/**
 * How long the map takes to show ground it did not have, as telemetry.
 *
 * Until 2026-12-30 nothing recorded this. When the Rust renderer shipped and Tokyo took a
 * minute to appear on two phones, the fleet's telemetry could say how much memory the map
 * held and nothing about how long a region took to fetch, build or draw, so the regression
 * was found by reading the code.
 *
 * `map.region` is one span per COLD region drawn whole: one whose tiles were not all in
 * memory, so the network or the tile database was involved. Warm redraws (a pan over cached
 * ground, a theme flip) are counted, not recorded one by one: there can be one a second
 * while a finger moves. The counts ride `map.memory` as `map.load.*` (`loadReport`).
 */

interface Counts {
  /** Regions drawn, cold and warm, whole and partial. */
  renders: number;
  render_ms_sum: number;
  render_ms_max: number;
  /** Cold regions drawn whole (each is also a `map.region` span). */
  cold: number;
  /** Pictures drawn of a region that was still loading. */
  partial: number;
  /**
   * Whole regions drawn again though the last one drawn was the same ground at the same zoom:
   * relief that landed late, a tile that came in on a retry, new exploration, a layer switch.
   */
  redrawn: number;
  /** Regions the renderer gave nothing back for. */
  failed: number;
}

const counts: Counts = {
  renders: 0,
  render_ms_sum: 0,
  render_ms_max: 0,
  cold: 0,
  partial: 0,
  redrawn: 0,
  failed: 0,
};

/** The ground of the last region drawn whole. */
let lastWhole = '';

/** Counters since the last read, for `map.memory`. Reading resets the max, not the totals. */
export function loadReport(): Record<string, number> {
  const out = { ...counts };
  counts.render_ms_max = 0;
  return out;
}

export interface RegionDrawn {
  /** Milliseconds JS spent packing the job. */
  readonly packMs: number;
  /** Milliseconds from handing the job over to having both images. */
  readonly renderMs: number;
  readonly drawn: boolean;
}

/** A region was drawn (or was not). Called once per render, never for a cache hit. */
export function noteRegionDrawn(region: MapRegion, result: RegionDrawn): void {
  counts.renders += 1;
  counts.render_ms_sum += result.renderMs;
  counts.render_ms_max = Math.max(counts.render_ms_max, result.renderMs);
  if (!result.drawn) counts.failed += 1;
  if (region.partial) {
    counts.partial += 1;
    return;
  }
  const { rect, zoom } = region.spec;
  const ground = `${zoom}|${rect.minX},${rect.minY},${rect.maxX},${rect.maxY}`;
  const redraw = ground === lastWhole;
  lastWhole = ground;
  if (redraw) counts.redrawn += 1;
  if (!region.timing.coldStart) return;
  counts.cold += 1;
  try {
    const { spec, timing } = region;
    getTelemetry()
      .startSpan('map.region', {
        attributes: {
          'map.zoom': Math.round(spec.zoom * 10) / 10,
          'map.tile_zoom': spec.tileZoom,
          'map.tiles': timing.tiles,
          'map.mask_px': spec.maskWidth * spec.maskHeight,
          // Tile source: database or network, and the decode.
          'map.source_ms': Math.round(timing.sourceMs),
          'map.cells_ms': Math.round(timing.cellFieldMs),
          'map.pack_ms': Math.round(result.packMs),
          'map.render_ms': Math.round(result.renderMs),
          // From the build starting to the picture being ready to show.
          'map.load_ms': Math.round(timing.totalMs + result.packMs + result.renderMs),
          'map.relief': region.elevation != null,
          'map.drawn': result.drawn,
          // The same region again: its `source_ms` is a copy of the first one's.
          'map.redraw': redraw,
        },
      })
      .end();
  } catch {
    // A diagnostic must never be the thing that fails.
  }
}

/** Test seam. */
export function resetMapLoadForTesting(): void {
  for (const key of Object.keys(counts) as (keyof Counts)[]) counts[key] = 0;
  lastWhole = '';
}
