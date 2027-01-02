import { StyleSheet, View } from 'react-native';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { useAnimatedReaction, withRepeat, type SharedValue } from 'react-native-reanimated';

import { CryptidThemes } from '@/constants/cryptid-theme';
import { scaleFor, worldToScreen } from '../../core/camera';
import {
  cryptidMetrics,
  oceanCryptidOpacity,
  PLACED_OCEAN_CRYPTIDS,
} from '../../core/ocean-cryptids';
import { DRIFT_LEGS, OceanCryptidLayer } from '../ocean-cryptid-layer';

jest.mock('react-native-reanimated', () => {
  const { View } = jest.requireActual('react-native');
  return {
    __esModule: true,
    default: { View },
    useAnimatedStyle: (factory: () => object) => factory(),
    useSharedValue: (value: number) => ({ value }),
    useDerivedValue: (factory: () => object) => ({ value: factory() }),
    useAnimatedReaction: jest.fn(),
    runOnJS: (fn: unknown) => fn,
    cancelAnimation: jest.fn(),
    Easing: { inOut: jest.fn(), sin: jest.fn() },
    withRepeat: jest.fn(),
    withTiming: jest.fn(),
  };
});

const NORTH_UP = { angle: { value: 0 } as SharedValue<number>, centerX: 195, centerY: 390 };

describe('OceanCryptidLayer', () => {
  const cryptid = PLACED_OCEAN_CRYPTIDS[0];
  const anchor = { center: cryptid.world, zoom: 15 };
  const viewport = { width: 390, height: 780 };
  const metrics = cryptidMetrics(cryptid.art, cryptid.waves);
  let renderer: ReactTestRenderer;

  afterEach(() => act(() => renderer?.unmount()));

  function draw(zoom: number, reducedMotion = true) {
    const k = Math.pow(2, zoom - anchor.zoom);
    const shared = (value: number) => ({ value }) as SharedValue<number>;
    act(() => {
      renderer = create(
        <OceanCryptidLayer
          anchor={anchor}
          cryptids={[cryptid]}
          palette={CryptidThemes.daybreak.canvas}
          reducedMotion={reducedMotion}
          scale={shared(k)}
          translateX={shared((viewport.width / 2) * (1 - k))}
          translateY={shared((viewport.height / 2) * (1 - k))}
          rotation={NORTH_UP}
          viewport={viewport}
        />
      );
    });
    return figureStyle();
  }

  function figureStyle() {
    const figure = renderer.root
      .findAllByType(View)
      .find((node) => node.props.pointerEvents === 'none');
    return figure && StyleSheet.flatten(figure.props.style);
  }

  it.each([1, 2, 3, 4, 5, 6])(
    'keeps the center pinned to its ocean coordinate at zoom %s',
    (zoom) => {
      const style = draw(zoom)!;
      const position = worldToScreen({ ...anchor, zoom }, viewport, cryptid.world);
      expect(style.transform[0].translateX + metrics.width / 2).toBeCloseTo(position[0], 8);
      expect(style.transform[1].translateY + metrics.height / 2).toBeCloseTo(position[1], 8);
      expect(style.opacity).toBeCloseTo(oceanCryptidOpacity(zoom), 8);
      // Screen size changes, but the footprint's world size never does.
      expect((metrics.width * style.transform[2].scale) / scaleFor(zoom)).toBeCloseTo(
        metrics.width / scaleFor(4),
        10
      );
    }
  );

  it('is not mounted, and animates nothing, at street zoom', () => {
    jest.mocked(withRepeat).mockClear();
    expect(draw(15, false)).toBeUndefined();
    expect(withRepeat).not.toHaveBeenCalled();
  });

  it('comes and goes with the live zoom, without waiting for a tile-camera commit', () => {
    draw(15);
    const [, react] = jest.mocked(useAnimatedReaction).mock.lastCall!;
    act(() => react(true, false));
    expect(figureStyle()).toBeDefined();
    act(() => react(false, true));
    expect(figureStyle()).toBeUndefined();
  });

  it('drifts for a while and rests where it started', () => {
    jest.mocked(withRepeat).mockClear();
    draw(4, false);
    expect(jest.mocked(withRepeat).mock.calls).toEqual([[undefined, DRIFT_LEGS, true]]);
    expect(DRIFT_LEGS).toBeGreaterThan(0);
    expect(DRIFT_LEGS % 2).toBe(0);
  });
});
