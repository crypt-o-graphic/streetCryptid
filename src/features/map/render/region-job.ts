/**
 * What the Rust map renderer (`modules/iroh-location/map-render`) draws a region from, in the
 * form it crosses to it: a description as JSON, and one buffer holding the elevation and the
 * exploration cells end to end (`render_packed` in its `job.rs`).
 *
 * A tile the Rust decoder kept is named by its key and is not in the buffer at all
 * (`map_region.rs` in the core). A tile decoded in JavaScript (fixtures, `scripts/map-shot.ts`,
 * a binary older than the tile store) goes in the buffer as SCG1, ahead of the elevation.
 */
import type { RegionCellField } from '../core/cell-field';
import type { RegionSpec } from '../core/region';
import type { ElevationRaster } from '../core/terrain';
import type { MapPalette } from '../core/types';
import type {
  PackedAreas,
  PackedGeometry,
  PackedLines,
  PackedTile,
} from '../tiles/packed-geometry';

const SCG1_MAGIC = 0x31474353;

/**
 * A tile with its coordinates as deltas from its own corner, which is how a phone's decoder
 * hands them over. The JavaScript decoder keeps absolute world coordinates in f32, and paths
 * built from those lose their low bits at street zooms.
 */
export function rebaseTile(tile: PackedTile): PackedTile {
  if (!tile.rect || (tile.originX === tile.rect.minX && tile.originY === tile.rect.minY)) {
    return tile;
  }
  const dx = tile.originX - tile.rect.minX;
  const dy = tile.originY - tile.rect.minY;
  const move = <T extends { readonly coords: Float32Array }>(section: T): T => {
    const coords = new Float32Array(section.coords.length);
    for (let i = 0; i < coords.length; i += 2) {
      coords[i] = section.coords[i] + dx;
      coords[i + 1] = section.coords[i + 1] + dy;
    }
    return { ...section, coords };
  };
  return {
    ...tile,
    originX: tile.rect.minX,
    originY: tile.rect.minY,
    streets: move(tile.streets),
    labelStreets: move(tile.labelStreets),
    transit: move(tile.transit),
    rivers: move(tile.rivers),
    water: move(tile.water),
    parks: move(tile.parks),
    buildings: move(tile.buildings),
    aeroAreas: move(tile.aeroAreas),
    aeroLines: move(tile.aeroLines),
    groundCover: move(tile.groundCover),
  };
}

export function rebaseGeometry(geometry: PackedGeometry): PackedGeometry {
  return { ...geometry, parts: geometry.parts.map(rebaseTile) };
}

class Writer {
  private chunks: Uint8Array[] = [];
  private length = 0;

  private push(bytes: Uint8Array): void {
    this.chunks.push(bytes);
    this.length += bytes.byteLength;
  }
  align(): void {
    const pad = ((this.length + 3) & ~3) - this.length;
    if (pad) this.push(new Uint8Array(pad));
  }
  u32(...values: number[]): void {
    this.push(new Uint8Array(new Uint32Array(values).buffer));
  }
  f64(...values: number[]): void {
    this.push(new Uint8Array(new Float64Array(values).buffer));
  }
  u8s(values: Uint8Array): void {
    this.push(values.slice());
  }
  i32s(count: number, value: number): void {
    this.push(new Uint8Array(new Int32Array(count).fill(value).buffer));
  }
  u32s(values: Uint32Array): void {
    this.push(new Uint8Array(values.slice().buffer));
  }
  f32s(values: Float32Array): void {
    this.push(new Uint8Array(values.slice().buffer));
  }
  finish(): Uint8Array {
    const out = new Uint8Array(this.length);
    let at = 0;
    for (const chunk of this.chunks) {
      out.set(chunk, at);
      at += chunk.byteLength;
    }
    return out;
  }
}

/**
 * One tile as SCG1 (`tiles/scg1.ts` reads it): the geometry the raster draws, and no names,
 * places or other text.
 */
export function encodeScg1(tile: PackedTile): Uint8Array {
  const w = new Writer();
  const lines = (l: PackedLines, kind: Uint8Array | null, names: boolean) => {
    const total = l.pointOff[l.count];
    w.u32(l.count, total);
    if (kind) {
      w.u8s(kind.subarray(0, l.count));
      w.align();
    }
    if (names) w.i32s(l.count, -1);
    w.u32s(l.pointOff.subarray(0, l.count + 1));
    w.align();
    w.f32s(l.coords.subarray(0, total * 2));
  };
  const areas = (a: PackedAreas, kind: Uint8Array | null) => {
    const rings = a.ringOff[a.count];
    const points = a.pointOff[rings];
    w.u32(a.count, rings, points);
    if (kind) {
      w.u8s(kind.subarray(0, a.count));
      w.align();
    }
    w.i32s(a.count, -1);
    w.u32s(a.ringOff.subarray(0, a.count + 1));
    w.u32s(a.pointOff.subarray(0, rings + 1));
    w.align();
    w.f32s(a.coords.subarray(0, points * 2));
  };
  const none = { count: 0, pointOff: new Uint32Array(1), coords: new Float32Array(0) };

  w.u32(SCG1_MAGIC);
  w.align();
  w.f64(tile.originX, tile.originY);
  lines(tile.streets, tile.streets.roadClass, true);
  lines(tile.rivers, null, false);
  areas(tile.water, null);
  areas(tile.parks, null);
  w.u32(0); // places
  w.align();
  w.u32(0); // strings
  lines(tile.transit, tile.transit.mode, true);
  lines(none, new Uint8Array(0), true); // label streets
  areas(tile.buildings, null);
  areas(tile.aeroAreas, tile.aeroAreas.kind);
  lines(tile.aeroLines, tile.aeroLines.kind, false);
  w.u32(0); // points of interest
  w.align();
  w.u32(0); // house numbers
  w.align();
  areas(tile.groundCover, tile.groundCover.kind);
  w.u32(0); // peaks
  w.align();
  return w.finish();
}

