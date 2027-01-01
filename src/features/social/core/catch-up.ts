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
 * - It ends when the friends' newest positions AND our own are in. Our own is only worth
 *   {@link CATCH_UP_SELF_WAIT_MS}: a parked phone's GPS can take seconds to say "still here".
 * - It always ends by {@link CATCH_UP_MAX_MS}. Nothing on the network may keep someone from a map
 *   that can be drawn from disk (AGENTS.md, "Startup and the pairing poll are state machines").
 * - A pull that began before the app left says nothing about now, however recently it ended: iOS
 *   freezes one mid-flight and it fails, or lands, the moment the app is back.
 * - Off screen no clock runs. Leaving during a hold restarts it on the way back.
 * - A mount on screen is a way back too. Android destroys the activity and keeps the process, and
 *   the next one reports `active` before the provider it mounts is listening. On 2026-12-31 a
 *   Pixel 10 was left 0.9 s into a hold; the next two openings never heard `active`, no clock ran,
 *   and the friends list shimmered until the app was backgrounded and reopened.
 */
export const CATCH_UP_MAX_MS = 3_000;
export const CATCH_UP_SELF_WAIT_MS = 1_000;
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
}

type Timer = ReturnType<typeof setTimeout>;

export class CatchUpGate {
  /** True from construction, so the first frame already says so. */
  private holding = true;
  private started = false;
  private trigger: CatchUpTrigger = 'launch';
  private heldSince = 0;
  private friendsIn = false;
  private selfIn = false;
  /** When the app last left the screen; null while it is on it. */
  private leftAt: number | null = null;
  /** Pulls that began at or before this are not news. */
  private staleUntil = Number.NEGATIVE_INFINITY;
  private timers: Timer[] = [];
  private readonly listeners = new Set<() => void>();

  constructor(private readonly onRelease?: (report: CatchUpReport) => void) {}

  readonly isHolding = (): boolean => this.holding;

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

  /** Our own position was read, or could not be. */
  selfSettled(readStartedAt: number): void {
    if (!this.isOpenHold() || readStartedAt <= this.staleUntil) return;
    this.selfIn = true;
    this.releaseIfCurrent();
  }

  /** There is nothing to wait for. */
  release(outcome: CatchUpOutcome): void {
    if (!this.holding) return;
    this.clearTimers();
    this.holding = false;
    this.notify();
    this.onRelease?.({
      trigger: this.trigger,
      outcome,
      waitMs: Date.now() - this.heldSince,
      friendsIn: this.friendsIn,
      selfIn: this.selfIn,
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
    this.timers = [
      setTimeout(() => this.releaseIfCurrent(true), CATCH_UP_SELF_WAIT_MS),
      setTimeout(() => this.release('timeout'), CATCH_UP_MAX_MS),
    ];
    if (!this.holding) {
      this.holding = true;
      this.notify();
    }
  }

  private releaseIfCurrent(
    selfWaitOver = Date.now() - this.heldSince >= CATCH_UP_SELF_WAIT_MS
  ): void {
    if (this.friendsIn && (this.selfIn || selfWaitOver)) this.release('current');
  }

  private clearTimers(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers = [];
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener();
  }
}
