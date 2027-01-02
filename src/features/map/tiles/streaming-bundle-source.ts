import {
  ByteQueue,
  InvalidTileStream,
  STREAM3_MAX_BYTES,
  STREAM4_MAX_BYTES,
  TILE_STREAM3_MEDIA_TYPE,
  TILE_STREAM4_MEDIA_TYPE,
  TileStreamDecoder,
  type EntryListener,
  type HashBytes,
  type StageListener,
} from './bundle-stream';
import { sharedBundleResumeStore, type BundleResumeStore } from './bundle-resume-store';
import { HttpStatusError, isTransient, statusError, withRetry } from './fetch-retry';
import {
  bundleKeyOf,
  type TileBundleEntry,
  type TileBundleRequest,
  type TileBundleSource,
} from './tile-bundle';
import { withRequestDeadline } from './request-deadline';
import { addMapPerfMetric, captureMapPerfMetricScope, perfNow } from '../perf/map-perf';

const JOURNAL_CHUNK_BYTES = 256 * 1024;
const IDLE_TIMEOUT_MS = 45_000;
const TRANSFER_TIMEOUT_MS = 10 * 60_000;

/**
 * How long a server without `/bundle/v4` is taken at its word before it is asked again.
 * v4 is the route this client is written for; v3 is asked only of a server that does not
 * have v4 yet, and this is what finds out when it does.
 */
const V4_RETRY_MS = 6 * 60 * 60_000;

/**
 * At most two streams on the wire, process-wide, and they are the ones the map wants now.
 *
 * Waiters are served NEWEST first: the stream asked for last is the ground the user is
 * looking at now, and FIFO made a pan into cold ground wait for every bundle an earlier
 * camera (or an idle warm) had queued, which the engine then waited on in turn.
 *
 * **A stream the map no longer wants stops for one it wants now.** Ordering the waiters
 * was not enough: a pan to new ground still waited for a download of the ground that was
 * left to finish, and a dense city's is 35 MB, so the new view sat on its loading grid for
 * as long as that took, and then shared the link with the other one. The map says what it
 * wants (`want`): once per region build, and again when it retries a missing tile, for
 * every bundle of the region at once. A stream wanted more than `YIELD_AFTER_MS` before
 * the newest one is stale: it stops, keeps what it has in the resume journal, and is not
 * started again until nothing fresher is running or waiting, when it picks up from where
 * it stopped. The bundles of one view are wanted together and never stop each other. A
 * stream nobody said they wanted (idle warming) is stale beside any that somebody did.
 */
const MAX_ACTIVE_STREAMS = 2;
const YIELD_AFTER_MS = 750;
/** How long a `want` for a bundle that is not being downloaded is remembered. */
const WANT_KEPT_MS = 60_000;

interface Slot {
  readonly key: string;
  /** Aborted when this stream is to stop and wait its turn again. */
  readonly yielding: AbortController;
  release(): void;
}

const running: Slot[] = [];
/** Served from the end. */
const waiting: { slot: Slot; admit: () => void }[] = [];
/** When the map last said it wanted each stream. Absent: nobody has. */
const wantedAt = new Map<string, number>();
let scheduled = false;

const wantedOf = (slot: Slot) => wantedAt.get(slot.key) ?? -Infinity;

/** Whether fresher streams are about: this one waits for them (`YIELD_AFTER_MS`). */
function staleBeside(slot: Slot, others: readonly Slot[]): boolean {
  let newest = wantedOf(slot);
  for (const other of others) newest = Math.max(newest, wantedOf(other));
  return newest - wantedOf(slot) > YIELD_AFTER_MS;
}

const inLineSlots = () => [...running, ...waiting.map((w) => w.slot)];
const active = () => running.filter((slot) => !slot.yielding.signal.aborted).length;

/**
 * Decide who runs, after the current task's calls and not during them: a view says it
 * wants its bundles one after another, and judged half way through, the first would stop
 * streams the next call was about to say it still wants.
 */
