import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { AppState } from 'react-native';
import { cancelAnimation, withRepeat } from 'react-native-reanimated';

import type { ScreenHexLattice } from '../../core/hex-lattice';
import { LoadingHexGrid, punchRect, reachBoxes } from '../loading-hex-grid';
import { LOADING_PATTERNS } from '../loading-hex-shader';

jest.mock('@shopify/react-native-skia', () => ({
  Group: 'Group',
  Rect: 'Rect',
  Shader: 'Shader',
  Skia: { RuntimeEffect: { Make: () => ({}) } },
}));

jest.mock('react-native-reanimated', () => ({
  useSharedValue: jest.fn((value: number) => ({ value })),
  useDerivedValue: (fn: () => object) => ({ value: fn() }),
  Easing: { linear: (n: number) => n },
  withTiming: (n: number) => n,
  withRepeat: jest.fn((n: number) => n),
  cancelAnimation: jest.fn(),
}));

const lattice: ScreenHexLattice = {
  originX: 320,
  originY: -180,
  radius: 96,
  rotation: 0.31,
  strokeWidth: 0.8,
};

let renderer: ReactTestRenderer | undefined;
beforeEach(() => {
  (AppState as unknown as { currentState: string }).currentState = 'active';
});
afterEach(() => {
  act(() => renderer?.unmount());
  jest.clearAllMocks();
});

const RECT = { x: 100000, y: -200000, width: 1170, height: 2532 };
/** A drawn rectangle that lies inside `RECT` (they are stated relative to its corner). */
const within = (rect: { x: number; y: number; width: number; height: number }) =>
  rect.x >= 0 &&
  rect.y >= 0 &&
  rect.x + rect.width <= RECT.width &&
  rect.y + rect.height <= RECT.height;

function draw(options: {
  loading: boolean;
  reducedMotion?: boolean;
  stalled?: boolean;
  covered?: { x: number; y: number; width: number; height: number } | null;
}) {
  act(() => {
    renderer = create(
      <LoadingHexGrid
        rect={RECT}
        covered={options.covered ?? null}
        lattice={lattice}
        loading={options.loading}
        stalled={options.stalled}
        reducedMotion={options.reducedMotion ?? false}
        ink={[40, 70, 80]}
      />
    );
  });
}

function uniforms() {
  return renderer!.root.findAllByType('Shader' as never)[0].props.uniforms.value;
}

function drawnRects() {
  return renderer!.root
    .findAllByType('Rect' as never)
    .map((node) => node.props as { x: number; y: number; width: number; height: number });
}

it('runs the sweep only while a build is in flight', () => {
  draw({ loading: true });
  expect(withRepeat).toHaveBeenCalledWith(1, -1, false);
  expect(uniforms().uSweep).toBe(1);
});

// A tile the server keeps refusing is retried for as long as the map is open.
it('holds the sweep still once a load has stalled, and still says it is loading', () => {
  draw({ loading: true, stalled: true });
  expect(withRepeat).not.toHaveBeenCalled();
  expect(uniforms().uSweep).toBeGreaterThan(0);
});

// A settled lattice is a static draw with nothing for Skia to repaint. Animating it unconditionally
// would pin a full-screen shader to the refresh rate for the whole life of the app.
it('leaves the settled lattice static, and still draws it', () => {
  draw({ loading: false });
  expect(withRepeat).not.toHaveBeenCalled();
  expect(cancelAnimation).toHaveBeenCalled();
  expect(uniforms().uSweep).toBe(0);
  expect(uniforms().uRadius).toBe(96);
});

it('keeps a visible but motionless grid when reduced motion is enabled', () => {
  draw({ loading: true, reducedMotion: true });
  expect(withRepeat).not.toHaveBeenCalled();
  expect(uniforms().uSweep).toBeGreaterThan(0);
});

/**
 * Off screen is the same answer as reduced motion: stop moving.
 *
 * On iOS the app is NOT suspended while sharing is on — `UIBackgroundModes: ["location"]` keeps
 * the process alive — so an unbounded `withRepeat` here pins a full-screen shader to the refresh
 * rate for a canvas nobody can see. That is a share of the 48s-of-CPU-in-60s MetricKit exceptions
 * this change exists to stop.
 */
it('does not sweep while the app is in the background', () => {
  (AppState as unknown as { currentState: string }).currentState = 'background';
  draw({ loading: true });
  expect(withRepeat).not.toHaveBeenCalled();
  expect(cancelAnimation).toHaveBeenCalled();
});

// The shader's space is the Group's, which the translation puts at the rect's corner — an origin
// left in anchor space would drop the lattice a hundred thousand pixels off the map.
it('states the lattice origin relative to the rect it draws into', () => {
  draw({ loading: false });
  expect(uniforms().uOrigin).toEqual([320 - 100000, -180 + 200000]);
});

