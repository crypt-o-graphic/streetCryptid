import { useCallback, useEffect, useSyncExternalStore } from 'react';

import { sharedExplorationStore } from '../exploration/exploration-store';

export interface Footprints {
  /** Whether the places you go are being marked on your map. */
  readonly on: boolean;
  /** The saved choice is known. Until then `on` is the default. */
  readonly ready: boolean;
  readonly setOn: (on: boolean) => void;
}

/**
 * Footprints, the app's name for exploration: every place you walk colors in on your own map. This
 * is the switch for recording it, shown while signing up and in Settings → App & Data. Off records
 * nothing; the map's Footprints layer only hides what is there.
 */
export function useFootprints(): Footprints {
  const { on, ready } = useSyncExternalStore(subscribe, snapshot, snapshot);
  useEffect(() => {
    void sharedExplorationStore().loadRecording();
  }, []);
  const setOn = useCallback((next: boolean) => {
    // The store puts the switch back when the choice could not be saved, so it never claims one.
    sharedExplorationStore()
      .setRecording(next)
      .catch((error: unknown) =>
        console.warn('[map] could not save the footprints switch:', error)
      );
  }, []);
  return { on, ready, setOn };
}

const subscribe = (listener: () => void) => sharedExplorationStore().subscribeRecording(listener);
const snapshot = () => sharedExplorationStore().recording();
