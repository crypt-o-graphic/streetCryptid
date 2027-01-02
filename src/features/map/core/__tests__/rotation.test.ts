import {
  applyViewTransform,
  clampCamera,
  centerBeside,
  screenToWorld,
  viewExtent,
  visibleWorldRect,
  worldToScreen,
  type ViewTransform,
} from '../camera';
import { applyPan, makeViewLimits, turnedLimits } from '../gesture';
import { computeRegionSpec, coversView, shouldPrefetchRegion } from '../region';
import {
  furthestZoom,
  normalizeRotation,
  projectToScreen,
  rotateAbout,
  rotationEngages,
  unrotatePoint,
  unrotateVector,
  uprightAngle,
} from '../rotation';
import type { CameraState, ScreenPoint, WorldPoint } from '../types';

const DEG = Math.PI / 180;
const viewport = { width: 402, height: 874 };
const cx = viewport.width / 2;
const cy = viewport.height / 2;
const anchor: CameraState = { center: [0.164, 0.349], zoom: 15 };
const dataZooms = { min: 0, max: 14 } as unknown as Parameters<
  typeof computeRegionSpec
>[2]['dataZooms'];

/** Where a world point is drawn, through the anchor-space path every overlay takes. */
function draw(world: WorldPoint, t: ViewTransform, rotation: number): ScreenPoint {
  const [x, y] = worldToScreen(anchor, viewport, world);
  const p = projectToScreen(x, y, t.k, t.tx, t.ty, rotation, cx, cy);
  return [p.x, p.y];
}
/** The world point under a screen point. */
function pick(sx: number, sy: number, t: ViewTransform, rotation: number): WorldPoint {
  const p = unrotatePoint(sx, sy, rotation, cx, cy);
  return screenToWorld(anchor, viewport, [(p.x - t.tx) / t.k, (p.y - t.ty) / t.k]);
}

describe('rotation math', () => {
  it('turns clockwise on screen: at 90° north points right', () => {
    const north: WorldPoint = [anchor.center[0], anchor.center[1] - 1e-4];
    const [x, y] = draw(north, { k: 1, tx: 0, ty: 0 }, 90 * DEG);
    expect(x).toBeGreaterThan(cx + 100);
    expect(y).toBeCloseTo(cy, 6);
  });

  it('keeps the point under the fingers there, and the middle camera honest', () => {
    let t: ViewTransform = { k: 3, tx: -900, ty: -1500 };
    let rotation = 0.4;
    const held = pick(90, 610, t, rotation);
    for (const step of [0.2, -0.05, 1.1, 2.4, -0.7]) {
      t = rotateAbout(t, rotation, rotation + step, 90, 610, cx, cy);
      rotation += step;
      const [x, y] = draw(held, t, rotation);
      expect(x).toBeCloseTo(90, 5);
      expect(y).toBeCloseTo(610, 5);
      const middle = applyViewTransform(anchor, viewport, t, rotation).center;
      const [mx, my] = draw(middle, t, rotation);
      expect(mx).toBeCloseTo(cx, 5);
      expect(my).toBeCloseTo(cy, 5);
    }
  });

  it('does not move the translation when turning about the middle', () => {
    const t = { k: 2, tx: 31, ty: -8 };
    expect(rotateAbout(t, 1, 2, cx, cy, cx, cy)).toEqual(t);
  });

  it('pans the way the finger went', () => {
    const t = { k: 2, tx: 10, ty: 20 };
    const world = pick(150, 300, t, 1.3);
    const d = unrotateVector(40, -25, 1.3);
    const [x, y] = draw(world, { ...t, tx: t.tx + d.x, ty: t.ty + d.y }, 1.3);
    expect(x).toBeCloseTo(190, 6);
    expect(y).toBeCloseTo(275, 6);
  });

  it('folds headings and labels', () => {
    expect(normalizeRotation(Math.PI)).toBeCloseTo(Math.PI, 12);
    expect(normalizeRotation(-Math.PI)).toBeCloseTo(Math.PI, 12);
    expect(normalizeRotation(350 * DEG)).toBeCloseTo(-10 * DEG, 12);
    expect(normalizeRotation(-725 * DEG)).toBeCloseTo(-5 * DEG, 12);
    for (let a = -720; a <= 720; a += 7) {
      const upright = uprightAngle(a * DEG);
      expect(Math.abs(upright)).toBeLessThanOrEqual(90 * DEG + 1e-9);
      // Still along the same line.
      expect(Math.sin(upright - a * DEG)).toBeCloseTo(0, 9);
    }
  });

  it('centres beside the island on a turned map too', () => {
    const camera = { ...anchor, rotation: 50 * DEG };
    const beside = centerBeside(camera, 120);
    const s = 256 * 2 ** anchor.zoom;
    // Where the wanted centre lands under the shifted camera: the middle of what is uncovered.
    const d = unrotateVector(
      (camera.center[0] - beside.center[0]) * s,
      (camera.center[1] - beside.center[1]) * s,
      -camera.rotation
    );
    expect(d.x).toBeCloseTo(60, 4);
    expect(d.y).toBeCloseTo(0, 4);
  });
});

