import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import { CryptidThemes } from '@/constants/cryptid-theme';
import { MapDrawer } from '../map-drawer';

type PanEvent = { translationY: number; velocityY: number };
type TestGesture = {
  start?: () => void;
  update?: (event: PanEvent) => void;
  end?: (event: PanEvent) => void;
  finalize?: () => void;
  isEnabled: boolean;
};
const mockPans: TestGesture[] = [];
/** The list's scroll offset, as the UI thread would report it to the pan. */
const mockScrollY = { value: 0 };
const mockScrollTo = jest.fn();
const mockWithSpring = jest.fn((value: number) => value);

jest.mock('react-native-gesture-handler', () => ({
  GestureDetector: ({ children }: { children: React.ReactNode }) => children,
  Gesture: {
    Native: () => ({}),
    Pan: () => {
      const gesture = {
        enabled: (on: boolean) => {
          gesture.isEnabled = on;
          return gesture;
        },
        simultaneousWithExternalGesture: () => gesture,
        onStart: (fn: TestGesture['start']) => {
          gesture.start = fn;
          return gesture;
        },
        onUpdate: (fn: TestGesture['update']) => {
          gesture.update = fn;
          return gesture;
        },
        onEnd: (fn: TestGesture['end']) => {
          gesture.end = fn;
          return gesture;
        },
        onFinalize: (fn: TestGesture['finalize']) => {
          gesture.finalize = fn;
          return gesture;
        },
        start: undefined as TestGesture['start'],
        update: undefined as TestGesture['update'],
        end: undefined as TestGesture['end'],
        finalize: undefined as TestGesture['finalize'],
        isEnabled: true,
      };
      mockPans.push(gesture);
      return gesture;
    },
  },
}));
jest.mock('react-native-reanimated', () => {
  const { ScrollView, View } = jest.requireActual('react-native');
  const { useRef } = jest.requireActual('react');
  return {
    __esModule: true,
    default: { ScrollView, View },
    useAnimatedRef: () => useRef(null),
    useScrollViewOffset: () => mockScrollY,
    scrollTo: (...args: unknown[]) => mockScrollTo(...args),
    useSharedValue: (value: number) => useRef({ value }).current,
    useAnimatedStyle: (factory: () => object) => factory(),
    useDerivedValue: (factory: () => number) => ({ value: factory() }),
    interpolate: () => 0,
    runOnJS: (fn: () => void) => fn,
    withSpring: (value: number) => mockWithSpring(value),
    withTiming: (value: number) => value,
  };
});
jest.mock('../island-tabs', () => ({ IslandTabs: () => null }));
jest.mock('@/global.css', () => ({}));

/** The wrapper whose natural height `peek` is derived from — the laid-out View inside the body. */
function measuredBody(renderer: ReactTestRenderer) {
  return renderer.root
    .findByType(ScrollView)
    .findAllByType(View)
    .find((node) => typeof node.props.onLayout === 'function')!;
}

