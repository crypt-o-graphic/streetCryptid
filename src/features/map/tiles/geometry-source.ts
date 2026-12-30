import type { TileCoord } from './tile-math';
import type { PackedGeometry } from './packed-geometry';
import { EMPTY_PACKED, mergePacked } from './packed-geometry';
import type { StreamStage } from './tile-bundle';

/** One tile of a preview stage, decoded. Empty geometry is a tile with nothing in it. */
export interface PreviewTile {
  readonly tile: TileCoord;
  readonly geometry: PackedGeometry;
}

/**
 * Receives the decoded tiles of a preview stage as they become available: once per covering
 * bundle per stage, so ground whose bundle is ahead is not held back by one that is not.
 */
export type PreviewListener = (stage: StreamStage, tiles: readonly PreviewTile[]) => Promise<void>;

/**
 * Where map geometry comes from — the seam between the pure pipeline and the
 * outside world. Implementations decode raw MVT bytes into {@link PackedGeometry}
 * (native Rust decoder, or the JS decoder packed on web/fallback).
 */
export interface GeometrySource {
  /**
   * Fetch and decode one tile. Rejects on failure; resolves to empty geometry
   * for tiles the source simply doesn't carry. Honors `signal` when provided.
   */
  getTile(tile: TileCoord, signal?: AbortSignal): Promise<PackedGeometry>;
  /**
   * Cold z14 regions only: hands `onStage` what can stand in for `tiles` out of the
   * detail streams covering them, tile by tile, while the rest is still downloading:
   * their z13 parents from the overview, then each tile decoded from as much of it as
   * has arrived (its ground, then its buildings too; `stage.part` names the newest).
   * Resolves once nothing further will come.
   */
  getPreview?(tiles: readonly TileCoord[], onStage: PreviewListener): Promise<void>;

  /**
   * The map is showing, or about to show, these tiles: said once for all the tiles of a
   * region when it is built, and again when a missing one is retried. Downloads for them
   * go ahead of downloads for ground the map has left, which stop to make room and pick up
   * afterwards. Asking for a tile does not say this: idle warming asks too.
   */
  want?(tiles: readonly TileCoord[]): void;

  /**
   * Best-effort cache warm for tiles likely to be needed soon (idle prefetch of
   * neighboring regions). Fetches/decodes on a background path so a later pan is
   * a cache hit instead of a blank wait. Never throws; stops early on `signal`.
   * Optional — sources with no network (fixtures) omit it.
   */
  prefetch?(tiles: readonly TileCoord[], signal?: AbortSignal): Promise<void>;

  /**
   * True when `tile` is already decoded in cache, so `getTile` resolves
   * synchronously-fast with no network. Lets the engine tell a warm region swap
   * (crossfade) from a cold one (the loading reveal). Optional — a source that
   * can't answer is treated as always-cold. Implemented by
   * {@link CachedGeometrySource}, which every dataset wraps at the top.
   */
  has?(tile: TileCoord): boolean;
}

/** Empty region geometry (no tiles). */
export const EMPTY_GEOMETRY: PackedGeometry = EMPTY_PACKED;

/** Concatenate per-tile geometry into one drawable batch. */
export const mergeGeometry = mergePacked;
