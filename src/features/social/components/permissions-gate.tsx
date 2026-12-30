import { useEffect, useRef, useState, type PropsWithChildren } from 'react';
import { AppState, Linking, StyleSheet, View } from 'react-native';

import { getTelemetry } from '@/features/dev/telemetry';
import { useFootprints } from '@/features/map/hooks/use-footprints';
import { useTheme } from '@/hooks/use-theme';

import {
  pendingPermissionSteps,
  permissionJourney,
  permissionOutcome,
  projectedPermissionSteps,
  seedLegacyInstall,
  type PermissionContext,
  type PermissionOutcome,
  type PermissionStepId,
} from '../core/permission-steps';
import type { PersistentKV } from '../net/background/persistent-kv';
import {
  readPermissionAnswer,
  readPermissionFacts,
  requestPermissionStep,
} from '../net/permission-requests';
import {
  createPersistentKV,
  loadBackgroundReliabilityAsked,
  loadLocationDisclosureChoice,
  loadPermissionsAsked,
  saveBackgroundReliabilityAsked,
  saveLocationDisclosureChoice,
  savePermissionAsked,
} from '../net/persistence';
import { PermissionJourneyScreen } from '../screens/permissions-journey-screen';

type Run =
  | { phase: 'loading' }
  | { phase: 'done' }
  | {
      phase: 'asking';
      ctx: PermissionContext;
      /** The rows the run opened with, so one never vanishes when an answer drops it. */
      planned: readonly PermissionStepId[];
      /** This run's answers, for the collapsed rows. */
      outcomes: Partial<Record<PermissionStepId, PermissionOutcome>>;
      busy: boolean;
      /**
       * The open row's prompt was raised and may still be up. The row stays until the OS gives an
       * answer that is certain or the person presses Continue, which nobody can do with an alert in
       * the way; `granted` is what to record if they do.
       */
      waiting?: { readonly granted: boolean | undefined };
    };

/** How often an open row whose prompt may still be up asks the OS what was chosen. */
const ANSWER_POLL_MS = 1_000;
/** How long Continue waits for one last look before going with what is already known. */
const LAST_LOOK_MS = 1_500;

/** How an answer became final, for the span: did the request itself know, or did it return early? */
type SettledBy = 'request' | 'poll' | 'continue';

/**
 * Every OS permission the app needs, asked in one place before anything else can ask: one page,
 * one row per permission, opened in turn (`core/permission-steps.ts` decides which).
 *
 * It sits in front of `LocationSharingProvider` on purpose: node init used to request Bluetooth
 * and nearby devices the moment a profile existed, on top of whatever screen was up, and iOS raised
 * its Bluetooth and local-network alerts when the node first touched the radio or the LAN. With the
 * steps answered first, init's checks find the decisions already made and the BLE transport
 * attaches with its grant in place. Replaces `LocationDisclosureGate` (the location step is that
 * disclosure) and `BackgroundReliabilityGate` (the battery step).
 *
 * A failure to read anything opens the app: nothing here may stand between someone and the map.
 */
export function PermissionsGate({ children }: PropsWithChildren) {
  const [done, setDone] = useState(false);
  if (done) return children;
  return <PermissionSteps onDone={() => setDone(true)} />;
}

/**
 * The steps themselves. `replay` (Settings → Debug) runs every step that exists on this phone
 * again, as on a fresh install: nothing already asked or granted is skipped, and the answers are
 * saved like the first time. `saveLocationChoice` lets a replay route the location answer through
 * the mounted provider, which holds the disclosure in state.
 */
