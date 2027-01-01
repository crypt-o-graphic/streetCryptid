import { visibleWorldRect } from '../camera';
import { H3_DISPLAY_RES, H3_MIN_RENDER_ZOOM, resForZoom } from '../cell-ladder';
import { createExplorationIndex } from '../exploration-index';
import { createH3Grid, realH3 } from '../h3-grid';
import { latLonToWorld } from '../mercator';
import { computeRegionSpec } from '../region';
import {
  coverageInView,
  coverageMeasurable,
  friendLocality,
  friendPlaceName,
  namedGrounds,
  nearestPlaceName,
  placeNameAt,
  type NamedGround,
} from '../readout';
import { dataZoomFor, tileKeyOf, tilesCovering } from '../../tiles/tile-math';
import type { CameraState, LatLon, Place, Viewport, WorldPoint, WorldRect } from '../types';

function rectAround(at: LatLon, half: number): WorldRect {
  const [x, y] = latLonToWorld(at);
  return { minX: x - half, minY: y - half, maxX: x + half, maxY: y + half };
}

/** The tile of `z` that `at` is in. */
function tileOf(at: LatLon, z: number): [z: number, x: number, y: number] {
  const [x, y] = latLonToWorld(at);
  return [z, Math.floor(x * 2 ** z), Math.floor(y * 2 ** z)];
}

describe('placeNameAt', () => {
  const hanyu = { lat: 36.17, lon: 139.55 };
  const sapporo = { lat: 43.0618, lon: 141.3545 };
  const wakkanai = { lat: 45.4156, lon: 141.673 };
  const named = (name: string, at: LatLon, kind: string): Place => ({
    name,
    world: latLonToWorld(at),
    kind,
  });
  /** What the map still holds after leaving Hanyu: a z11.5 view of it, from z10 tiles. */
  const aroundHanyu: NamedGround = {
    places: [named('Hanyu', hanyu, 'city'), named('Ohtawara', { lat: 36.87, lon: 140.02 }, 'city')],
    spec: { rect: rectAround(hanyu, 0.001), tileZoom: 10 },
  };

  it('names nothing over ground no tile has landed for, however near the nearest name', () => {
    expect(placeNameAt([aroundHanyu], latLonToWorld(hanyu), 11.5)).toBe('Hanyu');
    // The map had jumped to Sapporo and no tile came: the nearest name on hand is 667 km away.
    expect(placeNameAt([aroundHanyu], latLonToWorld(sapporo), 13)).toBeNull();
    expect(placeNameAt([], latLonToWorld(sapporo), 13)).toBeNull();
  });

  it('names exactly the ground the region asked for tiles of, past its own edge', () => {
    const camera: CameraState = { center: latLonToWorld(hanyu), zoom: 10 };
    const spec = computeRegionSpec(
      camera,
      { width: 390, height: 844 },
      { dataZooms: { min: 0, max: 14 } }
    );
    const asked = new Set(
      tilesCovering(spec.rect, spec.tileZoom).map((tile) => tileKeyOf(tile.z, tile.x, tile.y))
    );
    const region: NamedGround = { places: aroundHanyu.places, spec };
    const n = 2 ** spec.tileZoom;
    let pastTheEdge = 0;
    for (let dx = -3; dx <= 3; dx += 0.25) {
      for (let dy = -3; dy <= 3; dy += 0.25) {
        const x = camera.center[0] + dx / n;
        const y = camera.center[1] + dy / n;
        const has = asked.has(tileKeyOf(spec.tileZoom, Math.floor(x * n), Math.floor(y * n)));
        expect([dx, dy, placeNameAt([region], [x, y], 10) !== null]).toEqual([dx, dy, has]);
        const { minX, maxX, minY, maxY } = spec.rect;
        if (has && (x < minX || x > maxX || y < minY || y > maxY)) pastTheEdge++;
      }
    }
    // The reason it is the tiles and not the rect: there is a good deal of such ground.
    expect(pastTheEdge).toBeGreaterThan(10);
  });

  it('does not name a missing tile after its neighbours', () => {
    const neighbour = { lat: 43.0618, lon: 141.55 };
    const loading: NamedGround = {
      places: [named('Ebetsu', neighbour, 'city')],
      spec: { rect: rectAround(sapporo, 0.001), tileZoom: 12 },
      holes: [tileOf(sapporo, 12)],
    };
    expect(placeNameAt([loading], latLonToWorld(sapporo), 13)).toBeNull();
    expect(placeNameAt([loading], latLonToWorld(neighbour), 13)).toBe('Ebetsu');
  });

  it('keeps the name it had while a zoom loads new tiles for the same ground', () => {
    const before: NamedGround = {
      places: [named('Sapporo', sapporo, 'city')],
      spec: { rect: rectAround(sapporo, 0.001), tileZoom: 11 },
    };
    const loading: NamedGround = {
      places: [],
      spec: { rect: rectAround(sapporo, 0.0002), tileZoom: 14 },
      holes: [tileOf(sapporo, 14)],
    };
    expect(placeNameAt([loading, before], latLonToWorld(sapporo), 14.5)).toBe('Sapporo');
    // Once its own tile is in, the newer region answers.
    const landed = { ...loading, holes: [], places: [named('Odori', sapporo, 'suburb')] };
    expect(placeNameAt([landed, before], latLonToWorld(sapporo), 14.5)).toBe('Odori');
    // And the older one is asked only about ground it has.
    expect(placeNameAt([loading, aroundHanyu], latLonToWorld(sapporo), 14.5)).toBeNull();
  });

  it('names the state, not a far city, from tiles too coarse to know the towns', () => {
    const country: NamedGround = {
      places: [
        named('Hokkaido', { lat: 43.4, lon: 142.8 }, 'province'),
        named('Yuzhno-Sakhalinsk', { lat: 46.96, lon: 142.73 }, 'city'),
      ],
      spec: { rect: rectAround({ lat: 43.4, lon: 142.5 }, 0.02), tileZoom: 4 },
    };
    expect(placeNameAt([country], latLonToWorld(wakkanai), 13)).toBe('Hokkaido');
    const street: NamedGround = {
      places: [named('Wakkanai', wakkanai, 'city')],
      spec: { rect: rectAround(wakkanai, 0.001), tileZoom: 12 },
    };
    expect(placeNameAt([street, country], latLonToWorld(wakkanai), 13)).toBe('Wakkanai');
  });
});

