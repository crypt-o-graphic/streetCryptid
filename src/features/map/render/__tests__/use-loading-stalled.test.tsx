import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import type { PendingLoad } from '../../hooks/use-map-engine';
import { LOADING_STALL_MS, useLoadingStalled } from '../use-loading-stalled';

function Probe({ pending }: { pending: PendingLoad | null }) {
  return useLoadingStalled(pending) ? 'stalled' : 'moving';
}

const load = (loaded: number, minX = 0): PendingLoad => ({
  rect: { minX, minY: 0, maxX: minX + 1, maxY: 1 },
  loaded,
  total: 9,
});

let renderer: ReactTestRenderer;
const show = (pending: PendingLoad | null) =>
  act(() => {
    if (renderer) renderer.update(<Probe pending={pending} />);
    else renderer = create(<Probe pending={pending} />);
  });
const grid = () => renderer.toJSON();
const wait = (ms: number) => act(() => void jest.advanceTimersByTime(ms));

beforeEach(() => {
  jest.useFakeTimers();
  renderer = undefined as unknown as ReactTestRenderer;
});
afterEach(() => {
  act(() => renderer.unmount());
  jest.useRealTimers();
});

it('stalls once nothing has landed for long enough, and each tile starts the wait again', () => {
  show(load(0));
  wait(LOADING_STALL_MS - 1);
  show(load(1));
  wait(LOADING_STALL_MS - 1);
  expect(grid()).toBe('moving');
  wait(1);
  expect(grid()).toBe('stalled');
  show(load(2));
  expect(grid()).toBe('moving');
});

it('does not take a retry that counts from nought again for progress', () => {
  show(load(5));
  wait(LOADING_STALL_MS / 2);
  show(load(0));
  show(load(5));
  wait(LOADING_STALL_MS / 2);
  expect(grid()).toBe('stalled');
  show(load(0));
  show(load(5));
  expect(grid()).toBe('stalled');
});

it('starts over for new ground, and is clear when nothing is loading', () => {
  show(load(5));
  wait(LOADING_STALL_MS);
  expect(grid()).toBe('stalled');
  show(load(0, 3));
  expect(grid()).toBe('moving');
  wait(LOADING_STALL_MS);
  show(null);
  expect(grid()).toBe('moving');
  wait(LOADING_STALL_MS);
  expect(grid()).toBe('moving');
});
