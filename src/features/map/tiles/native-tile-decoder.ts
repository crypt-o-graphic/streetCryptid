import { tryGetIrohLocation } from 'iroh-location';

import { concatTileParts, isGzipMember, type TileDecoder } from './decode-source';
import { nextTileKey, withDecodeSlot } from './native-tile-store';
import { packedTileToGeometry } from './packed-geometry';
import { wrapScg1 } from './scg1';
import { addMapPerfMetric, captureMapPerfMetricScope, perfNow } from '../perf/map-perf';

/**
 * The native Rust MVT decoder, exposed through the `iroh-location` Expo module,
 * as a {@link TileDecoder}. Decoding runs off the JS thread.
 *
 * **What the renderer draws stays in Rust.** `mapTileDecode` keeps the decoded tile under a
 * key and hands back only what labels read: the named streets and parks and the named
 * points, a few percent of the tile. Buildings alone are four fifths of a street-zoom tile,
 * and until 2026-12-30 all of it came to JavaScript, sat in the tile cache, and went back
 * to Rust again with every region render (24 to 31 MiB for one view of Tokyo or Kyoto).
 *
 * Parts go over the bridge as one buffer. Rust inflates gzip with a multi-member
 * reader, so the concatenation of a z14 tile's two members is one valid input,
 * and raw MVT parts concatenate to one valid tile directly.
 *
 * A binary older than this bundle has only `decodeMvtTile`, which returns the whole tile;
 * its tiles carry their SCG1 buffer and are sent with each render, as before.
 *
 * Returns `null` when no native decoder is available (Expo Go, tests), so `config`
 * falls back to the JS decoder.
 */
export function createNativeTileDecoder(): TileDecoder | null {
  const mod = tryGetIrohLocation();
  if (!mod) return null;

  if (typeof mod.mapTileDecode === 'function') {
    const mapTileDecode = mod.mapTileDecode.bind(mod);
    return async (parts, tile, reload) => {
      const metrics = captureMapPerfMetricScope();
      const started = metrics ? perfNow() : 0;
      const key = nextTileKey();
      const decode = async (bytes: readonly Uint8Array[]) => {
        const answer = await withDecodeSlot(() =>
          mapTileDecode(nativeInput(bytes), tile.z, tile.x, tile.y, key)
        );
        // Rust answers a tile it cannot read with nothing, and keeps nothing for it. Taken
        // for an empty tile, a damaged download was a blank square nobody fetched again.
        if (answer.byteLength === 0) throw new Error('Tile could not be decoded');
        return answer;
      };
      const named = await decode(parts);
      // A tile that can be read again does not keep its compressed bytes alive here: the
      // closure below would hold them for as long as the tile is cached.
      const kept = reload ? null : parts;
      // One restore at a time per tile, however many renders found it gone.
      let restoring: Promise<void> | null = null;
      const restore = () => {
        restoring ??= (async () => {
          const again = reload ? await reload() : kept;
          if (!again) throw new Error('Tile bytes are gone');
          await decode(again);
        })().finally(() => {
          restoring = null;
        });
        return restoring;
      };
      const { scg1: _whole, ...labels } = wrapScg1(named, metrics);
      const geometry = packedTileToGeometry({ ...labels, native: { key, restore } });
      addMapPerfMetric('nativeDecodeCalls', 1, metrics);
      if (metrics) addMapPerfMetric('nativeDecodeMs', perfNow() - started, metrics);
      return geometry;
    };
  }

  if (typeof mod.decodeMvtTile !== 'function') return null;
  const decodeMvtTile = mod.decodeMvtTile.bind(mod);
  return async (parts, tile) => {
    const metrics = captureMapPerfMetricScope();
    const started = metrics ? perfNow() : 0;
    const buf = await withDecodeSlot(() =>
      decodeMvtTile(nativeInput(parts), tile.z, tile.x, tile.y)
    );
    const geometry = packedTileToGeometry(wrapScg1(buf, metrics));
    addMapPerfMetric('nativeDecodeCalls', 1, metrics);
    if (metrics) addMapPerfMetric('nativeDecodeMs', perfNow() - started, metrics);
    return geometry;
  };
}

/**
 * One buffer Rust reads as a single tile: all-gzip or all-raw parts concatenate
 * as they are. A mix (never produced by the pipeline) is inflated here first,
 * because Rust sniffs only the first two bytes of its input.
 */
function nativeInput(parts: readonly Uint8Array[]): Uint8Array {
  if (parts.length === 1) return parts[0];
  const gzip = parts.filter(isGzipMember).length;
  if (gzip !== 0 && gzip !== parts.length) return concatTileParts(parts);
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}
