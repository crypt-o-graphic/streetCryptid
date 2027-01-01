/**
 * Whether the positions on screen are still from before this open, with the newest on their way.
 *
 * ## Why this exists
 * Opening the app used to draw what was on disk, re-aged against the clock, and then correct it:
 * friends read "out of contact" at places they had left, for the seconds a pull took. The node's
 * full pull is the wrong thing to wait for (p50 2.7 s, p90 25 s over the 72 h to 2026-12-15: it ends
 * on friends' phones asleep in a pocket), but the stash answers for every friend in one request at
 * the start of it, in 0.2-0.4 s (p90 under 1 s). The node says when that has landed
 * (`LocationSharingService.onCaughtUp`), and that is what this waits for.
 *
 * ## The rules
 * - A hold begins at launch, and on coming back after {@link CATCH_UP_AFTER_AWAY_MS} or more away.
 *   A quick app switch leaves everything as it was.
 * - Each friend is held alone. One whose newest position has been read in is shown at once, while
 *   the rest still wait; the stash's answer is what settles everyone, including the friends for
 *   whom there was nothing new.
 * - It ends when the friends' newest positions AND our own are in. Our own is only worth
 *   {@link CATCH_UP_SELF_WAIT_MS}: a parked phone's GPS can take seconds to say "still here".
 *   Until then no friend is shown either, because a distance is measured from us.
 * - It ends by {@link CATCH_UP_MAX_MS} whatever happens. Only the roster's words wait: the map is
 *   drawn from disk meanwhile.
 * - A pull that began before the app left says nothing about now, however recently it ended: iOS
 *   freezes one mid-flight and it fails, or lands, the moment the app is back.
 * - Off screen no clock runs. Leaving during a hold restarts it on the way back.
 * - A mount on screen is a way back too. Android destroys the activity and keeps the process, and
 *   the next one reports `active` before the provider it mounts is listening. On 2026-12-31 a
 *   Pixel 10 was left 0.9 s into a hold; the next two openings never heard `active`, no clock ran,
 *   and the friends list shimmered until the app was backgrounded and reopened.
 */
/**
 * Longer than the node ever takes to say the stash has answered or will not (`STASH_FIRST_BUDGET`,
 * 8 s), plus reading the answer in, so what ends a hold is news and not this clock. It was 3 s, and
 * over the week to 2027-01-01 that gave up on 31 of 183 opens, showing old positions as current;
 * 28 of the 31 had everyone's newest within 10 s.
 */
export const CATCH_UP_MAX_MS = 12_000;
export const CATCH_UP_SELF_WAIT_MS = 1_000;
/** How long the camera may still be corrected to our own position, which is not worth the above. */
export const CATCH_UP_SELF_MAX_MS = 3_000;
/** The same 20 s after which the map itself unmounts off screen (`map-release.ts`). */
export const CATCH_UP_AFTER_AWAY_MS = 20_000;

export type CatchUpTrigger = 'launch' | 'resume';
/** `current`: the newest positions are in. `timeout`: shown anyway. */
export type CatchUpOutcome = 'current' | 'timeout' | 'no-friends' | 'unavailable';

export interface CatchUpReport {
  readonly trigger: CatchUpTrigger;
  readonly outcome: CatchUpOutcome;
  readonly waitMs: number;
  readonly friendsIn: boolean;
  readonly selfIn: boolean;
  /** Friends shown before the hold ended, because their own newest position had been read in. */
  readonly friendsEarly: number;
}

/** What a screen draws from. A new object on every change, and only then. */
export interface CatchUpState {
  readonly holding: boolean;
  /** During a hold, the friends whose newest positions are on screen already. */
  readonly current: ReadonlySet<string>;
  /** Our own position is still the one from before, and a read of it is on its way. */
  readonly selfPending: boolean;
}

const NOBODY: ReadonlySet<string> = new Set();

type Timer = ReturnType<typeof setTimeout>;

export class CatchUpGate {
  /** True from construction, so the first frame already says so. */
  private holding = true;
  private started = false;
  private trigger: CatchUpTrigger = 'launch';
  private heldSince = 0;
  private friendsIn = false;
  private selfIn = false;
  /** {@link CATCH_UP_SELF_WAIT_MS} is up: friends are shown without our own position. */
  private selfWaitOver = false;
  private selfGivenUp = false;
  private arrived = new Set<string>();
  private state: CatchUpState = { holding: true, current: NOBODY, selfPending: true };
  /** When the app last left the screen; null while it is on it. */
  private leftAt: number | null = null;
  /** Pulls that began at or before this are not news. */
  private staleUntil = Number.NEGATIVE_INFINITY;
  private timers: Timer[] = [];
  private readonly listeners = new Set<() => void>();