describe('namedGrounds', () => {
  const rect: WorldRect = { minX: 0, minY: 0, maxX: 1, maxY: 1 };
  const ground = (tileZoom: number, name: string) => ({
    places: [{ name, world: [0.5, 0.5] as WorldPoint, kind: 'city' }],
    spec: { rect, tileZoom },
    holes: undefined,
  });

  it('keeps what a loading region is drawn over, one for each zoom of tiles', () => {
    const wide = namedGrounds(ground(10, 'wide'), []);
    const loading = namedGrounds({ ...ground(13, 'overview'), partial: true }, wide);
    expect(loading).toEqual([ground(13, 'overview'), ground(10, 'wide')]);
    const more = namedGrounds({ ...ground(14, 'streets'), partial: true }, loading);
    expect(more).toEqual([ground(14, 'streets'), ground(13, 'overview'), ground(10, 'wide')]);
    // Panning about while nothing finishes replaces a region's own zoom and never adds up.
    const panned = namedGrounds({ ...ground(14, 'next street'), partial: true }, more);
    expect(panned).toEqual([ground(14, 'next street'), ground(13, 'overview'), ground(10, 'wide')]);
  });

  it('keeps nothing under a region with every tile in', () => {
    const loading = namedGrounds({ ...ground(14, 'streets'), partial: true }, [ground(10, 'wide')]);
    expect(namedGrounds(ground(14, 'all of it'), loading)).toEqual([ground(14, 'all of it')]);
  });

  it('keeps the names and not the region they came with', () => {
    const region = { ...ground(14, 'streets'), partial: true, geometry: {}, elevation: {} };
    expect(Object.keys(namedGrounds(region, [])[0]).sort()).toEqual(['holes', 'places', 'spec']);
  });
});

