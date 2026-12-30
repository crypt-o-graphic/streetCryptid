import type { PackedGeometry } from './packed-geometry';

type NativeModule = { mapTilesForget?(keys: number[]): Promise<void> } | null;

/**
 * The native module, loaded on first use. The tile cache and the engine import this file,
 * and both run outside the app (`scripts/map-shot.ts`, `scripts/map-load-bench.ts`), where
 * importing `iroh-location` at the top would pull React Native into a plain script.
 */
function nativeModule(): NativeModule {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- keep the pure map pipeline native-lazy
    return require('iroh-location').tryGetIrohLocation() as NativeModule;
  } catch {
    return null;
  }
}

/**
 * The JavaScript end of the Rust tile store (`map_region.rs` in the core): keys, how many
 * decodes run at once, and letting go of tiles the map no longer holds.
 */

/**
 * Keys are whole numbers below 2^53 (they cross the bridge as doubles). The high part is
 * random per JavaScript context: the store belongs to the process and outlives a reload, so
 * a new context counting from 1 would hand out keys the old one's tiles still sit under.
 */
const KEY_BASE = (1 + Math.floor(Math.random() * 0xfffff)) * 2 ** 32;
let issued = 0;

export function nextTileKey(): number {
  issued += 1;
  return KEY_BASE + issued;
}

/**
 * How many tile decodes run at once. They run on a concurrent queue off the JS thread, and
 * a z10 bundle landing hands over seventy tiles in one task: unbounded, that is seventy
 * threads fighting the render for the same four cores.
 */
const DECODES_AT_ONCE = 3;
let running = 0;
const queued: (() => void)[] = [];

/** Run `work` when a decode slot is free. Newest first: the newest tiles are the view. */
export function withDecodeSlot<T>(work: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const start = () => {
      running += 1;
      // `work` may throw before it returns a promise; the slot is still given back.
      Promise.resolve()
        .then(work)
        .then(resolve, reject)
        .finally(() => {
          running -= 1;
          queued.pop()?.();
        });
    };
    if (running < DECODES_AT_ONCE) start();
    else queued.push(start);
  });
}

let forgetting: number[] = [];

/** Tell Rust the map no longer holds these tiles. Batched: an eviction sweep is one call. */
export function forgetTiles(geometry: PackedGeometry): void {
  const keys = geometry.parts.flatMap((part) => (part.native ? [part.native.key] : []));
  if (keys.length === 0) return;
  if (forgetting.length === 0) {
    setTimeout(() => {
      const batch = forgetting;
      forgetting = [];
      const mod = nativeModule();
      if (mod && typeof mod.mapTilesForget === 'function') {
        mod.mapTilesForget(batch).catch(() => {
          /* the store drops them for its budget anyway */
        });
      }
    }, 0);
  }
  forgetting.push(...keys);
}

/** What the Rust store held when it last drew a region, for `map.memory`. */
export interface TileStoreReport {
  readonly tiles: number;
  readonly bytes: number;
  readonly evicted: number;
}

let lastReport: TileStoreReport = { tiles: 0, bytes: 0, evicted: 0 };

export function noteTileStore(report: TileStoreReport): void {
  lastReport = report;
}

export function tileStoreReport(): TileStoreReport {
  return lastReport;
}
