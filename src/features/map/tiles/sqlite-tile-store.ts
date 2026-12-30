import type { StoredTile, TileByteStore } from './tile-bytes';
import type { TileCoord } from './tile-math';

/**
 * Durable tile-byte store backing {@link BundleFetchByteSource}. Persistence is
 * part of the privacy contract, not just a perf win: a tile block already on
 * disk is never re-requested, so revisiting home ground is server-silent
 * across app restarts.
 *
 * Follows the lazy-native expo-sqlite pattern of social/net/persistence.ts:
 * the DB opens on first use and every access is guarded, so builds without the
 * native module (web, Expo Go) degrade to an in-memory store. The store logic
 * (LRU cap, last_used write-amp guard) lives against the narrow {@link TileDb}
 * port so tests exercise it with a fake instead of real SQL.
 */

const DB_NAME = 'streetcryptid.tiles.db';

/**
 * Bounded storage for unpacked privacy bundles plus lightweight coarse planet tiles.
 *
 * One z10 family of a dense city is about 30 MB (Tokyo, Manhattan). At 128 MiB the store
 * held four of them, so an evening of looking at cities evicted the ground the user lives
 * on, and every landing bundle had to make room for itself.
 */
export const TILE_STORE_MAX_BYTES = 512 * 1024 * 1024;

/**
 * What the in-memory rows may hold when they stand in for a database that failed a write.
 * They are a way to keep serving, not a second store: unbounded, one refused 30 MB bundle
 * stayed in the JS heap for the life of the process.
 */
const FALLBACK_MAX_BYTES = 16 * 1024 * 1024;

/** Reads only bump last_used when it's this stale, to keep read paths write-light. */
const TOUCH_INTERVAL_MS = 24 * 60 * 60 * 1000;

export interface TileRow {
  readonly bytes: Uint8Array | null;
  readonly fetchedAt: number;
  readonly lastUsed: number;
}

/** Minimal storage port the tile store runs on: SQLite in the app, a Map in tests. */
export interface TileDb {
  get(source: string, tile: TileCoord): Promise<TileRow | null>;
  touch(source: string, tile: TileCoord, lastUsed: number): Promise<void>;
  upsertMany(
    source: string,
    entries: readonly { tile: TileCoord; bytes: Uint8Array | null }[],
    fetchedAt: number
  ): Promise<void>;
  totalBytes(): Promise<number>;
  /**
   * Delete least-recently-used rows until the rows left hold at most `maxBytes`; resolves
   * to how many were deleted. One pass, however far over the store is.
   */
  trimTo(maxBytes: number): Promise<number>;
  /** Delete every row in a namespace (a retired tileset representation). */
  deleteSource(source: string): Promise<void>;
}

export interface TileStoreOptions {
  readonly maxBytes?: number;
  /** Injectable opener for tests; `null` resolution → in-memory fallback. */
  readonly openDb?: () => Promise<TileDb | null>;
  readonly now?: () => number;
}

export function createTileByteStore(opts: TileStoreOptions = {}): TileByteStore {
  return new DbTileByteStore(
    opts.openDb ?? openSqliteTileDb,
    opts.maxBytes ?? TILE_STORE_MAX_BYTES,
    opts.now ?? Date.now
  );
}

class DbTileByteStore implements TileByteStore {
  private readonly fallback = new InMemoryTileDb();
  private dbPromise: Promise<TileDb | null> | undefined;
  private writes: Promise<void> = Promise.resolve();

  constructor(
    private readonly openDb: () => Promise<TileDb | null>,
    private readonly maxBytes: number,
    private readonly now: () => number
  ) {}

  private db(): Promise<TileDb | null> {
    if (!this.dbPromise) this.dbPromise = this.openDb().catch(() => null);
    return this.dbPromise;
  }

  async get(sourceId: string, tile: TileCoord): Promise<StoredTile | null> {
    const db = (await this.db()) ?? this.fallback;
    let row: TileRow | null;
    try {
      row = await db.get(sourceId, tile);
    } catch {
      // Mirror putMany's degradation: a throwing db reads from the same
      // in-memory rows its failed writes landed in.
      row = await this.fallback.get(sourceId, tile);
    }
    // A write the database refused is in memory, and only there.
    if (!row && db !== this.fallback) row = await this.fallback.get(sourceId, tile);
    if (!row) return null;
    const now = this.now();
    if (now - row.lastUsed > TOUCH_INTERVAL_MS) {
      try {
        await db.touch(sourceId, tile, now);
      } catch {
        // touch is best-effort; losing LRU freshness never loses data
      }
    }
    return { bytes: row.bytes, fetchedAt: row.fetchedAt };
  }

