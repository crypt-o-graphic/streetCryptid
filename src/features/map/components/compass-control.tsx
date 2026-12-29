import { useState } from 'react';
import { StyleSheet, View } from 'react-native';
import Animated, {
  FadeIn,
  FadeOut,
  runOnJS,
  useAnimatedReaction,
  useAnimatedStyle,
  type SharedValue,
} from 'react-native-reanimated';

import type { CryptidTheme } from '@/constants/cryptid-theme';

import { NORTH_EPSILON_RAD } from '../core/rotation';
import { FAB_RADIUS, IslandPressable, islandStyles } from './glass-surface';

interface CompassControlProps {
  /** The map's live rotation, radians clockwise. */
  readonly rotation: SharedValue<number>;
  readonly theme: CryptidTheme;
  onPress(): void;
}

const FADE_MS = 160;

/**
 * Which way north is, while the map is turned; press it to put north back at the top.
 *
 * Absent on a north-up map, where it would say nothing. It follows the rotation on the UI thread
 * and re-renders only itself, when it comes and goes: the screen it sits on also holds the map.
 *
 * The needle's north half is the amber of the layers and locate icons it floats with.
 */
export function CompassControl({ rotation, theme, onPress }: CompassControlProps) {
  const { chrome } = theme;
  const [turned, setTurned] = useState(false);
  useAnimatedReaction(
    () => Math.abs(rotation.value) > NORTH_EPSILON_RAD,
    (next, previous) => {
      if (next !== previous) runOnJS(setTurned)(next);
    },
    [rotation]
  );
  const needleStyle = useAnimatedStyle(
    () => ({ transform: [{ rotate: `${rotation.value}rad` }] }),
    [rotation]
  );

  if (!turned) return null;
  return (
    <Animated.View entering={FadeIn.duration(FADE_MS)} exiting={FadeOut.duration(FADE_MS)}>
      <IslandPressable
        accessibilityHint="Turns the map so north is at the top"
        accessibilityLabel="Reset map to north"
        accessibilityRole="button"
        onPress={onPress}
        radius={FAB_RADIUS}
        style={islandStyles.fab}
        theme={theme}
      >
        <Animated.View style={[styles.needle, needleStyle]}>
          <View style={[styles.north, { borderBottomColor: chrome.amber }]} />
          <View style={[styles.south, { borderTopColor: chrome.steel }]} />
        </Animated.View>
      </IslandPressable>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  needle: {
    alignItems: 'center',
    height: 28,
    width: 28,
  },
  // Two triangles from borders, meeting at the pivot.
  north: {
    borderBottomWidth: 14,
    borderLeftColor: 'transparent',
    borderLeftWidth: 5,
    borderRightColor: 'transparent',
    borderRightWidth: 5,
    height: 0,
    width: 0,
  },
  south: {
    borderLeftColor: 'transparent',
    borderLeftWidth: 5,
    borderRightColor: 'transparent',
    borderRightWidth: 5,
    borderTopWidth: 14,
    height: 0,
    opacity: 0.45,
    width: 0,
  },
});
