import { useCallback, useEffect, useState } from 'react';
import { Platform } from 'react-native';

import type { PersistentKV } from '@/features/social/net/background/persistent-kv';
import { createPersistentKV } from '@/features/social/net/persistence';

/**
 * The key the one-off repeaters announcement is spent under. A later announcement takes a new key;
 * reusing this one would hide it from everyone who closed this.
 */
export const REPEATERS_INTRO_KEY = 'whatsNew.repeaters-2026-12';

export async function loadRepeatersIntroSeen(kv: PersistentKV): Promise<boolean> {
  return (await kv.get(REPEATERS_INTRO_KEY)) !== null;
}

export async function markRepeatersIntroSeen(kv: PersistentKV, now = Date.now()): Promise<void> {
  await kv.set(REPEATERS_INTRO_KEY, String(now));
}

/**
 * Whether the map should show the repeaters announcement, and how to spend it.
 *
 * Offline and per install: the flag lives in the app's own SQLite `kv` table, so a reinstall shows
 * it again. It is spent when the person closes it or follows its button, never merely by being
 * drawn, because a background launch or a glance at a pocketed phone has not told anyone anything.
 * Hidden until the read lands (a flash of a banner someone already closed is worse than a beat of
 * waiting), hidden if the read fails, and hidden on web: repeaters need the installed app, and the
 * store screenshots are taken from the web build.
 */
export function useRepeatersIntro(kv?: PersistentKV): {
  readonly visible: boolean;
  readonly dismiss: () => void;
} {
  const [store] = useState(() => kv ?? createPersistentKV());
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (Platform.OS === 'web') return;
    let live = true;
    loadRepeatersIntroSeen(store).then(
      (seen) => {
        if (live) setVisible(!seen);
      },
      () => undefined
    );
    return () => {
      live = false;
    };
  }, [store]);

  const dismiss = useCallback(() => {
    setVisible(false);
    void markRepeatersIntroSeen(store).catch(() => undefined);
  }, [store]);

  return { visible, dismiss };
}
