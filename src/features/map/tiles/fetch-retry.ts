/**
 * Trying a tile request again when the failure is the kind that passes.
 *
 * Nothing below the engine retried at all. A 503 from the tile server under load (the
 * terrain bundle route gives them whenever a few are asked for at once), or one dropped
 * connection on a train, failed the tile, and until 2026-12-30 one failed tile failed the
 * whole region it was in.
 */

/** A response the server gave that is not the tile. */
export class HttpStatusError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** What `Retry-After` asked for, when it said. */
    readonly retryAfterMs: number | null = null
  ) {
    super(message);
    this.name = 'HttpStatusError';
  }
}

/** A failed response as an error, carrying what a retry needs to know. */
export function statusError(what: string, response: Response): HttpStatusError {
  const header = response.headers.get('retry-after');
  const seconds = header === null ? NaN : Number(header);
  return new HttpStatusError(
    `${what}: ${response.status}`,
    response.status,
    Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : null
  );
}

/**
 * Whether asking again at once could go differently: the server is busy or briefly broken
 * (5xx, 429, 408), or the connection failed (fetch rejects with a TypeError). Not a cancel,
 * not an answer the server meant (404, a malformed body), and not our own deadline: a
 * request that used up thirty seconds is not given thirty more here. The engine asks for a
 * region's missing tiles again by itself, without holding the rest of the region up.
 */
export function isTransient(error: unknown): boolean {
  if (error instanceof HttpStatusError) {
    return error.status >= 500 || error.status === 429 || error.status === 408;
  }
  if (!(error instanceof Error)) return false;
  if (error.name === 'AbortError') return false;
  return error.name === 'TypeError';
}

export interface RetryOptions {
  /** How many times to ask in all. */
  readonly tries?: number;
  /** The first wait; each later one doubles. */
  readonly baseMs?: number;
  readonly maxMs?: number;
  readonly retryable?: (error: unknown) => boolean;
  readonly signal?: AbortSignal;
  /** Injectable for tests. */
  readonly sleep?: (ms: number) => Promise<void>;
  readonly random?: () => number;
}

const RETRY_AFTER_CAP_MS = 10_000;

/**
 * Run `attempt`, again after a wait when it fails in a way that passes. The waits double
 * and are jittered to between half and all of their length, so every phone that met the
 * same 503 does not come back in the same instant. `Retry-After` is honoured up to ten
 * seconds: longer than that and the engine's own retry of the missing tile is the better
 * place to wait, since it does not hold a download slot.
 */
export async function withRetry<T>(
  attempt: (tryNumber: number) => Promise<T>,
  options: RetryOptions = {}
): Promise<T> {
  const tries = options.tries ?? 4;
  const baseMs = options.baseMs ?? 400;
  const maxMs = options.maxMs ?? 5_000;
  const retryable = options.retryable ?? isTransient;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const random = options.random ?? Math.random;
  for (let n = 0; ; n++) {
    try {
      return await attempt(n);
    } catch (error) {
      if (n + 1 >= tries || options.signal?.aborted || !retryable(error)) throw error;
      const asked = error instanceof HttpStatusError ? error.retryAfterMs : null;
      const backoff = Math.min(maxMs, baseMs * 2 ** n) * (0.5 + 0.5 * random());
      await sleep(
        asked === null ? backoff : Math.min(RETRY_AFTER_CAP_MS, Math.max(asked, backoff))
      );
      if (options.signal?.aborted) throw error;
    }
  }
}
