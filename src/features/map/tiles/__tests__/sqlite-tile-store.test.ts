import {
  createTileByteStore,
  InMemoryTileDb,
  SqliteTileDb,
  type SqliteDb,
  type TileDb,
} from '../sqlite-tile-store';
import type { TileCoord } from '../tile-math';

const T1: TileCoord = { z: 14, x: 1, y: 1 };
const T2: TileCoord = { z: 14, x: 2, y: 2 };
const T3: TileCoord = { z: 14, x: 3, y: 3 };

function bytesOf(n: number, fill = 7): Uint8Array {
  return new Uint8Array(n).fill(fill);
}

describe('createTileByteStore — roundtrip', () => {
  it('stores and returns bytes with their fetch time', async () => {
    const store = createTileByteStore({ openDb: async () => new InMemoryTileDb() });

    await store.putMany('planet-v1', [{ tile: T1, bytes: bytesOf(3) }], 1234);
    const hit = await store.get('planet-v1', T1);

    expect(hit).not.toBeNull();
    expect(hit!.bytes).toEqual(bytesOf(3));
    expect(hit!.fetchedAt).toBe(1234);
  });

  it('roundtrips null bytes (known-empty tile) distinctly from a miss', async () => {
    const store = createTileByteStore({ openDb: async () => new InMemoryTileDb() });

    await store.putMany('planet-v1', [{ tile: T1, bytes: null }], 1234);

    const empty = await store.get('planet-v1', T1);
    expect(empty).toEqual({ bytes: null, fetchedAt: 1234 });

    const miss = await store.get('planet-v1', T2);
    expect(miss).toBeNull();
  });

  it('namespaces rows by sourceId', async () => {
    const store = createTileByteStore({ openDb: async () => new InMemoryTileDb() });

    await store.putMany('planet-v1', [{ tile: T1, bytes: bytesOf(3) }], 1);

    expect(await store.get('planet-v2', T1)).toBeNull();
  });

  it('serializes concurrent bundle writes instead of losing one to an exclusive transaction lock', async () => {
    const db = new InMemoryTileDb();
    const originalUpsert = db.upsertMany.bind(db);
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let beganFirst!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      beganFirst = resolve;
    });
    let writes = 0;
    let locked = false;
    db.upsertMany = async (...args) => {
      writes++;
      if (locked) throw new Error('database is locked');
      locked = true;
      if (writes === 1) {
        beganFirst();
        await firstGate;
      }
      await originalUpsert(...args);
      locked = false;
    };
    const store = createTileByteStore({ openDb: async () => db });
    const first = store.putMany('planet-v1', [{ tile: T1, bytes: bytesOf(3) }], 1);
    await firstStarted;
    const second = store.putMany('planet-v1', [{ tile: T2, bytes: bytesOf(4) }], 2);
    await Promise.resolve();
    await Promise.resolve();
    expect(writes).toBe(1);
    releaseFirst();
    await Promise.all([first, second]);
    expect(writes).toBe(2);
    expect((await db.get('planet-v1', T1))?.bytes).toEqual(bytesOf(3));
    expect((await db.get('planet-v1', T2))?.bytes).toEqual(bytesOf(4));
  });
});

describe('createTileByteStore — eviction', () => {
  it('evicts least-recently-used rows once the byte cap is exceeded', async () => {
    let now = 1000;
    const store = createTileByteStore({
      openDb: async () => new InMemoryTileDb(),
      maxBytes: 25,
      now: () => now,
    });

    await store.putMany('planet-v1', [{ tile: T1, bytes: bytesOf(10) }], 1000);
    now = 2000;
    await store.putMany('planet-v1', [{ tile: T2, bytes: bytesOf(10) }], 2000);
    now = 3000;
    // 30 bytes total > 25 cap → T1 (oldest) goes, T2+T3 stay.
    await store.putMany('planet-v1', [{ tile: T3, bytes: bytesOf(10) }], 3000);

    expect(await store.get('planet-v1', T1)).toBeNull();
    expect(await store.get('planet-v1', T2)).not.toBeNull();
    expect(await store.get('planet-v1', T3)).not.toBeNull();
  });

  it('zero-size (empty) rows do not stall eviction', async () => {
    const db = new InMemoryTileDb();
    const store = createTileByteStore({ openDb: async () => db, maxBytes: 15, now: () => 0 });

    // Oldest rows are empties; the loop must evict through them to free bytes.
    await store.putMany('planet-v1', [{ tile: T1, bytes: null }], 1);
    await store.putMany('planet-v1', [{ tile: T2, bytes: bytesOf(10) }], 2);
    await store.putMany('planet-v1', [{ tile: T3, bytes: bytesOf(10) }], 3);

    expect(await db.totalBytes()).toBeLessThanOrEqual(15);
    expect(await store.get('planet-v1', T3)).not.toBeNull(); // newest survives
  });
});

