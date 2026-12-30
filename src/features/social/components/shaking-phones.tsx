import { SymbolView } from 'expo-symbols';
import { useEffect } from 'react';
import { StyleSheet, View } from 'react-native';
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withDelay,
  withRepeat,
  withSequence,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';

import { useIsAppActive } from '@/hooks/use-is-app-active';

const TILT_DEG = 16;
/** One swing. Four of them read as a shake; slower reads as a wobble. */
const SWING_MS = 90;
/** The still gap between shakes, so it reads as an instruction and not as an alarm. */
const REST_MS = 900;

/**
 * Two phones shaking together: the whole instruction, for someone who reads nothing else on the
 * pairing screen. The glyphs carry their own motion lines, so it still says "shake" when standing
 * still, which is what reduced motion gets.
 */
export function ShakingPhones({ color, size }: { readonly color: string; readonly size: number }) {
  const appActive = useIsAppActive();
  const reducedMotion = useReducedMotion();
  const moving = appActive && !reducedMotion;
  const tilt = useSharedValue(0);

  useEffect(() => {
    if (!moving) return;
    const swing = (to: number) =>
      withTiming(to, { duration: SWING_MS, easing: Easing.inOut(Easing.quad) });
    tilt.value = withRepeat(
      withSequence(withDelay(REST_MS, swing(1)), swing(-1), swing(1), swing(-1), swing(0)),
      -1
    );
    return () => {
      cancelAnimation(tilt);
      tilt.value = 0;
    };
  }, [moving, tilt]);

  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={styles.pair}
    >
      <Phone color={color} side={1} size={size} tilt={tilt} />
      <Phone color={color} side={-1} size={size} tilt={tilt} />
    </View>
  );
}

function Phone({
  color,
  side,
  size,
  tilt,
}: {
  readonly color: string;
  readonly side: 1 | -1;
  readonly size: number;
  readonly tilt: SharedValue<number>;
}) {
  const swinging = useAnimatedStyle(() => ({
    transform: [{ rotate: `${tilt.value * side * TILT_DEG}deg` }],
  }));
  return (
    <Animated.View style={swinging}>
      <SymbolView
        name={{
          ios: 'iphone.radiowaves.left.and.right',
          android: 'vibration',
          web: 'vibration',
        }}
        size={size}
        tintColor={color}
      />
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  pair: {
    flexDirection: 'row',
    gap: 14,
  },
});
