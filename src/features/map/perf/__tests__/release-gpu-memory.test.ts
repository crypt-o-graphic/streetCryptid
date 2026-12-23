import { AppState, type AppStateStatus } from 'react-native';

import { MAP_RELEASE_AFTER_MS, resetMapReleaseForTesting } from '../map-release';
import {
  GPU_PURGE_DELAY_MS,
  JS_COLLECT_DELAY_MS,
  startGpuMemoryRelease,
} from '../release-gpu-memory';

jest.mock('@shopify/react-native-skia', () => ({ Skia: {} }));
jest.mock('react-native-worklets', () => ({ scheduleOnUI: (fn: () => void) => fn() }));

/** `ProcessFootprintSampler.releaseHold`: past it, a parked iPhone is suspended. */
const NATIVE_HOLD_MS = 25_000;

describe('startGpuMemoryRelease', () => {
  let change: (state: AppStateStatus) => void;

  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(AppState, 'addEventListener').mockImplementation(((
      event: string,
      listener: (state: AppStateStatus) => void
    ) => {
      if (event === 'change') {
        change = (state) => {
          (AppState as { currentState: AppStateStatus }).currentState = state;
          listener(state);
        };
      }
      return { remove: () => {} };
    }) as never);
    (AppState as { currentState: AppStateStatus }).currentState = 'active';
  });

  afterEach(() => {
    resetMapReleaseForTesting();
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  const recorder = () => {
    const ran: string[] = [];
    return {
      ran,
      steps: {
        collectUi: () => void ran.push('ui'),
        collectJs: () => void ran.push('js'),
        purgeGpu: () => void ran.push('gpu'),
      },
    };
  };

  // The UI runtime holds the unmounted map through its `runOnJS` callbacks, so a JS collection
  // before it frees nothing.
  it('collects the UI runtime, then JS, then the GPU, once and inside the native hold', () => {
    const { ran, steps } = recorder();
    const stop = startGpuMemoryRelease(steps);
    change('background');
    jest.advanceTimersByTime(MAP_RELEASE_AFTER_MS);
    expect(ran).toEqual([]);
    jest.advanceTimersByTime(GPU_PURGE_DELAY_MS);
    expect(ran).toEqual(['ui']);
    jest.advanceTimersByTime(60_000);
    expect(ran).toEqual(['ui', 'js', 'gpu']);
    expect(MAP_RELEASE_AFTER_MS + GPU_PURGE_DELAY_MS + JS_COLLECT_DELAY_MS).toBeLessThan(
      NATIVE_HOLD_MS
    );
    stop();
  });

  it.each([
    ['before it starts', 0, []],
    ['between the steps', GPU_PURGE_DELAY_MS, ['ui']],
  ])('stops when the app is back on screen %s', (_when, after, expected) => {
    const { ran, steps } = recorder();
    const stop = startGpuMemoryRelease(steps);
    change('background');
    jest.advanceTimersByTime(MAP_RELEASE_AFTER_MS + after);
    change('active');
    jest.advanceTimersByTime(60_000);
    expect(ran).toEqual(expected);
    stop();
  });

  it('does nothing where Skia has no purge (web, an older binary)', () => {
    const stop = startGpuMemoryRelease();
    change('background');
    expect(() => jest.advanceTimersByTime(60_000)).not.toThrow();
    stop();
  });
});
