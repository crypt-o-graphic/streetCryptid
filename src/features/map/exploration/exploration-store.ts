import type { LocationFix } from '@/features/social/core/types';
import { type TrailStorage } from '@/features/social/net/background/trail-store';

import { H3_DISPLAY_RES } from '../core/cell-ladder';
import { createH3Grid, realH3, type CellIndex, type H3Grid } from '../core/h3-grid';
import { latLonToWorld } from '../core/mercator';

/**
 * Durable record of which res-9 H3 cells the user has explored — the map's
 * own database, deliberately separate from the disposable tile cache
 * (exploration is user data and is never evicted) and from the social DB
 * (it never syncs; cells never leave the device).
 *
 * Two inputs feed it:
 *  - `recordFix` for live fixes while the map is open, and
 *  - `backfillFromTrail`, a cursor-driven scan of the persisted `self` trail
 *    that folds in fixes published while the app was backgrounded or dead.
 *
 * Both stop at one switch, `setRecording`, which people see as "Footprints".
 *
 * Follows the lazy-native expo-sqlite pattern of social/net/persistence.ts:
 * the DB opens on first use, every access is guarded, and builds without the
 * native module degrade to in-memory. Logic runs against the narrow
 * {@link ExplorationDb} port so tests use a fake instead of real SQL.
 */

const DB_NAME = 'streetcryptid.exploration.db';

/** Fixes coarser than this cannot reliably place the user in an occupancy cell. */
export const EXPLORATION_ACCURACY_MAX_M = 100;

const BACKFILL_CURSOR_KEY = 'backfill.cursor';
const RECORDING_KEY = 'recording';

/**
 * Timestamp written for cells folded in from a backup. A backup carries no
 * timing data at all (see exploration-backup.ts), so there is nothing honest to
 * put here — 0 records "explored, when unknown" rather than inventing a moment.
 * A later real fix in the cell touches `last_ts` as usual.
 */
export const IMPORTED_CELL_TS = 0;

/**
 * Whether places are being recorded at all: the switch the app calls Footprints. Not the map's
 * layer toggle, which only hides what is still being recorded.
 */
export interface ExplorationRecording {
  readonly on: boolean;
  /** The saved choice has been read, or could not be. Until then `on` is the default. */
  readonly ready: boolean;
}

/** The saved half: `since` is when recording was last switched on, 0 if it never was off. */
interface SavedRecording {
  readonly on: boolean;
  readonly since: number;
}

const RECORDING_DEFAULT: SavedRecording = { on: true, since: 0 };

/** Minimal storage port: SQLite in the app, a Map fake in tests. */
export interface ExplorationDb {
  allCells(): Promise<CellIndex[]>;
  insertCell(cell: CellIndex, ts: number): Promise<void>;
  /** Bump last_ts for an already-known cell (first_ts is preserved). */
  touchCell(cell: CellIndex, ts: number): Promise<void>;
  getKv(key: string): Promise<string | null>;
  setKv(key: string, value: string): Promise<void>;
}

export interface ExplorationStore {
  /** All explored cells; resolves after the DB is loaded. */
  load(): Promise<ReadonlySet<CellIndex>>;
  /**
   * Fold one fix in. Resolves the cell index when it is NEWLY explored,
   * null when it was already known or failed the accuracy gate.
   */
  recordFix(fix: LocationFix): Promise<CellIndex | null>;
  /**
   * Fold a batch of fixes in and tell {@link subscribe} listeners about the cells they newly
   * explored — for fixes that arrive from outside the map (the native drain's visited hexes), so
   * an open map lights them without waiting for a backfill. Resolves the new cells.
   */
  recordFixes(fixes: Iterable<LocationFix>): Promise<CellIndex[]>;
  /**
   * Fold in every `self` trail point newer than the persisted cursor.
   * Idempotent; resolves the number of newly explored cells.
   */
  backfillFromTrail(storage: TrailStorage): Promise<CellIndex[]>;
  /**
   * Every explored cell, sorted — the payload of a backup. Timestamps stay in
   * the DB; nothing but the cell index leaves the store.
   */
  exportCells(): Promise<CellIndex[]>;
  /**
   * Fold cells from a backup in. Idempotent (already-known cells are counted as
   * skipped, never re-dated), and cells the grid does not recognise at the
   * display resolution are rejected rather than stored.
   */
  importCells(cells: Iterable<CellIndex>): Promise<ExplorationImportResult>;
  /**
   * Observe cells added by something other than the caller — a restore, or
   * {@link recordFixes}. Lets the map fold them in without a reload.
   */
  subscribe(listener: (added: readonly CellIndex[]) => void): () => void;
  /** The switch as last read or set; identity-stable between changes. */
  recording(): ExplorationRecording;
  /** Read the saved switch. Idempotent, never rejects. */
  loadRecording(): Promise<void>;
  /**
   * Start or stop recording. Off means nothing is written from any source; what was already
   * explored stays. Switching on again starts from now: the trail kept while it was off is never
   * folded in, because off has to have meant it. Shows at once; rejects, and goes back to what it
   * was, if the choice could not be saved.
   */
  setRecording(on: boolean, now?: number): Promise<void>;
  /** Observe {@link recording}. */
  subscribeRecording(listener: () => void): () => void;
}

