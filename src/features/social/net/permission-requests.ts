import * as Location from 'expo-location';
import { tryGetIrohLocation } from 'iroh-location';
import { AppState, PermissionsAndroid, Platform, type Permission } from 'react-native';

import {
  ANDROID_LOCAL_NETWORK_API,
  ANDROID_NEARBY_WIFI_API,
  type PermissionContext,
  type PermissionPlatform,
  type PermissionStepId,
} from '../core/permission-steps';
import { readBackgroundAccessGranted } from './background/location-permissions';
import {
  ensureLocalNetworkPermission,
  ensurePairingPermissions,
  hasLocalNetworkPermission,
  hasPairingPermissions,
} from './pairing-permissions';

/**
 * The OS half of onboarding's permission steps: what each one asks, and what the OS says already.
 * `pendingPermissionSteps` decides which run; this only executes them.
 */

const POST_NOTIFICATIONS = 'android.permission.POST_NOTIFICATIONS' as Permission;
const ACTIVITY_RECOGNITION = 'android.permission.ACTIVITY_RECOGNITION' as Permission;
/** How long the battery step waits for the system dialog to hand the screen back. */
const BATTERY_DIALOG_WAIT_MS = 60_000;
/**
 * How long an iPhone gets, once its alert has closed, to report "Always". The authorization arrives
 * after the alert goes: 2 s later on 2026-08-30 (see `readBackgroundAccessGranted`).
 */
const ALWAYS_SETTLE_MS = 2_500;
const ALWAYS_SETTLE_POLL_MS = 250;
const ALERT_CLOSE_GRACE_MS = 400;

/** What came of showing a step's OS prompt. */
export interface PermissionAnswer {
  /** The grant as it stands; `undefined` when the OS could not say. */
  readonly granted: boolean | undefined;
  /**
   * False when the prompt may still be on screen, so `granted` is what was true BEFORE the person
   * chose, and nothing may act on it yet. Only iOS: its requests can return with their alert
   * still up.
   *
   * - expo-location decides an "Always" alert never appeared if the app does not resign active
   *   within 1.5 s, and answers "denied". From iOS 27 a permission alert is reported not to make the
   *   app resign active, which would make that the answer every time.
   * - A foreground request resolves on any second authorization callback, a repeat of
   *   "undetermined" included.
   * - Local network operations can be refused "immediately, before the user has responded to the
   *   alert" (TN3179), and that refusal is all our probe can see.
   */
  readonly settled: boolean;
}

export function permissionPlatform(): PermissionPlatform {
  return Platform.OS === 'ios' || Platform.OS === 'android' ? Platform.OS : 'web';
}

/** The parts of {@link PermissionContext} that come from the OS and the binary. */
export async function readPermissionFacts(): Promise<
  Pick<PermissionContext, 'platform' | 'androidApi' | 'native' | 'granted'>
> {
  const platform = permissionPlatform();
  const androidApi = platform === 'android' ? Number(Platform.Version) : 0;
  const mod = tryGetIrohLocation();
  const native = {
    bluetooth: platform === 'android' || typeof mod?.requestBluetoothAccess === 'function',
    localNetwork: platform === 'android' || typeof mod?.requestLocalNetworkAccess === 'function',
    battery:
      typeof mod?.batteryOptimizationExempt === 'function' &&
      typeof mod.requestBatteryOptimizationExemption === 'function',
    motion: platform === 'android' && safe(() => mod?.motionActivityAvailable?.()) === true,
  };
  // Web has nothing to read: its only step is the disclosure, which it always shows.
  if (platform === 'web') return { platform, androidApi, native, granted: {} };

  const [location, background, bluetooth, localNetwork, notifications, motion] = await Promise.all([
    readForegroundGranted(),
    readBackgroundAccessGranted(),
    platform === 'ios'
      ? Promise.resolve(safe(() => mod?.bluetoothAuthorization?.() === 'granted'))
      : hasPairingPermissions(),
    platform === 'android' && androidApi >= ANDROID_LOCAL_NETWORK_API
      ? hasLocalNetworkPermission()
      : Promise.resolve(undefined),
    platform === 'android' ? checkAndroid(POST_NOTIFICATIONS) : Promise.resolve(undefined),
    platform === 'android' && androidApi >= 29
      ? checkAndroid(ACTIVITY_RECOGNITION)
      : Promise.resolve(undefined),
  ]);
  return {
    platform,
    androidApi,
    native,
    granted: {
      location,
      'background-location': background,
      bluetooth,
      'local-network': localNetwork,
      notifications,
      motion,
      battery: safe(() => mod?.batteryOptimizationExempt?.()),
    },
  };
}

