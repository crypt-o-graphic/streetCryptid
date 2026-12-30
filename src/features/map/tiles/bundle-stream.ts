import { gunzipSync } from 'fflate';

import {
  bundleTiles,
  decodeTileBundle,
  EMPTY_TILE_LENGTH,
  TILE_BUNDLE_FLAG_GZIP_ENTRIES,
  TILE_BUNDLE_HEADER_BYTES,
  TILE_BUNDLE_MAX_BYTES,
  type EarlyEntry,
  type EntryListener,
  type StageListener,
  type StagePart,
  type StreamStage,
  type TileBundleEntry,
  type TileBundleRequest,
} from './tile-bundle';
import type { TileCoord } from './tile-math';

export type { EntryListener, StageListener, StagePart, StreamStage } from './tile-bundle';

export const TILE_STREAM_MEDIA_TYPE = 'application/vnd.streetcryptid.tile-stream';
export const TILE_STREAM3_MEDIA_TYPE = 'application/vnd.streetcryptid.tile-stream3';
export const TILE_STREAM4_MEDIA_TYPE = 'application/vnd.streetcryptid.tile-stream4';
export const STREAM_STAGE_MAX_BYTES = TILE_BUNDLE_MAX_BYTES + 1024 * 1024;
export const STREAM_MAX_BYTES = 20 + 2 * (40 + STREAM_STAGE_MAX_BYTES);
/** SCB3 has no outer gzip, so a frame payload is bounded by the SCB1 bound itself. */
export const STREAM3_MAX_BYTES = 20 + 3 * (40 + TILE_BUNDLE_MAX_BYTES);
/** SCB4 is SCB3's framing with up to four stages. */
export const STREAM4_MAX_BYTES = 20 + 4 * (40 + TILE_BUNDLE_MAX_BYTES);
export type StreamFormat = 2 | 3 | 4;
export type HashBytes = (bytes: Uint8Array<ArrayBuffer>) => Promise<Uint8Array>;

export class InvalidTileStream extends Error {}

/** SCB3 and SCB4 part codes, indexed by their wire value. SCB4 never sends `structure`. */
const PART_CODES: readonly StagePart[] = ['full', 'structure', 'labels', 'ground', 'buildings'];

/**
 * The fixed stage list for a requested zoom. It depends on nothing else, so a
 * stream can only ever reveal the z10 anchor and the requested data zoom.
 */
export function streamStages(tileZoom: number, format: StreamFormat): readonly StreamStage[] {
  if (tileZoom !== 14) return [{ tileZoom, part: 'full' }];
  if (format === 4) {
    // The ground of both zooms before anything else: streets, water and parks are what a
    // map is read by, and in a dense city the buildings are twice their size.
    return [
      { tileZoom: 13, part: 'ground' },
      { tileZoom: 14, part: 'ground' },
      { tileZoom: 14, part: 'buildings' },
      { tileZoom: 14, part: 'labels' },
    ];
  }
  return format === 3
    ? [
        { tileZoom: 13, part: 'full' },
        { tileZoom: 14, part: 'structure' },
        { tileZoom: 14, part: 'labels' },
      ]
    : [
        { tileZoom: 13, part: 'full' },
        { tileZoom: 14, part: 'full' },
      ];
}

/** Chunk queue avoids repeatedly copying a growing multi-megabyte response. */
export class ByteQueue {
  private chunks: Uint8Array[] = [];
  private head = 0;
  private offset = 0;
  size = 0;

  push(bytes: Uint8Array) {
    if (bytes.length) {
      this.chunks.push(bytes);
      this.size += bytes.length;
    }
  }

  take(size: number): Uint8Array {
    if (size > this.size) throw new InvalidTileStream('Truncated tile stream');
    const out = new Uint8Array(size);
    for (let written = 0; written < size;) {
      const chunk = this.chunks[this.head];
      const count = Math.min(size - written, chunk.length - this.offset);
      out.set(chunk.subarray(this.offset, this.offset + count), written);
      written += count;
      this.offset += count;
      if (this.offset === chunk.length) {
        this.head++;
        this.offset = 0;
      }
    }
    this.size -= size;
    if (this.head) {
      this.chunks = this.chunks.slice(this.head);
      this.head = 0;
    }
    return out;
  }
}

/** The bytes of one stage's payload, in the pieces the network delivered them in. */
class Payload {
  private readonly chunks: Uint8Array[] = [];
  /** Where each chunk starts in the payload. */
  private readonly starts: number[] = [];
  size = 0;

  push(chunk: Uint8Array) {
    this.starts.push(this.size);
    this.chunks.push(chunk);
    this.size += chunk.length;
  }

