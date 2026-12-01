/**
 * What the map is holding in memory, by owner, for the `map.memory` span.
 *
 * ## Why this exists
 * MetricKit had an iPhone (84f86b144a) killed in the background for memory pressure 7-11 times a
 * day at a 1.1-1.5 GB peak, and Android's `process.memory` showed the same shape: ~470 MB of native
 * heap that is not Rust and ~550 MB of graphics once the map is up, flat after that. Nothing said
 * which of the map's caches that was, so nothing said what to give back when the app goes into a
 * pocket. Each cache registers a reporter here while it is mounted; the probe
 * (`map-memory-probe.ts`) reads them all at the moments that matter.
 *
 * Reporters are registered from effects and removed on unmount, so the registry never keeps a
 * remounted map's caches alive. Two reporters under one name (two maps mounted) are summed.
 * Pure data: no telemetry import, so a stripped build pays for a Map and nothing else.
 */

/** Counts and byte sizes, keyed by attribute suffix (`entries`, `bytes`, …). */
export type MapMemoryReport = Readonly<Record<string, number>>;
export type MapMemoryReporter = () => MapMemoryReport;

const reporters = new Map<MapMemoryReporter, string>();

/** Register `reporter` under `owner` (`tiles`, `regions`, …). Returns the unregister function. */
export function registerMapMemory(owner: string, reporter: MapMemoryReporter): () => void {
  reporters.set(reporter, owner);
  return () => {
    reporters.delete(reporter);
  };
}

/**
 * Every registered reporter's numbers, as `map.<owner>.<key>` attributes, plus `map.mounted` (how
 * many reporters answered). A reporter that throws is counted in `map.reporter_errors` and skipped:
 * a diagnostic must not be the thing that fails.
 */
export function mapMemorySnapshot(): Record<string, number> {
  const out: Record<string, number> = { 'map.mounted': reporters.size };
  let errors = 0;
  for (const [reporter, owner] of reporters) {
    let report: MapMemoryReport;
    try {
      report = reporter();
    } catch {
      errors += 1;
      continue;
    }
    for (const [key, value] of Object.entries(report)) {
      if (!Number.isFinite(value)) continue;
      const attr = `map.${owner}.${key}`;
      out[attr] = (out[attr] ?? 0) + value;
    }
  }
  if (errors > 0) out['map.reporter_errors'] = errors;
  return out;
}

/**
 * Bytes behind every typed array reachable one or two levels into `value`, counting each
 * underlying buffer once (`seen`). Decoded tiles are typed-array views into one native buffer per
 * tile, so summing views would count that buffer once per section.
 */
export function typedArrayBytes(value: unknown, seen: Set<ArrayBufferLike>, depth = 2): number {
  if (value === null || typeof value !== 'object') return 0;
  if (ArrayBuffer.isView(value)) {
    if (seen.has(value.buffer)) return 0;
    seen.add(value.buffer);
    return value.buffer.byteLength;
  }
  if (depth === 0 || Array.isArray(value)) return 0;
  let total = 0;
  for (const child of Object.values(value)) total += typedArrayBytes(child, seen, depth - 1);
  return total;
}

/** RGBA bytes of a raster image, for anything with Skia's `width()`/`height()`. */
export function imageBytes(
  image: { width(): number; height(): number } | null | undefined
): number {
  if (!image) return 0;
  try {
    return image.width() * image.height() * 4;
  } catch {
    // A disposed wrapper throws; it holds nothing.
    return 0;
  }
}

/** Test seam. */
export function resetMapMemoryForTesting(): void {
  reporters.clear();
}
