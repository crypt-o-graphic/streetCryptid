import { useEffect, useSyncExternalStore } from 'react';

import { createPersistentKV } from '@/features/social/net/persistence';

import { createMapLayersStore } from './map-layers-store';

const store = createMapLayersStore(createPersistentKV);

export function useMapLayers() {
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  useEffect(() => {
    void store.load();
  }, []);
  return { ...snapshot, setLayer: store.setLayer };
}