  /** The chunk holding payload byte `at`. */
  private chunkAt(at: number): number {
    let lo = 0;
    let hi = this.chunks.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.starts[mid] <= at) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  copy(start: number, end: number): Uint8Array<ArrayBuffer> {
    const out = new Uint8Array(end - start);
    let written = 0;
    for (let i = this.chunkAt(start); written < out.length; i++) {
      const chunk = this.chunks[i];
      const from = start + written - this.starts[i];
      const count = Math.min(out.length - written, chunk.length - from);
      out.set(chunk.subarray(from, from + count), written);
      written += count;
    }
    return out;
  }

  u32(at: number): number {
    const b = this.copy(at, at + 4);
    return ((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]) >>> 0;
  }
}

/**
 * Finds the entries of an SCB1 body as its bytes arrive, without waiting for the end of it
 * or copying anything: each entry is a place in the payload until someone reads it.
 *
 * It checks only what it needs to walk the body (the entry count, each length). Everything
 * else (magic, anchor, trailing bytes, the checksum) is checked when the stage is whole,
 * as before; a body this cannot walk simply delivers nothing early.
 */
class EntryScan {
  private at = TILE_BUNDLE_HEADER_BYTES;
  private index = 0;
  private walkable: boolean | null = null;

  constructor(
    private readonly payload: Payload,
    private readonly tiles: readonly TileCoord[]
  ) {}

  /** The entries that have become complete since the last call. */
  next(): EarlyEntry[] {
    const { payload, tiles } = this;
    if (this.walkable === null) {
      if (payload.size < TILE_BUNDLE_HEADER_BYTES) return [];
      this.walkable = payload.u32(16) === tiles.length;
    }
    const found: EarlyEntry[] = [];
    while (this.walkable && this.index < tiles.length && payload.size >= this.at + 4) {
      const length = payload.u32(this.at);
      const tile = tiles[this.index];
      if (length === EMPTY_TILE_LENGTH) {
        found.push({ tile, read: () => null });
        this.at += 4;
      } else {
        const start = this.at + 4;
        const end = start + length;
        if (payload.size < end) break;
        found.push({ tile, read: () => payload.copy(start, end) });
        this.at = end;
      }
      this.index += 1;
    }
    return found;
  }
}

/**
 * Incremental decoder for one progressive bundle stream.
 *
 * SCB2 (`format` 2): each frame is a whole-stage gzip of an SCB1 body with raw
 * MVT entries. SCB3 (`format` 3): no outer gzip; each frame names its stage
 * (zoom + part) and carries an SCB1 body whose entries are per-tile gzip
 * members. Those are delivered still compressed, so only tiles that are drawn
 * are ever inflated — natively, where a native decoder exists.
 *
 * A stage is handed to `onStage` when it is whole and its checksum has passed.
 * For SCB3, `onEntries` hears of each tile the moment its entry is complete:
 * a dense city's `structure` stage is 23 MB, and waiting for the end of it meant
 * a street whose own tile arrived in the first second was drawn in the twentieth.
 */
export class TileStreamDecoder {
  /** The 20-byte header, then each 40-byte frame prefix, gathered across chunks. */
  private readonly small = new ByteQueue();
  private header = false;
  private stage = 0;
  private frame: { compressed: number; raw: number; hash: Uint8Array } | null = null;
  private payload: Payload | null = null;
  private scan: EntryScan | null = null;
  private received = 0;
  private trailing = false;
  private readonly stages: readonly StreamStage[];
  private readonly maxBytes: number;

  constructor(
    private readonly request: TileBundleRequest,
    private readonly hash: HashBytes,
    private readonly onStage: StageListener,
    private readonly format: StreamFormat = 2,
    private readonly onEntries?: EntryListener
  ) {
    bundleTiles(request); // validate the request before any external work
    this.stages = streamStages(request.tileZoom, format);
    this.maxBytes =
      format === 4 ? STREAM4_MAX_BYTES : format === 3 ? STREAM3_MAX_BYTES : STREAM_MAX_BYTES;
  }

  /** Move up to `size` bytes of `bytes` (from `offset`) into the small queue. */
  private gather(bytes: Uint8Array, offset: number, size: number): number {
    const count = Math.min(size - this.small.size, bytes.length - offset);
    if (count > 0) this.small.push(bytes.subarray(offset, offset + count));
    return Math.max(0, count);
  }