/** A tile's `[z, x, y]` from the world rect it owns. */
export function tileId(tile: PackedTile): [number, number, number] {
  if (!tile.rect) throw new Error('a dumped tile needs its rect');
  const z = Math.round(-Math.log2(tile.rect.maxX - tile.rect.minX));
  return [z, Math.round(tile.rect.minX * 2 ** z), Math.round(tile.rect.minY * 2 ** z)];
}

/** Cells in the flat form the renderer reads (`cells_from_flat`). */
export function flatCells(field: RegionCellField): Float64Array {
  const out: number[] = [];
  for (const cell of field.cells) {
    out.push(cell.boundary.length, cell.fraction, cell.jitter, cell.order, cell.frontier ? 1 : 0);
    for (const [x, y] of cell.boundary) out.push(x, y);
  }
  return new Float64Array(out);
}

export interface RegionJobInput {
  readonly spec: RegionSpec;
  readonly palette: MapPalette;
  readonly geometry: PackedGeometry;
  readonly elevation: ElevationRaster | null;
  /** The exploration cells, which also order the load reveal. */
  readonly cellField: RegionCellField | null;
  /** The explored and unexplored treatment. Left out: on when there is a cell field. */
  readonly exploration?: boolean;
  readonly highways: boolean;
  readonly transit: boolean;
  readonly structures: boolean;
  /**
   * Tiles of the region that have not loaded, as `[z, x, y]`. The renderer leaves them
   * clear, so the loading grid under the map shows there instead of bare ground.
   */
  readonly holes?: readonly (readonly [number, number, number])[];
}

/** What the renderer is told about a region, apart from the bytes beside it. */
export function regionRequest(input: RegionJobInput) {
  return {
    spec: input.spec,
    palette: input.palette,
    highways: input.highways,
    transit: input.transit,
    structures: input.structures,
    exploration: input.exploration ?? input.cellField !== null,
    reveal: 1,
    quality: 1,
  };
}

/**
 * The tiles of `geometry` the renderer can place: each one's `[z, x, y]`, and either the key
 * Rust holds it under or (key 0) its SCG1 bytes.
 */
export function regionTiles(geometry: PackedGeometry): {
  readonly ids: [number, number, number][];
  readonly keys: number[];
  /** One entry per tile with key 0, in order. */
  readonly bytes: Uint8Array[];
  /** The tiles Rust holds, to bring back any it has dropped. */
  readonly kept: PackedTile[];
} {
  const ids: [number, number, number][] = [];
  const keys: number[] = [];
  const bytes: Uint8Array[] = [];
  const kept: PackedTile[] = [];
  for (const part of geometry.parts) {
    if (!part.rect) continue;
    ids.push(tileId(part));
    if (part.native) {
      keys.push(part.native.key);
      kept.push(part);
    } else {
      keys.push(0);
      bytes.push(tileScg1(part));
    }
  }
  return { ids, keys, bytes, kept };
}

const encoded = new WeakMap<PackedTile, Uint8Array>();

/**
 * A tile as SCG1. A tile the Rust decoder produced still has the buffer it was read from; one
 * the JavaScript decoder produced (web) is written out once and kept with the tile.
 */
export function tileScg1(tile: PackedTile): Uint8Array {
  if (tile.scg1) return tile.scg1;
  let bytes = encoded.get(tile);
  if (!bytes) {
    bytes = encodeScg1(rebaseTile(tile));
    encoded.set(tile, bytes);
  }
  return bytes;
}

function bytesOf(values: Float32Array | Float64Array): Uint8Array {
  return new Uint8Array(values.buffer, values.byteOffset, values.byteLength);
}

/**
 * A region as the one description and the one buffer the renderer takes (`mapRegionRender`,
 * and `renderMapRegion` before it, which reads the same job and ignores the keys).
 */
export function buildRegionJob(input: RegionJobInput): {
  job: string;
  data: Uint8Array;
  /** The tiles named by key, for `NativeTileRef.restore`. */
  kept: readonly PackedTile[];
} {
  const { elevation } = input;
  const tiles = regionTiles(input.geometry);
  const elevationBytes = elevation ? bytesOf(elevation.metres) : new Uint8Array(0);
  const cellBytes =
    input.cellField && input.cellField.cells.length > 0
      ? bytesOf(flatCells(input.cellField))
      : new Uint8Array(0);
  const parts = [...tiles.bytes, elevationBytes, cellBytes];
  const data = new Uint8Array(parts.reduce((n, part) => n + part.byteLength, 0));
  let at = 0;
  for (const part of parts) {
    data.set(part, at);
    at += part.byteLength;
  }
  const job = JSON.stringify({
    request: regionRequest(input),
    tiles: tiles.ids,
    tileKeys: tiles.keys,
    holes: input.holes ?? [],
    elevation: elevation
      ? { width: elevation.width, height: elevation.height, rect: elevation.rect }
      : null,
    tileBytes: tiles.bytes.map((tile) => tile.byteLength),
    elevationBytes: elevationBytes.byteLength,
    cellBytes: cellBytes.byteLength,
  });
  return { job, data, kept: tiles.kept };
}
