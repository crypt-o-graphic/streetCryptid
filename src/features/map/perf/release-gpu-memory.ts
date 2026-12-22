import { Skia } from '@shopify/react-native-skia';
import { scheduleOnUI } from 'react-native-worklets';

import { isMapReleased, subscribeMapRelease } from './map-release';

/**
 * Gives Skia's GPU caches, and the JS heap the map filled, back once the map has been released off screen.
 *
 * Disposing every bitmap and surface returns their textures to Skia, not to the phone. Skia keeps
 * them for reuse in one context per thread (here JS, which rasterizes regions, and main, which
 * draws the canvas), each allowed 256 MB, and nothing trims them. So the map release (v4.16.0)
 * emptied every cache we own and 84f86b144a still sat at 1.05 GB in a pocket, 577 MB of it Metal
 * (2026-12-15), and was killed for memory as often as before.
 *
 * The order matters: UI runtime, JS runtime, GPU. Every `runOnJS` callback a map's worklets captured
 * is a strong reference held from Reanimated's UI runtime, and that idle heap never collects by
 * itself. Through one of those closures it kept the WHOLE unmounted map (decoded tiles, 33 DEM
 * rasters) alive past any JS collection: 159 MB became 370 MB over six trips to the background on a
 * simulator, and stays at ~105 MB with both collected. The GPU goes last because a Skia wrapper
 * still waiting for collection holds its texture.
 *
 * `purgeGpuResources` is our patch to React Native Skia (`patches/`, iOS only: elsewhere it does
 * nothing, and on web it does not exist). It frees only what nothing holds, so a canvas on another
 * screen keeps what it is drawing with.
 */

/**
 * After the release, for the unmount to commit, the canvas's native view to go and the bitmaps'
 * disposals to land. Must fit between `MAP_RELEASE_AFTER_MS` and the end of the native hold
 * (`ProcessFootprintSampler.releaseHold`, 25 s): after it, a parked iPhone is suspended.
 */
export const GPU_PURGE_DELAY_MS = 1_500;

/** Between collecting the UI runtime and the JS one, for the references the first frees to land. */
export const JS_COLLECT_DELAY_MS = 300;

function collectGarbage(): void {
  'worklet';
  (globalThis as { gc?: () => void }).gc?.();
}

const steps = {
  collectUi: () => scheduleOnUI(collectGarbage),
  collectJs: collectGarbage,
  purgeGpu: () => (Skia as { purgeGpuResources?: () => void }).purgeGpuResources?.(),
};

/** Start purging on every map release. Returns a stop function. */
export function startGpuMemoryRelease({ collectUi, collectJs, purgeGpu } = steps): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const clear = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };
  const unsubscribe = subscribeMapRelease(() => {
    clear();
    if (!isMapReleased()) return;
    timer = setTimeout(() => {
      collectUi();
      timer = setTimeout(() => {
        timer = null;
        collectJs();
        purgeGpu();
      }, JS_COLLECT_DELAY_MS);
    }, GPU_PURGE_DELAY_MS);
  });
  return () => {
    clear();
    unsubscribe();
  };
}
