import { StyleSheet, Text } from 'react-native';
import Animated, { FadeIn, FadeOut } from 'react-native-reanimated';

import type { CryptidTheme } from '@/constants/cryptid-theme';

/** Most waits end before this, and words that flash past are worse than none. */
const LABEL_DELAY_MS = 600;

/**
 * Over the whole map screen while the newest positions come in (`social/core/catch-up.ts`), so
 * nobody is shown where their friends were hours ago. The map mounts and loads underneath it.
 */
export function CatchUpCover({ theme }: { readonly theme: CryptidTheme }) {
  return (
    <Animated.View
      accessibilityLabel="Getting the latest locations."
      accessibilityLiveRegion="polite"
      accessibilityViewIsModal
      accessible
      exiting={FadeOut.duration(220)}
      style={[styles.cover, { backgroundColor: theme.chrome.bg }]}
      testID="catch-up-cover"
    >
      <Animated.View entering={FadeIn.delay(LABEL_DELAY_MS).duration(200)}>
        <Text style={[styles.label, { color: theme.chrome.steel }]}>CATCHING UP</Text>
      </Animated.View>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  cover: {
    ...StyleSheet.absoluteFill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  label: {
    fontFamily: 'IBMPlexMono_500Medium',
    fontSize: 12,
    letterSpacing: 2,
  },
});
