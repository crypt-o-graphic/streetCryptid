import { useCallback, useEffect, useState } from 'react';
import { Platform } from 'react-native';

import type { PersistentKV } from '@/features/social/net/background/persistent-kv';
import { createPersistentKV } from '@/features/social/net/persistence';

/**
 * The key the one-off repeaters announcement is spent under. A later announcement takes a new key;
 * reusing this one would hide it from everyone who closed this.
 */
export const REPEATERS_INTRO_KEY = 'whatsNew.repeaters-2026-12';

/**
 * Whether the announcement is running. The repeaters campaign ended on 2026-12-30, so nobody is
 * shown it. The sheet and this hook stay for the next one: write its rows in
 * `repeaters-intro-sheet.tsx`, give it a new key above, and set this to `true`.
 */
export const REPEATERS_INTRO_LIVE: boolean = false;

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
 * store screenshots are taken from the web build. While the campaign is off nothing is read or
 * spent, so an ended campaign leaves no mark on a phone that never saw it.
 */
export function useRepeatersIntro(
  kv?: PersistentKV,
  live: boolean = REPEATERS_INTRO_LIVE
): {
  readonly visible: boolean;
  readonly dismiss: () => void;
} {
  const [store] = useState(() => kv ?? createPersistentKV());
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (!live || Platform.OS === 'web') return;
    let mounted = true;
    loadRepeatersIntroSeen(store).then(
      (seen) => {
        if (mounted) setVisible(!seen);
      },
      () => undefined
    );
    return () => {
      mounted = false;
    };
  }, [live, store]);

  const dismiss = useCallback(() => {
    setVisible(false);
    void markRepeatersIntroSeen(store).catch(() => undefined);
  }, [store]);

  return { visible, dismiss };
}
