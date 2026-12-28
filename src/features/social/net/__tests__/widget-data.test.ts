import { buildWidgetData, weekCounts, weekStart } from '../widget-data';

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
      now
    );
    expect(JSON.parse(json)).toEqual({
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
      now
    );
    expect(JSON.parse(json)).toEqual({
      tileUrl: '',
      friends: {},
      explored: [],
      week: Array(7).fill(0),
    });
  });
});