  async push(bytes: Uint8Array) {
    this.received += bytes.length;
    if (this.received > this.maxBytes) throw new InvalidTileStream('Tile stream exceeds limit');
    let offset = 0;
    while (offset < bytes.length) {
      if (!this.header) {
        offset += this.gather(bytes, offset, 20);
        if (this.small.size < 20) return;
        const h = this.small.take(20);
        const v = new DataView(h.buffer);
        if (
          String.fromCharCode(...h.subarray(0, 4)) !== `SCB${this.format}` ||
          h[4] !== this.format ||
          h[5] !== 10 ||
          h[6] !== this.request.tileZoom ||
          h[7] !== 0 ||
          v.getUint32(8) !== this.request.anchorX ||
          v.getUint32(12) !== this.request.anchorY ||
          v.getUint32(16) !== this.stages.length
        )
          throw new InvalidTileStream('Tile stream header mismatch');
        this.header = true;
        continue;
      }
      if (this.stage >= this.stages.length) {
        this.trailing = true;
        throw new InvalidTileStream('Tile stream has trailing bytes');
      }
      const stage = this.stages[this.stage];
      const request = { ...this.request, tileZoom: stage.tileZoom };
      if (!this.frame) {
        offset += this.gather(bytes, offset, 40);
        if (this.small.size < 40) return;
        this.frame = this.readFrame(this.small.take(40), stage);
        this.payload = new Payload();
        this.scan =
          this.format !== 2 && this.onEntries
            ? new EntryScan(this.payload, bundleTiles(request))
            : null;
        continue;
      }
      const frame = this.frame;
      const payload = this.payload!;
      const count = Math.min(frame.compressed - payload.size, bytes.length - offset);
      payload.push(bytes.subarray(offset, offset + count));
      offset += count;
      const early = this.scan?.next();
      if (early?.length) this.onEntries!(request, stage, early);
      if (payload.size < frame.compressed) return;

      const whole = payload.copy(0, frame.compressed);
      let entries: readonly TileBundleEntry[];
      try {
        entries =
          this.format === 2
            ? await this.decodeStage2(whole, frame, request)
            : await this.decodeStage3(whole, frame.hash, request);
      } catch (error) {
        throw new InvalidTileStream(`Invalid tile stage: ${String(error)}`);
      }
      await this.onStage(request, entries, stage);
      this.stage++;
      this.frame = null;
      this.payload = null;
      this.scan = null;
    }
  }

  private readFrame(f: Uint8Array, stage: StreamStage) {
    const v = new DataView(f.buffer);
    if (this.format !== 2) {
      const length = v.getUint32(0);
      if (length < 20 || length > TILE_BUNDLE_MAX_BYTES) {
        throw new InvalidTileStream('Invalid tile stream frame size');
      }
      if (f[4] !== stage.tileZoom || PART_CODES[f[5]] !== stage.part || v.getUint16(6) !== 0) {
        throw new InvalidTileStream('Tile stream stage out of order');
      }
      return { compressed: length, raw: length, hash: f.slice(8) };
    }
    const compressed = v.getUint32(0);
    const raw = v.getUint32(4);
    if (
      compressed < 18 ||
      compressed > STREAM_STAGE_MAX_BYTES ||
      raw < 20 ||
      raw > TILE_BUNDLE_MAX_BYTES
    ) {
      throw new InvalidTileStream('Invalid tile stream frame size');
    }
    return { compressed, raw, hash: f.slice(8) };
  }

  private async decodeStage2(
    compressed: Uint8Array,
    frame: { raw: number; hash: Uint8Array },
    request: TileBundleRequest
  ): Promise<readonly TileBundleEntry[]> {
    const trailer = new DataView(compressed.buffer);
    if (trailer.getUint32(compressed.length - 4, true) !== frame.raw) {
      throw new Error('Gzip size does not match frame');
    }
    // A caller-sized buffer prevents gzip metadata from allocating an unbounded output.
    const raw = gunzipSync(compressed, { out: new Uint8Array(frame.raw) });
    await this.checkHash(raw, frame.hash);
    if (raw.length !== frame.raw) throw new Error('Tile stage checksum mismatch');
    return decodeTileBundle(raw, request);
  }

  private async decodeStage3(
    payload: Uint8Array,
    expected: Uint8Array,
    request: TileBundleRequest
  ): Promise<readonly TileBundleEntry[]> {
    await this.checkHash(payload as Uint8Array<ArrayBuffer>, expected);
    return decodeTileBundle(payload, request, TILE_BUNDLE_FLAG_GZIP_ENTRIES);
  }

  private async checkHash(bytes: Uint8Array<ArrayBuffer>, expected: Uint8Array) {
    const hash = await this.hash(bytes);
    if (hash.length !== 32 || hash.some((v, i) => v !== expected[i]))
      throw new Error('Tile stage checksum mismatch');
  }

  finish() {
    if (!this.header || this.stage !== this.stages.length || this.trailing || this.small.size) {
      throw new Error('Tile stream ended before all stages arrived');
    }
  }
}
