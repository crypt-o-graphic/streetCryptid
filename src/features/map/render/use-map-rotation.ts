'use no memo'; // react-compiler: keep it away from the shared values its worklets capture

import { useCallback, useMemo } from 'react';
import { useSharedValue, type SharedValue } from 'react-native-reanimated';

import type { ViewTransform } from '../core/camera';
import { cameraAnimationProgress } from '../core/gesture';
import { normalizeRotation, rotateAbout } from '../core/rotation';
import type { Viewport } from '../core/types';

/** The map's live rotation, and the middle of the viewport it turns about (screen px). */
export interface MapRotation {
  readonly angle: SharedValue<number>;
  readonly centerX: number;
  readonly centerY: number;
}

export function useMapRotation(
  angle: SharedValue<number>,
  viewport: Viewport | null
): MapRotation | null {
  return useMemo(
    () => (viewport ? { angle, centerX: viewport.width / 2, centerY: viewport.height / 2 } : null),
    [angle, viewport]
  );
}

/**
 * Turn the map back to north, about a screen point.
 *
 * Each frame turns the view that is on screen THEN rather than interpolating to a destination, so a
 * pan or a fling running alongside (letting go of two fingers one at a time) is kept, not
 * overwritten. About the middle of the viewport only the world's edge moves the translation.
 */
export function useNorthAnimation(
  k: SharedValue<number>,
  tx: SharedValue<number>,
  ty: SharedValue<number>,
  angle: SharedValue<number>
) {
  /** Bumped by every start and stop; a frame from an older animation sees it and ends. */
  const generation = useSharedValue(0);

  const stopNorth = useCallback(() => {
    'worklet';
    generation.value += 1;
  }, [generation]);

  const animateNorth = useCallback(
    (
      viewport: Viewport,
      /** Screen x the turn leaves in place; the middle of the viewport unless chrome covers some. */
      pivotX: number,
      durationMs: number,
      easing: (t: number) => number,
      /** Keep a transform inside the world at the angle it is about to be shown at. */
      clamp: (t: ViewTransform, angle: number) => ViewTransform,
      onFinished: () => void
    ) => {
      'worklet';
      generation.value += 1;
      const token = generation.value;
      // The short way round.
      const from = normalizeRotation(angle.value);
      angle.value = from;
      const cx = viewport.width / 2;
      const cy = viewport.height / 2;

      const turnTo = (next: number) => {
        const from: ViewTransform = { k: k.value, tx: tx.value, ty: ty.value };
        const t = clamp(
          pivotX === cx ? from : rotateAbout(from, angle.value, next, pivotX, cy, cx, cy),
          next
        );
        // Written only when it moved: assigning would end a fling running alongside.
        if (t.tx !== from.tx) tx.value = t.tx;
        if (t.ty !== from.ty) ty.value = t.ty;
        angle.value = next;
      };

      if (durationMs <= 0) {
        turnTo(0);
        onFinished();
        return;
      }

      let startedAt = -1;
      const frame = (timestamp: number) => {
        if (generation.value !== token) return;
        if (startedAt < 0) startedAt = timestamp;
        const p = cameraAnimationProgress(timestamp - startedAt, durationMs, easing);
        turnTo(p < 1 ? from * (1 - p) : 0);
        if (p < 1) requestAnimationFrame(frame);
        else onFinished();
      };
      requestAnimationFrame(frame);
    },
    [generation, k, tx, ty, angle]
  );

  return { animateNorth, stopNorth };
}