describe('nearestPlaceName', () => {
  const center: WorldPoint = [0.5, 0.5];

  it('returns null when there are no places', () => {
    expect(nearestPlaceName([], center)).toBeNull();
  });

  describe('friend locality', () => {
    const self = { lat: 47.62, lon: -122.32 };
    const friend = { lat: 40.71, lon: -74 };
    const places: Place[] = [
      { name: 'Your town', world: latLonToWorld(self), kind: 'city' },
      { name: 'Their town', world: latLonToWorld(friend), kind: 'city' },
    ];

    it('uses the friend coordinates even while the camera is still near you', () => {
      const everywhere = { rect: { minX: 0, minY: 0, maxX: 1, maxY: 1 }, tileZoom: 14 };
      expect(friendLocality([{ places, spec: everywhere }], friend)).toBe('Their town');
    });

    it('does not borrow your locality while their tiles load', () => {
      const yours = { places: [places[0]], spec: { rect: rectAround(self, 0.01), tileZoom: 14 } };
      expect(friendLocality([yours], friend)).toBeNull();
    });

    it('says nothing from tiles too coarse to know their town, not the state they are in', () => {
      const state: Place = { name: 'New York', world: latLonToWorld(friend), kind: 'state' };
      const country = { places: [state], spec: { rect: rectAround(friend, 0.1), tileZoom: 6 } };
      expect(friendLocality([country], friend)).toBeNull();
      const town = { places, spec: { rect: rectAround(friend, 0.01), tileZoom: 10 } };
      expect(friendLocality([country, town], friend)).toBe('Their town');
    });

    it('rejects readouts from the previous selection, old fix, or a friend without a fix', () => {
      const readout = { id: 'friend-a', location: friend, name: 'Their town' };
      expect(friendPlaceName(readout, 'friend-a', friend)).toBe('Their town');
      expect(friendPlaceName(readout, 'friend-b', friend)).toBeNull();
      expect(friendPlaceName(readout, 'friend-a', self)).toBeNull();
      expect(friendPlaceName(readout, 'friend-a', null)).toBeNull();
      expect(friendPlaceName(null, 'friend-a', friend)).toBeNull();
    });
  });

  it('picks the nearest locality by squared world distance', () => {
    const places: Place[] = [
      { name: 'Far', world: [0.6, 0.6], kind: 'city' },
      { name: 'Near', world: [0.51, 0.5], kind: 'suburb' },
    ];
    expect(nearestPlaceName(places, center)).toBe('Near');
  });

  it('ignores kinds that are not localities', () => {
    const places: Place[] = [
      { name: 'Road', world: [0.5, 0.5], kind: 'motorway' },
      { name: 'Hood', world: [0.55, 0.55], kind: 'neighbourhood' },
    ];
    expect(nearestPlaceName(places, center)).toBe('Hood');
  });

  it('returns null when every place is a non-locality', () => {
    const places: Place[] = [{ name: 'Road', world: [0.5, 0.5], kind: 'motorway' }];
    expect(nearestPlaceName(places, center)).toBeNull();
  });

  describe('zoom tiers', () => {
    const places: Place[] = [
      { name: 'Fremont', world: [0.5, 0.5], kind: 'neighbourhood' },
      { name: 'Seattle', world: [0.52, 0.52], kind: 'city' },
      { name: 'Washington', world: [0.6, 0.6], kind: 'state' },
      { name: 'United States', world: [0.8, 0.8], kind: 'country' },
    ];

    it('names the neighbourhood you are standing in', () => {
      expect(nearestPlaceName(places, center, 15)).toBe('Fremont');
    });

    it('names the city once the neighbourhood is off the screen', () => {
      expect(nearestPlaceName(places, center, 9)).toBe('Seattle');
    });

    it('names the state once the camera is showing one', () => {
      // The whole point of the tier: pulled back to a region, the nearest neighbourhood is a place
      // you cannot see and did not ask about.
      expect(nearestPlaceName(places, center, 6)).toBe('Washington');
    });

    it('names the country from orbit', () => {
      expect(nearestPlaceName(places, center, 2)).toBe('United States');
    });

    it('falls through an empty tier rather than answering with an em dash', () => {
      // A small country has no `state` place at all; a region view of one still has a name.
      const stateless: Place[] = [{ name: 'Malta', world: [0.5, 0.5], kind: 'country' }];
      expect(nearestPlaceName(stateless, center, 6)).toBe('Malta');
    });

    it('still answers about a POINT with its locality, whatever the camera is doing', () => {
      // A friend's card asks about their dot, not about the camera: their neighbourhood is their
      // neighbourhood however far back you are looking at it from.
      expect(nearestPlaceName(places, center)).toBe('Fremont');
    });

    it('is the same at every zoom from the tiles the map loads for it', () => {
      // How coarse the tiles are may only matter while the ones for this zoom are still to come.
      for (let zoom = 0; zoom <= 18; zoom += 0.05) {
        const tileZoom = dataZoomFor(zoom, { min: 0, max: 14 });
        expect([zoom, nearestPlaceName(places, center, zoom, tileZoom)]).toEqual([
          zoom,
          nearestPlaceName(places, center, zoom),
        ]);
      }
    });
  });
});

