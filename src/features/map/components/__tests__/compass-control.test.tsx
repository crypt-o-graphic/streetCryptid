import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import type { SharedValue } from 'react-native-reanimated';

import { CryptidThemes } from '@/constants/cryptid-theme';

import { CompassControl } from '../compass-control';

jest.mock('@/global.css', () => ({}));

let mockReact: (() => void) | null = null;
jest.mock('react-native-reanimated', () => {
  const { View } = jest.requireActual('react-native');
  const { useEffect } = jest.requireActual('react');
  const fade = { duration: () => undefined };
  return {
    __esModule: true,
    default: { View },
    FadeIn: fade,
    FadeOut: fade,
    runOnJS: (fn: unknown) => fn,
    useAnimatedStyle: (factory: () => object) => factory(),
    useAnimatedReaction: (
      prepare: () => boolean,
      react: (next: boolean, previous: boolean | null) => void
    ) => {
      useEffect(() => {
        let previous: boolean | null = null;
        mockReact = () => {
          const next = prepare();
          react(next, previous);
          previous = next;
        };
        mockReact();
      }, []); // eslint-disable-line react-hooks/exhaustive-deps
    },
  };
});

describe('CompassControl', () => {
  const rotation = { value: 0 } as SharedValue<number>;
  const onPress = jest.fn();
  let renderer: ReactTestRenderer;
  const button = () =>
    renderer.root.findAllByProps({ accessibilityLabel: 'Reset map to north' })[0];

  afterEach(() => act(() => renderer.unmount()));

  it('is there only while the map is turned, and asks for north', () => {
    act(() => {
      renderer = create(
        <CompassControl onPress={onPress} rotation={rotation} theme={CryptidThemes.daybreak} />
      );
    });
    expect(button()).toBeUndefined();

    rotation.value = -0.6;
    act(() => mockReact?.());
    act(() => button().props.onPress());
    expect(onPress).toHaveBeenCalledTimes(1);

    rotation.value = 0;
    act(() => mockReact?.());
    expect(button()).toBeUndefined();
  });
});
