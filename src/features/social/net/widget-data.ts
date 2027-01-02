/**
 * What the app hands its home screen widgets, which run without JavaScript
 * (`modules/iroh-location/rust/src/widget_scene.rs` reads it on both platforms).
 *
 * Names, sigils and colours for the friends a widget may show; the tile server's address, so a
 * widget fetches map tiles the way the app does; our own exploration: the hexes walked and
 * how many were new on each day of this week; and the app's look, so a widget's map and the
 * panel around it are in the colour scheme chosen in the app. Nothing in it says where a
 * friend is. A widget gets positions from the session store, one per friend, and keeps none.
 */
import { CryptidThemes, type CryptidChrome } from '@/constants/cryptid-theme';
import { DEFAULT_MAP_LAYERS, type MapLayerToggles } from '@/features/map/core/map-layers';
import type { MapPalette } from '@/features/map/core/types';
import type { ExplorationStore } from '@/features/map/exploration/exploration-store';
import { deriveChrome, parseColor } from '@/features/map/theme/derive-chrome';
import type { MapColorScheme } from '@/features/map/theme/map-color-schemes';

export interface WidgetPerson {
  readonly endpointId: string;
  readonly handle: string;
  readonly sigil?: string;
  readonly color?: string;
}

/** The start of this week, Monday 00:00 local time. */
export function weekStart(now: Date): number {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
  return start.getTime();
}

/** New hexes per day this week, Monday first. */
export function weekCounts(firstSeen: readonly number[], now: Date): number[] {
  const start = new Date(weekStart(now));
  const week = [0, 0, 0, 0, 0, 0, 0];
  for (const ts of firstSeen) {
    const at = new Date(ts);
    const day = Math.round(
      (new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime() - start.getTime()) /
        86_400_000
    );
    if (day >= 0 && day < 7) week[day] += 1;
  }
  return week;
}

/** The app's look, for a widget: the map's colours and layers, and the chrome around it. */
export interface WidgetTheme {
  /** The selected scheme's palettes, which the widget's map raster draws with as they are. */
  readonly light: MapPalette;
  readonly dark: MapPalette;
  /** The map layers that change the picture. */
  readonly layers: Pick<MapLayerToggles, 'highways' | 'transit' | 'structures'>;
  /** The app's chrome for each appearance, every token as `#rrggbbaa`. */
  readonly chrome: {
    readonly light: Record<keyof CryptidChrome, string>;
    readonly dark: Record<keyof CryptidChrome, string>;
  };
}

const hexByte = (value: number): string =>
  Math.max(0, Math.min(255, Math.round(value)))
    .toString(16)
    .padStart(2, '0');

/** One spelling for a widget to read: the app's tokens are `#rrggbb` or `rgba(…)`. */
function chromeAsHex(chrome: CryptidChrome): Record<keyof CryptidChrome, string> {
  const out = {} as Record<keyof CryptidChrome, string>;
  for (const key of Object.keys(chrome) as (keyof CryptidChrome)[]) {
    const parsed = parseColor(chrome[key]);
    if (!parsed) continue;
    const [r, g, b] = parsed.rgb;
    out[key] = `#${hexByte(r)}${hexByte(g)}${hexByte(b)}${hexByte((parsed.alpha ?? 1) * 255)}`;
  }
  return out;
}

/**
 * The theme a widget draws in: the scheme's own palettes, and the chrome the app derives
 * from each of them (`useMapTheme` does the same for the screen).
 */
export function widgetTheme(
  scheme: MapColorScheme,
  layers: MapLayerToggles = DEFAULT_MAP_LAYERS
): WidgetTheme {
  return {
    light: scheme.light,
    dark: scheme.dark,
    layers: {
      highways: layers.highways,
      transit: layers.transit,
      structures: layers.structures,
    },
    chrome: {
      light: chromeAsHex(deriveChrome(CryptidThemes.daybreak, scheme.light)),
      dark: chromeAsHex(deriveChrome(CryptidThemes.deepsea, scheme.dark)),
    },
  };
}

export async function buildWidgetData(
  friends: readonly WidgetPerson[],
  exploration: Pick<ExplorationStore, 'exportCells' | 'firstSeenSince'>,
  tileUrl: string | undefined,
  scheme: MapColorScheme,
  now: Date = new Date()
): Promise<string> {
  const [explored, firstSeen] = await Promise.all([
    exploration.exportCells().catch(() => []),
    exploration.firstSeenSince(weekStart(now)).catch(() => []),
  ]);
  return JSON.stringify({
    tileUrl: tileUrl ?? '',
    friends: Object.fromEntries(
      friends.map((f) => [f.endpointId, { name: f.handle, sigil: f.sigil, color: f.color }])
    ),
    explored,
    week: weekCounts(firstSeen, now),
    theme: widgetTheme(scheme),
  });
}