/**
 * Show the OS prompt behind one step and resolve to what came of it. Never throws: a prompt that
 * fails is a step that moves on.
 *
 * `settled: false` means keep asking {@link readPermissionAnswer} and let the person say they are
 * done; see {@link PermissionAnswer}.
 */
export async function requestPermissionStep(step: PermissionStepId): Promise<PermissionAnswer> {
  try {
    return permissionPlatform() === 'ios'
      ? await requestIosStep(step)
      : { granted: await requestStep(step), settled: true };
  } catch {
    return { granted: undefined, settled: true };
  }
}

/** Android, whose requests resolve when their dialog closes, and web, which has no prompts. */
async function requestStep(step: PermissionStepId): Promise<boolean | undefined> {
  switch (step) {
    case 'location':
      // Web shows the disclosure but nothing behind it: the browser asks when the map does.
      if (permissionPlatform() === 'web') return undefined;
      return (
        (await Location.requestForegroundPermissionsAsync()).status ===
        Location.PermissionStatus.GRANTED
      );
    case 'background-location':
      await Location.requestBackgroundPermissionsAsync();
      return await readBackgroundAccessGranted();
    case 'bluetooth':
      return await requestAndroidBluetooth();
    case 'local-network':
      return await ensureLocalNetworkPermission();
    case 'notifications':
      return (
        (await PermissionsAndroid.request(POST_NOTIFICATIONS)) ===
        PermissionsAndroid.RESULTS.GRANTED
      );
    case 'motion': {
      const granted =
        (await PermissionsAndroid.request(ACTIVITY_RECOGNITION)) ===
        PermissionsAndroid.RESULTS.GRANTED;
      // The running service subscribes when it starts; tell it now rather than at the next start.
      safe(() => tryGetIrohLocation()?.refreshMotionActivity?.());
      return granted;
    }
    case 'battery':
      return await requestBatteryExemption();
  }
}

async function requestIosStep(step: PermissionStepId): Promise<PermissionAnswer> {
  switch (step) {
    case 'location': {
      const { status } = await Location.requestForegroundPermissionsAsync();
      return fromGrant(statusGrant(status));
    }
    case 'background-location': {
      const alert = watchForAlert();
      try {
        await Location.requestBackgroundPermissionsAsync();
        const granted = await waitForAlways();
        // An alert we watched open and close was answered. Without that, "not granted" is only
        // what was true before it.
        return { granted, settled: granted || (await alert.closed()) };
      } finally {
        alert.stop();
      }
    }
    case 'bluetooth': {
      const answer = await tryGetIrohLocation()?.requestBluetoothAccess?.();
      if (answer === undefined) return { granted: undefined, settled: true };
      return fromGrant(answer === 'undetermined' ? undefined : answer === 'granted');
    }
    case 'local-network': {
      const alert = watchForAlert();
      try {
        const answer = await tryGetIrohLocation()?.requestLocalNetworkAccess?.();
        if (answer !== 'denied') {
          return { granted: answer === 'granted' ? true : undefined, settled: true };
        }
        return { granted: false, settled: await alert.closed() };
      } finally {
        alert.stop();
      }
    }
    default:
      return { granted: undefined, settled: true };
  }
}

/**
 * What the OS says about a step whose prompt may still be up, without raising another: `undefined`
 * until it is certain. An iPhone that keeps "While Using" looks the same as one still being asked,
 * and so does a refused local network, so those never read `false` here.
 */