  constructor(private readonly onRelease?: (report: CatchUpReport) => void) {}

  readonly isHolding = (): boolean => this.holding;

  /** Stable between changes, for `useSyncExternalStore`. */
  readonly getState = (): CatchUpState => this.state;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /**
   * The provider mounted. The first time begins the launch hold; a remount must not start that
   * again, but one on screen after the app had left it is a return, and answers as `returned` does.
   */
  start(onScreen: boolean): number | null {
    if (this.started) return onScreen ? this.returned() : null;
    this.started = true;
    if (onScreen) this.hold('launch');
    else this.leftAt = Date.now();
    return null;
  }

  /** The app left the screen. */
  left(): void {
    if (this.leftAt !== null) return;
    this.leftAt = Date.now();
    this.clearTimers();
  }

  /**
   * The app is back on screen. Returns when it left if a hold began, which is the caller's cue to
   * fetch; null if the map may be shown as it is.
   */
  returned(): number | null {
    const leftAt = this.leftAt;
    if (leftAt === null) return null;
    this.leftAt = null;
    if (!this.holding && Date.now() - leftAt < CATCH_UP_AFTER_AWAY_MS) return null;
    this.staleUntil = leftAt;
    this.hold('resume');
    return leftAt;
  }

  /** A pull that began at `pullStartedAt` has put friends' newest positions on screen. */
  friendsCurrent(pullStartedAt: number): void {
    if (!this.isOpenHold() || pullStartedAt <= this.staleUntil) return;
    this.friendsIn = true;
    this.releaseIfCurrent();
  }

  /** These friends' newest positions, heard of at `heardAt`, are on screen. */
  friendsArrived(friendIds: readonly string[], heardAt: number): void {
    if (!this.isOpenHold() || heardAt <= this.staleUntil) return;
    for (const id of friendIds) this.arrived.add(id);
    this.publish();
  }

  /** Our own position was read, or could not be. */
  selfSettled(readStartedAt: number): void {
    if (!this.isOpenHold() || readStartedAt <= this.staleUntil) return;
    this.selfIn = true;
    this.releaseIfCurrent();
    if (this.holding) this.publish();
  }

  /** There is nothing to wait for. */
  release(outcome: CatchUpOutcome): void {
    if (!this.holding) return;
    this.clearTimers();
    const friendsEarly = this.state.current.size;
    this.holding = false;
    this.publish();
    this.onRelease?.({
      trigger: this.trigger,
      outcome,
      waitMs: Date.now() - this.heldSince,
      friendsIn: this.friendsIn,
      selfIn: this.selfIn,
      friendsEarly,
    });
  }

  private isOpenHold(): boolean {
    return this.holding && this.leftAt === null;
  }

  private hold(trigger: CatchUpTrigger): void {
    this.clearTimers();
    this.trigger = trigger;
    this.heldSince = Date.now();
    this.friendsIn = false;
    this.selfIn = false;
    this.selfWaitOver = false;
    this.selfGivenUp = false;
    this.arrived = new Set();
    this.timers = [
      setTimeout(() => {
        this.selfWaitOver = true;
        this.releaseIfCurrent();
        if (this.holding) this.publish();
      }, CATCH_UP_SELF_WAIT_MS),
      setTimeout(() => {
        this.selfGivenUp = true;
        this.publish();
      }, CATCH_UP_SELF_MAX_MS),
      setTimeout(() => this.release('timeout'), CATCH_UP_MAX_MS),
    ];
    this.holding = true;
    this.publish();
  }

  private releaseIfCurrent(): void {
    if (this.friendsIn && (this.selfIn || this.selfWaitOver)) this.release('current');
  }

  private clearTimers(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers = [];
  }

  /** Rebuild {@link state} and tell the screen, if anything it draws from moved. */
  private publish(): void {
    const showable = this.holding && (this.selfIn || this.selfWaitOver) && this.arrived.size > 0;
    const last = this.state;
    const next: CatchUpState = {
      holding: this.holding,
      current: !showable
        ? NOBODY
        : last.current.size === this.arrived.size
          ? last.current
          : new Set(this.arrived),
      selfPending: this.holding && !this.selfIn && !this.selfGivenUp,
    };
    if (
      next.holding === last.holding &&
      next.current === last.current &&
      next.selfPending === last.selfPending
    ) {
      return;
    }
    this.state = next;
    for (const listener of [...this.listeners]) listener();
  }
}