describe('MapDrawer grip', () => {
  let renderer: ReactTestRenderer;
  afterEach(() => {
    act(() => renderer?.unmount());
    mockPans.length = 0;
    mockScrollY.value = 0;
    mockScrollTo.mockClear();
  });

  function render(detent: 'collapsed' | 'full', bodyHeight?: number) {
    const onDetentChange = jest.fn();
    act(() => {
      renderer = create(
        <MapDrawer
          activeTab="friends"
          detent={detent}
          minDetent="collapsed"
          maxDetent="full"
          insetBottom={34}
          insetTop={59}
          screenHeight={844}
          signal="#2f9e6a"
          theme={CryptidThemes.daybreak}
          onDetentChange={onDetentChange}
          onSelectTab={jest.fn()}
        >
          <Text>Roster</Text>
        </MapDrawer>
      );
    });
    if (bodyHeight !== undefined) {
      act(() => {
        measuredBody(renderer).props.onLayout({ nativeEvent: { layout: { height: bodyHeight } } });
      });
    }
    return onDetentChange;
  }

  // A roster taller than the screen owns every drag on its own rows, so the grip is the only way
  // back down. It must therefore ignore the rule the body follows.
  it('lets the grip collapse fully even from a list that owns its own drags', () => {
    const onDetentChange = render('full', 900);
    act(() => {
      const grip = mockPans[mockPans.length - 2];
      grip.start?.();
      grip.update?.({ translationY: 700, velocityY: 0 });
      grip.end?.({ translationY: 700, velocityY: 0 });
    });
    expect(onDetentChange).toHaveBeenCalledWith('collapsed');
  });

  it('leaves a downward drag to a list scrolled away from its top', () => {
    const onDetentChange = render('full', 900);
    mockScrollY.value = 120;
    act(() => {
      const body = mockPans[mockPans.length - 1];
      body.start?.();
      body.update?.({ translationY: 700, velocityY: 0 });
      body.end?.({ translationY: 700, velocityY: 0 });
    });
    expect(onDetentChange).not.toHaveBeenCalled();
  });

  it('leaves an upward drag to the list', () => {
    const onDetentChange = render('full', 900);
    act(() => {
      const body = mockPans[mockPans.length - 1];
      body.start?.();
      body.update?.({ translationY: -300, velocityY: 0 });
      body.end?.({ translationY: -300, velocityY: 0 });
    });
    expect(onDetentChange).not.toHaveBeenCalled();
  });

  // What a system sheet does over a scroll view: a list at its first row hands a pull to the sheet.
  it('shrinks when a list at its top is pulled down', () => {
    const onDetentChange = render('full', 900);
    act(() => {
      const body = mockPans[mockPans.length - 1];
      body.start?.();
      body.update?.({ translationY: 350, velocityY: 0 });
      body.update?.({ translationY: 700, velocityY: 0 });
      body.end?.({ translationY: 700, velocityY: 0 });
    });
    expect(onDetentChange).toHaveBeenCalledWith('collapsed');
  });

  // Once the drawer has a drag, an upward frame raises the drawer; the list must not scroll too.
  it('holds the list at its top while the drawer has the drag', () => {
    render('full', 900);
    act(() => {
      const body = mockPans[mockPans.length - 1];
      body.start?.();
      body.update?.({ translationY: 300, velocityY: 0 });
      mockScrollY.value = 40;
      body.update?.({ translationY: 260, velocityY: 0 });
    });
    expect(mockScrollTo).toHaveBeenCalled();
  });

  // The roster that could not be read to its end: nine friends overflow a docked sheet by less
  // than the bottom inset the tab row takes back, and an estimate of the frame switched scrolling
  // off. The list at the top stop is always scrollable; not bouncing is what keeps a body that
  // fits from moving.
  it('scrolls the list at the top stop whatever the body measured', () => {
    render('full', 709);
    const list = renderer.root.findByType(ScrollView);
    expect(list.props.scrollEnabled).toBe(true);
    expect(list.props.bounces).toBe(false);
  });

  it('keeps the handle — and the collapsed summary — readable by VoiceOver', () => {
    const onDetentChange = render('collapsed');
    const grip = renderer.root.findByProps({ accessibilityLabel: 'Panel size' });
    expect(grip.props.accessibilityValue.text).toBe('Minimized');
    // The collapsed body is a one-line summary now rather than a clipped nothing, so hiding it
    // would take the one fact the panel is still showing away from a screen reader.
    expect(renderer.root.findByType(ScrollView).props.accessibilityElementsHidden).toBeUndefined();
    act(() => grip.props.onAccessibilityAction({ nativeEvent: { actionName: 'increment' } }));
    expect(onDetentChange).toHaveBeenCalledWith('peek');
  });
});