export function PermissionSteps({
  replay = false,
  onDone,
  saveLocationChoice,
}: {
  replay?: boolean;
  onDone: () => void;
  saveLocationChoice?: (accepted: boolean) => Promise<void>;
}) {
  const theme = useTheme();
  const [kv] = useState(createPersistentKV);
  const [run, setRun] = useState<Run>({ phase: 'loading' });
  const footprints = useFootprints();
  const inFlight = useRef(false);
  const finished = useRef(new Set<PermissionStepId>());

  useEffect(() => {
    let active = true;
    void (async () => {
      const ctx = replay ? await replayContext() : await loadContext(kv);
      if (!active) return;
      setRun(
        pendingPermissionSteps(ctx).length === 0
          ? { phase: 'done' }
          : {
              phase: 'asking',
              ctx,
              planned: projectedPermissionSteps(ctx),
              outcomes: {},
              busy: false,
            }
      );
    })().catch(() => {
      if (active) setRun({ phase: 'done' });
    });
    return () => {
      active = false;
    };
  }, [kv, replay]);

  // `onDone` must be idempotent: a caller re-rendering with a new one after the end calls it again.
  const over = run.phase === 'done';
  useEffect(() => {
    if (over) onDone();
  }, [over, onDone]);

  const asking = run.phase === 'asking' ? run : null;
  const step = asking ? pendingPermissionSteps(asking.ctx)[0] : undefined;

  /** The answer is final: record it, collapse the row and open the next. */
  async function settle(
    current: PermissionStepId,
    allow: boolean,
    granted: boolean | undefined,
    settledBy: SettledBy
  ) {
    // Once per step: a poll and a press of Continue can both arrive with an answer.
    if (!asking || finished.current.has(current)) return;
    finished.current.add(current);
    inFlight.current = true;
    setRun({ ...asking, busy: true });
    const { ctx } = asking;
    const disclosure = current === 'location' ? (allow ? 'accepted' : 'declined') : ctx.disclosure;
    // Recorded before moving on, and never awaited past a failure: a store that cannot write
    // costs a step asked twice on the next launch, never a stuck screen.
    await Promise.all([
      current === 'location' && disclosure !== null
        ? saveLocationChoice
          ? saveLocationChoice(allow)
          : saveLocationDisclosureChoice(kv, disclosure)
        : null,
      savePermissionAsked(kv, current),
      current === 'battery' ? saveBackgroundReliabilityAsked(kv) : null,
    ]).catch(() => undefined);
    record(current, allow, granted, settledBy, ctx.platform, replay);
    inFlight.current = false;

    const next: PermissionContext = {
      ...ctx,
      disclosure,
      asked: new Set([...ctx.asked, current]),
      recorded: true,
      granted: { ...ctx.granted, [current]: granted ?? ctx.granted[current] },
    };
    setRun(
      pendingPermissionSteps(next).length === 0
        ? { phase: 'done' }
        : {
            ...asking,
            ctx: next,
            outcomes: { ...asking.outcomes, [current]: permissionOutcome(allow, granted) },
            busy: false,
            waiting: undefined,
          }
    );
  }

  async function answer(current: PermissionStepId, allow: boolean) {
    if (inFlight.current || !asking) return;
    if (asking.waiting) {
      setRun({ ...asking, busy: true });
      const last = await Promise.race([
        readPermissionAnswer(current),
        new Promise<undefined>((resolve) => setTimeout(resolve, LAST_LOOK_MS)),
      ]);
      await settle(current, true, last ?? asking.waiting.granted, 'continue');
      return;
    }
    if (!allow) {
      await settle(current, false, undefined, 'request');
      return;
    }
    inFlight.current = true;
    setRun({ ...asking, busy: true });
    const { granted, settled } = await requestPermissionStep(current);
    inFlight.current = false;
    if (settled) await settle(current, true, granted, 'request');
    else setRun({ ...asking, busy: false, waiting: { granted } });
  }

  // A prompt that may still be up: ask the OS what was chosen until it is certain. Sequential, not
  // an interval, because reading local network can itself take a while.
  const waitingOn = asking?.waiting ? step : undefined;
  const settleFromPoll = useRef<(step: PermissionStepId, granted: boolean) => void>(undefined);
  useEffect(() => {
    settleFromPoll.current = (current, granted) => void settle(current, true, granted, 'poll');
  });
  useEffect(() => {
    if (!waitingOn) return;
    let active = true;
    let reading = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const look = async () => {
      if (!active || reading) return;
      reading = true;
      clearTimeout(timer);
      const granted = await readPermissionAnswer(waitingOn);
      reading = false;
      if (!active) return;
      if (granted === undefined) timer = setTimeout(() => void look(), ANSWER_POLL_MS);
      else settleFromPoll.current?.(waitingOn, granted);
    };
    timer = setTimeout(() => void look(), ANSWER_POLL_MS);
    // Back from Settings, or from an alert that did cover the app: look at once.
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') void look();
    });
    return () => {
      active = false;
      clearTimeout(timer);
      sub.remove();
    };
  }, [waitingOn]);

  // Also what shows for the one frame between the last answer and `onDone` taking over.
  const blank = <View style={[styles.loading, { backgroundColor: theme.background }]} />;
  if (!asking || !step) return blank;

  return (
    <PermissionJourneyScreen
      rows={permissionJourney(asking.planned, asking.ctx, asking.outcomes)}
      platform={asking.ctx.platform}
      busy={asking.busy}
      waiting={asking.waiting !== undefined}
      footprints={footprints}
      onChoice={(allow) => void answer(step, allow)}
      onOpenSettings={() => void Linking.openSettings().catch(() => undefined)}
    />
  );
}

/**
 * One span per answer, so "did they say no, or did the prompt never appear" is answerable.
 * `granted` is absent when the OS could not say (iOS local network, a dialog left open).
 * `settled_by` other than `request` is an iPhone whose request returned with its alert still up.
 */
function record(
  step: PermissionStepId,
  allow: boolean,
  granted: boolean | undefined,
  settledBy: SettledBy,
  platform: string,
  replay: boolean
) {
  getTelemetry()
    .startSpan('onboarding.permission', {
      attributes: {
        'permission.step': step,
        choice: allow ? 'continue' : 'skip',
        'permission.settled_by': settledBy,
        ...(granted === undefined ? {} : { 'permission.granted': granted }),
        platform,
        ...(replay ? { 'permission.replay': true } : {}),
      },
    })
    .end();
}

/** What this install has answered, as the gate reads it on launch. */
async function loadContext(kv: PersistentKV): Promise<PermissionContext> {
  const [disclosure, asked, batteryAsked, facts] = await Promise.all([
    loadLocationDisclosureChoice(kv),
    loadPermissionsAsked(kv),
    loadBackgroundReliabilityAsked(kv),
    readPermissionFacts(),
  ]);
  const loaded: PermissionContext = {
    ...facts,
    disclosure,
    asked: new Set([...(asked ?? []), ...(batteryAsked ? (['battery'] as const) : [])]),
    recorded: asked !== null,
  };
  const seeded = seedLegacyInstall(loaded);
  if (seeded) await savePermissionAsked(kv, ...seeded.asked).catch(() => undefined);
  return seeded ?? loaded;
}

/**
 * A fresh install on this phone: nothing answered, nothing granted. `granted` is cleared rather
 * than read so a step the OS already allows is still shown (its request returns at once).
 */
async function replayContext(): Promise<PermissionContext> {
  const facts = await readPermissionFacts();
  return { ...facts, granted: {}, disclosure: null, asked: new Set(), recorded: true };
}

const styles = StyleSheet.create({
  loading: { flex: 1 },
});