describe('createTileByteStore — eviction in one pass', () => {
  it('asks the database to trim once for a put, however far over it lands', async () => {
    const db = new InMemoryTileDb();
    const trim = jest.spyOn(db, 'trimTo');
    const total = jest.spyOn(db, 'totalBytes');
    const store = createTileByteStore({ openDb: async () => db, maxBytes: 100, now: () => 0 });
    // A full store of small old rows, then one bundle three hundred rows over.
    await store.putMany(
      'planet-v1',
      Array.from({ length: 100 }, (_, x) => ({ tile: { z: 14, x, y: 0 }, bytes: bytesOf(1) })),
      1
    );
    trim.mockClear();
    total.mockClear();

    await store.putMany(
      'planet-v1',
      Array.from({ length: 30 }, (_, x) => ({ tile: { z: 14, x, y: 1 }, bytes: bytesOf(3) })),
      2
    );

    expect(trim).toHaveBeenCalledTimes(1);
    // It used to add the table up again for every row it deleted.
    expect(total).toHaveBeenCalledTimes(1);
    expect(await db.totalBytes()).toBeLessThanOrEqual(100);
    // The bundle that just landed is the newest thing there: all of it stays.
    for (let x = 0; x < 30; x++) {
      expect(await store.get('planet-v1', { z: 14, x, y: 1 })).not.toBeNull();
    }
  });

  it('deletes no more than the excess asks for', async () => {
    const db = new InMemoryTileDb();
    await db.upsertMany('s', [{ tile: T1, bytes: bytesOf(10) }], 1);
    await db.upsertMany('s', [{ tile: T2, bytes: bytesOf(10) }], 2);
    await db.upsertMany('s', [{ tile: T3, bytes: bytesOf(10) }], 3);

    expect(await db.trimTo(30)).toBe(0);
    expect(await db.trimTo(29)).toBe(1);
    expect(await db.get('s', T1)).toBeNull();
    expect(await db.get('s', T2)).not.toBeNull();
  });

  it('SqliteTileDb trims with one statement, and none when under the cap', async () => {
    const run: unknown[][] = [];
    let total = 500;
    const db = {
      getFirstAsync: async () => ({ total }),
      runAsync: async (...args: unknown[]) => {
        run.push(args);
        return { changes: 7 };
      },
    } as unknown as SqliteDb;
    const tiles = new SqliteTileDb(db);

    expect(await tiles.trimTo(400)).toBe(7);
    expect(run).toHaveLength(1);
    expect(String(run[0][0])).toMatch(/^DELETE FROM tiles/);
    // The bytes to free, not a row count.
    expect(run[0][1]).toBe(100);

    total = 300;
    expect(await tiles.trimTo(400)).toBe(0);
    expect(run).toHaveLength(1);
  });

  it('keeps the rows a failed database write left in memory bounded', async () => {
    const broken = new InMemoryTileDb();
    jest.spyOn(broken, 'upsertMany').mockRejectedValue(new Error('SQLITE_BUSY'));
    const store = createTileByteStore({ openDb: async () => broken });
    const mib = 1024 * 1024;

    // Forty megabytes the database refused: more than the stand-in rows may hold.
    for (let x = 0; x < 40; x++) {
      await store.putMany('planet-v1', [{ tile: { z: 14, x, y: 0 }, bytes: bytesOf(mib) }], x);
    }

    let held = 0;
    for (let x = 0; x < 40; x++) {
      if (await store.get('planet-v1', { z: 14, x, y: 0 })) held++;
    }
    expect(held).toBeLessThanOrEqual(16);
    expect(await store.get('planet-v1', { z: 14, x: 39, y: 0 })).not.toBeNull();
  });
});

