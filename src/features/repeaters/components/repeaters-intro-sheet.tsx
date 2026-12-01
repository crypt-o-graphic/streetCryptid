import { SymbolView, type SymbolViewProps } from 'expo-symbols';
import { Modal, Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Spacing } from '@/constants/theme';

import {
  IslandPanel,
  PanelActions,
  PanelButton,
  PanelRow,
  useRepeaterChrome,
} from './repeater-chrome';

/** What the announcement says, one row each. A row with a `cta` ends in a link to settings. */
export const REPEATERS_INTRO_ROWS: readonly {
  readonly title: string;
  readonly text: string;
  readonly cta?: string;
  readonly icon: SymbolViewProps['name'];
}[] = [
  {
    title: 'Your hardware, your control',
    icon: { ios: 'desktopcomputer', android: 'computer', web: 'computer' },
    text: 'A repeater does what the stash does, on a computer you run. Run as many as you want.',
  },
  {
    title: 'Go serverless',
    icon: { ios: 'icloud.slash', android: 'cloud_off', web: 'cloud_off' },
    text: 'Choose how you use the official repeater. Sending and receiving toggles are now in settings.',
  },
  {
    title: 'Open to your friends',
    icon: { ios: 'person.2', android: 'group', web: 'group' },
    text: 'Invite friends to use your repeaters too.',
    // Friends' offers are listed under Offered in Settings → Repeaters.
    cta: 'See if any of your friends have one set up',
  },
];

/**
 * The one-off repeaters announcement: a sheet the map opens by itself, once per install
 * (`useRepeatersIntro`). Built from the same island panel as `EnrollSheet`, so the first thing
 * someone learns about repeaters looks like the rest of them. Every way out (the scrim, NOT NOW,
 * the back gesture, REPEATER SETTINGS) spends it.
 */
export function RepeatersIntroSheet({
  visible,
  onDismiss,
  onOpenSettings,
}: {
  readonly visible: boolean;
  readonly onDismiss: () => void;
  readonly onOpenSettings: () => void;
}) {
  const { chrome } = useRepeaterChrome();
  const insets = useSafeAreaInsets();
  return (
    <Modal
      animationType="fade"
      onRequestClose={onDismiss}
      statusBarTranslucent
      transparent
      visible={visible}
    >
      <View style={[styles.scrim, { backgroundColor: chrome.scrim }]}>
        <Pressable
          accessibilityLabel="Not now"
          accessibilityRole="button"
          onPress={onDismiss}
          style={StyleSheet.absoluteFill}
        />
        <IslandPanel chrome={chrome} marginBottom={Math.max(insets.bottom, Spacing.two)}>
          <PanelRow>
            <Text style={[styles.title, { color: chrome.ink }]}>Introducing repeaters</Text>
            {REPEATERS_INTRO_ROWS.map((row, i) => (
              <View
                key={row.title}
                style={[
                  styles.row,
                  i > 0 && { borderTopColor: chrome.hairline, borderTopWidth: 1 },
                ]}
              >
                <View style={styles.icon}>
                  <SymbolView
                    accessible={false}
                    name={row.icon}
                    size={18}
                    tintColor={chrome.green}
                  />
                </View>
                <View style={styles.rowCopy}>
                  <Text style={[styles.rowTitle, { color: chrome.ink }]}>{row.title}</Text>
                  <Text style={[styles.rowText, { color: chrome.steel }]}>{row.text}</Text>
                  {row.cta ? (
                    <Pressable
                      accessibilityHint="Opens Settings, Repeaters, where friends' offers are listed."
                      accessibilityRole="link"
                      hitSlop={8}
                      onPress={onOpenSettings}
                      style={styles.cta}
                      testID="repeaters-intro-friends"
                    >
                      <Text
                        style={[styles.ctaLabel, { color: chrome.green }]}
                      >{`${row.cta}\u00a0→`}</Text>
                    </Pressable>
                  ) : null}
                </View>
              </View>
            ))}
          </PanelRow>
          <PanelActions>
            <PanelButton chrome={chrome} kind="outline" label="NOT NOW" onPress={onDismiss} />
            <PanelButton
              chrome={chrome}
              label="REPEATER SETTINGS"
              accessibilityLabel="Open repeater settings"
              onPress={onOpenSettings}
              testID="repeaters-intro-settings"
            />
          </PanelActions>
        </IslandPanel>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  scrim: { flex: 1, justifyContent: 'flex-end' },
  title: {
    fontFamily: 'Rajdhani_700Bold',
    fontSize: 26,
    lineHeight: 28,
    marginBottom: Spacing.one,
  },
  row: {
    flexDirection: 'row',
    gap: Spacing.two + Spacing.one,
    paddingVertical: Spacing.two,
  },
  icon: { alignItems: 'center', paddingTop: 1, width: 22 },
  rowCopy: { flex: 1, gap: 2, minWidth: 0 },
  rowTitle: {
    fontFamily: 'IBMPlexMono_500Medium',
    fontSize: 12,
    lineHeight: 16,
  },
  rowText: {
    fontFamily: 'IBMPlexMono_400Regular',
    fontSize: 11,
    lineHeight: 15,
  },
  cta: { alignSelf: 'flex-start', marginTop: Spacing.one },
  ctaLabel: {
    fontFamily: 'IBMPlexMono_500Medium',
    fontSize: 11,
    lineHeight: 15,
  },
});