describe('MapDrawer body drags', () => {
  let renderer: ReactTestRenderer;
  afterEach(() => {
    act(() => renderer?.unmount());
    mockPans.length = 0;
  });

  function render(options: {
    detent: 'peek' | 'mid';
    maxDetent: 'peek' | 'mid';
    /** The body's own natural height, as `onLayout` would report it. */
    bodyHeight: number;
  }) {
    const onDetentChange = jest.fn();
    act(() => {
      renderer = create(
        <MapDrawer
          activeTab="friends"
          detent={options.detent}
          minDetent="peek"
          maxDetent={options.maxDetent}
          insetBottom={34}
          insetTop={59}
          screenHeight={844}
          signal="#2f9e6a"
          theme={CryptidThemes.daybreak}
          onDetentChange={onDetentChange}
          onSelectTab={jest.fn()}
        >
          <Text>A friend</Text>
        </MapDrawer>
      );
    });
    act(() => {
      measuredBody(renderer).props.onLayout({
        nativeEvent: { layout: { height: options.bodyHeight } },
      });
    });
    return onDetentChange;
  }

  function dragBodyDown() {
    act(() => {
      const body = mockPans[mockPans.length - 1];
      body.start?.();
      body.update?.({ translationY: 400, velocityY: 0 });
      body.end?.({ translationY: 400, velocityY: 0 });
    });
  }

  // The bug this rule exists for: the drawer resized the very ScrollView the finger was reading,
  // so the list overscrolled and a friend's pane swapped to its shorter summary mid-drag.
  it('leaves a downward drag to a body scrolled away from its top', () => {
    const onDetentChange = render({ detent: 'mid', maxDetent: 'mid', bodyHeight: 500 });
    mockScrollY.value = 80;
    dragBodyDown();
    mockScrollY.value = 0;
    expect(onDetentChange).not.toHaveBeenCalled();
  });

  it('still closes on a downward drag when the body has nothing to scroll', () => {
    const onDetentChange = render({ detent: 'mid', maxDetent: 'mid', bodyHeight: 100 });
    dragBodyDown();
    expect(onDetentChange).toHaveBeenCalledWith('peek');
  });

  // The ME panel: one detent, sized to its own body to the pixel. A rubber-band dip there made the
  // ScrollView shorter than its content, so a panel with nothing to scroll scrolled.
  it('does not drag a drawer that has nowhere to go', () => {
    render({ detent: 'peek', maxDetent: 'peek', bodyHeight: 100 });
    expect(mockPans.every((pan) => pan.isEnabled)).toBe(false);
  });

  it('keeps dragging a drawer that does have somewhere to go', () => {
    render({ detent: 'peek', maxDetent: 'mid', bodyHeight: 100 });
    expect(mockPans[mockPans.length - 1].isEnabled).toBe(true);
  });
});

describe('MapDrawer — the allowed range moving under a resting drawer', () => {
  let renderer: ReactTestRenderer;
  afterEach(() => {
    act(() => renderer?.unmount());
    mockPans.length = 0;
  });

  function render(minDetent: 'collapsed' | 'peek', onDetentChange: jest.Mock) {
    act(() => {
      renderer = create(
        <MapDrawer
          activeTab="me"
          detent="collapsed"
          minDetent={minDetent}
          maxDetent="peek"
          insetBottom={34}
          insetTop={59}
          screenHeight={844}
          signal="#2f9e6a"
          theme={CryptidThemes.daybreak}
          onDetentChange={onDetentChange}
          onSelectTab={jest.fn()}
        >
          <Text>Seattle</Text>
        </MapDrawer>
      );
    });
  }

  // Zooming the map past the exploration cutoff takes `collapsed` away from the ME panel, while
  // the screen's own detent state still says `collapsed`. The drawer used to resolve its HEIGHT to
  // peek and say nothing, so the body went on rendering its collapsed one-liner inside an island
  // sized for the expanded one — and `measureBody`, which declines to measure at `collapsed`, kept
  // feeding that stale height back. The correction has to reach the caller.
  it('hands the caller back a detent that has left the allowed range', () => {
    const onDetentChange = jest.fn();
    render('peek', onDetentChange);
    expect(onDetentChange).toHaveBeenCalledWith('peek');
  });

  it('says nothing while the detent is still allowed', () => {
    const onDetentChange = jest.fn();
    render('collapsed', onDetentChange);
    expect(onDetentChange).not.toHaveBeenCalled();
  });

  it('measures the body once the drawer is no longer really collapsed', () => {
    const onDetentChange = jest.fn();
    render('peek', onDetentChange);
    // The guard keys on where the drawer actually is, not on the stale prop — otherwise `peek`
    // keeps the height of a body that has left the screen.
    act(() => {
      measuredBody(renderer).props.onLayout({ nativeEvent: { layout: { height: 46 } } });
    });
    // The mocked animated style is read at render and the height is written by an effect after it,
    // so it takes one more render to show. A second measurement is that render.
    act(() => {
      measuredBody(renderer).props.onLayout({ nativeEvent: { layout: { height: 60 } } });
    });
    // Peek is the measured body plus the tab bar (one stop, so no grip strip).
    const heights = renderer.root
      .findAllByType(View)
      .map((node) => StyleSheet.flatten(node.props.style)?.height);
    expect(heights).toContain(46 + 52);
  });
});