describe('telling a twist from a pinch', () => {
  type Finger = readonly [number, number];

  /** Whether the map starts to turn while a finger goes along `path` and the other stays at 0,0. */
  function turns(path: readonly Finger[]): boolean {
    const span = ([x, y]: Finger) => Math.hypot(x, y);
    let turned = 0;
    let zoomed = 0;
    for (let i = 1; i < path.length; i++) {
      const [ax, ay] = path[i - 1]!;
      const [bx, by] = path[i]!;
      turned += Math.atan2(ax * by - ay * bx, ax * bx + ay * by);
      zoomed = furthestZoom(zoomed, span(path[i]!) / span(path[0]!));
      if (rotationEngages(turned, zoomed)) return true;
    }
    return false;
  }

  /** A finger moving straight, on a line that passes `offset` px beside the other finger. */
  function pinch(from: number, to: number, offset: number): Finger[] {
    const along = (span: number) => Math.sqrt(span * span - offset * offset);
    return Array.from({ length: 101 }, (_, i) => [
      along(from) + ((along(to) - along(from)) * i) / 100,
      offset,
    ]);
  }

  /** A finger going `degrees` around the other while the span between them scales by `zoom`. */
  function twist(degrees: number, zoom = 1): Finger[] {
    return Array.from({ length: 101 }, (_, i) => {
      const a = (degrees * DEG * i) / 100;
      const r = 160 * zoom ** (i / 100);
      return [r * Math.cos(a), r * Math.sin(a)];
    });
  }

  it.each([10, 20, 30, 40])('stays put through a pinch %d px off centre', (offset) => {
    const zoomIn = pinch(60, 280, offset);
    const zoomOut = pinch(280, 60, offset);
    expect(turns(zoomIn)).toBe(false);
    expect(turns(zoomOut)).toBe(false);
    // Out and back in, letting go where it started: the zoom still counts.
    expect(turns([...zoomIn, ...zoomOut])).toBe(false);
    expect(turns([...zoomOut, ...zoomIn])).toBe(false);
  });

  it('turns for a twist, either way round, with the slack a hand has', () => {
    for (const zoom of [1, 0.8, 1.25]) {
      expect(turns(twist(25, zoom))).toBe(true);
      expect(turns(twist(-25, zoom))).toBe(true);
    }
    expect(turns(twist(10))).toBe(false);
  });

  it('still turns in a gesture that zoomed a long way first', () => {
    const [x] = pinch(60, 280, 0).at(-1)!;
    const after = twist(45).map(([tx, ty]): Finger => [(tx * x) / 160, (ty * x) / 160]);
    expect(turns([...pinch(60, 280, 0), ...after])).toBe(true);
  });
});

describe('regions for a turned view', () => {
  const area = (zoom: number, rotation: number) => {
    const spec = computeRegionSpec({ ...anchor, zoom, rotation }, viewport, { dataZooms });
    return spec.nominalSize!.width * spec.nominalSize!.height;
  };

  it('bounds every corner of the screen', () => {
    for (let a = 0; a < 360; a += 15) {
      const camera = { ...anchor, rotation: a * DEG };
      const rect = visibleWorldRect(camera, viewport);
      for (const [x, y] of [
        [0, 0],
        [viewport.width, 0],
        [0, viewport.height],
        [viewport.width, viewport.height],
      ]) {
        const [wx, wy] = pick(x, y, { k: 1, tx: 0, ty: 0 }, a * DEG);
        expect(wx).toBeGreaterThanOrEqual(rect.minX - 1e-12);
        expect(wx).toBeLessThanOrEqual(rect.maxX + 1e-12);
        expect(wy).toBeGreaterThanOrEqual(rect.minY - 1e-12);
        expect(wy).toBeLessThanOrEqual(rect.maxY + 1e-12);
      }
      const spec = computeRegionSpec(camera, viewport, { dataZooms });
      expect(coversView(spec, camera, viewport)).toBe(true);
      // Fresh, so it must not ask to be rebuilt at once.
      expect(shouldPrefetchRegion(spec, camera, viewport, dataZooms)).toBe(false);
    }
    expect(viewExtent(anchor, viewport)).toBe(viewport);
  });

  it('spends pan headroom rather than memory at street zoom', () => {
    for (const a of [20, 45, 70, 90]) {
      expect(area(15, a * DEG) / area(15, 0)).toBeLessThan(1.01);
    }
  });

  it('needs no rebuild to turn a street-zoom region built north-up', () => {
    const spec = computeRegionSpec(anchor, viewport, { dataZooms });
    for (let a = 0; a < 360; a += 5) {
      const camera = { ...anchor, rotation: a * DEG };
      expect(shouldPrefetchRegion(spec, camera, viewport, dataZooms)).toBe(false);
    }
  });
});

describe('the edge of the world, turned', () => {
  const world = { bounds: { minX: 0, minY: 0, maxX: 1, maxY: 1 }, minZoom: 1, maxZoom: 20 };
  const near: CameraState = { center: [0.5, 0.5], zoom: 4 };
  const limits = makeViewLimits(near, viewport, world);

  it('is never past a corner of the screen, and the engine agrees where the camera stopped', () => {
    for (let a = 0; a < 360; a += 15) {
      for (const [dx, dy] of [
        [1e5, 1e5],
        [-1e5, -1e5],
        [1e5, -1e5],
      ]) {
        const t = applyPan({ k: 1, tx: 0, ty: 0 }, dx, dy, turnedLimits(limits, a * DEG));
        const camera = applyViewTransform(near, viewport, t, a * DEG);
        const rect = visibleWorldRect(camera, viewport);
        expect(rect.minX).toBeGreaterThan(-1e-9);
        expect(rect.minY).toBeGreaterThan(-1e-9);
        expect(rect.maxX).toBeLessThan(1 + 1e-9);
        expect(rect.maxY).toBeLessThan(1 + 1e-9);
        const clamped = clampCamera(camera, viewport, world);
        expect(clamped.center[0]).toBeCloseTo(camera.center[0], 9);
        expect(clamped.center[1]).toBeCloseTo(camera.center[1], 9);
      }
    }
    expect(turnedLimits(limits, 0)).toBe(limits);
  });
});
