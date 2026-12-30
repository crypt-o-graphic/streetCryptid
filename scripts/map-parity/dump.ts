/**
 * Writes what a region is drawn from to disk, for `map-render-shot` (the Rust renderer's host
 * tool, `modules/iroh-location/map-render`) to draw the same picture from.
 *
 * A dump is `<name>.json` (`{ request, tiles: [[z, x, y], ...], elevation }`) and, beside it,
 * one `<name>.<i>.scg1` per tile, `<name>.elev.f32` and `<name>.cells.f64`.
 */
import { writeFile } from 'node:fs/promises';

import type { RegionCellField } from '../../src/features/map/core/cell-field';
import type { RegionSpec } from '../../src/features/map/core/region';
import type { ElevationRaster } from '../../src/features/map/core/terrain';
import type { MapPalette } from '../../src/features/map/core/types';
import type {
  PackedAreas,
  PackedGeometry,
  PackedLines,
  PackedTile,
} from '../../src/features/map/tiles/packed-geometry';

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
function tileId(tile: PackedTile): [number, number, number] {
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

export interface DumpInput {
  readonly spec: RegionSpec;
  readonly palette: MapPalette;
  readonly geometry: PackedGeometry;
  readonly elevation: ElevationRaster | null;
  readonly cellField: RegionCellField | null;
  readonly highways: boolean;
  readonly transit: boolean;
  readonly structures: boolean;
}

/** Write the dump for one picture as `<base>.json` and the files beside it. */
export async function writeDump(base: string, input: DumpInput): Promise<void> {
  const { spec, elevation } = input;
  const dump = {
    request: {
      spec,
      palette: input.palette,
      highways: input.highways,
      transit: input.transit,
      structures: input.structures,
      exploration: input.cellField !== null,
      reveal: 1,
      quality: 1,
    },
    tiles: input.geometry.parts.map(tileId),
    elevation: elevation
      ? { width: elevation.width, height: elevation.height, rect: elevation.rect }
      : null,
  };
  await writeFile(`${base}.json`, JSON.stringify(dump));
  await Promise.all(
    input.geometry.parts.map((tile, i) => writeFile(`${base}.${i}.scg1`, encodeScg1(tile)))
  );
  if (elevation) {
    await writeFile(`${base}.elev.f32`, new Uint8Array(elevation.metres.slice().buffer));
  }
  if (input.cellField) {
    await writeFile(`${base}.cells.f64`, new Uint8Array(flatCells(input.cellField).buffer));
  }
}
