import { AppState } from 'react-native';

import { getTelemetry } from '@/features/dev/telemetry';

import { processCpuMs } from './idle-cost';
import { mapMemorySnapshot } from './map-memory';
import { isMapReleased, subscribeMapRelease } from './map-release';

/**
 * `map.memory`: what the map and the JS heap hold, at the moments a memory kill is decided.
 *
 * The JS twin of iOS's `process.footprint` (`ProcessFootprintSampler.swift`), sampled at the same
 * moments so the two line up: going off screen (`background`), 15 s later still off screen
 * (`background_settled`, what going off screen gave back), coming back (`foreground`), a memory
 * warning (`memory_warning`), every five minutes while on screen (`pulse`), and a few seconds after
 * the map unmounted off screen (`map_released`, `map-release.ts`: what the release gave back). Nothing ticks off
 * screen except the one settle timer: a backgrounded iPhone keeps every JS timer it had running,
 * and that has cost this app its CPU budget before (see AGENTS.md).
 *
 * The numbers come from the caches themselves (`map-memory.ts`) and from Hermes'
 * `getInstrumentedStats`; see `infra/otel/README.md` for how to read them against the footprint.
 */

const PULSE_INTERVAL_MS = 5 * 60 * 1000;
const SETTLE_DELAY_MS = 15_000;
/** Long enough for the unmount's commit and disposals to have happened. */
const RELEASED_DELAY_MS = 5_000;

type Trigger =
  'pulse' | 'background' | 'background_settled' | 'foreground' | 'memory_warning' | 'map_released';

interface HermesStats {
  readonly js_heapSize?: number;
  readonly js_allocatedBytes?: number;
  readonly js_mallocSizeEstimate?: number;
  readonly js_vaSize?: number;
  readonly js_numGCs?: number;
}

export interface MapMemoryProbeOptions {
  /** Test seam: where the attributes go instead of a span. */
  record?(trigger: Trigger, attributes: Record<string, number | string>): void;
  /** Test seam for `HermesInternal.getInstrumentedStats`. */
  hermesStats?(): HermesStats | undefined;
}

let running: (() => void) | null = null;

/** The Hermes heap, when this runtime is Hermes; `{}` otherwise (web, Jest). */
function hermesAttributes(stats: HermesStats | undefined): Record<string, number> {
  if (!stats) return {};
  const out: Record<string, number> = {};
  const add = (key: string, value: number | undefined) => {
    if (typeof value === 'number' && Number.isFinite(value)) out[key] = value;
  };
  add('hermes.heap_bytes', stats.js_heapSize);
  add('hermes.allocated_bytes', stats.js_allocatedBytes);
  add('hermes.malloc_estimate_bytes', stats.js_mallocSizeEstimate);
  add('hermes.va_bytes', stats.js_vaSize);
  add('hermes.gcs', stats.js_numGCs);
  return out;
}

/** CPU the process has used since it started: the difference of two records is what it cost. */
function cpuAttributes(): Record<string, number> {
  const ms = processCpuMs();
  return ms === undefined ? {} : { 'cpu.process_ms': Math.round(ms) };
}

function defaultHermesStats(): HermesStats | undefined {
  const hermes = (globalThis as { HermesInternal?: { getInstrumentedStats?: () => HermesStats } })
    .HermesInternal;
  try {
    return hermes?.getInstrumentedStats?.();
  } catch {
    return undefined;
  }
}

/** Start the probe. Returns a stop function; calling twice is a no-op that returns the first. */
export function startMapMemoryProbe(options: MapMemoryProbeOptions = {}): () => void {
  if (running) return running;
  const hermesStats = options.hermesStats ?? defaultHermesStats;
  const record =
    options.record ??
    ((trigger: Trigger, attributes: Record<string, number | string>) => {
      const telemetry = getTelemetry();
      telemetry.startSpan('map.memory', { attributes }).end();
      // Off screen and under pressure are when the process may not get another chance: persist
      // the span (and ship it if it can) now.
      if (trigger !== 'pulse' && trigger !== 'foreground') void telemetry.flush();
    });

  const sample = (trigger: Trigger): void => {
    try {
      record(trigger, {
        'memory.trigger': trigger,
        'memory.app_state': AppState.currentState ?? 'unknown',
        ...mapMemorySnapshot(),
        ...hermesAttributes(hermesStats()),
        ...cpuAttributes(),
      });
    } catch {
      // A diagnostic must never be the thing that fails.
    }
  };

  let settle: ReturnType<typeof setTimeout> | null = null;
  let pulse: ReturnType<typeof setInterval> | null = null;
  const startPulse = () => {
    if (pulse) return;
    pulse = setInterval(() => sample('pulse'), PULSE_INTERVAL_MS);
  };
  const stopPulse = () => {
    if (pulse) clearInterval(pulse);
    pulse = null;
  };
  const clearSettle = () => {
    if (settle) clearTimeout(settle);
    settle = null;
  };

  let last: string | null = AppState.currentState ?? null;
  if (last === 'active') startPulse();
  const change = AppState.addEventListener('change', (state) => {
    const before = last;
    last = state;
    if (state === 'background' && before !== 'background') {
      stopPulse();
      sample('background');
      clearSettle();
      settle = setTimeout(() => {
        settle = null;
        if (AppState.currentState === 'background') sample('background_settled');
      }, SETTLE_DELAY_MS);
    } else if (state === 'active') {
      clearSettle();
      if (before === 'background') sample('foreground');
      startPulse();
    }
  });
  const warning = AppState.addEventListener('memoryWarning', () => sample('memory_warning'));
  let releasedTimer: ReturnType<typeof setTimeout> | null = null;
  const clearReleased = () => {
    if (releasedTimer) clearTimeout(releasedTimer);
    releasedTimer = null;
  };
  const stopRelease = subscribeMapRelease(() => {
    clearReleased();
    if (!isMapReleased()) return;
    releasedTimer = setTimeout(() => {
      releasedTimer = null;
      if (isMapReleased()) sample('map_released');
    }, RELEASED_DELAY_MS);
  });

  running = () => {
    stopPulse();
    clearSettle();
    clearReleased();
    change.remove();
    warning.remove();
    stopRelease();
    running = null;
  };
  return running;
}

/** Test seam. */
export function resetMapMemoryProbeForTesting(): void {
  running?.();
  running = null;
}
