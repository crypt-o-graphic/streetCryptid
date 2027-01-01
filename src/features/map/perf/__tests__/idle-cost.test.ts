import { IDLE_SETTLE_MS, IDLE_WINDOW_MS, IdleCostMeter } from '../idle-cost';

let cpu: number | undefined = 0;
const meter = () => new IdleCostMeter({ cpuMs: () => cpu, now: () => Date.now() });

beforeEach(() => {
  jest.useFakeTimers();
  cpu = 0;
});
afterEach(() => jest.useRealTimers());

it('measures one window after the map has settled, and no more until it moves', () => {
  const m = meter();
  m.setResting(true);
  cpu = 5_000; // settling is not idling
  jest.advanceTimersByTime(IDLE_SETTLE_MS);
  cpu = 6_650;
  jest.advanceTimersByTime(IDLE_WINDOW_MS);
  const first = { windows: 1, cpu_ms: 1650, wall_ms: IDLE_WINDOW_MS };
  expect(m.report()).toEqual({ ...first, core_pct_max: 16.5 });
  jest.advanceTimersByTime(10 * IDLE_WINDOW_MS);
  expect(m.report()).toEqual({ ...first, core_pct_max: 0 });
  m.moved();
  jest.advanceTimersByTime(IDLE_SETTLE_MS + IDLE_WINDOW_MS);
  expect(m.report()).toMatchObject({ windows: 2, cpu_ms: 1650 });
  expect(jest.getTimerCount()).toBe(0);
});

it('throws away a window something moved in, and measures nothing while not at rest', () => {
  const m = meter();
  m.setResting(true);
  jest.advanceTimersByTime(IDLE_SETTLE_MS + IDLE_WINDOW_MS - 1);
  m.setResting(false);
  m.moved();
  expect(jest.getTimerCount()).toBe(0);
  expect(m.report().windows).toBe(0);
});

it('does not count a window the phone was asleep in', () => {
  const m = meter();
  m.setResting(true);
  jest.advanceTimersByTime(IDLE_SETTLE_MS);
  // Suspended half way: the clock runs on, the timer does not, and it fires late on waking.
  jest.advanceTimersByTime(IDLE_WINDOW_MS / 2);
  jest.setSystemTime(Date.now() + 60 * IDLE_WINDOW_MS);
  cpu = 200;
  jest.advanceTimersByTime(IDLE_WINDOW_MS / 2);
  expect(m.report()).toMatchObject({ windows: 0, wall_ms: 0 });
});

it('reports no windows on a binary that cannot read the clock', () => {
  cpu = undefined;
  const m = meter();
  m.setResting(true);
  jest.advanceTimersByTime(IDLE_SETTLE_MS + IDLE_WINDOW_MS);
  expect(m.report().windows).toBe(0);
});
