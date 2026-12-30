import { AlphaType, ColorType, Skia, type SkImage } from '@shopify/react-native-skia';
import { tryGetIrohLocation } from 'iroh-location';

import type { MapPalette } from '../core/types';
import type { MapRegion } from '../engine/map-engine';
import { noteTileStore } from '../tiles/native-tile-store';
import type { PackedTile } from '../tiles/packed-geometry';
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

/**
 * `bytes` as a view of exactly its own buffer. `Skia.Data.fromBytes` (RN Skia 2.14) copies
 * the WHOLE ArrayBuffer under a view and ignores the view's offset and length. Handed a
 * window into a bigger buffer, the image is built from that buffer's first bytes: the
 * cell-state texture was the top rows of the map bitmap, so the load reveal wiped down the
 * screen in scanlines instead of filling in hex by hex, and each image kept a copy of the
 * whole answer (34 MiB a region where 17 was meant).
 */
export function exactBytes(bytes: Uint8Array | ArrayBuffer): Uint8Array {
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  return bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? bytes
    : bytes.slice();
}

function imageOf(bytes: Uint8Array | ArrayBuffer, width: number, height: number): SkImage | null {
  if (width <= 0 || height <= 0 || bytes.byteLength !== width * height * 4) return null;
  const data = Skia.Data.fromBytes(exactBytes(bytes));
  // A CPU image: any thread's canvas can draw it, and nothing is read back from a GPU.
  const image = Skia.Image.MakeImage(
    { width, height, alphaType: AlphaType.Premul, colorType: ColorType.RGBA_8888 },
    data,
    width * 4
  );
  data.dispose();
  return image;
}

/**
 * The two pictures out of the one-buffer answer of `renderMapRegion` (`render_packed` in the
 * renderer's `job.rs`): the form a binary older than `mapRegionRender` gives.
 */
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

interface RenderAnswer {
  readonly picture?: number;
  readonly width?: number;
  readonly height?: number;
  readonly cellWidth?: number;
  readonly cellHeight?: number;
  readonly missing?: readonly number[];
  readonly error?: string;
  readonly storeTiles?: number;
  readonly storeBytes?: number;
  readonly storeEvicted?: number;
}

type Renderer = NonNullable<ReturnType<typeof tryGetIrohLocation>>;

/**
 * Draw by key. The tiles are already in Rust; what crosses is the job, the elevation and
 * the cells, and then the picture as two buffers of exactly their own size.
 */
async function drawKeyed(
  mod: Renderer,
  job: string,
  data: Uint8Array,
  kept: readonly PackedTile[]
): Promise<RegionImages> {
  const render = async () => JSON.parse(await mod.mapRegionRender!(job, data)) as RenderAnswer;
  let answer = await render();
  if (answer.missing?.length) {
    // The store dropped some of these tiles for its budget. Their bytes are in the tile
    // database: decode them again under the same keys and draw once more.
    const gone = new Set(answer.missing);
    await Promise.all(
      kept.flatMap((tile) =>
        tile.native && gone.has(tile.native.key) ? [tile.native.restore()] : []
      )
    );
    answer = await render();
  }
  if (answer.picture === undefined) {
    if (answer.error) console.warn('[map] region render failed', answer.error);
    else if (answer.missing?.length) {
      console.warn('[map] region render failed: tiles gone from the store', answer.missing.length);
    }
    return NOTHING;
  }
  noteTileStore({
    tiles: answer.storeTiles ?? 0,
    bytes: answer.storeBytes ?? 0,
    evicted: answer.storeEvicted ?? 0,
  });
  // One after the other: each is a buffer the size of a screenshot, and taking the second
  // while the first is still being copied into an image holds both at once for nothing.
  const pixels = await mod.mapRegionTake!(answer.picture, 0);
  const image = imageOf(pixels, answer.width ?? 0, answer.height ?? 0);
  const cells = await mod.mapRegionTake!(answer.picture, 1);
  const cellImage = imageOf(cells, answer.cellWidth ?? 0, answer.cellHeight ?? 0);
  return { image, cellImage };
}

/**
 * Draw a region with the Rust renderer (`modules/iroh-location/map-render`): the one renderer
 * the app and both platforms' widgets share. The drawing runs off the JS thread.
 *
 * A binary older than this bundle has no renderer to call, and draws nothing.
 */
export function drawRegion(region: MapRegion, options: RegionImageOptions): RegionDraw {
  const mod = tryGetIrohLocation();
  const keyed =
    !!mod && typeof mod.mapRegionRender === 'function' && typeof mod.mapRegionTake === 'function';
  if (!mod || (!keyed && typeof mod.renderMapRegion !== 'function')) {
    return { packMs: 0, images: Promise.resolve(NOTHING) };
  }
  const started = performance.now();
  const { job, data, kept } = buildRegionJob({
    spec: region.spec,
    palette: options.palette,
    geometry: region.rasterGeometry ?? region.geometry,
    elevation: region.elevation ?? null,
    cellField: region.cellField,
    exploration: options.exploration,
    highways: options.highways,
    transit: options.transit,
    structures: options.structures,
    holes: region.holes,
  });
  const packMs = performance.now() - started;
  const drawn = keyed
    ? drawKeyed(mod, job, data, kept)
    : mod.renderMapRegion!(job, data).then(unpackRegionImages);
  const images = drawn.catch((error: unknown) => {
    console.warn('[map] region render failed', error);
    return NOTHING;
  });
  return { packMs, images };
}