export interface ExplorationImportResult {
  /** Cells that were not already explored. */
  readonly added: readonly CellIndex[];
  /** Cells already explored, left untouched. */
  readonly skipped: number;
  /** Entries the grid rejected at the display resolution. */
  readonly rejected: number;
}

export interface ExplorationStoreOptions {
  readonly grid: H3Grid;
  /** Injectable opener for tests; `null` resolution → in-memory fallback. */
  readonly openDb?: () => Promise<ExplorationDb | null>;
}

export function createExplorationStore(opts: ExplorationStoreOptions): ExplorationStore {
  return new DbExplorationStore(opts.grid, opts.openDb ?? openSqliteExplorationDb);
}

let shared: ExplorationStore | undefined;

/**
 * The process-wide store. The map owns exploration, but settings writes to it
 * too (restore), and two independent stores would each cache their own `known`
 * set — a restore would then be invisible until the app relaunched.
 *
 * It builds its own grid rather than taking one: the store only ever asks for
 * cell/parent/resolution arithmetic, which is pure h3, so there is nothing for a
 * caller's grid to contribute and no way for callers to disagree about it.
 */
export function sharedExplorationStore(): ExplorationStore {
  if (!shared) shared = createExplorationStore({ grid: createH3Grid(realH3()) });
  return shared;
}

class DbExplorationStore implements ExplorationStore {
  private readonly fallback = new InMemoryExplorationDb();
  private readonly listeners = new Set<(added: readonly CellIndex[]) => void>();
  private dbPromise: Promise<ExplorationDb | null> | undefined;
  private knownPromise: Promise<Set<CellIndex>> | undefined;
  private readonly recordingListeners = new Set<() => void>();
  private recordingPromise: Promise<void> | undefined;
  private recordingState: ExplorationRecording = { on: RECORDING_DEFAULT.on, ready: false };
  private recordingSince = RECORDING_DEFAULT.since;
  /** Bumped by every choice, so a slow read or a failed save never undoes a later one. */
  private recordingChoice = 0;

  constructor(
    private readonly grid: H3Grid,
    private readonly openDb: () => Promise<ExplorationDb | null>
  ) {}

  private db(): Promise<ExplorationDb> {
    if (!this.dbPromise) this.dbPromise = this.openDb().catch(() => null);
    return this.dbPromise.then((db) => db ?? this.fallback);
  }

  private known(): Promise<Set<CellIndex>> {
    if (!this.knownPromise) {
      // Cache the normalized set: legacy parent lookups run once per store lifetime.
      this.knownPromise = this.db()
        .then((db) => db.allCells())
        .then((cells) => {
          const normalized = new Set<CellIndex>();
          for (const cell of cells) {
            const resolution = this.grid.resolutionOf(cell);
            if (resolution === H3_DISPLAY_RES) normalized.add(cell);
            else if (resolution > H3_DISPLAY_RES) {
              normalized.add(this.grid.parentOf(cell, H3_DISPLAY_RES));
            }
          }
          return normalized;
        });
    }
    return this.knownPromise;
  }

  async load(): Promise<ReadonlySet<CellIndex>> {
    return this.known();
  }

  recording(): ExplorationRecording {
    return this.recordingState;
  }