function reschedule(): void {
  if (scheduled) return;
  scheduled = true;
  // A promise, not `queueMicrotask`: fake timers replace that one, and a decision that
  // never ran would leave every later one unmade.
  void Promise.resolve().then(() => {
    scheduled = false;
    const all = inLineSlots();
    for (const slot of running) {
      // One told to stop is on its way out; its slot is free for whoever is next.
      if (!slot.yielding.signal.aborted && staleBeside(slot, all)) slot.yielding.abort();
    }
    for (let i = waiting.length - 1; i >= 0 && active() < MAX_ACTIVE_STREAMS; i--) {
      if (staleBeside(waiting[i].slot, all)) continue;
      const [next] = waiting.splice(i, 1);
      running.push(next.slot);
      next.admit();
    }
  });
}

/** A slot for `key`. `back`: it gave its slot up, and waits behind everyone else. */
async function acquire(key: string, back = false): Promise<Slot> {
  const slot: Slot = {
    key,
    yielding: new AbortController(),
    release: () => {
      const at = running.indexOf(slot);
      if (at >= 0) running.splice(at, 1);
      reschedule();
    },
  };
  // A free slot and nobody ahead: it starts now. Stale streams it finds running are
  // stopped by the decision that follows.
  if (
    !back &&
    waiting.length === 0 &&
    active() < MAX_ACTIVE_STREAMS &&
    !staleBeside(slot, running)
  ) {
    running.push(slot);
    reschedule();
    return slot;
  }
  await new Promise<void>((admit) => {
    if (back) waiting.unshift({ slot, admit });
    else waiting.push({ slot, admit });
    reschedule();
  });
  return slot;
}

function wantStream(key: string, now: number): void {
  for (const [other, at] of wantedAt) {
    if (now - at > WANT_KEPT_MS && !inLine(other)) wantedAt.delete(other);
  }
  wantedAt.set(key, now);
  const at = waiting.findIndex((w) => w.slot.key === key);
  if (at >= 0 && at !== waiting.length - 1) waiting.push(...waiting.splice(at, 1));
  if (inLine(key)) reschedule();
}

function inLine(key: string): boolean {
  return running.some((slot) => slot.key === key) || waiting.some((w) => w.slot.key === key);
}

type DigestModule = {
  digest(algorithm: 'SHA-256', bytes: Uint8Array<ArrayBuffer>): Promise<ArrayBuffer>;
};

async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- keep the pure map pipeline native-lazy
  const crypto: DigestModule = require('expo-crypto');
  return new Uint8Array(await crypto.digest('SHA-256', bytes));
}

/**
 * Progressive bundle downloads over SCB4 (`/bundle/v4`), or SCB3 (`/bundle/v3`) from a
 * server that does not have v4 yet, and nothing older.
 *
 * It used to fall back to SCB2 (`/bundle/v2`) and then to complete SCB1 bundles
 * (`/bundle/v1`) on a 404 or 405, and each fallback LATCHED for the life of the
 * process. So one stray 404 (a deploy in progress, a proxy without the route for a
 * moment) put a phone on v1 until it was force-quit: whole bundles with no overview
 * stage, no structure stage and no resume, which is the slowest way there is to load a
 * street. The server has had v3 since 2026-10; a 404 there is now an error like any
 * other, and the next request asks v3 again.
 *
 * A failed download is tried again here (`withRetry`), resuming from the bytes the
 * journal kept, and gives its stream slot back while it waits.
 */
export class StreamingBundleSource implements TileBundleSource {
  constructor(
    private readonly sourceUrl: string,
    private readonly store: () => Promise<BundleResumeStore> = sharedBundleResumeStore,
    private readonly hash: HashBytes = sha256,
    private readonly fetcher: typeof fetch = (...args) => fetch(...args),
    private readonly retry: Parameters<typeof withRetry>[1] = {},
    private readonly now: () => number = Date.now
  ) {}

  /** Until when this server is known not to have `/bundle/v4`. */
  private v4MissingUntil = 0;

