import {
  CATCH_UP_AFTER_AWAY_MS,
  CATCH_UP_MAX_MS,
  CATCH_UP_SELF_MAX_MS,
  CATCH_UP_SELF_WAIT_MS,
  CatchUpGate,
  type CatchUpReport,
} from '../catch-up';

describe('CatchUpGate', () => {
  let reports: CatchUpReport[];
  let gate: CatchUpGate;

  beforeEach(() => {
    jest.useFakeTimers({ now: 1_000_000 });
    reports = [];
    gate = new CatchUpGate((report) => reports.push(report));
  });
  afterEach(() => jest.useRealTimers());

  /** A launch that has been caught up, with the app on screen. */
  function open(): void {
    gate.start(true);
    gate.release('current');
    reports = [];
  }
  function away(ms: number): number | null {
    gate.left();
    jest.advanceTimersByTime(ms);
    return gate.returned();
  }

  it('covers the first frame, and lifts once both halves are in', () => {
    expect(gate.isHolding()).toBe(true);
    gate.start(true);
    jest.advanceTimersByTime(300);
    gate.friendsCurrent(Date.now());
    expect(gate.isHolding()).toBe(true);
    gate.selfSettled(Date.now());
    expect(gate.isHolding()).toBe(false);
    expect(reports).toEqual([
      {
        trigger: 'launch',
        outcome: 'current',
        waitMs: 300,
        friendsIn: true,
        selfIn: true,
        friendsEarly: 0,
      },
    ]);
  });

  it('stops waiting for our own position long before it stops waiting for friends', () => {
    gate.start(true);
    gate.friendsCurrent(Date.now());
    jest.advanceTimersByTime(CATCH_UP_SELF_WAIT_MS);
    expect(reports).toMatchObject([{ outcome: 'current', selfIn: false }]);
  });

  it('lifts at once when friends land after the wait for our own position is over', () => {
    gate.start(true);
    jest.advanceTimersByTime(CATCH_UP_SELF_WAIT_MS + 1);
    expect(gate.isHolding()).toBe(true);
    gate.friendsCurrent(Date.now());
    expect(gate.isHolding()).toBe(false);
  });

  it('never holds past the limit, whatever the network does', () => {
    gate.start(true);
    jest.advanceTimersByTime(CATCH_UP_MAX_MS);
    expect(gate.isHolding()).toBe(false);
    expect(reports).toMatchObject([{ outcome: 'timeout', waitMs: CATCH_UP_MAX_MS }]);
  });

  it('leaves a quick app switch alone', () => {
    open();
    expect(away(CATCH_UP_AFTER_AWAY_MS - 1)).toBeNull();
    expect(gate.isHolding()).toBe(false);
  });

  it('holds again after a real absence, once', () => {
    open();
    const left = Date.now();
    expect(away(CATCH_UP_AFTER_AWAY_MS)).toBe(left);
    expect(gate.isHolding()).toBe(true);
    // iOS reports `inactive` and then `active`.
    expect(gate.returned()).toBeNull();
  });

  it('does not take a pull from before the absence for news', () => {
    open();
    const before = Date.now();
    away(60_000);
    gate.selfSettled(Date.now());
    gate.friendsCurrent(before);
    expect(gate.isHolding()).toBe(true);
    gate.friendsCurrent(Date.now());
    expect(gate.isHolding()).toBe(false);
    expect(reports).toMatchObject([{ trigger: 'resume', outcome: 'current' }]);
  });

  it('runs no clock off screen, and starts over on the way back', () => {
    gate.start(true);
    jest.advanceTimersByTime(CATCH_UP_MAX_MS - 1);
    expect(away(5_000)).not.toBeNull();
    expect(gate.isHolding()).toBe(true);
    jest.advanceTimersByTime(CATCH_UP_MAX_MS - 1);
    expect(gate.isHolding()).toBe(true);
    jest.advanceTimersByTime(1);
    expect(gate.isHolding()).toBe(false);
  });

  it('waits for the screen when launched without one', () => {
    gate.start(false);
    jest.advanceTimersByTime(60_000);
    expect(gate.isHolding()).toBe(true);
    expect(gate.returned()).not.toBeNull();
    jest.advanceTimersByTime(CATCH_UP_MAX_MS);
    expect(gate.isHolding()).toBe(false);
  });

  it('does not cover a map in use when the provider remounts', () => {
    open();
    gate.start(true);
    expect(gate.isHolding()).toBe(false);
  });

  // Android: the activity is destroyed, the process is not, and the next activity's `active` fires
  // before the provider it mounts has subscribed. 2026-12-31, Pixel 10.
  it('takes a mount on screen for the return nobody heard', () => {
    open();
    away(60_000);
    jest.advanceTimersByTime(900);
    gate.left();
    const left = Date.now();
    jest.advanceTimersByTime(12 * 3_600_000);
    expect(gate.start(true)).toBe(left);
    jest.advanceTimersByTime(CATCH_UP_MAX_MS);
    expect(gate.isHolding()).toBe(false);
    expect(reports).toMatchObject([{ trigger: 'resume', outcome: 'timeout' }]);
  });

  it('holds for a mount on screen after a real absence, and not after a quick one', () => {
    open();
    gate.left();
    jest.advanceTimersByTime(CATCH_UP_AFTER_AWAY_MS - 1);
    expect(gate.start(true)).toBeNull();
    expect(gate.isHolding()).toBe(false);
    gate.left();
    jest.advanceTimersByTime(CATCH_UP_AFTER_AWAY_MS);
    expect(gate.start(true)).not.toBeNull();
    expect(gate.isHolding()).toBe(true);
  });

  it('keeps waiting for the screen when it remounts off it', () => {
    open();
    gate.left();
    jest.advanceTimersByTime(60_000);
    expect(gate.start(false)).toBeNull();
    expect(gate.returned()).not.toBeNull();
  });

  it('shows each friend as theirs comes in, and goes on holding for the rest', () => {
    gate.start(true);
    gate.selfSettled(Date.now());
    jest.advanceTimersByTime(4_000);
    gate.friendsArrived(['ana'], Date.now());
    gate.friendsArrived(['ana', 'bo'], Date.now());
    expect(gate.getState()).toEqual({
      holding: true,
      current: new Set(['ana', 'bo']),
      selfPending: false,
    });
    gate.friendsCurrent(Date.now());
    expect(gate.getState()).toEqual({ holding: false, current: new Set(), selfPending: false });
    expect(reports).toMatchObject([{ outcome: 'current', waitMs: 4_000, friendsEarly: 2 }]);
  });

  it('shows nobody until distances can be measured from where we are, or the wait for it is up', () => {
    gate.start(true);
    gate.friendsArrived(['ana'], Date.now());
    expect(gate.getState().current.size).toBe(0);
    jest.advanceTimersByTime(CATCH_UP_SELF_WAIT_MS);
    expect(gate.getState().current).toEqual(new Set(['ana']));
  });

  it('forgets who was in when the app leaves and comes back', () => {
    gate.start(true);
    gate.selfSettled(Date.now());
    gate.friendsArrived(['ana'], Date.now());
    const before = Date.now();
    away(60_000);
    gate.selfSettled(Date.now());
    expect(gate.getState().current.size).toBe(0);
    gate.friendsArrived(['ana'], before);
    expect(gate.getState().current.size).toBe(0);
  });

  it('stops correcting the camera to our own position long before it stops waiting for friends', () => {
    gate.start(true);
    jest.advanceTimersByTime(CATCH_UP_SELF_MAX_MS - 1);
    expect(gate.getState().selfPending).toBe(true);
    jest.advanceTimersByTime(1);
    expect(gate.getState()).toMatchObject({ holding: true, selfPending: false });
  });

  it('hands out the same state until something changes', () => {
    gate.start(true);
    gate.selfSettled(Date.now());
    gate.friendsArrived(['ana'], Date.now());
    const state = gate.getState();
    const heard = jest.fn();
    gate.subscribe(heard);
    gate.friendsArrived(['ana'], Date.now());
    jest.advanceTimersByTime(CATCH_UP_SELF_MAX_MS);
    expect(gate.getState()).toBe(state);
    expect(heard).not.toHaveBeenCalled();
  });

  it('releases once and tells its subscribers', () => {
    const heard = jest.fn();
    gate.subscribe(heard);
    gate.start(true);
    gate.release('no-friends');
    gate.release('unavailable');
    expect(heard).toHaveBeenCalledTimes(1);
    expect(reports).toHaveLength(1);
  });
});
