import { CryptidThemes } from '@/constants/cryptid-theme';
import {
  BUILT_IN_MAP_COLOR_SCHEMES,
  DEFAULT_MAP_COLOR_SCHEME_ID,
} from '@/features/map/theme/map-color-schemes';

import { buildWidgetData, weekCounts, weekStart, widgetTheme } from '../widget-data';

const scheme = (id: string) => {
  const found = BUILT_IN_MAP_COLOR_SCHEMES.find((s) => s.id === id);
  if (!found) throw new Error(`no scheme ${id}`);
  return found;
};
const seattle = scheme(DEFAULT_MAP_COLOR_SCHEME_ID);

describe('what the app hands its widgets', () => {
  // A Wednesday.
  const now = new Date(2026, 11, 30, 15, 0, 0);

  it('starts the week on Monday, local time', () => {
    expect(new Date(weekStart(now)).getDay()).toBe(1);
    expect(new Date(weekStart(now)).getDate()).toBe(28);
    // A Sunday belongs to the week that began six days before it.
    expect(new Date(weekStart(new Date(2026, 11, 27, 9))).getDate()).toBe(21);
  });

  it('counts new hexes by day, Monday first, and nothing outside the week', () => {
    const monday = new Date(2026, 11, 28, 8).getTime();
    const wednesday = new Date(2026, 11, 30, 23, 59).getTime();
    const lastWeek = new Date(2026, 11, 27, 23).getTime();
    expect(weekCounts([monday, monday + 1, wednesday, lastWeek, 0], now)).toEqual([
      2, 0, 1, 0, 0, 0, 0,
    ]);
  });

  it('carries names, the tile address and exploration, and no position', async () => {
    const json = await buildWidgetData(
      [{ endpointId: 'ab12', handle: '@moth', sigil: '/\\', color: '#4CFFAB' }],
      {
        exportCells: async () => ['8928d54d6cfffff'],
        firstSeenSince: async () => [new Date(2026, 11, 29, 12).getTime()],
      },
      'https://tiles.example',
      seattle,
      now
    );
    expect(JSON.parse(json)).toEqual({
      theme: JSON.parse(JSON.stringify(widgetTheme(seattle))),
      tileUrl: 'https://tiles.example',
      friends: { ab12: { name: '@moth', sigil: '/\\', color: '#4CFFAB' } },
      explored: ['8928d54d6cfffff'],
      week: [0, 1, 0, 0, 0, 0, 0],
    });
    expect(json).not.toMatch(/lat|lon/);
  });

  it('still writes the friends when exploration cannot be read', async () => {
    const json = await buildWidgetData(
      [],
      {
        exportCells: () => Promise.reject(new Error('no db')),
        firstSeenSince: () => Promise.reject(new Error('no db')),
      },
      undefined,
      seattle,
      now
    );
    expect(JSON.parse(json)).toMatchObject({
      tileUrl: '',
      friends: {},
      explored: [],
      week: Array(7).fill(0),
    });
  });

  it('hands over the chosen scheme, light and dark, with the chrome the app derives from it', () => {
    const theme = widgetTheme(seattle);
    expect(theme.light).toBe(seattle.light);
    expect(theme.dark).toBe(seattle.dark);
    // The default scheme leaves the app's chrome as it was authored.
    expect(theme.chrome.light.panel).toBe('#ffffffff');
    expect(theme.chrome.light.ink).toBe('#152633ff');
    expect(theme.chrome.light.amber.toLowerCase()).toBe('#c6791aff');
    expect(theme.chrome.dark.panel.slice(0, 7)).toBe(
      CryptidThemes.deepsea.chrome.panel.toLowerCase()
    );
    // Translucent tokens keep their alpha: `rgba(255,255,255,.9)`.
    expect(theme.chrome.light.island).toBe('#ffffffe6');
    // Every token is there, in one spelling.
    for (const tokens of [theme.chrome.light, theme.chrome.dark]) {
      expect(Object.keys(tokens).sort()).toEqual(Object.keys(CryptidThemes.daybreak.chrome).sort());
      for (const value of Object.values(tokens)) expect(value).toMatch(/^#[0-9a-f]{8}$/);
    }
    // The layers are the ones the map opens with.
    expect(theme.layers).toEqual({ highways: true, transit: false, structures: true });
  });

  it('follows another scheme: its palettes, and chrome moved to its hues', () => {
    const other = BUILT_IN_MAP_COLOR_SCHEMES.find((s) => s.id !== DEFAULT_MAP_COLOR_SCHEME_ID);
    if (!other) throw new Error('only one scheme');
    const theme = widgetTheme(other);
    expect(theme.light).toBe(other.light);
    expect(theme.chrome.light.amber).not.toBe(widgetTheme(seattle).chrome.light.amber);
    // Lightness is the app's own and does not move with the scheme: a panel stays white.
    expect(theme.chrome.light.panel).toBe('#ffffffff');
  });
});