describe('MapDrawer — pinned at collapsed', () => {
  let renderer: ReactTestRenderer;
  afterEach(() => {
    act(() => renderer?.unmount());
    mockPans.length = 0;
  });

  function render(maxDetent: 'collapsed' | 'peek') {
    act(() => {
      renderer = create(
        <MapDrawer
          activeTab="me"
          detent="collapsed"
          minDetent="collapsed"
          maxDetent={maxDetent}
          insetBottom={34}
          insetTop={59}
          screenHeight={844}
          signal="#2f9e6a"
          theme={CryptidThemes.daybreak}
          onDetentChange={jest.fn()}
          onSelectTab={jest.fn()}
        >
          <Text>Washington</Text>
        </MapDrawer>
      );
    });
  }

  // Zooming out past the band where coverage is measurable leaves ME with `collapsed` as its only
  // stop. It must lose the grip — there is nowhere to drag to — but not the strip's height, or the
  // bubble shrinks by a grip at the moment the map crosses the cutoff.
  it('keeps the grip strip’s space but drops the control', () => {
    render('collapsed');
    expect(hosts(renderer, { accessibilityLabel: 'Panel size' })).toHaveLength(0);
    expect(hosts(renderer, { testID: 'map-drawer-grip-space' })).toHaveLength(1);
  });

  it('has the control back as soon as there is somewhere to drag', () => {
    render('peek');
    expect(hosts(renderer, { accessibilityLabel: 'Panel size' })).toHaveLength(1);
    expect(hosts(renderer, { testID: 'map-drawer-grip-space' })).toHaveLength(0);
  });

  it('does not let the clipped body scroll while pinned', () => {
    render('collapsed');
    act(() => {
      measuredBody(renderer).props.onLayout({ nativeEvent: { layout: { height: 92 } } });
    });
    expect(renderer.root.findByType(ScrollView).props.scrollEnabled).toBe(false);
  });
});

describe('MapDrawer — opening', () => {
  let renderer: ReactTestRenderer;
  beforeEach(() => mockWithSpring.mockClear());
  afterEach(() => {
    act(() => renderer?.unmount());
    mockPans.length = 0;
  });

  function drawer(screenHeight: number, maxDetent: 'collapsed' | 'peek' = 'peek') {
    return (
      <MapDrawer
        activeTab="me"
        detent="peek"
        minDetent="collapsed"
        maxDetent={maxDetent}
        insetBottom={34}
        insetTop={59}
        screenHeight={screenHeight}
        signal="#2f9e6a"
        theme={CryptidThemes.daybreak}
        onDetentChange={jest.fn()}
        onSelectTab={jest.fn()}
      >
        <Text>Seattle</Text>
      </MapDrawer>
    );
  }
  const measure = (height: number) =>
    act(() => {
      measuredBody(renderer).props.onLayout({ nativeEvent: { layout: { height } } });
    });
  /** The drawer's own height, as of a fresh render (the mocked style is read at render). */
  function drawerHeight(element: React.ReactElement) {
    act(() => renderer.update(element));
    return StyleSheet.flatten(renderer.root.findAllByType(View)[0].props.style).height;
  }
  const PEEK = 92 + 52 + 16;

  // The two layout events race on a phone. Screen first used to open the island at full height and
  // spring it back down.
  it.each(['screen', 'body'])('goes straight to its resting height, %s measured first', (first) => {
    act(() => {
      renderer = create(drawer(0));
    });
    if (first === 'body') measure(92);
    const early = drawerHeight(drawer(844));
    if (first === 'screen') {
      expect(early).toBe(0);
      measure(92);
    }
    expect(drawerHeight(drawer(844))).toBe(PEEK);
    expect(mockWithSpring).not.toHaveBeenCalled();
  });

  // ME lays out the same at both stops, so leaving `collapsed` brings no second layout event.
  it('knows its summary height after opening collapsed', () => {
    act(() => {
      renderer = create(drawer(844, 'collapsed'));
    });
    measure(92);
    drawerHeight(drawer(844));
    expect(drawerHeight(drawer(844))).toBe(PEEK);
    expect(mockWithSpring.mock.calls).toEqual([[PEEK]]);
  });
});

/** Host Views carrying `props` — `findAllByProps` also matches the composite wrapping each one. */
function hosts(renderer: ReactTestRenderer, props: Record<string, string>) {
  return renderer.root
    .findAllByType(View)
    .filter((node) => Object.entries(props).every(([key, value]) => node.props[key] === value));
}
