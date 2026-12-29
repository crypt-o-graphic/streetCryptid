import type { ViewTransform } from './camera';

/**
 * The map's rotation, as the outermost step of the view.
 *
 * `(k, tx, ty)` stays what it always was: a transform into NORTH-UP view space. Rotation turns that
 * whole picture about the middle of the viewport, screen = C + R(θ)·(p′ − C). The world point in the
 * middle never depends on θ, so the camera, its clamps, the prefetch aim and the clusters work in
 * north-up space unchanged. Only what comes in from fingers (focals, deltas) and what goes out to
 * screen-space overlays has to cross over, with the functions here.
 *
 * θ is radians, positive clockwise on screen, the sense React Native and Skia both rotate in.
 *
 * Every function that runs per frame is a worklet, and pure.
 */

/** Two fingers must turn this far before the map does, so a pinch stays a pinch. */
export const ROTATE_ENGAGE_RAD = (8 * Math.PI) / 180;
/** ...and this far once the same two fingers are plainly zooming. */
export const ROTATE_ENGAGE_ZOOMING_RAD = (22 * Math.PI) / 180;
/** Zoom levels a gesture may travel before it counts as plainly zooming. */
const ZOOMING_LEVELS = 0.3;
/** Let go within this of north and the map settles on north. */
export const NORTH_SNAP_RAD = (7 * Math.PI) / 180;
/** Rotation since the last prefetch check that is worth another one. */
export const ROTATE_STRIDE_RAD = (15 * Math.PI) / 180;
/** Below this the map reads as north-up: half a pixel at the corner of a phone. */
export const NORTH_EPSILON_RAD = 1e-3;

/** The same heading in (−π, π]. */
export function normalizeRotation(angle: number): number {
  'worklet';
  const turn = 2 * Math.PI;
  const a = angle - turn * Math.floor((angle + Math.PI) / turn);
  return a <= -Math.PI ? a + turn : a;
}

/** A label's on-screen angle folded into ±90°, so it never reads upside down. */
export function uprightAngle(angle: number): number {
  'worklet';
  return angle - Math.PI * Math.round(angle / Math.PI);
}

/** Whether a two-finger turn of `turned` radians, over a `scale` zoom so far, is a rotation. */
export function rotationEngages(turned: number, scale: number): boolean {
  'worklet';
  const zooming = Math.abs(Math.log2(scale)) > ZOOMING_LEVELS;
  return Math.abs(turned) >= (zooming ? ROTATE_ENGAGE_ZOOMING_RAD : ROTATE_ENGAGE_RAD);
}

/** A screen-space displacement (or velocity) in north-up view space. */
export function unrotateVector(
  dx: number,
  dy: number,
  rotation: number
): { readonly x: number; readonly y: number } {
  'worklet';
  if (rotation === 0) return { x: dx, y: dy };
  const cos = Math.cos(rotation);
  const sin = Math.sin(rotation);
  return { x: dx * cos + dy * sin, y: -dx * sin + dy * cos };
}

/** A screen point in north-up view space, for a viewport whose middle is `(cx, cy)`. */
export function unrotatePoint(
  sx: number,
  sy: number,
  rotation: number,
  cx: number,
  cy: number
): { readonly x: number; readonly y: number } {
  'worklet';
  const d = unrotateVector(sx - cx, sy - cy, rotation);
  return { x: cx + d.x, y: cy + d.y };
}

/** Where an anchor-space point lands on screen under the whole live view. */
export function projectToScreen(
  x: number,
  y: number,
  k: number,
  tx: number,
  ty: number,
  rotation: number,
  cx: number,
  cy: number
): { readonly x: number; readonly y: number } {
  'worklet';
  const px = x * k + tx;
  const py = y * k + ty;
  if (rotation === 0) return { x: px, y: py };
  const d = unrotateVector(px - cx, py - cy, -rotation);
  return { x: cx + d.x, y: cy + d.y };
}

/**
 * The translation that keeps the world point under screen point `(fx, fy)` there while the rotation
 * goes `from` → `to`. About the middle of the viewport it is the translation it was given.
 */
export function rotateAbout(
  t: ViewTransform,
  from: number,
  to: number,
  fx: number,
  fy: number,
  cx: number,
  cy: number
): ViewTransform {
  'worklet';
  const before = unrotatePoint(fx, fy, from, cx, cy);
  const after = unrotatePoint(fx, fy, to, cx, cy);
  return { k: t.k, tx: t.tx + after.x - before.x, ty: t.ty + after.y - before.y };
}
