'use no memo'; // react-compiler: keep it away from Skia JSI objects

import type { SkImage } from '@shopify/react-native-skia';
import { useEffect, useMemo, useRef, useState } from 'react';

import type { MapPalette } from '../core/types';
import type { MapRegion } from '../engine/map-engine';
import { noteRegionDrawn } from '../perf/map-load';
import { imageBytes, registerMapMemory } from '../perf/map-memory';
import {
  emitMapPerfEvent,
  isMapPerfRunEnabled,
  perfNow,
  type RegionRenderTiming,
} from '../perf/map-perf';
import { drawRegion, type RegionImages } from './region-image';
import { RegionRenderCache } from './render-bundle-cache';

export interface RegionBundle {
  region: MapRegion;
  image: SkImage | null;
  /** The baked cell-state texture — reused by the loading reveal's alpha wipe. */
  cellImage: SkImage | null;
  timing: RegionRenderTiming;
}

export interface RegionBundleOptions {
  readonly palette: MapPalette;
  readonly explorationEnabled: boolean;
  readonly highwaysEnabled: boolean;
  readonly transitEnabled: boolean;
  readonly structuresEnabled: boolean;
}

const REGION_RENDER_CACHE_CAPACITY = 3;

const NOT_HELD: readonly (RegionBundle | null)[] = [];

/**
 * Release a region's bitmaps. They are full-screen CPU images (the Rust renderer's pixels) behind
 * JSI wrappers Hermes thinks are tiny, so nothing else ever frees them: before this, panning grew
 * the native heap ~80 MB every 30 s and a Pixel 10 was killed at 3.5 GB.
 */
function disposeImages(value: RegionImages): void {
  // Native recordings own the images, independently of these JS wrappers.
  value.image?.dispose();
  value.cellImage?.dispose();
}

/**
 * The newest region, rasterized: its feature textures and its bitmap, built
 * once and cached (`RegionRenderCache`), so the outgoing layer of a swap is
 * never drawn twice.
 *
 * Off the render path, and newest-wins. This used to be a `useMemo` in
 * `MapView`'s render, so every published region — a zoom preview, the stream's
 * coarse stage, its structure stage, the finished tile, a relief upgrade — was
 * rasterized synchronously inside React's render, each one blocking the JS
 * thread for the whole job even when the next region had already landed. Now a
 * region is picked up on the next task, its textures and its bitmap are built
 * in separate tasks (so input, network callbacks and tile decodes interleave),
 * and a region that is superseded before its work starts is never drawn at all.
 * A cache hit still lands synchronously, and a bitmap that finishes after its
 * successor arrived is still shown until the successor's is ready.
 */
