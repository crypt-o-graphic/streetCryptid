import { useCallback, useEffect, useState } from 'react';
import { Platform } from 'react-native';

import type { PersistentKV } from '@/features/social/net/background/persistent-kv';
import { createPersistentKV } from '@/features/social/net/persistence';

/**
 * The key the one-off widgets announcement is spent under. A later announcement takes a new key;
 * reusing this one would hide it from everyone who closed this. Already spent, and not to be
 * reused: `whatsNew.repeaters-2026-12`.
 */
export const WIDGETS_INTRO_KEY = 'whatsNew.widgets-2027-01';

/** The iOS widget extension's deployment target (`plugins/withFriendsWidgetExtension.js`). */
const WIDGETS_MIN_IOS = 17;

/** The app itself installs on iOS 16.4, where there is no widget to add. */
export function widgetsAvailable(
  os: string = Platform.OS,
  version: string | number = Platform.Version
): boolean {
  if (os === 'android') return true;
  return os === 'ios' && parseInt(String(version), 10) >= WIDGETS_MIN_IOS;
}

export async function loadWidgetsIntroSeen(kv: PersistentKV): Promise<boolean> {
  return (await kv.get(WIDGETS_INTRO_KEY)) !== null;
}

export async function markWidgetsIntroSeen(kv: PersistentKV, now = Date.now()): Promise<void> {
  await kv.set(WIDGETS_INTRO_KEY, String(now));
}

/**
 * Whether the map should show the widgets announcement, and how to spend it.
 *
 * Offline and per install: the flag lives in the app's own SQLite `kv` table, so a reinstall shows
 * it again. It is spent when the person closes it, never merely by being drawn, because a
 * background launch or a glance at a pocketed phone has not told anyone anything. Hidden until the
 * read lands (a flash of a sheet someone already closed is worse than a beat of waiting), hidden if
 * the read fails, and hidden, unspent, where the OS is too old for the widgets.
 */
export function useWidgetsIntro(
  kv?: PersistentKV,
  available: boolean = widgetsAvailable()
): {
  readonly visible: boolean;
  readonly dismiss: () => void;
} {
  const [store] = useState(() => kv ?? createPersistentKV());
  const [unseen, setUnseen] = useState(false);

  useEffect(() => {
    let live = true;
    loadWidgetsIntroSeen(store).then(
      (seen) => {
        if (live) setUnseen(!seen);
      },
      () => undefined
    );
    return () => {
      live = false;
    };
  }, [store]);

  const dismiss = useCallback(() => {
    setUnseen(false);
    void markWidgetsIntroSeen(store).catch(() => undefined);
  }, [store]);

  return { visible: unseen && available, dismiss };
}
