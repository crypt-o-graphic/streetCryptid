import { HEX_CLIP_SKSL_FN } from './hex-clip';

/**
 * The loading reveal's pure core — SkSL source, constants, and JS twins of the
 * shader math — kept Skia-free so the wipe ordering is unit-testable off-GPU
 * (the Skia effect compile lives in `reveal-mask-shader.ts`, mirroring the
 * `shader-uniforms.ts` / `dot-field-shader.ts` split).
 *
 * The reveal paints an already-built region bitmap through a per-cell alpha
 * wipe, so a fresh (cache-miss) region grows in hex by hex over the previous or
 * blank layer instead of popping. It is deliberately ORTHOGONAL to the native
 * decode seam: it samples only the CPU-baked cell-state texture
 * (`cell-state-image.ts`: B = center-out reveal order, G = per-cell jitter) —
 * never `PackedGeometry` or the SCG1 buffer — and composites the *finished*
 * bitmap rather than re-running the 45-tap dot field. So it adds no FFI call,
 * forces no copy off the native buffer, and keeps PR41's build-once raster
 * intact: the only extra work is one cheap GPU pass, and only while a cold
 * region is revealing (warm swaps keep the crossfade).
 *
 * Children (in declaration order): `image` = the region bitmap, `cell` = the
 * cell-state texture, both placed at the same rect so `xy` samples align, then
 * `prev` and `base` = the pictures drawn under it (`region-layers.ts`). The
 * `uReveal` uniform animates 0 → {@link REVEAL_TARGET} on the UI thread, and
 * `uFade` 0 → 1 beside it.
 *
 * Ground is one of two kinds. Where nothing is drawn under the new picture (the
 * loading grid shows there) it hex-loads. Where a picture is already showing it
 * crossfades, in `uFade`'s time: sharper tiles over a stretched zoom-out,
 * buildings arriving on their streets, relief replacing the canopy. It used to
 * swap in at once, which was right while the picture under it was the same map
 * a moment older, and a pop every time it was not.
 *
 * `prev` and `base` are read for their alpha only. A region still loading is
 * clear where its tiles are missing, and the picture that fills them in has the
 * same rect: by the rect alone that ground "was covered" and popped in, where it
 * should hex-load like any other ground arriving.
 */
export const REVEAL_MASK_SKSL = `
uniform shader image;    // the finished region bitmap (opaque)
${HEX_CLIP_SKSL_FN}
uniform shader cell;     // cell state: B = reveal order, G = jitter
uniform shader prev;     // the outgoing bitmap: clear where it had nothing to show
uniform shader base;     // the last whole bitmap, under a region still loading
uniform float  uReveal;  // wipe front 0..~1 (see REVEAL_TARGET)
uniform float  uFade;    // crossfade 0..1 over ground that already shows a picture
uniform float4 uPrevRect; // the outgoing picture's area (x, y, w, h); w<=0 = none
uniform float4 uBaseRect; // the base picture's area; w<=0 = none

float inRect(float2 xy, float4 r) {
  return (r.z > 0.0 && xy.x >= r.x && xy.x <= r.x + r.z && xy.y >= r.y && xy.y <= r.y + r.w)
    ? 1.0 : 0.0;
}

half4 main(float2 xy) {
  half4 px = image.eval(xy);
  half3 c  = cell.eval(xy).rgb;
  // Center-out order, nudged hard by per-cell jitter so hexes pop in
  // individually (a twinkle) rather than as a clean radial sweep.
  float order = clamp(0.85 * c.b + (c.g - 0.5) * 0.26, 0.0, 0.9);
  float wipe = smoothstep(order, order + 0.12, uReveal);
  // Whether a picture is already showing here: the outgoing one, or the whole map under it.
  float seen = 0.0;
  if (inRect(xy, uPrevRect) > 0.5) seen = step(0.5, prev.eval(xy).a);
  if (seen < 0.5 && inRect(xy, uBaseRect) > 0.5) seen = step(0.5, base.eval(xy).a);
  // The region's edge follows the hex lattice, exactly as it will once the reveal hands back to
  // the plain (clipped) image — see hex-clip.ts.
  float a = mix(wipe, uFade, seen) * hexClip(xy);
  // Wavefront flash: each newly-exposed hex flares as it crosses the front.
  // Peaks half-revealed, exactly zero when hidden or fully shown (so the settled
  // frame equals the plain image), and suppressed where a picture was showing.
  float flash = 4.0 * wipe * (1.0 - wipe) * (1.0 - seen);
  half3 rgb = px.rgb * (1.0 + 0.9 * flash);
  // Premultiplied (Skia runtime shaders return premultiplied color).
  return half4(rgb * a, px.a * a);
}
`;