  loadRecording(): Promise<void> {
    this.recordingPromise ??= (async () => {
      const choice = this.recordingChoice;
      let saved: SavedRecording;
      try {
        saved = parseRecording(await (await this.db()).getKv(RECORDING_KEY));
      } catch {
        // Unreadable is not "on": a switch someone turned off must not record because of an error.
        saved = { on: false, since: 0 };
      }
      if (choice === this.recordingChoice) this.applyRecording(saved);
    })();
    return this.recordingPromise;
  }

  async setRecording(on: boolean, now = Date.now()): Promise<void> {
    const choice = ++this.recordingChoice;
    await this.loadRecording();
    // A later choice made while this one waited for the read has already been applied.
    if (choice !== this.recordingChoice) return;
    const before: SavedRecording = { on: this.recordingState.on, since: this.recordingSince };
    if (this.recordingState.ready && before.on === on) return;
    const next: SavedRecording = { on, since: on ? now : before.since };
    this.applyRecording(next);
    try {
      await (await this.db()).setKv(RECORDING_KEY, JSON.stringify(next));
    } catch (error) {
      if (choice === this.recordingChoice) this.applyRecording(before);
      throw error;
    }
  }

  subscribeRecording(listener: () => void): () => void {
    this.recordingListeners.add(listener);
    return () => this.recordingListeners.delete(listener);
  }

  private applyRecording({ on, since }: SavedRecording): void {
    this.recordingSince = since;
    if (this.recordingState.ready && this.recordingState.on === on) return;
    this.recordingState = { on, ready: true };
    for (const listener of this.recordingListeners) listener();
  }

  async recordFix(fix: LocationFix): Promise<CellIndex | null> {
    if (fix.accuracyM > EXPLORATION_ACCURACY_MAX_M) return null;
    const cell = this.grid.cellAt(latLonToWorld({ lat: fix.lat, lon: fix.lon }), H3_DISPLAY_RES);
    await this.loadRecording();
    const known = await this.known();
    const db = await this.db();
    // Read last, with nothing awaited before the write: a fix already on its way in when the
    // switch goes off is not recorded either.
    if (!this.recordingState.on || fix.ts < this.recordingSince) return null;
    if (known.has(cell)) {
      // Best-effort freshness; losing a touch never loses exploration.
      await db.touchCell(cell, fix.ts).catch(() => {});
      return null;
    }
    known.add(cell);
    await db.insertCell(cell, fix.ts).catch(() => {});
    return cell;
  }

  async recordFixes(fixes: Iterable<LocationFix>): Promise<CellIndex[]> {
    const added: CellIndex[] = [];
    for (const fix of fixes) {
      const cell = await this.recordFix(fix);
      if (cell) added.push(cell);
    }
    if (added.length) this.notify(added);
    return added;
  }

  async backfillFromTrail(storage: TrailStorage): Promise<CellIndex[]> {
    await this.loadRecording();
    if (!this.recordingState.on) return [];
    const db = await this.db();
    const cursor = Math.max(
      Number((await db.getKv(BACKFILL_CURSOR_KEY)) ?? 0),
      this.recordingSince
    );
    const points = await storage.selfRange(cursor);
    const added: CellIndex[] = [];
    let maxTs = cursor - 1;
    for (const point of points) {
      const cell = await this.recordFix(point.fix);
      if (cell) added.push(cell);
      if (point.fix.ts > maxTs) maxTs = point.fix.ts;
    }
    if (points.length) {
      // selfRange() is inclusive, so resume strictly after the newest folded fix.
      await db.setKv(BACKFILL_CURSOR_KEY, String(maxTs + 1));
    }
    return added;
  }

  async exportCells(): Promise<CellIndex[]> {
    return [...(await this.known())].sort();
  }

  async importCells(cells: Iterable<CellIndex>): Promise<ExplorationImportResult> {
    const known = await this.known();
    const db = await this.db();
    const added: CellIndex[] = [];
    let skipped = 0;
    let rejected = 0;

    for (const cell of cells) {
      let resolution: number;
      try {
        resolution = this.grid.resolutionOf(cell);
      } catch {
        rejected++;
        continue;
      }
      // Only cells the display grid can actually draw; finer ones fold to their
      // res-9 parent exactly as load() normalizes legacy rows.
      let normalized: CellIndex;
      if (resolution === H3_DISPLAY_RES) normalized = cell;
      else if (resolution > H3_DISPLAY_RES) {
        try {
          normalized = this.grid.parentOf(cell, H3_DISPLAY_RES);
        } catch {
          rejected++;
          continue;
        }
      } else {
        rejected++;
        continue;
      }

      if (known.has(normalized)) {
        skipped++;
        continue;
      }
      known.add(normalized);
      added.push(normalized);
      await db.insertCell(normalized, IMPORTED_CELL_TS).catch(() => {});
    }

    if (added.length) this.notify(added);
    return { added, skipped, rejected };
  }