  getBundle(
    request: TileBundleRequest,
    onStage?: StageListener,
    onEntries?: EntryListener
  ): Promise<readonly TileBundleEntry[]> {
    const key = this.streamKey(request);
    return withRetry(
      async () => {
        for (let back = false; ; back = true) {
          const slot = await acquire(key, back);
          const yielding = slot.yielding.signal;
          try {
            return await this.download(request, onStage, onEntries, yielding);
          } catch (error) {
            // Stopped to let a newer stream through: not a failure, and not a try used up.
            if (!yielding.aborted) throw error;
          } finally {
            slot.release();
          }
        }
      },
      {
        tries: 3,
        // A stream that broke part way resumes from its journal, so asking again is cheap
        // whatever broke it. A stream that was wrong, refused or out of time is not asked
        // for again here.
        retryable: (error) =>
          !(error instanceof InvalidTileStream) &&
          !(error instanceof Error && /^(TimeoutError|AbortError)$/.test(error.name)) &&
          (error instanceof HttpStatusError ? isTransient(error) : true),
        ...this.retry,
      }
    );
  }

  want(request: TileBundleRequest): void {
    wantStream(this.streamKey(request), this.now());
  }

  private streamKey(request: TileBundleRequest): string {
    return `${this.sourceUrl}|${bundleKeyOf(request)}`;
  }

  private async download(
    request: TileBundleRequest,
    onStage: StageListener | undefined,
    onEntries: EntryListener | undefined,
    yielding: AbortSignal
  ): Promise<readonly TileBundleEntry[]> {
    if (this.now() >= this.v4MissingUntil) {
      try {
        return await this.downloadAs(4, request, onStage, onEntries, yielding);
      } catch (error) {
        const missing =
          error instanceof HttpStatusError && (error.status === 404 || error.status === 405);
        if (!missing) throw error;
        this.v4MissingUntil = this.now() + V4_RETRY_MS;
      }
    }
    return this.downloadAs(3, request, onStage, onEntries, yielding);
  }

