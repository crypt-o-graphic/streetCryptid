import { frameCamera, LOCATE_STREET_ZOOM, locateCamera } from '../locate-camera';
import { computeRegionSpec } from '../region';
import { latLonToWorld } from '../mercator';

const viewport = { width: 390, height: 844 };
const seattle = latLonToWorld({ lat: 47.6, lon: -122.3 });
const newYork = latLonToWorld({ lat: 40.7, lon: -74 });
const current = { center: seattle, zoom: 18 };
const region = computeRegionSpec(current, viewport, { dataZooms: { min: 0, max: 14 } });

it('caps an uncovered cross-country locate below the full-detail fetch threshold', () => {
  expect(locateCamera(current, newYork, viewport, region, 1, 18)).toEqual({
    center: newYork,
    zoom: 15,
  });
});

it('preserves close zoom for a covered destination', () => {
  expect(locateCamera(current, seattle, viewport, region, 1, 18)).toEqual(current);
});

it('keeps the locate floor and dataset bounds', () => {
  expect(locateCamera({ ...current, zoom: 3 }, newYork, viewport, null, 1, 18).zoom).toBe(13);
  expect(locateCamera(current, newYork, viewport, null, 16, 18).zoom).toBe(16);
  expect(locateCamera(current, newYork, viewport, null, 1, 12).zoom).toBe(12);
});

it('frames a group with every point inside the middle of the view', () => {
  const ballard = latLonToWorld({ lat: 47.668, lon: -122.384 });
  const camera = frameCamera([seattle, ballard], viewport, 1, 18);
  expect(camera.center[0]).toBeCloseTo((seattle[0] + ballard[0]) / 2, 12);
  const pointsPerWorld = 256 * 2 ** camera.zoom;
  expect(Math.abs(seattle[0] - ballard[0]) * pointsPerWorld).toBeLessThanOrEqual(390 / 2 + 1e-6);
  expect(Math.abs(seattle[1] - ballard[1]) * pointsPerWorld).toBeLessThanOrEqual(844 / 2 + 1e-6);
});

it('frames friends in one spot at street zoom, and an ocean apart at the dataset floor', () => {
  expect(frameCamera([seattle, seattle], viewport, 1, 18).zoom).toBe(15);
  expect(frameCamera([seattle, newYork], viewport, 6, 18).zoom).toBe(6);
});

it('lands a link at street zoom from a map that has only just mounted', () => {
  const opening = { center: seattle, zoom: 12 };
  expect(locateCamera(opening, seattle, viewport, null, 1, 18, LOCATE_STREET_ZOOM).zoom).toBe(15);
  // Someone already closer keeps what they chose, where the ground is drawn.
  expect(locateCamera(current, seattle, viewport, region, 1, 18, LOCATE_STREET_ZOOM).zoom).toBe(18);
});
