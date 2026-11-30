import { Pressable, StyleSheet, Text, View } from 'react-native';

import type { CryptidTheme } from '@/constants/cryptid-theme';
import { Spacing } from '@/constants/theme';
import { PressableAction } from '@/features/social/components/pressable-action';

/**
 * The one-off "what's new" for repeaters, in the map's banner slot. Tapping it opens
 * {@link RepeatersIntroSheet}; the cross spends it without opening anything.
 *
 * It borrows `SharingMutedBanner`'s shape on purpose, and differs from it in the two ways that
 * matter: it is green rather than amber, because it is news rather than trouble, and it can be
 * closed, because nothing is wrong. The map never shows both: the muted banner has the slot
 * whenever it applies, and this one waits for a launch where it does not.
 */
export function RepeatersIntroBanner({
  theme,
  onOpen,
  onDismiss,
}: {
  readonly theme: CryptidTheme;
  readonly onOpen: () => void;
  readonly onDismiss: () => void;
}) {
  const { chrome } = theme;
  return (
    <PressableAction
      accessibilityHint="Shows what repeaters are."
      accessibilityLabel="New: repeaters, servers you can host yourself."
      accessibilityRole="button"
      haptic="tap"
      onPress={onOpen}
      style={[styles.banner, { backgroundColor: chrome.island, borderColor: chrome.green }]}
      testID="repeaters-intro-open"
    >
      <View style={styles.copy}>
        <View style={styles.head}>
          <View style={[styles.pip, { backgroundColor: chrome.green }]} />
          <Text style={[styles.label, { color: chrome.green }]} numberOfLines={1}>
            NEW! · REPEATERS
          </Text>
        </View>
        <Text style={[styles.detail, { color: chrome.ink }]} numberOfLines={2}>
          Introducing repeaters, servers you can host yourself. Tap to see what’s new.
        </Text>
      </View>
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
    </PressableAction>
  );
}

const styles = StyleSheet.create({
  banner: {
    alignItems: 'flex-start',
    borderRadius: Spacing.two,
    borderWidth: 1,
    flexDirection: 'row',
    gap: Spacing.two,
    paddingLeft: Spacing.three,
    paddingRight: Spacing.two,
    paddingVertical: Spacing.two,
  },
  copy: { flex: 1, gap: Spacing.half, minWidth: 0 },
  head: { alignItems: 'center', flexDirection: 'row', gap: Spacing.one },
  pip: { borderRadius: 3, height: 6, width: 6 },
  label: {
    fontFamily: 'IBMPlexMono_500Medium',
    fontSize: 10,
    letterSpacing: 1.2,
  },
  detail: {
    fontFamily: 'IBMPlexMono_400Regular',
    fontSize: 12,
    lineHeight: 16,
  },
  close: {
    alignItems: 'center',
    height: 24,
    justifyContent: 'center',
    width: 24,
  },
  closeGlyph: { fontSize: 14 },
});
