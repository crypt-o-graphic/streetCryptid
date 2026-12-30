/**
 * Writes what a region is drawn from to disk, for `map-render-shot` (the Rust renderer's host
 * tool, `modules/iroh-location/map-render`) to draw the same picture from.
 *
 * A dump is `<name>.json` (`{ request, tiles: [[z, x, y], ...], elevation }`) and, beside it,
 * one `<name>.<i>.scg1` per tile, `<name>.elev.f32` and `<name>.cells.f64`.
 */
import { writeFile } from 'node:fs/promises';

import {
  encodeScg1,
  flatCells,
  regionRequest,
  tileId,
  type RegionJobInput,
} from '../../src/features/map/render/region-job';

export { rebaseGeometry, rebaseTile } from '../../src/features/map/render/region-job';

export type DumpInput = RegionJobInput;

/** Write the dump for one picture as `<base>.json` and the files beside it. */
export async function writeDump(base: string, input: DumpInput): Promise<void> {
  const { elevation } = input;
  const dump = {
    request: regionRequest(input),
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