  putMany(
    sourceId: string,
    entries: readonly { tile: TileCoord; bytes: Uint8Array | null }[],
    fetchedAt: number
  ): Promise<void> {
    // Neighboring bundles can finish together. Expo's exclusive transactions
    // use separate connections, so overlapping writers otherwise hit SQLITE_BUSY.
    const write = this.writes.then(() => this.writeMany(sourceId, entries, fetchedAt));
    this.writes = write.catch(() => {});
    return write;
  }

  deleteSource(sourceId: string): Promise<void> {
    const write = this.writes.then(async () => {
      await this.fallback.deleteSource(sourceId);
      const db = await this.db();
      await db?.deleteSource(sourceId);
    });
    this.writes = write.catch(() => {});
    return write;
  }

  private async writeMany(
    sourceId: string,
    entries: readonly { tile: TileCoord; bytes: Uint8Array | null }[],
    fetchedAt: number
  ): Promise<void> {
    const db = (await this.db()) ?? this.fallback;
    try {
      await db.upsertMany(sourceId, entries, fetchedAt);
      // In one pass. This used to delete a row, add the table up again and repeat, and a
      // put overshoots by a whole bundle: a dense city's 30 MB landing in a full store was
      // a thousand deletes, each behind a scan of every row. That took 27 s on a laptop
      // and far longer on a phone, and every tile read and write waited behind it: on
      // 2026-12-30 a Pixel sat 75 s on a z8 region whose tiles the server sent in 0.3 s.
      await db.trimTo(this.maxBytes);
    } catch {
      await this.fallback.upsertMany(sourceId, entries, fetchedAt);
      if (db !== this.fallback) {
        await this.fallback.trimTo(Math.min(this.maxBytes, FALLBACK_MAX_BYTES));
      }
    }
  }
}

// ─── In-memory TileDb (fallback + web/Expo Go) ────────────────────────────────

function rowKey(source: string, tile: TileCoord): string {
  return `${source}|${tile.z}/${tile.x}/${tile.y}`;
}

export class InMemoryTileDb implements TileDb {
  private readonly rows = new Map<string, TileRow>();

  async get(source: string, tile: TileCoord): Promise<TileRow | null> {
    return this.rows.get(rowKey(source, tile)) ?? null;
  }

  async touch(source: string, tile: TileCoord, lastUsed: number): Promise<void> {
    const key = rowKey(source, tile);
    const row = this.rows.get(key);
    if (row) this.rows.set(key, { ...row, lastUsed });
  }

  async upsertMany(
    source: string,
    entries: readonly { tile: TileCoord; bytes: Uint8Array | null }[],
    fetchedAt: number
  ): Promise<void> {
    for (const { tile, bytes } of entries) {
      this.rows.set(rowKey(source, tile), { bytes, fetchedAt, lastUsed: fetchedAt });
    }
  }

  async totalBytes(): Promise<number> {
    let total = 0;
    for (const row of this.rows.values()) total += row.bytes?.byteLength ?? 0;
    return total;
  }

  async trimTo(maxBytes: number): Promise<number> {
    let excess = (await this.totalBytes()) - maxBytes;
    if (excess <= 0) return 0;
    const oldest = [...this.rows.entries()].sort((a, b) => a[1].lastUsed - b[1].lastUsed);
    let deleted = 0;
    for (const [key, row] of oldest) {
      // Empty rows among the oldest go too: they free nothing, and nothing newer is kept
      // at their expense.
      if (excess <= 0) break;
      this.rows.delete(key);
      excess -= row.bytes?.byteLength ?? 0;
      deleted += 1;
    }
    return deleted;
  }

  async deleteSource(source: string): Promise<void> {
    for (const key of [...this.rows.keys()]) {
      if (key.startsWith(`${source}|`)) this.rows.delete(key);
    }
  }
}

// ─── expo-sqlite TileDb ───────────────────────────────────────────────────────

type SqlParam = string | number | null | Uint8Array;
// Eight bound values per row; stay below SQLite's portable 999-variable limit.
const UPSERT_ROWS_PER_STATEMENT = Math.floor(999 / 8);

export interface SqliteDb {
  execAsync(sql: string): Promise<void>;
  runAsync(sql: string, ...params: SqlParam[]): Promise<{ changes: number }>;
  getFirstAsync<T>(sql: string, ...params: SqlParam[]): Promise<T | null>;
  withExclusiveTransactionAsync?(
    task: (transaction: Pick<SqliteDb, 'runAsync'>) => Promise<void>
  ): Promise<void>;
}

type SqliteModule = { openDatabaseAsync(name: string): Promise<SqliteDb> };