/**
 * uReveal endpoint. The farthest cells sit at order ≈ 0.9, so the wipe must run
 * a hair past 1.0 (0.9 + 0.12 window) for every hex to reach full opacity before
 * the view hands back to a plain image — otherwise the outer ring would settle a
 * few percent translucent.
 */
export const REVEAL_TARGET = 1.05;

/** The reveal wipe's window width (SkSL `smoothstep(order, order + REVEAL_BAND, uReveal)`). */
const REVEAL_BAND = 0.12;

/** Per-cell jitter weight — how scattered the reveal order is (must match the SkSL). */
const REVEAL_JITTER = 0.26;

/** Per-cell reveal threshold from the baked order (B) + jitter (G) channels, 0..0.9. */
export function cellRevealOrder(orderChannel: number, jitterChannel: number): number {
  return Math.min(0.9, Math.max(0, 0.85 * orderChannel + (jitterChannel - 0.5) * REVEAL_JITTER));
}

/**
 * A pixel's opacity part way through a swap: the SkSL `mix(wipe, uFade, seen)`, in JS. Ground
 * with a picture under it follows the crossfade, the rest its cell's place in the wipe.
 */
export function swapAlpha(order: number, reveal: number, fade: number, seen: boolean): number {
  return seen ? Math.min(1, Math.max(0, fade)) : revealAlpha(order, reveal);
}

/** A cell's opacity for a wipe front at `reveal` — the SkSL `smoothstep`, in JS. */
export function revealAlpha(order: number, reveal: number): number {
  const t = Math.min(1, Math.max(0, (reveal - order) / REVEAL_BAND));
  return t * t * (3 - 2 * t);
}

/**
 * Per-cell wavefront flash intensity 0..1 — the JS twin of the SkSL bump. Peaks
 * (1) when a hex is half-revealed and is exactly 0 when hidden or fully shown,
 * so the reveal flares as it sweeps but leaves no residual brightness at settle.
 */
export function revealEmphasis(order: number, reveal: number): number {
  const a = revealAlpha(order, reveal);
  return 4 * a * (1 - a);
}

/** A rect in the reveal's coordinate space (anchor px): x, y, width, height. */
export interface RevealRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/**
 * Whether pixel (x, y) fell inside the previously-rendered area — the JS twin of
 * the SkSL `covered` test. Such pixels swap in instantly (the reveal only
 * animates the newly-exposed ground around them). A null/empty rect (first load)
 * covers nothing, so the whole region hex-loads in.
 */
export function pixelCovered(x: number, y: number, prev: RevealRect | null): boolean {
  if (!prev || prev.width <= 0 || prev.height <= 0) return false;
  return x >= prev.x && x <= prev.x + prev.width && y >= prev.y && y <= prev.y + prev.height;
}

/** Pack a rect (or null) into the shader's `uPrevRect` float4 — [0,0,0,0] means none. */
export function prevRectUniform(prev: RevealRect | null): [number, number, number, number] {
  return prev ? [prev.x, prev.y, prev.width, prev.height] : [0, 0, 0, 0];
}