export function useRegionBundle(
  region: MapRegion | null,
  options: RegionBundleOptions,
  /**
   * Bundles the caller still draws besides the one returned and the one returned before it
   * (`region-layers.ts` keeps the last whole map under a region that is still loading).
   * Their bitmaps are not released while they are named here. Pass the same array for the
   * same bundles: a new one runs the release sweep again.
   */
  held: readonly (RegionBundle | null)[] = NOT_HELD
): RegionBundle | null {
  const { palette, explorationEnabled, highwaysEnabled, transitEnabled, structuresEnabled } =
    options;
  const cache = useMemo(
    () => new RegionRenderCache<RegionImages>(REGION_RENDER_CACHE_CAPACITY),
    []
  );
  /**
   * Bitmaps no longer in the cache, waiting until nothing can still draw them. MapView draws the
   * bundle this hook returns AND the one it returned before (the retained outgoing layer), so a
   * retired value is only released once it is neither — see the sweep below.
   */
  const retired = useRef(new Set<RegionImages>());
  /** What is on screen and the outgoing layer, for `map.memory` (set by the sweep below). */
  const onScreen = useRef<readonly RegionBundle[]>([]);
  // `map.memory`: the region bitmaps this map holds, cached, retired-but-still-drawn, and shown.
  // Distinct images only — a cached bundle is usually also the one on screen.
  useEffect(
    () =>
      registerMapMemory('regions', () => {
        const images = new Set<SkImage>();
        const add = (value: RegionImages) => {
          if (value.image) images.add(value.image);
          if (value.cellImage) images.add(value.cellImage);
        };
        const cached = cache.values();
        cached.forEach(add);
        retired.current.forEach(add);
        onScreen.current.forEach(add);
        let bytes = 0;
        for (const image of images) bytes += imageBytes(image);
        return {
          cached: cached.length,
          retired: retired.current.size,
          images: images.size,
          bytes,
        };
      }),
    [cache]
  );
  // Unmount (the map released off screen, a re-anchor, leaving the screen) gives every bitmap back
  // NOW. Left to the garbage collector, a native image lives until Hermes next collects, and a
  // backgrounded app allocates almost nothing, so that can be never: the bytes the release exists
  // to free would stay with the process. Nothing draws them after this: the canvas unmounts in the
  // same commit, and a recorded picture keeps its own reference.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    // One Set for the hook's life: read it here, for the cleanup, as the lint rule asks.
    const retiredImages = retired.current;
    return () => {
      mounted.current = false;
      const values = new Set<RegionImages>([...cache.clear(), ...retiredImages]);
      retiredImages.clear();
      onScreen.current = [];
      for (const value of values) disposeImages(value);
    };
  }, [cache]);
  const [rendered, setRendered] = useState<RegionBundle | null>(null);
  /** Bumped by every new input: work still queued for an older one drops itself. */
  const generation = useRef(0);
  const renderExploration = explorationEnabled && region?.spec.cellRes !== null;
  const layerKey = `${renderExploration ? 'x' : '-'}${highwaysEnabled ? 'h' : '-'}${
    transitEnabled ? 't' : '-'
  }${structuresEnabled ? 'b' : '-'}`;

  // A cache hit (a region swapped back in, a labels-only stage, a theme flip
  // back) is answered during render, so it swaps in the same frame as before.
  const hit = useMemo<RegionBundle | null>(() => {
    if (!region) return null;
    const cached = cache.get(region, palette, layerKey);
    if (!cached) return null;
    const timing = { cacheHit: true, maskMs: 0, cellTextureMs: 0, rasterMs: 0, totalMs: 0 };
    emitMapPerfEvent('region-render', perfDetail(region, timing, null));
    return { region, ...cached, timing };
  }, [region, palette, layerKey, cache]);

  /**
   * One region is drawn at a time, and at most one waits: the newest. The renderer runs off
   * the JS thread on a phone, so without this a pan would start a render per published region
   * and have them fight for the same cores; with it, a region superseded while it waits is
   * never drawn, and the one being drawn always finishes and is shown.
   */
  const drawing = useRef(false);
  const waiting = useRef<(() => void) | null>(null);

  useEffect(() => {
    const ticket = ++generation.current;
    if (!region || hit) return;

    const measure = isMapPerfRunEnabled();
    const start = () => {
      // Superseded while it waited (a newer region, or a cache hit): never drawn.
      if (ticket !== generation.current || !mounted.current) {
        const next = waiting.current;
        waiting.current = null;
        drawing.current = false;
        next?.();
        return;
      }
      drawing.current = true;
      const started = perfNow();
      const draw = drawRegion(region, {
        palette,
        exploration: renderExploration,
        highways: highwaysEnabled,
        transit: transitEnabled,
        structures: structuresEnabled,
      });
      void draw.images.then(({ image, cellImage }) => {
        const elapsed = perfNow() - started;
        noteRegionDrawn(region, {
          packMs: draw.packMs,
          renderMs: Math.max(0, elapsed - draw.packMs),
          drawn: image !== null,
        });
        const totalMs = measure ? elapsed : 0;
        const timing = {
          cacheHit: false,
          maskMs: draw.packMs,
          cellTextureMs: 0,
          rasterMs: Math.max(0, totalMs - draw.packMs),
          totalMs,
        };
        emitMapPerfEvent('region-render', perfDetail(region, timing, region.elevation != null));
        const next = waiting.current;
        waiting.current = null;
        drawing.current = false;
        // Finished after the map unmounted: nothing will draw it or release it later.
        if (!mounted.current) {
          disposeImages({ image, cellImage });
          return;
        }
        if (image && cellImage) {
          const evicted = cache.set(region, palette, layerKey, { image, cellImage });
          if (evicted) retired.current.add(evicted);
        } else {
          // Never cached, so never looked up again: released once it is off screen.
          retired.current.add({ image, cellImage });
        }
        // Shown even when a newer region is already on its way: it is newer than
        // what is on screen, and holding it back until the stream of regions
        // paused is how the map sat on one bitmap through a whole pan.
        const bundle = { region, image, cellImage, timing };
        setRendered((prev) =>
          prev && prev.region.publication > region.publication ? prev : bundle
        );
        next?.();
      });
    };
    if (drawing.current) {
      waiting.current = start;
      return;
    }
    // Claimed now, started on the next task: whatever is queued behind this render runs first.
    drawing.current = true;
    setTimeout(start, 0);
  }, [
    region,
    hit,
    renderExploration,
    layerKey,
    palette,
    highwaysEnabled,
    transitEnabled,
    structuresEnabled,
    cache,
  ]);

  // A hit is the current region. Otherwise the newest bundle seen stays up until
  // its successor is rendered: falling back to an older render here would step
  // the map backwards for the length of a render.
  // (Derive-during-render, the same pattern as `MapView`'s region track.)
  const [shown, setShown] = useState<RegionBundle | null>(null);
  const newest = [hit, rendered, shown].reduce<RegionBundle | null>(
    (best, b) => (b && (!best || b.region.publication > best.region.publication) ? b : best),
    null
  );
  if (newest !== shown) setShown(newest);

  // Release retired bitmaps that are neither on screen nor a layer MapView retains.
  const previous = useRef<RegionBundle | null>(null);
  useEffect(() => {
    const drawn = [newest, previous.current, ...held].filter((b): b is RegionBundle => b !== null);
    const live = new Set<SkImage>();
    for (const bundle of drawn) {
      if (bundle.image) live.add(bundle.image);
      if (bundle.cellImage) live.add(bundle.cellImage);
    }
    for (const value of retired.current) {
      if (value.image && live.has(value.image)) continue;
      if (value.cellImage && live.has(value.cellImage)) continue;
      retired.current.delete(value);
      disposeImages(value);
    }
    onScreen.current = [...new Set(drawn)];
    previous.current = newest;
  }, [newest, held]);

  return newest;
}

function perfDetail(region: MapRegion, timing: RegionRenderTiming, hasElevation: boolean | null) {
  return {
    ...timing,
    cells: region.cellField.cells.length,
    maskWidth: region.spec.maskWidth,
    maskHeight: region.spec.maskHeight,
    publication: region.publication,
    zoom: region.spec.zoom,
    tileZoom: region.spec.tileZoom,
    hasElevation,
  };
}