describe('createTileByteStore — degradation', () => {
  it('openDb resolving null falls back to a working in-memory store', async () => {
    const store = createTileByteStore({ openDb: async () => null });

    await store.putMany('planet-v1', [{ tile: T1, bytes: bytesOf(3) }], 1);

    expect((await store.get('planet-v1', T1))?.bytes).toEqual(bytesOf(3));
  });

  describe('SqliteTileDb', () => {
    it('writes a bundle inside one exclusive transaction', async () => {
      const statements: unknown[][] = [];
      let transactions = 0;
      const transaction = {
        runAsync: async (...args: unknown[]) => {
          statements.push(args);
          return { changes: 1 };
        },
      };
      const db = {
        withExclusiveTransactionAsync: async (
          task: (value: Pick<SqliteDb, 'runAsync'>) => Promise<void>
        ) => {
          transactions++;
          await task(transaction as Pick<SqliteDb, 'runAsync'>);
        },
      } as SqliteDb;

      await new SqliteTileDb(db).upsertMany(
        'planet-v1',
        [
          { tile: T1, bytes: bytesOf(3) },
          { tile: T2, bytes: null },
        ],
        1234
      );

      expect(transactions).toBe(1);
      expect(statements).toHaveLength(1);
      expect(statements[0].slice(1)).toEqual([
        'planet-v1',
        T1.z,
        T1.x,
        T1.y,
        bytesOf(3),
        3,
        1234,
        1234,
        'planet-v1',
        T2.z,
        T2.x,
        T2.y,
        null,
        0,
        1234,
        1234,
      ]);
    });

    it('persists all 256 z14 descendants in three statements within the portable bind limit', async () => {
      const statements: unknown[][] = [];
      const db = {
        runAsync: async (...args: unknown[]) => {
          statements.push(args);
          return { changes: 1 };
        },
      } as SqliteDb;
      const entries = Array.from({ length: 256 }, (_, i) => ({
        tile: { z: 14, x: 2624 + (i % 16), y: 5712 + Math.floor(i / 16) },
        bytes: i % 2 ? bytesOf(3, i) : null,
      }));
      await new SqliteTileDb(db).upsertMany('planet-v1', entries, 1234);
      expect(statements).toHaveLength(3);
      for (const [sql, ...params] of statements) {
        expect(params.length).toBeLessThanOrEqual(999);
        expect((sql as string).match(/\?/g)).toHaveLength(params.length);
      }
      expect(statements.flatMap((statement) => statement.slice(1))).toEqual(
        entries.flatMap(({ tile, bytes }) => [
          'planet-v1',
          tile.z,
          tile.x,
          tile.y,
          bytes,
          bytes?.byteLength ?? 0,
          1234,
          1234,
        ])
      );
    });

    it('does not open a transaction or execute SQL for an empty batch', async () => {
      const db = {
        withExclusiveTransactionAsync: jest.fn(),
        runAsync: jest.fn(),
      } as unknown as SqliteDb;
      await new SqliteTileDb(db).upsertMany('planet-v1', [], 1234);
      expect(db.withExclusiveTransactionAsync).not.toHaveBeenCalled();
      expect(db.runAsync).not.toHaveBeenCalled();
    });
  });

  it('openDb throwing falls back to a working in-memory store', async () => {
    const store = createTileByteStore({
      openDb: async () => {
        throw new Error('no native module');
      },
    });

    await store.putMany('planet-v1', [{ tile: T1, bytes: bytesOf(3) }], 1);

    expect((await store.get('planet-v1', T1))?.bytes).toEqual(bytesOf(3));
  });

  it('a throwing db degrades writes and reads to the shared in-memory fallback', async () => {
    const broken: TileDb = {
      get: () => Promise.reject(new Error('io')),
      touch: () => Promise.reject(new Error('io')),
      upsertMany: () => Promise.reject(new Error('io')),
      totalBytes: () => Promise.reject(new Error('io')),
      trimTo: () => Promise.reject(new Error('io')),
      deleteSource: () => Promise.reject(new Error('io')),
    };
    const store = createTileByteStore({ openDb: async () => broken });

    await expect(
      store.putMany('planet-v1', [{ tile: T1, bytes: bytesOf(3) }], 1)
    ).resolves.toBeUndefined();

    // The failed write landed in the fallback; the failed read finds it there.
    expect((await store.get('planet-v1', T1))?.bytes).toEqual(bytesOf(3));
    // Rows the fallback never saw are plain misses, not rejections.
    expect(await store.get('planet-v1', T2)).toBeNull();
  });

  it('a failed bundle write does not poison the queue for later writes', async () => {
    const db = new InMemoryTileDb();
    const upsert = jest
      .spyOn(db, 'upsertMany')
      .mockRejectedValueOnce(new Error('database is locked'));
    const store = createTileByteStore({ openDb: async () => db });

    await Promise.all([
      store.putMany('planet-v1', [{ tile: T1, bytes: bytesOf(3) }], 1),
      store.putMany('planet-v1', [{ tile: T2, bytes: bytesOf(4) }], 2),
    ]);

    expect(upsert).toHaveBeenCalledTimes(2);
    expect((await db.get('planet-v1', T2))?.bytes).toEqual(bytesOf(4));
  });
});