async function openSqliteTileDb(): Promise<TileDb | null> {
  let mod: SqliteModule;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- lazy native load, same pattern as social/net/persistence.ts
    mod = require('expo-sqlite') as SqliteModule;
  } catch {
    return null;
  }
  try {
    const db = await mod.openDatabaseAsync(DB_NAME);
    // The index holds age and size together, so the total and the rows to evict are read
    // off it. From the table, each is a walk past every tile's bytes.
    await db.execAsync(
      `CREATE TABLE IF NOT EXISTS tiles (
         source TEXT NOT NULL,
         z INTEGER NOT NULL,
         x INTEGER NOT NULL,
         y INTEGER NOT NULL,
         bytes BLOB,
         size INTEGER NOT NULL,
         fetched_at INTEGER NOT NULL,
         last_used INTEGER NOT NULL,
         PRIMARY KEY (source, z, x, y)
       );
       CREATE INDEX IF NOT EXISTS tiles_lru_size ON tiles (last_used, size);
       DROP INDEX IF EXISTS tiles_lru;`
    );
    return new SqliteTileDb(db);
  } catch {
    return null;
  }
}

interface SqliteTileRow {
  bytes: Uint8Array | null;
  fetched_at: number;
  last_used: number;
}

export class SqliteTileDb implements TileDb {
  constructor(private readonly db: SqliteDb) {}

  async get(source: string, tile: TileCoord): Promise<TileRow | null> {
    const row = await this.db.getFirstAsync<SqliteTileRow>(
      'SELECT bytes, fetched_at, last_used FROM tiles WHERE source = ? AND z = ? AND x = ? AND y = ?',
      source,
      tile.z,
      tile.x,
      tile.y
    );
    if (!row) return null;
    return {
      bytes: row.bytes ?? null,
      fetchedAt: Number(row.fetched_at),
      lastUsed: Number(row.last_used),
    };
  }

  async touch(source: string, tile: TileCoord, lastUsed: number): Promise<void> {
    await this.db.runAsync(
      'UPDATE tiles SET last_used = ? WHERE source = ? AND z = ? AND x = ? AND y = ?',
      lastUsed,
      source,
      tile.z,
      tile.x,
      tile.y
    );
  }

  async upsertMany(
    source: string,
    entries: readonly { tile: TileCoord; bytes: Uint8Array | null }[],
    fetchedAt: number
  ): Promise<void> {
    if (entries.length === 0) return;
    const writeEntries = async (db: Pick<SqliteDb, 'runAsync'>) => {
      for (let offset = 0; offset < entries.length; offset += UPSERT_ROWS_PER_STATEMENT) {
        const batch = entries.slice(offset, offset + UPSERT_ROWS_PER_STATEMENT);
        const params: SqlParam[] = [];
        for (const { tile, bytes } of batch) {
          params.push(
            source,
            tile.z,
            tile.x,
            tile.y,
            bytes,
            bytes?.byteLength ?? 0,
            fetchedAt,
            fetchedAt
          );
        }
        await db.runAsync(
          `INSERT INTO tiles (source, z, x, y, bytes, size, fetched_at, last_used)
           VALUES ${batch.map(() => '(?, ?, ?, ?, ?, ?, ?, ?)').join(', ')}
           ON CONFLICT(source, z, x, y) DO UPDATE SET
             bytes = excluded.bytes, size = excluded.size,
             fetched_at = excluded.fetched_at, last_used = excluded.last_used`,
          ...params
        );
      }
    };
    if (this.db.withExclusiveTransactionAsync) {
      await this.db.withExclusiveTransactionAsync(writeEntries);
    } else {
      await writeEntries(this.db);
    }
  }

  async totalBytes(): Promise<number> {
    const row = await this.db.getFirstAsync<{ total: number }>(
      'SELECT COALESCE(SUM(size), 0) AS total FROM tiles'
    );
    return Number(row?.total ?? 0);
  }

  async trimTo(maxBytes: number): Promise<number> {
    const excess = (await this.totalBytes()) - maxBytes;
    if (excess <= 0) return 0;
    // The oldest rows whose sizes add up to the excess: every row with less than the
    // excess in front of it, oldest first.
    const res = await this.db.runAsync(
      `DELETE FROM tiles WHERE rowid IN (
         SELECT rowid FROM (
           SELECT rowid, COALESCE(SUM(size) OVER (
             ORDER BY last_used, rowid ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
           ), 0) AS ahead
           FROM tiles
         ) WHERE ahead < ?
       )`,
      excess
    );
    return res.changes;
  }

  async deleteSource(source: string): Promise<void> {
    await this.db.runAsync('DELETE FROM tiles WHERE source = ?', source);
  }
}
