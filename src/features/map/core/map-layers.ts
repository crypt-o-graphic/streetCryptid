/** The map layers the user can switch. */
export interface MapLayerToggles {
  /** The explored/unexplored fog treatment. */
  readonly exploration: boolean;
  /** Motorways — the widest strokes in the dot field. */
  readonly highways: boolean;
  /** Rail / tram / subway / ferry lines drawn over the dot field. */
  readonly transit: boolean;
  /** Building footprints and airport surfaces drawn over the dot field. */
  readonly structures: boolean;
  /** Named summits and their elevations. */
  readonly peaks: boolean;
}

export type MapLayerId = keyof MapLayerToggles;

export const DEFAULT_MAP_LAYERS: MapLayerToggles = {
  exploration: true,
  highways: true,
  transit: false,
  structures: true,
  peaks: true,
};

/**
 * Saved layers, one by one: a layer this build does not know is dropped, and one the save does not
 * know (added since) or has garbage for takes its default, without losing the others.
 */
export function parseMapLayers(raw: string | null): MapLayerToggles {
  if (raw === null) return DEFAULT_MAP_LAYERS;
  let saved: unknown;
  try {
    saved = JSON.parse(raw);
  } catch {
    return DEFAULT_MAP_LAYERS;
  }
  if (typeof saved !== 'object' || saved === null) return DEFAULT_MAP_LAYERS;
  const values = saved as Partial<Record<MapLayerId, unknown>>;
  const layers = { ...DEFAULT_MAP_LAYERS };
  for (const id of Object.keys(DEFAULT_MAP_LAYERS) as MapLayerId[]) {
    const value = values[id];
    if (typeof value === 'boolean') layers[id] = value;
  }
  return layers;
}
