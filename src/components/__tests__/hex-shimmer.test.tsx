import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { cancelAnimation, withRepeat } from 'react-native-reanimated';

import { HexShimmer } from '../hex-shimmer';

let mockActive = true;
let mockReducedMotion = false;
jest.mock('expo-symbols', () => ({ SymbolView: 'SymbolView' }));
jest.mock('@/hooks/use-is-app-active', () => ({ useIsAppActive: () => mockActive }));
jest.mock('react-native-reanimated', () => {
  const { useRef } = jest.requireActual('react');
  return {
    __esModule: true,
    default: { View: 'AnimatedView' },
    useSharedValue: (value: number) => useRef({ value }).current,
    useAnimatedStyle: (factory: () => object) => factory(),
    useReducedMotion: () => mockReducedMotion,
    Easing: { linear: (n: number) => n },
    withTiming: (n: number) => n,
    withRepeat: jest.fn((n: number) => n),
    cancelAnimation: jest.fn(),
  };
});

describe('HexShimmer', () => {
  let renderer: ReactTestRenderer;
  const element = () => <HexShimmer color="#7de3b0" count={3} size={12} />;

  beforeEach(() => {
    mockActive = true;
    mockReducedMotion = false;
    jest.clearAllMocks();
  });
  afterEach(() => act(() => renderer.unmount()));

  it('draws its hexes and runs', () => {
    act(() => void (renderer = create(element())));
    expect(renderer.root.findAllByType('SymbolView' as never)).toHaveLength(3);
    expect(withRepeat).toHaveBeenCalledTimes(1);
  });

  it('stops while the app is off screen, where a catch-up can stay open for hours', () => {
    act(() => void (renderer = create(element())));
    mockActive = false;
    act(() => renderer.update(element()));
    expect(cancelAnimation).toHaveBeenCalled();
    expect(withRepeat).toHaveBeenCalledTimes(1);
  });

  it('holds still under reduced motion', () => {
    mockReducedMotion = true;
    act(() => void (renderer = create(element())));
    expect(withRepeat).not.toHaveBeenCalled();
  });
});
