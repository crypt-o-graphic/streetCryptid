import { SymbolView } from 'expo-symbols';
import { useEffect } from 'react';
import { StyleSheet, View } from 'react-native';
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withRepeat,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';

import { useIsAppActive } from '@/hooks/use-is-app-active';

const SWEEP_MS = 1_100;
const DIM = 0.22;
/** Where the hexes rest when nothing may move. */
const STILL = 0.5;

/**
 * A row of hexes with a light passing along it: the words that belong here are on their way.
 * The map's loading grid (`loading-hex-grid.tsx`) in miniature, for chrome.
 *
 * Decorative: whoever draws it says "updating" in its own accessibility label.
 */
export function HexShimmer({
  color,
  count,
  size,
}: {
  readonly color: string;
  readonly count: number;
  readonly size: number;
}) {
  const phase = useSharedValue(0);
  const reducedMotion = useReducedMotion();
  // A catch-up that the app leaves stays open off screen, for as long as it is away.
  const appActive = useIsAppActive();
  const animate = !reducedMotion && appActive;

  useEffect(() => {
    if (!animate) return;
    phase.value = 0;
    phase.value = withRepeat(
      withTiming(1, { duration: SWEEP_MS, easing: Easing.linear }),
      -1,
      false
    );
    return () => cancelAnimation(phase);
  }, [animate, phase]);

  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      pointerEvents="none"
      style={styles.row}
      testID="hex-shimmer"
    >
      {Array.from({ length: count }, (_, index) => (
        <Hex
          animate={animate}
          color={color}
          key={index}
          offset={index / Math.max(count, 4)}
          phase={phase}
          size={size}
        />
      ))}
    </View>
  );
}

function Hex({
  animate,
  color,
  offset,
  phase,
  size,
}: {
  readonly animate: boolean;
  readonly color: string;
  readonly offset: number;
  readonly phase: SharedValue<number>;
  readonly size: number;
}) {
  const style = useAnimatedStyle(() => {
    if (!animate) return { opacity: STILL };
    const wave = 0.5 + 0.5 * Math.cos(2 * Math.PI * (phase.value - offset));
    return { opacity: DIM + (1 - DIM) * wave * wave };
  });
  return (
    <Animated.View style={style}>
      <SymbolView
        name={{ ios: 'hexagon.fill', android: 'hexagon', web: 'hexagon' }}
        size={size}
        tintColor={color}
      />
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  row: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: 3,
  },
});
