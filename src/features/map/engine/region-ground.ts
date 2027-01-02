import { mergeGeometry } from '../tiles/geometry-source';
import { forgetTiles } from '../tiles/native-tile-store';
import type { PackedGeometry } from '../tiles/packed-geometry';
import type { StreamStage } from '../tiles/tile-bundle';
import { tileKeyOf, type TileCoord, type TileKey } from '../tiles/tile-math';

/** A tile as the renderer names it. */
export type TileId = readonly [z: number, x: number, y: number];

/** What a region can be drawn from right now. */
export interface GroundView {
  /** Changes whenever what would be drawn does. */
  readonly revision: number;
  /** The finest zoom any of the tiles is from: 13 while only the overview has landed. */
  readonly tileZoom: number;
  /** For labels: each tile at its most complete. */
  readonly geometry: PackedGeometry;
  /** For pixels, when it is not `geometry`: see {@link RegionGround.view}. */
  readonly rasterGeometry: PackedGeometry | null;
  /** Tiles with nothing to draw. */
  readonly holes: readonly TileId[];
}

/**
 * The tiles of one region build and what has landed for each, so a picture can be drawn
 * of whatever is there instead of waiting for all of it.
 *
 * A tile is drawn from the best of three things: the tile itself; as much of it as its
 * stream has delivered; or its z13 parent from the overview that opens the stream. With
 * none, the tile is a hole.
 *
 * What a stream delivers of a z14 tile ahead of the whole is its `ground` (streets, water,
 * parks: what a map is read by) and then its buildings as well. From then on it has every
 * pixel of the tile, and only house numbers and POIs, which are labels, are still to come.
 * SCB3 sends both at once, as `structure`.
 *
 * The overview stands in per z13 parent, never per tile: a parent drawn beside one of its
 * own children would cover it. So a parent is used only while some child of it in the
 * region has nothing finer.
 */
export class RegionGround {
  private readonly detail: (PackedGeometry | null)[];
  private readonly partial: ({ geometry: PackedGeometry; pixels: boolean } | null)[];
  /** Partial decodes a fuller one replaced, kept until no picture can be drawn from them. */
  private readonly replaced: PackedGeometry[] = [];
  private readonly overview = new Map<TileKey, PackedGeometry>();
  private readonly indexOf = new Map<TileKey, number>();
  /** Region tiles under each z13 parent, when the region is at z14. */
  private readonly families = new Map<TileKey, { parent: TileCoord; children: number[] }>();
  private revision = 0;
  /** The revision of the last picture drawn, for the caller to keep. */
  pictured = -1;

  constructor(private readonly tiles: readonly TileCoord[]) {
    this.detail = tiles.map(() => null);
    this.partial = tiles.map(() => null);
    tiles.forEach((tile, index) => {
      this.indexOf.set(tileKeyOf(tile.z, tile.x, tile.y), index);
      if (tile.z !== 14) return;
      const parent = { z: 13, x: tile.x >> 1, y: tile.y >> 1 };
      const key = tileKeyOf(parent.z, parent.x, parent.y);
      const family = this.families.get(key) ?? { parent, children: [] };
      family.children.push(index);
      this.families.set(key, family);
    });
  }

  /** The whole tile at `index` has landed. */
  land(index: number, geometry: PackedGeometry): void {
    this.detail[index] = geometry;
    // Pixels do not change when every part that is drawn was already there; labels do.
    this.revision++;
  }

  /**
   * A tile of a preview stage has landed: a z13 overview tile, or a z14 tile decoded from
   * the parts of it up to and including `stage.part`.
   */
  stage(stage: StreamStage, tile: TileCoord, geometry: PackedGeometry): void {
    const key = tileKeyOf(tile.z, tile.x, tile.y);
    const index = this.indexOf.get(key);
    if (index !== undefined) {
      // Everything that is drawn is in a tile once its buildings are.
      const pixels = stage.part !== 'ground';
      const had = this.partial[index];
      if (this.detail[index] || (had && (had.pixels || !pixels))) return forgetTiles(geometry);
      if (had) this.replaced.push(had.geometry);
      this.partial[index] = { geometry, pixels };
    } else if (this.families.has(key) && !this.overview.has(key)) {
      this.overview.set(key, geometry);
    } else {
      // Not kept, so nothing else will ever let go of what Rust holds for it.
      return forgetTiles(geometry);
    }
    this.revision++;
  }

  /**
   * What to draw now, or null when nothing has landed at all.
   *
   * While tiles are still coming, pixels are drawn from a tile's partial decode for as long
   * as that has everything drawn, even after the whole tile lands: the two draw the same,
   * and keeping the same parts lets the render cache see it has that picture already. With
   * `whole`, pixels come from the whole tiles and the partial decodes are done with.
   */
  view(whole = false): GroundView | null {
    const labels: PackedGeometry[] = [];
    const pixels: PackedGeometry[] = [];
    const holes: TileId[] = [];
    let any = false;
    let finest = 0;
    let differs = false;
    const take = (index: number): boolean => {
      const detail = this.detail[index];
      const partial = this.partial[index];
      const best = detail ?? partial?.geometry;
      if (!best) return false;
      const drawn = !whole && partial?.pixels ? partial.geometry : best;
      labels.push(best);
      pixels.push(drawn);
      differs ||= drawn !== best;
      finest = Math.max(finest, this.tiles[index].z);
      any = true;
      return true;
    };
    const hole = (index: number) => {
      const { z, x, y } = this.tiles[index];
      holes.push([z, x, y]);
    };
    if (this.families.size === 0) {
      this.tiles.forEach((_, index) => {
        if (!take(index)) hole(index);
      });
    } else {
      for (const [key, { parent, children }] of this.families) {
        const coarse = this.overview.get(key);
        const complete = children.every((index) => this.detail[index] ?? this.partial[index]);
        if (complete || !coarse) {
          for (const index of children) if (!take(index)) hole(index);
        } else {
          labels.push(coarse);
          pixels.push(coarse);
          finest = Math.max(finest, parent.z);
          any = true;
        }
      }
    }
    if (!any) return null;
    return {
      revision: this.revision,
      tileZoom: finest,
      geometry: mergeGeometry(labels),
      rasterGeometry: differs ? mergeGeometry(pixels) : null,
      holes,
    };
  }

  /**
   * The stage tiles are finished with: every tile has landed whole and the region has been
   * drawn from those. What Rust kept for the stages is let go, or a street-zoom region
   * would sit in its tile store twice.
   *
   * With `all`, the region itself is finished with (replaced, or its map gone), and the
   * stage decodes of tiles that never landed whole go too. A picture of it still on screen
   * can bring a tile back (`NativeTileRef.restore`).
   */
  releaseStages(all = false): void {
    for (let index = 0; index < this.partial.length; index++) {
      const part = this.partial[index];
      if (part && (all || this.detail[index])) {
        forgetTiles(part.geometry);
        this.partial[index] = null;
      }
    }
    for (const geometry of this.replaced.splice(0)) forgetTiles(geometry);
    for (const geometry of this.overview.values()) forgetTiles(geometry);
    this.overview.clear();
  }
}