  subscribe(listener: (added: readonly CellIndex[]) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(added: readonly CellIndex[]): void {
    for (const listener of this.listeners) listener(added);
  }
}

/** Nothing saved is the default; something saved that cannot be read is off, like a failed read. */
function parseRecording(raw: string | null): SavedRecording {
  if (raw === null) return RECORDING_DEFAULT;
  const saved = JSON.parse(raw) as Partial<Record<keyof SavedRecording, unknown>> | null;
  return {
    on: saved?.on === true,
    since: typeof saved?.since === 'number' && Number.isFinite(saved.since) ? saved.since : 0,
  };
}

// ─── In-memory ExplorationDb (fallback + tests) ───────────────────────────────

export class InMemoryExplorationDb implements ExplorationDb {
  readonly cells = new Map<CellIndex, { firstTs: number; lastTs: number }>();
  readonly kv = new Map<string, string>();

  async allCells(): Promise<CellIndex[]> {
    return [...this.cells.keys()];
  }
  async insertCell(cell: CellIndex, ts: number): Promise<void> {
    if (!this.cells.has(cell)) this.cells.set(cell, { firstTs: ts, lastTs: ts });
  }
  async touchCell(cell: CellIndex, ts: number): Promise<void> {
    const row = this.cells.get(cell);
    if (row) row.lastTs = ts;
  }
  async getKv(key: string): Promise<string | null> {
    return this.kv.get(key) ?? null;
  }
  async setKv(key: string, value: string): Promise<void> {
    this.kv.set(key, value);
  }
}

// ─── expo-sqlite ExplorationDb ────────────────────────────────────────────────

interface SqliteDb {
  execAsync(sql: string): Promise<void>;
  runAsync(sql: string, ...params: (string | number)[]): Promise<{ changes: number }>;
  getFirstAsync<T>(sql: string, ...params: (string | number)[]): Promise<T | null>;
  getAllAsync<T>(sql: string, ...params: (string | number)[]): Promise<T[]>;
}

type SqliteModule = { openDatabaseAsync(name: string): Promise<SqliteDb> };

async function openSqliteExplorationDb(): Promise<ExplorationDb | null> {
  let mod: SqliteModule;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- lazy native load, same pattern as social/net/persistence.ts
    mod = require('expo-sqlite') as SqliteModule;
  } catch {
    return null;
  }
  try {
    const db = await mod.openDatabaseAsync(DB_NAME);
    await db.execAsync(
      `CREATE TABLE IF NOT EXISTS explored (
         cell TEXT PRIMARY KEY NOT NULL,
         first_ts INTEGER NOT NULL,
         last_ts INTEGER NOT NULL
       );
       CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);`
    );
    return new SqliteExplorationDb(db);
  } catch {
    return null;
  }
}

class SqliteExplorationDb implements ExplorationDb {
  constructor(private readonly db: SqliteDb) {}

  async allCells(): Promise<CellIndex[]> {
    const rows = await this.db.getAllAsync<{ cell: string }>('SELECT cell FROM explored');
    return rows.map((r) => r.cell);
  }

  async insertCell(cell: CellIndex, ts: number): Promise<void> {
    await this.db.runAsync(
      'INSERT INTO explored (cell, first_ts, last_ts) VALUES (?, ?, ?) ON CONFLICT(cell) DO NOTHING',
      cell,
      ts,
      ts
    );
  }

  async touchCell(cell: CellIndex, ts: number): Promise<void> {
    await this.db.runAsync('UPDATE explored SET last_ts = ? WHERE cell = ?', ts, cell);
  }

  async getKv(key: string): Promise<string | null> {
    const row = await this.db.getFirstAsync<{ value: string }>(
      'SELECT value FROM kv WHERE key = ?',
      key
    );
    return row?.value ?? null;
  }

  async setKv(key: string, value: string): Promise<void> {
    await this.db.runAsync(
      'INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      key,
      value
    );
  }
}
