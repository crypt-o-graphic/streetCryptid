import { clusterMarkers, separatesByZoom } from '../marker-clusters';

describe('clusterMarkers', () => {
  it('keeps separated markers independent', () => {
    const markers = [
      { id: 'one', anchor: [10, 10] as [number, number] },
      { id: 'two', anchor: [100, 100] as [number, number] },
    ];

    expect(clusterMarkers(markers)).toEqual([[markers[0]], [markers[1]]]);
  });

  it('groups overlapping markers in their original order', () => {
    const markers = [
      { id: 'one', anchor: [10, 10] as [number, number] },
      { id: 'two', anchor: [20, 20] as [number, number] },
      { id: 'three', anchor: [100, 100] as [number, number] },
    ];

    expect(clusterMarkers(markers)).toEqual([[markers[0], markers[1]], [markers[2]]]);
  });

  it('includes transitively overlapping markers in the same stack', () => {
    const markers = [
      { id: 'one', anchor: [0, 0] as [number, number] },
      { id: 'two', anchor: [40, 0] as [number, number] },
      { id: 'three', anchor: [80, 0] as [number, number] },
    ];

    expect(clusterMarkers(markers)).toEqual([markers]);
  });

  it('honours a caller-supplied overlap distance', () => {
    const markers = [
      { id: 'one', anchor: [0, 0] as [number, number] },
      { id: 'two', anchor: [60, 0] as [number, number] },
    ];

    // Apart at the default budget…
    expect(clusterMarkers(markers)).toHaveLength(2);
    // …and together once the caller widens it. This is what makes clustering
    // survive a zoom-out: the view converts its screen-space budget into
    // anchor-space by dividing by the committed scale.
    expect(clusterMarkers(markers, 44 / 0.25)).toEqual([markers]);
  });

  it('splits a group again as the budget shrinks', () => {
    const markers = [
      { id: 'one', anchor: [0, 0] as [number, number] },
      { id: 'two', anchor: [30, 0] as [number, number] },
    ];

    expect(clusterMarkers(markers, 44 / 1)).toEqual([markers]);
    // Zoomed IN (committed scale 4), the same two are comfortably apart.
    expect(clusterMarkers(markers, 44 / 4)).toHaveLength(2);
  });
});

describe('separatesByZoom', () => {
  const at = (id: string, x: number, y = 0) => ({ id, anchor: [x, y] as [number, number] });

  it('is false for friends at the same place, however far the camera can zoom', () => {
    const cluster = [at('a', 0), at('b', 0), at('c', 0.5), at('d', 0, 0.5), at('e', 0.2)];

    expect(separatesByZoom(cluster, 44, 64)).toBe(false);
  });

  it('is true once the zoom ceiling can pull the group apart', () => {
    const cluster = [at('a', 0), at('b', 30)];

    // Together at the anchor zoom…
    expect(clusterMarkers(cluster, 44)).toHaveLength(1);
    // …apart by scale 2, which the ceiling allows.
    expect(separatesByZoom(cluster, 44, 2)).toBe(true);
    // A ceiling at the current scale leaves nothing to zoom into.
    expect(separatesByZoom(cluster, 44, 1)).toBe(false);
  });

  it('counts a partial split — one friend down the road — as separating', () => {
    const cluster = [at('a', 0), at('b', 0), at('c', 0), at('d', 0), at('e', 0), at('f', 20)];

    expect(separatesByZoom(cluster, 44, 8)).toBe(true);
  });
});