export async function readPermissionAnswer(step: PermissionStepId): Promise<boolean | undefined> {
  if (permissionPlatform() !== 'ios') return undefined;
  try {
    switch (step) {
      case 'location':
        return statusGrant((await Location.getForegroundPermissionsAsync()).status);
      case 'background-location':
        return (await readBackgroundAccessGranted()) ? true : undefined;
      case 'bluetooth': {
        const answer = tryGetIrohLocation()?.bluetoothAuthorization?.();
        return answer === undefined || answer === 'undetermined' ? undefined : answer === 'granted';
      }
      case 'local-network':
        // Asking again is the only way to read it. iOS shows its alert once per install.
        return (await tryGetIrohLocation()?.requestLocalNetworkAccess?.()) === 'granted'
          ? true
          : undefined;
      default:
        return undefined;
    }
  } catch {
    return undefined;
  }
}

const fromGrant = (granted: boolean | undefined): PermissionAnswer => ({
  granted,
  settled: granted !== undefined,
});

const statusGrant = (status: Location.PermissionStatus): boolean | undefined =>
  status === Location.PermissionStatus.UNDETERMINED
    ? undefined
    : status === Location.PermissionStatus.GRANTED;

/** Whether the app was covered and uncovered since: an alert that came and went. */
function watchForAlert(): { closed: () => Promise<boolean>; stop: () => void } {
  let covered = false;
  let closed = false;
  const sub = AppState.addEventListener('change', (state) => {
    if (state !== 'active') covered = true;
    else if (covered) closed = true;
  });
  return {
    closed: async () => {
      // The answer and the app coming back are two messages, and the answer can land first.
      if (covered && !closed) await sleep(ALERT_CLOSE_GRACE_MS);
      return closed;
    },
    stop: () => sub.remove(),
  };
}

/** "Always" reaches the app a moment after its alert closes, so a "no" is given time to change. */
async function waitForAlways(): Promise<boolean> {
  const deadline = Date.now() + ALWAYS_SETTLE_MS;
  for (;;) {
    if (await readBackgroundAccessGranted()) return true;
    if (Date.now() >= deadline) return false;
    await sleep(ALWAYS_SETTLE_POLL_MS);
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Bluetooth, plus — before Android 17 — NEARBY_WIFI_DEVICES, which shares Bluetooth's "Nearby
 * devices" group: asked in the same breath it costs no second dialog, and asked anywhere else it
 * would be the unexplained prompt this flow exists to remove.
 */
async function requestAndroidBluetooth(): Promise<boolean> {
  const granted = await ensurePairingPermissions();
  const api = Number(Platform.Version);
  if (api >= ANDROID_NEARBY_WIFI_API && api < ANDROID_LOCAL_NETWORK_API) {
    await ensureLocalNetworkPermission();
  }
  return granted;
}

/** The exemption dialog is its own activity; its answer is readable once we are active again. */
async function requestBatteryExemption(): Promise<boolean | undefined> {
  const mod = tryGetIrohLocation();
  if (!mod?.requestBatteryOptimizationExemption?.()) return mod?.batteryOptimizationExempt?.();
  await new Promise<void>((resolve) => {
    let left = false;
    const timer = setTimeout(done, BATTERY_DIALOG_WAIT_MS);
    const sub = AppState.addEventListener('change', (state) => {
      if (state !== 'active') left = true;
      else if (left) done();
    });
    function done() {
      clearTimeout(timer);
      sub.remove();
      resolve();
    }
  });
  return tryGetIrohLocation()?.batteryOptimizationExempt?.();
}

async function readForegroundGranted(): Promise<boolean | undefined> {
  try {
    return (
      (await Location.getForegroundPermissionsAsync()).status === Location.PermissionStatus.GRANTED
    );
  } catch {
    return undefined;
  }
}

async function checkAndroid(permission: Permission): Promise<boolean | undefined> {
  try {
    return await PermissionsAndroid.check(permission);
  } catch {
    return undefined;
  }
}

function safe<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}
