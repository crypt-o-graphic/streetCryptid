import { useSyncExternalStore } from 'react';
import { AppState, type AppStateStatus, type NativeEventSubscription } from 'react-native';

/**
 * Whether the map should be unmounted right now, to give its memory back while nobody can see it.
 *
 * ## Why this exists
 * On 2026-12-01..03 iPhone 84f86b144a (v4.13.0) was killed for memory pressure 7-11 times a day
 * (MetricKit `bg_exit_memory_pressure`) while its own limit had ~2.8 GB to spare: the memory
 * warning arrived at a 514 MB footprint. That is the PHONE running short, and jetsam then takes
 * the biggest background process first. Opening the map took the process from 430 MB to 1.13 GB
 * (`process.footprint`), of which the map's caches, the Hermes heap and Rust account for ~200 MB
 * (`map.memory`); going off screen gave back only ~200 MB, because the map stayed mounted —
 * its Skia surface, its region bitmaps and its tile cache — for as long as the process lived.
 * A killed process stops sharing until something relaunches it, which on a parked phone can be
 * most of a day.
 *
 * ## The rule
 * Released after {@link MAP_RELEASE_AFTER_MS} continuously in the background, or at once on a
 * memory warning while in the background. Anything other than `'background'` (an `'inactive'`
 * app switcher or permission alert included, see `useIsAppActive`) brings it back. The delay is
 * what keeps a quick app switch from costing a remount: a remount is a new engine and empty
 * caches, and it reopens on the user (or the focused friend) rather than where they had panned —
 * the same thing a jetsam-and-relaunch gives them today, at a fraction of the cost.
 *
 * ## Why 20 s, and why it needs native help
 * A parked iPhone is SUSPENDED within seconds of going off screen (84f86b144a, 2026-12-02: the 15 s
 * `background_settled` sample never came, and the native pulse stopped every time it parked), and a
 * suspended process runs no JS timer — the release would wait for the next wake, while jetsam picks
 * suspended processes first. So iOS's `ProcessFootprintSampler` holds the process awake under a
 * background task for 25 s after it leaves the screen, which this delay must fit inside, and then
 * samples `process.footprint{trigger=released}`. Lengthen one, lengthen the other. Memory warnings
 * help less than they sound: a suspended process gets none (one in three days, beside 7-11 kills a day).
 *
 * A module-level store, not a hook's own state, so `map.memory` (`map-memory-probe.ts`) can
 * sample the moment of release without the map importing telemetry.
 */
export const MAP_RELEASE_AFTER_MS = 20_000;

let released = false;
const listeners = new Set<() => void>();
let subscriptions: NativeEventSubscription[] | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;

function set(next: boolean): void {
  if (released === next) return;
  released = next;
  for (const listener of [...listeners]) listener();
}

function clearTimer(): void {
  if (timer) clearTimeout(timer);
  timer = null;
}

function armTimer(): void {
  if (timer || released) return;
  timer = setTimeout(() => {
    timer = null;
    if (AppState.currentState === 'background') set(true);
  }, MAP_RELEASE_AFTER_MS);
}

function onChange(state: AppStateStatus): void {
  if (state === 'background') {
    armTimer();
  } else {
    clearTimer();
    set(false);
  }
}

function ensureWatching(): void {
  if (subscriptions) return;
  subscriptions = [
    AppState.addEventListener('change', onChange),
    AppState.addEventListener('memoryWarning', () => {
      if (AppState.currentState !== 'background') return;
      clearTimer();
      set(true);
    }),
  ];
  // Mounted in the background (an Android hand-off, a test): the clock starts now.
  if (AppState.currentState === 'background') armTimer();
}

/** Listen for the release state changing. Starts watching `AppState` on first use. */
export function subscribeMapRelease(listener: () => void): () => void {
  ensureWatching();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function isMapReleased(): boolean {
  return released;
}

/** True while the map should stay unmounted. */
export function useMapReleased(): boolean {
  return useSyncExternalStore(subscribeMapRelease, isMapReleased);
}

/** Test seam. */
export function resetMapReleaseForTesting(): void {
  clearTimer();
  subscriptions?.forEach((sub) => sub.remove());
  subscriptions = null;
  listeners.clear();
  released = false;
}