// The whole reason the skeleton can afford to stay mounted: the region bitmap is opaque, so every
// pixel of lattice under it was shaded and then covered.
it('cuts the covered region out of the draw rather than shading under it', () => {
  draw({ loading: false, covered: { x: 100200, y: -199800, width: 400, height: 500 } });
  const rects = drawnRects().filter(within);
  expect(rects).toHaveLength(4);
  // Nothing drawn overlaps the hole, and the four pieces add back up to the whole rect.
  const hole = { left: 200, right: 600, top: 200, bottom: 700 };
  for (const rect of rects) {
    const overlapsX = rect.x < hole.right && rect.x + rect.width > hole.left;
    const overlapsY = rect.y < hole.bottom && rect.y + rect.height > hole.top;
    expect(overlapsX && overlapsY).toBe(false);
  }
  const area = rects.reduce((sum, rect) => sum + rect.width * rect.height, 0);
  expect(area).toBe(RECT.width * RECT.height - 400 * 500);
});

it('draws the whole rect when nothing is covering it', () => {
  draw({ loading: true });
  expect(drawnRects().filter(within)).toEqual([
    expect.objectContaining({ x: 0, y: 0, width: RECT.width, height: RECT.height }),
  ]);
});

// A camera flying somewhere (locate me, a tap on a friend) leaves the committed view long
// before it commits. The lattice is there too, as rectangles apart from the ones above.
it('draws the lattice around the rect as well, and none of that over the rect', () => {
  draw({ loading: false, covered: { x: RECT.x - 50, y: RECT.y - 50, width: 5000, height: 5000 } });
  const rects = drawnRects();
  // The built map covers the whole rect: nothing is drawn inside it.
  expect(rects.filter(within)).toEqual([]);
  expect(rects).toHaveLength(4);
  const far = { x: 60 * RECT.width, y: -3 * RECT.height };
  expect(
    rects.filter(
      (rect) =>
        far.x >= rect.x &&
        far.x < rect.x + rect.width &&
        far.y >= rect.y &&
        far.y < rect.y + rect.height
    )
  ).toHaveLength(1);
});

describe('punchRect', () => {
  const outer = { x: 0, y: 0, width: 100, height: 100 };

  it('keeps the whole rect when the hole misses it', () => {
    expect(punchRect(outer, { x: 400, y: 400, width: 10, height: 10 })).toEqual([
      { x: 0, y: 0, width: 100, height: 100 },
    ]);
  });

  // A region larger than the view is the ordinary case, and the one the cut exists for: it must
  // leave nothing at all to draw.
  it('leaves nothing when the hole swallows the rect', () => {
    expect(punchRect(outer, { x: -50, y: -50, width: 400, height: 400 })).toEqual([]);
  });

  it('drops the empty sides of a hole flush with an edge', () => {
    expect(punchRect(outer, { x: -20, y: -20, width: 70, height: 400 })).toEqual([
      { x: 50, y: 0, width: 50, height: 100 },
    ]);
  });
});

// "Locate me" from Tokyo to the mountains flies eighty views before the camera commits, and the
// lattice used to stop three and a half views out: the flight crossed bare background.
describe('reachBoxes', () => {
  const rect = { x: 1000, y: -500, width: 800, height: 1600 };
  const inside = (
    box: { x: number; y: number; width: number; height: number },
    x: number,
    y: number
  ) => x >= box.x && x < box.x + box.width && y >= box.y && y < box.y + box.height;

  it('covers a view a hundred views away from the rect, in any direction', () => {
    const boxes = reachBoxes(rect);
    for (const [dx, dy] of [
      [100, 0],
      [-100, 0],
      [0, 100],
      [0, -100],
      [70, -70],
    ]) {
      // Relative to the rect's own origin, as the pieces are drawn.
      const x = dx * rect.width;
      const y = dy * rect.height;
      expect(boxes.filter((box) => inside(box, x, y))).toHaveLength(1);
    }
  });

  // Inside the rect the built map and the cut-out pieces answer; a reach box there would be a
  // full-screen shader pass under an opaque bitmap, every frame.
  it('leaves the rect itself alone, so nothing of it is on screen in the ordinary case', () => {
    const boxes = reachBoxes(rect);
    for (const [x, y] of [
      [0, 0],
      [rect.width / 2, rect.height / 2],
      [rect.width - 1, rect.height - 1],
    ]) {
      expect(boxes.filter((box) => inside(box, x, y))).toHaveLength(0);
    }
  });

  it('stays inside what float32 can place to the pixel', () => {
    const huge = { x: 0, y: 0, width: 3_000_000, height: 3_000_000 };
    for (const box of reachBoxes(huge)) {
      expect(Math.abs(box.x)).toBeLessThanOrEqual(2 ** 23);
      expect(Math.abs(box.y)).toBeLessThanOrEqual(2 ** 23);
    }
  });
});

// Loading starts where the view is, so the rings spread from its middle — which is the middle of
// `rect`, in the shader's rect-relative space.
it('spreads the animation from the middle of the view', () => {
  draw({ loading: true });
  expect(uniforms().uCenter).toEqual([RECT.width / 2, RECT.height / 2]);
  expect(uniforms().uMode).toBe(LOADING_PATTERNS.twinkle);
});