describe('coverageInView', () => {
  const grid = createH3Grid(realH3());
  const camera: CameraState = { center: latLonToWorld({ lat: 47.62, lon: -122.32 }), zoom: 15 };
  const viewport: Viewport = { width: 200, height: 200 };
  // Zoom 15 renders the fixed-resolution occupancy cells.
  const visibleCells = grid.cellsInRect(
    visibleWorldRect(camera, viewport),
    resForZoom(camera.zoom)!
  );

  it('is 0 when nothing is explored', () => {
    const index = createExplorationIndex([]);
    expect(coverageInView(index, grid, camera, viewport)).toBe(0);
  });

  it('is 1 when every visible sector is explored', () => {
    const index = createExplorationIndex(visibleCells);
    expect(coverageInView(index, grid, camera, viewport)).toBe(1);
  });

  it('is a proper fraction when partially explored', () => {
    expect(visibleCells.length).toBeGreaterThan(1);
    const index = createExplorationIndex([visibleCells[0]]);
    const cov = coverageInView(index, grid, camera, viewport);
    expect(cov).toBeGreaterThan(0);
    expect(cov).toBeLessThan(1);
    expect(cov).toBeCloseTo(1 / visibleCells.length, 10);
  });

  it('disables coverage below the display-resolution band', () => {
    // The layer still DRAWS here (the ladder has coarser rungs) — but presence
    // rolled up to res 8 would report a walk as most of a county, so the number
    // is withheld rather than inflated.
    const zoomedOut: CameraState = { ...camera, zoom: H3_MIN_RENDER_ZOOM - 0.5 };
    expect(resForZoom(zoomedOut.zoom)).not.toBeNull();
    expect(resForZoom(zoomedOut.zoom)).not.toBe(H3_DISPLAY_RES);

    const index = createExplorationIndex(visibleCells);
    expect(coverageInView(index, grid, zoomedOut, viewport)).toBe(0);
  });

  it('is measurable exactly on the display-resolution band', () => {
    expect(coverageMeasurable(H3_MIN_RENDER_ZOOM)).toBe(true);
    expect(coverageMeasurable(H3_MIN_RENDER_ZOOM - 0.01)).toBe(false);
    expect(coverageMeasurable(1)).toBe(false);
  });
});
