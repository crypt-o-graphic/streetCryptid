import { Pressable, StyleSheet, Text, View } from 'react-native';

import type { CryptidTheme } from '@/constants/cryptid-theme';
import { Spacing } from '@/constants/theme';
import { PressableAction } from '@/features/social/components/pressable-action';

/**
 * The one-off "what's new" for repeaters, in the map's banner slot.
 *
 * It borrows `SharingMutedBanner`'s shape on purpose, and differs from it in the two ways that
 * matter: it is green rather than amber, because it is news rather than trouble, and it can be
 * closed, because nothing is wrong. The map never shows both: the muted banner has the slot
 * whenever it applies, and this one waits for a launch where it does not.
 */
export function RepeatersIntroBanner({
  theme,
  onOpenSettings,
  onDismiss,
}: {
  readonly theme: CryptidTheme;
  readonly onOpenSettings: () => void;
  readonly onDismiss: () => void;
}) {
  const { chrome } = theme;
  return (
    <View
      accessibilityRole="summary"
      style={[styles.banner, { backgroundColor: chrome.island, borderColor: chrome.green }]}
    >
      <View style={styles.head}>
        <View style={[styles.pip, { backgroundColor: chrome.green }]} />
        <Text style={[styles.label, { color: chrome.green }]} numberOfLines={1}>
          NEW! · REPEATERS
        </Text>
        <Pressable
          accessibilityLabel="Dismiss"
          accessibilityRole="button"
          hitSlop={12}
          onPress={onDismiss}
          style={styles.close}
          testID="repeaters-intro-dismiss"
        >
          <Text style={[styles.closeGlyph, { color: chrome.steel }]}>✕</Text>
        </Pressable>
      </View>
      <Text style={[styles.title, { color: chrome.ink }]}>Host your own repeaters</Text>
      <Text style={[styles.detail, { color: chrome.ink }]}>
        Repeaters do what the stash did, on your own hardware and under your control. Invite friends
        to yours, run as many as you like for a stronger mesh, or keep using the official one.
      </Text>
      <Text style={[styles.detail, { color: chrome.steel }]}>
        The official repeater (formerly the stash) now lets you choose separately whether it sends
        your location and whether it gets friends’ locations.
      </Text>
      <PressableAction
        accessibilityHint="Opens Settings, Repeaters."
        accessibilityRole="button"
        haptic="tap"
        onPress={onOpenSettings}
        style={[styles.button, { backgroundColor: chrome.green }]}
        testID="repeaters-intro-open"
      >
        {/* Ink on daybreak's green: white on it is ~3.4:1, too little for 10px text. */}
        <Text
          style={[
            styles.buttonLabel,
            { color: theme.scheme === 'dark' ? chrome.panel : chrome.ink },
          ]}
        >
          REPEATER SETTINGS
        </Text>
      </PressableAction>
    </View>
  );
}

const styles = StyleSheet.create({
  banner: {
    borderRadius: Spacing.two,
    borderWidth: 1,
    gap: Spacing.one,
    paddingLeft: Spacing.three,
    paddingRight: Spacing.two,
    paddingVertical: Spacing.two,
  },
  head: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: Spacing.one,
  },
  pip: {
    borderRadius: 3,
    height: 6,
    width: 6,
  },
  label: {
    flex: 1,
    fontFamily: 'IBMPlexMono_500Medium',
    fontSize: 10,
    letterSpacing: 1.2,
  },
  close: {
    alignItems: 'center',
    height: 24,
    justifyContent: 'center',
    width: 24,
  },
  closeGlyph: {
    fontSize: 14,
  },
  title: {
    fontFamily: 'Rajdhani_700Bold',
    fontSize: 20,
    lineHeight: 22,
  },
  detail: {
    fontFamily: 'IBMPlexMono_400Regular',
    fontSize: 12,
    lineHeight: 16,
    paddingRight: Spacing.one,
  },
  button: {
    alignSelf: 'flex-start',
    borderRadius: 6,
    marginTop: Spacing.one,
    paddingHorizontal: Spacing.three,
    paddingVertical: Spacing.two,
  },
  buttonLabel: {
    fontFamily: 'IBMPlexMono_500Medium',
    fontSize: 10,
    letterSpacing: 1.2,
  },
});
