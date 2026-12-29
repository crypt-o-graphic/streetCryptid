import type { PersistentKV } from '@/features/social/net/background/persistent-kv';

import {
  DEFAULT_MAP_LAYERS,
  parseMapLayers,
  type MapLayerId,
  type MapLayerToggles,
} from '../core/map-layers';

const STORAGE_KEY = 'sc.map.layers.v1';

export interface MapLayersSnapshot {
  readonly layers: MapLayerToggles;
  /** The saved choice has been read, or could not be. Until then `layers` are the defaults. */
  readonly ready: boolean;
}

/**
 * Which map layers are on, kept across launches.
 *
 * A toggle shows at once and is saved behind it: a map control must not wait on SQLite, and a save
 * that fails costs only the next launch's starting point.
 *
 * @param kv Builds the backing store, on first load rather than at import (it opens a database).
 */
export function createMapLayersStore(kv: () => PersistentKV) {
  let store: PersistentKV | null = null;
  const backing = () => (store ??= kv());
  let snapshot: MapLayersSnapshot = { layers: DEFAULT_MAP_LAYERS, ready: false };
  /** Toggles made before the load landed; they win over what was saved. */
  let early: Partial<MapLayerToggles> = {};
  let loading: Promise<void> | null = null;
  let writes: Promise<void> = Promise.resolve();
  const listeners = new Set<() => void>();

  const emit = (next: MapLayersSnapshot) => {
    snapshot = next;
    listeners.forEach((listener) => listener());
  };

  const load = (): Promise<void> =>
    (loading ??= (async () => {
      let layers = DEFAULT_MAP_LAYERS;
      try {
        layers = parseMapLayers(await backing().get(STORAGE_KEY));
      } catch (error) {
        console.warn('[map] could not read the saved layers:', error);
      }
      emit({ layers: { ...layers, ...early }, ready: true });
    })());

  const setLayer = (layer: MapLayerId, enabled: boolean): Promise<void> => {
    if (!snapshot.ready) early = { ...early, [layer]: enabled };
    emit({ ...snapshot, layers: { ...snapshot.layers, [layer]: enabled } });
    writes = writes.then(async () => {
      await load();
      try {
        await backing().set(STORAGE_KEY, JSON.stringify(snapshot.layers));
      } catch (error) {
        console.warn('[map] could not save the layers:', error);
      }
    });
    return writes;
  };

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    load,
    setLayer,
  };
}
