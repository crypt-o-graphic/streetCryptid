import type { PersistentKV } from './background/persistent-kv';

/**
 * Whether this phone asks to be woken by location pushes (Settings → Repeaters, iPhone only). See
 * `PushWake.swift` for what a wake does and what the service is told.
 */
const PUSH_WAKE_KEY = 'sc.social.pushWake';

/** On unless someone has turned it off. */
export async function loadPushWake(kv: PersistentKV): Promise<boolean> {
  return (await kv.get(PUSH_WAKE_KEY)) !== '0';
}

export async function savePushWake(kv: PersistentKV, on: boolean): Promise<void> {
  await kv.set(PUSH_WAKE_KEY, on ? '1' : '0');
}

/** What the settings screen shows. */
export interface PushWakeSnapshot {
  /** This build, this phone and the official repeater's setting all allow it. */
  readonly available: boolean;
  /** What was chosen, kept while it is unavailable. */
  readonly on: boolean;
}
