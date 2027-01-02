import { useEffect } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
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

import type { Rgb } from '../core/types';
import { useIsAppActive } from '@/hooks/use-is-app-active';
import { projectToScreen } from '../core/rotation';
import type { MapRotation } from './use-map-rotation';

interface YouLocatorProps {
  readonly x: number;
  readonly y: number;
  readonly scale: SharedValue<number>;
  readonly translateX: SharedValue<number>;
  readonly translateY: SharedValue<number>;
  /** Turns where the marker is, never the marker: it stays level. */
  readonly rotation: MapRotation;
  readonly accent: Rgb;
  readonly panelColor: string;
  readonly selected?: boolean;
  onPress(): void;
}

/** One beat of the ring around the marker. */
const PULSE_MS = 2400;
/**
 * Beats before the ring rests, each time the marker appears or the app comes back on screen.
 *
 * It used to beat for ever. Under Fabric every frame of an animated style is a whole shadow-tree
 * commit, however small the view: on a simulator the ring alone took 3 to 4% of a core on a map that
 * otherwise rests at 1% (2026-12-31), for as long as the map was open. Anything on the map that
 * repeats must end.
 */
export const PULSE_BEATS = 3;

/** The amber YOU locator stays legible at every map zoom. */
export function YouLocator({
  x,
  y,
  scale,
  translateX,
  translateY,
  rotation,
  accent,
  panelColor,
  selected = false,
  onPress,
}: YouLocatorProps) {
  const reducedMotion = useReducedMotion();
  // Off screen is the same answer as reduced motion: stop moving. See `useIsAppActive`.
  const appActive = useIsAppActive();
  const animate = !reducedMotion && appActive;
  const pulse = useSharedValue(0);
  const color = `rgb(${accent[0]}, ${accent[1]}, ${accent[2]})`;
  const rgba = (alpha: number) => `rgba(${accent[0]}, ${accent[1]}, ${accent[2]}, ${alpha})`;
  const { angle, centerX, centerY } = rotation;
  const positionStyle = useAnimatedStyle(() => {
    const p = projectToScreen(
      x,
      y,
      scale.value,
      translateX.value,
      translateY.value,
      angle.value,
      centerX,
      centerY
    );
    return { transform: [{ translateX: p.x - 30 }, { translateY: p.y - 30 }] };
  }, [x, y, centerX, centerY]);
  const pulseStyle = useAnimatedStyle(() => ({
    opacity: 0.24 * (1 - pulse.value),
    transform: [{ scale: 1 + pulse.value * 0.35 }],
  }));

  useEffect(() => {
    if (!animate) {
      cancelAnimation(pulse);
      pulse.value = 0;
      return;
    }
    pulse.value = 0;
    // Rests at 1, where the ring is fully faded.
    pulse.value = withRepeat(
      withTiming(1, { duration: PULSE_MS, easing: Easing.out(Easing.quad) }),
      PULSE_BEATS,
      false
    );
    return () => cancelAnimation(pulse);
  }, [pulse, animate]);

  return (
    <Animated.View pointerEvents="box-none" style={[styles.anchor, positionStyle]}>
      <Pressable
        accessibilityHint="Shows your retained location trail"
        accessibilityLabel="Open your location history"
        accessibilityRole="button"
        accessibilityState={{ selected }}
        onPress={onPress}
        style={({ pressed }) => [styles.marker, { opacity: pressed ? 0.72 : 1 }]}
      >
        {!reducedMotion ? (
          <Animated.View style={[styles.pulse, { borderColor: color }, pulseStyle]} />
        ) : null}
        <View
          style={[
            styles.outerRing,
            { borderColor: selected ? color : rgba(0.4), borderWidth: selected ? 2 : 1.2 },
          ]}
        />
        <View style={[styles.innerRing, { borderColor: rgba(0.72) }]} />
        <View style={[styles.core, { backgroundColor: color }]}>
          <View style={[styles.coreDot, { backgroundColor: panelColor }]} />
        </View>
        <View style={[styles.label, { backgroundColor: panelColor }]}>
          <Text allowFontScaling={false} style={[styles.labelText, { color }]}>
            YOU
          </Text>
        </View>
      </Pressable>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  anchor: {
    height: 64,
    left: 0,
    position: 'absolute',
    top: 0,
    width: 92,
    zIndex: 3,
  },
  marker: {
    height: 64,
    position: 'absolute',
    width: 92,
  },
  pulse: {
    borderRadius: 28,
    borderWidth: 1.2,
    height: 56,
    left: 2,
    position: 'absolute',
    top: 2,
    width: 56,
  },
  outerRing: {
    borderRadius: 22,
    height: 44,
    left: 8,
    position: 'absolute',
    top: 8,
    width: 44,
  },
  innerRing: {
    borderRadius: 12,
    borderWidth: 1.4,
    height: 24,
    left: 18,
    position: 'absolute',
    top: 18,
    width: 24,
  },
  core: {
    alignItems: 'center',
    borderRadius: 6,
    height: 12,
    justifyContent: 'center',
    left: 24,
    position: 'absolute',
    top: 24,
    width: 12,
  },
  coreDot: {
    borderRadius: 2,
    height: 4,
    width: 4,
  },
  label: {
    borderRadius: 4,
    left: 42,
    paddingHorizontal: 6,
    paddingVertical: 3,
    position: 'absolute',
    top: 19,
  },
  labelText: {
    fontFamily: 'Rajdhani_700Bold',
    fontSize: 13,
    fontWeight: '700',
    lineHeight: 16,
  },
});