  private async downloadAs(
    format: 3 | 4,
    request: TileBundleRequest,
    onStage: StageListener | undefined,
    onEntries: EntryListener | undefined,
    yielding: AbortSignal
  ): Promise<readonly TileBundleEntry[]> {
    let result: readonly TileBundleEntry[] | undefined;
    const decoder = new TileStreamDecoder(
      request,
      this.hash,
      async (stageRequest, entries, stage) => {
        // The last stage at the requested zoom wins: a z14 stream's labels part.
        if (stage.tileZoom === request.tileZoom) result = entries;
        await onStage?.(stageRequest, entries, stage);
      },
      format,
      onEntries
    );
    const mediaType = format === 4 ? TILE_STREAM4_MEDIA_TYPE : TILE_STREAM3_MEDIA_TYPE;
    const maxBytes = format === 4 ? STREAM4_MAX_BYTES : STREAM3_MAX_BYTES;
    const url = `${this.sourceUrl.replace(/\/+$/, '')}/bundle/v${format}/${request.anchorX}/${request.anchorY}/${request.tileZoom}`;
    const store = await this.store();
    let saved = await store.state(url);
    if (saved && (!strongEtag(saved.etag) || saved.size > maxBytes)) {
      await store.remove(url);
      saved = null;
    }
    const metrics = captureMapPerfMetricScope();
    const started = metrics ? perfNow() : 0;
    try {
      return await withRequestDeadline(async (deadline) => {
        // Giving way stops the request from the inside, so this function unwinds through
        // its own cleanup and a journal write in progress finishes before the slot is
        // free. The deadline above rejects from the outside, whatever this is doing.
        const signal = eitherSignal(deadline, yielding);
        const headers: Record<string, string> = { Accept: mediaType };
        if (saved?.size) {
          headers.Range = `bytes=${saved.size}-`;
          headers['If-Range'] = saved.etag;
        }
        const response = await withRequestDeadline(
          () => this.fetcher(url, { headers, signal }),
          60_000,
          signal
        );
        const etag = response.headers.get('etag');
        const range = response.headers.get('content-range');
        const alreadyComplete =
          response.status === 416 &&
          saved &&
          etag === saved.etag &&
          range === `bytes */${saved.size}`;
        if (!response.ok && !alreadyComplete) {
          throw statusError('Tile stream request failed', response);
        }
        if (!strongEtag(etag)) throw new InvalidTileStream('Tile stream requires a strong ETag');
        const encoding = response.headers.get('content-encoding');
        if (encoding && encoding !== 'identity') {
          throw new InvalidTileStream('Tile stream must not use HTTP content encoding');
        }
        if (!alreadyComplete && response.headers.get('content-type')?.split(';')[0] !== mediaType) {
          throw new InvalidTileStream('Unexpected tile stream content type');
        }
        let expectedTotal: number | null = null;
        if (response.status === 206) {
          const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(range ?? '');
          if (
            !saved ||
            etag !== saved.etag ||
            !match ||
            Number(match[1]) !== saved.size ||
            Number(match[2]) + 1 !== Number(match[3]) ||
            Number(match[3]) > maxBytes ||
            Number(match[3]) <= saved.size
          ) {
            throw new InvalidTileStream('Invalid tile stream resume response');
          }
          expectedTotal = Number(match[3]);
        } else if (response.status === 200) {
          // If-Range mismatch or a server that ignored Range: restart, never concatenate.
          await store.remove(url);
          saved = null;
          const length = response.headers.get('content-length');
          if (length !== null) {
            expectedTotal = Number(length);
            if (
              !Number.isSafeInteger(expectedTotal) ||
              expectedTotal < 20 ||
              expectedTotal > maxBytes
            )
              throw new InvalidTileStream('Invalid tile stream length');
          }
        } else if (!alreadyComplete) throw new InvalidTileStream('Unexpected tile stream status');

        let received = 0;
        if (saved) {
          for await (const chunk of store.chunks(url)) {
            if (signal.aborted) throw new Error('Tile stream cancelled');
            received += chunk.length;
            await decoder.push(chunk);
          }
          if (received !== saved.size)
            throw new InvalidTileStream('Incomplete local resume journal');
        }
        if (alreadyComplete) {
          decoder.finish();
        } else {
          if (!response.body) throw new Error('Tile stream response has no readable body');
          const reader = response.body.getReader();
          const journal = new ByteQueue();
          let persisted = received;
          try {
            while (true) {
              const { done, value } = await withRequestDeadline(
                () => reader.read(),
                IDLE_TIMEOUT_MS,
                signal
              );
              if (signal.aborted) throw new Error('Tile stream cancelled');
              if (done) break;
              received += value.length;
              addMapPerfMetric('responseBytes', value.length, metrics);
              if (received > maxBytes) throw new InvalidTileStream('Tile stream exceeds limit');
              // The decoder first: a tile these bytes complete is on its way to the screen
              // before the journal's write to disk, not after it.
              await decoder.push(value);
              journal.push(value);
              while (journal.size >= JOURNAL_CHUNK_BYTES) {
                const bytes = journal.take(JOURNAL_CHUNK_BYTES);
                await store.append(url, etag, persisted, bytes);
                if (signal.aborted) throw new Error('Tile stream cancelled');
                persisted += bytes.length;
              }
            }
            if (journal.size) {
              await store.append(url, etag, persisted, journal.take(journal.size));
            }
            if (expectedTotal !== null && received !== expectedTotal) {
              throw new Error('Tile stream body length mismatch');
            }
            decoder.finish();
          } finally {
            // Do not await native cancellation: deadline expiry must release the admission slot.
            void reader.cancel().catch((error: unknown) => {
              console.warn('[map] tile stream reader cancellation failed:', error);
            });
          }
        }
        if (!result) throw new InvalidTileStream('Tile stream omitted requested detail');
        if (signal.aborted) throw new Error('Tile stream cancelled');
        await store.remove(url);
        if (metrics) addMapPerfMetric('networkMs', perfNow() - started, metrics);
        return result;
      }, TRANSFER_TIMEOUT_MS);
    } catch (error) {
      if (yielding.aborted) throw error;
      if (error instanceof InvalidTileStream) await store.remove(url);
      console.warn(
        error instanceof InvalidTileStream
          ? '[map] invalid tile stream; discarded resume journal:'
          : '[map] tile stream failed; incomplete bytes retained for resume:',
        error
      );
      throw error;
    }
  }
}

/** A signal that aborts when either of two does. */
function eitherSignal(a: AbortSignal, b: AbortSignal): AbortSignal {
  const both = new AbortController();
  const abort = () => both.abort();
  if (a.aborted || b.aborted) abort();
  else {
    a.addEventListener('abort', abort, { once: true });
    b.addEventListener('abort', abort, { once: true });
  }
  return both.signal;
}

function strongEtag(etag: string | null): etag is string {
  return etag !== null && /^"[^"\r\n]+"$/.test(etag);
}
