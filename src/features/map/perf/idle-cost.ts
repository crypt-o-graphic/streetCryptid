/**
 * What the map costs while it is on screen and nobody touches it: `map.idle.*` on `map.memory`.
 *
 * On 2026-12-30 the map was reported to heat two phones, and nothing in the telemetry could say
 * whether it was the drawing (counted, `map.load.*`) or something that never stopped. It was both,
 * and the second half took a simulator and a profiler to find: figures hidden at every street zoom,
 * animating for ever.
 * Any loop left running shows up here as CPU in a window where there should be next to none.
 *
 * One window per rest: once the camera has been still, with nothing loading, for longer than any
 * animation on the map is allowed to run, the process's CPU clock is read twice. Any movement, new
 * region or trip off screen in between throws the window away. It is the whole process, so a sync
 * that lands in the window counts too: read the typical window, not one.
 */

/** Past the longest finite animation at street zoom (`PULSE_BEATS` in `you-locator.tsx`). */
export const IDLE_SETTLE_MS = 9_000;
export const IDLE_WINDOW_MS = 10_000;

export interface IdleCostClock {
  /** CPU the process has used, over every thread; undefined on a binary that cannot say. */
  cpuMs(): number | undefined;
  now(): number;
}

/** CPU milliseconds this process has used, or undefined on an older binary and off a phone. */
export function processCpuMs(): number | undefined {
  try {
    // Lazy for the same reason as `native-tile-store.ts`: map code also runs in plain scripts.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('iroh-location').tryGetIrohLocation() as {
      processCpuMs?(): number;
    } | null;
    return typeof mod?.processCpuMs === 'function' ? mod.processCpuMs() : undefined;
  } catch {
    return undefined;
  }
}

export class IdleCostMeter {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private enabled = false;
  private windows = 0;
  private cpu = 0;
  private wall = 0;
  private worst = 0;

  constructor(private readonly clock: IdleCostClock = { cpuMs: processCpuMs, now: Date.now }) {}

  /** The map is at rest (or no longer is: loading, off screen, unmounted). */
  setResting(resting: boolean): void {
    this.enabled = resting;
    this.moved();
  }

  /** Something moved: whatever was being measured was not idle. */
  moved(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = this.enabled ? setTimeout(() => this.open(), IDLE_SETTLE_MS) : null;
  }

  private open(): void {
    const cpu = this.clock.cpuMs();
    const at = this.clock.now();
    this.timer = null;
    if (cpu === undefined) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      const used = (this.clock.cpuMs() ?? cpu) - cpu;
      const wall = this.clock.now() - at;
      // A timer that ran late was in a suspended process: its wall time is not the map's.
      if (used < 0 || wall <= 0 || wall > 2 * IDLE_WINDOW_MS) return;
      this.windows += 1;
      this.cpu += used;
      this.wall += wall;
      this.worst = Math.max(this.worst, (100 * used) / wall);
    }, IDLE_WINDOW_MS);
  }

  /** Totals for this map, and the worst window since the last read as a share of one core. */
  report(): Record<string, number> {
    const out = {
      windows: this.windows,
      cpu_ms: Math.round(this.cpu),
      wall_ms: Math.round(this.wall),
      core_pct_max: Math.round(this.worst * 10) / 10,
    };
    this.worst = 0;
    return out;
  }
}
