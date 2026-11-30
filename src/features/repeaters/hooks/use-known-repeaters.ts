import { useEffect, useState } from 'react';

import type { KnownRepeater } from '@/features/social/core/fix-transport';

import { repeatersByMachine } from '../core/repeaters';
import { getRepeaterClient } from '../net/repeater-client';

const NONE: ReadonlyMap<string, KnownRepeater> = new Map();

/**
 * The repeater machines this phone knows, read once per mount from the roster book (a local file
 * in the core, no dial). Empty until it lands, and on a binary without repeaters, so a caller only
 * ever names fewer machines, never wrong ones.
 */
export function useKnownRepeaters(): ReadonlyMap<string, KnownRepeater> {
  const [machines, setMachines] = useState<ReadonlyMap<string, KnownRepeater>>(NONE);
  useEffect(() => {
    const client = getRepeaterClient();
    if (!client) return;
    let live = true;
    client.rosters().then(
      (rosters) => {
        if (live) setMachines(repeatersByMachine(rosters));
      },
      () => undefined
    );
    return () => {
      live = false;
    };
  }, []);
  return machines;
}
