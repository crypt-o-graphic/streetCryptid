import { AlphaType, ColorType, Skia, type SkImage } from '@shopify/react-native-skia';
import { tryGetIrohLocation } from 'iroh-location';

import type { MapPalette } from '../core/types';
import type { MapRegion } from '../engine/map-engine';
import { buildRegionJob } from './region-job';

export interface RegionImageOptions {
  readonly palette: MapPalette;
  readonly exploration: boolean;
  readonly highways: boolean;
  readonly transit: boolean;
  readonly structures: boolean;
}

export interface RegionImages {
  /** The region's bitmap; place it at `regionImageLayout(region.spec).rect`. */
  readonly image: SkImage | null;
  /** The cell-state texture at the mask's size, which the load reveal samples. */
  readonly cellImage: SkImage | null;
}

/** Split out so the caller can time the two halves: what JS builds, and what Rust draws. */
export interface RegionDraw {
  /** Milliseconds spent in JS packing the job. */
  readonly packMs: number;
  /** Resolves with the images; never rejects. */
  readonly images: Promise<RegionImages>;
}

const NOTHING: RegionImages = { image: null, cellImage: null };
const HEADER_BYTES = 16;

function imageOf(pixels: Uint8Array, width: number, height: number): SkImage | null {
  if (width <= 0 || height <= 0 || pixels.byteLength !== width * height * 4) return null;
  const data = Skia.Data.fromBytes(pixels);
  // A CPU image: any thread's canvas can draw it, and nothing is read back from a GPU.
  const image = Skia.Image.MakeImage(
    { width, height, alphaType: AlphaType.Premul, colorType: ColorType.RGBA_8888 },
    data,
    width * 4
  );
  data.dispose();
  return image;
}

/** The two pictures out of the renderer's answer (`render_packed` in its `job.rs`). */
export function unpackRegionImages(answer: Uint8Array): RegionImages {
  if (answer.byteLength < HEADER_BYTES) return NOTHING;
  const header = new DataView(answer.buffer, answer.byteOffset, HEADER_BYTES);
  const width = header.getUint32(0, true);
  const height = header.getUint32(4, true);
  const cellWidth = header.getUint32(8, true);
  const cellHeight = header.getUint32(12, true);
  const imageBytes = width * height * 4;
  const cellBytes = cellWidth * cellHeight * 4;
  if (answer.byteLength !== HEADER_BYTES + imageBytes + cellBytes) return NOTHING;
  return {
    image: imageOf(answer.subarray(HEADER_BYTES, HEADER_BYTES + imageBytes), width, height),
    cellImage: imageOf(answer.subarray(HEADER_BYTES + imageBytes), cellWidth, cellHeight),
  };
}

/**
 * Draw a region with the Rust renderer (`modules/iroh-location/map-render`): the one renderer
 * the app, the web build and both platforms' widgets share. On a phone the drawing runs off
 * the JS thread; in a browser it is the wasm build of the same code.
 *
 * A binary older than this bundle has no renderer to call, and draws nothing.
 */
export function drawRegion(region: MapRegion, options: RegionImageOptions): RegionDraw {
  const mod = tryGetIrohLocation();
  if (!mod || typeof mod.renderMapRegion !== 'function') {
    return { packMs: 0, images: Promise.resolve(NOTHING) };
  }
  const started = performance.now();
  const { job, data } = buildRegionJob({
    spec: region.spec,
    palette: options.palette,
    geometry: region.rasterGeometry ?? region.geometry,
    elevation: region.elevation ?? null,
    cellField: region.cellField,
    exploration: options.exploration,
    highways: options.highways,
    transit: options.transit,
    structures: options.structures,
  });
  const packMs = performance.now() - started;
  const images = mod
    .renderMapRegion(job, data)
    .then(unpackRegionImages)
    .catch((error: unknown) => {
      console.warn('[map] region render failed', error);
      return NOTHING;
    });
  return { packMs, images };
}
