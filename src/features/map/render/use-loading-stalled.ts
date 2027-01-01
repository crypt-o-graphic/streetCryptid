import { useEffect, useState } from 'react';

import type { PendingLoad } from '../hooks/use-map-engine';

/**
 * How long the loading grid keeps moving with no new tile. A tile the server refuses is retried
 * for as long as its region is on screen (`EnginePacing.tileRetryMs`), so "loading" can last for
 * ever, and the moving grid repaints the whole canvas on every frame, with the hole-aware clip
 * (eight texture reads a pixel) over it.
 */
export const LOADING_STALL_MS = 30_000;

/** The furthest one load has got. A new object is made only for progress, so identity is the test. */
interface Progress {
  readonly ground: string;
  readonly loaded: number;
}

/**
 * Progress is a tile count this region had not reached before. A failed build that starts again
 * counts from nought, and that is not progress, or every retry would start the grid again.
 */
function furthest(best: Progress | null, pending: PendingLoad | null): Progress | null {
  if (!pending) return null;
  const { rect, loaded } = pending;
  const ground = `${rect.minX},${rect.minY},${rect.maxX},${rect.maxY}`;
  return best && best.ground === ground && loaded <= best.loaded ? best : { ground, loaded };
}

/**
 * Whether the load on screen has stopped getting anywhere. The grid then holds still, as it does
 * under reduced motion: it still says "loading", for the price of nothing.
 */
export function useLoadingStalled(pending: PendingLoad | null): boolean {
  const [best, setBest] = useState<Progress | null>(null);
  const [stalledAt, setStalledAt] = useState<Progress | null>(null);
  const reached = furthest(best, pending);
  if (reached !== best) setBest(reached);

  useEffect(() => {
    if (!best) return;
    const timer = setTimeout(() => setStalledAt(best), LOADING_STALL_MS);
    return () => clearTimeout(timer);
  }, [best]);

  return reached !== null && reached === stalledAt;
}
