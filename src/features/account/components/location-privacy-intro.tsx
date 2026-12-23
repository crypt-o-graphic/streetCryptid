import { Pressable, StyleSheet, View } from 'react-native';

import { useColorScheme } from '@/hooks/use-color-scheme';
import { CopyText } from '@/components/copy-text';
import { ThemedText } from '@/components/themed-text';
import { ONBOARDING_COPY } from '@/copy/onboarding';
import { CryptidThemes, Spacing } from '@/constants/theme';
import { SettingsPage } from '@/features/settings/components/settings-page';

/**
 * The first-run explanation of where a location fix actually goes, shown once, after the persona
 * step of `AccountOnboardingScreen` and as its last screen: Continue saves and finishes setup.
 *
 * There is no route to pick any more. A new install carries on the official repeater, and the
 * letter says so and where to change it (Settings → Repeaters). It stores nothing of its own — the
 * profile is the completed-onboarding marker (see `finish()` there), so this is seen exactly once
 * per install and replayed in full if setup is abandoned halfway.
 *
 * Distinct from the location step of `PermissionsGate`, which comes after onboarding, is required
 * by Play policy, states what the OS permission is used for, and carries the accept/decline that
 * gates background location. This one asks for nothing.
 *
 * The copy is product copy (`src/copy/onboarding.md`): keep it whole, and keep it honest about the middle of the network
 * seeing that two anonymous IDs exchanged bytes.
 */

/**
 * The words are in `src/copy/onboarding.md`, the letter's paragraphs separated by blank lines. Any
 * of the prose left empty there is left off the page.
 */
const COPY = ONBOARDING_COPY.privacy;
const LETTER = COPY.letter?.split('\n\n') ?? [];

export function LocationPrivacyIntro({
  onBack,
  onContinue,
  ready = true,
  saving = false,
  error = null,
}: {
  onBack: () => void;
  onContinue: () => void;
  /** False until the screen behind it can save; Continue waits. */
  ready?: boolean;
  /** Setup is being saved: both buttons wait, and Continue says so. */
  saving?: boolean;
  error?: string | null;
}) {
  const scheme = useColorScheme();
  const chrome = CryptidThemes[scheme === 'dark' ? 'deepsea' : 'daybreak'].chrome;
  const blocked = !ready || saving;

  return (
    <SettingsPage
      kind="onboarding"
      title={COPY.title}
      subtitle={COPY.lede}
      testID="privacy-onboarding"
      footerRail={{
        back: {
          label: COPY.back,
          accessibilityLabel: COPY.backLabel,
          icon: { ios: 'chevron.left', android: 'arrow_back', web: 'arrow_back' },
          disabled: saving,
          onPress: onBack,
        },
        primary: {
          label: saving ? COPY.saving : COPY.continue,
          railLabel: COPY.railContinue,
          accessibilityLabel: COPY.continueLabel,
          icon: { ios: 'checkmark', android: 'check', web: 'check' },
          disabled: blocked,
          busy: saving,
          color: chrome.green,
          ink: chrome.bg,
          testID: 'onboarding-privacy-continue',
          onPress: onContinue,
        },
      }}
      footer={
        <View style={styles.actions}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={COPY.backLabel}
            disabled={saving}
            onPress={onBack}
            style={styles.back}
          >
            <ThemedText type="smallBold">{COPY.back}</ThemedText>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={COPY.continueLabel}
            accessibilityState={{ disabled: blocked, busy: saving }}
            disabled={blocked}
            onPress={onContinue}
            testID="onboarding-privacy-continue"
            style={({ pressed }) => [
              styles.continue,
              {
                backgroundColor: chrome.green,
                opacity: blocked ? 0.4 : pressed ? 0.65 : 1,
              },
            ]}
          >
            <ThemedText type="smallBold" style={{ color: chrome.bg }}>
              {saving ? COPY.saving : COPY.continue}
            </ThemedText>
          </Pressable>
        </View>
      }
    >
      {LETTER.length ? (
        <View style={styles.body}>
          {LETTER.map((paragraph) => (
            <CopyText
              key={paragraph.slice(0, 32)}
              text={paragraph}
              type="small"
              themeColor="textSecondary"
              style={styles.paragraph}
            />
          ))}
        </View>
      ) : null}

      {COPY.caveat ? (
        <View style={[styles.card, { borderColor: chrome.amber }]}>
          <CopyText
            text={COPY.caveat}
            type="small"
            themeColor="textSecondary"
            style={styles.paragraph}
          />
        </View>
      ) : null}

      {COPY.next ? (
        <CopyText
          text={COPY.next}
          type="small"
          themeColor="textSecondary"
          style={styles.paragraph}
        />
      ) : null}
      {COPY.signoff ? (
        <ThemedText type="small" themeColor="textSecondary" style={styles.signoff}>
          {COPY.signoff}
        </ThemedText>
      ) : null}
      {error ? (
        <ThemedText accessibilityRole="alert" type="small">
          {error}
        </ThemedText>
      ) : null}
    </SettingsPage>
  );
}

const styles = StyleSheet.create({
  // Tighter than the page's own section rhythm: these are paragraphs of one argument, not
  // separate sections of a settings page.
  body: { gap: Spacing.three },
  paragraph: { lineHeight: 21 },
  signoff: { lineHeight: 21, opacity: 0.8 },
  card: {
    borderRadius: Spacing.two,
    borderWidth: StyleSheet.hairlineWidth,
    padding: Spacing.three,
  },
  actions: { flexDirection: 'row', gap: Spacing.three },
  back: { justifyContent: 'center', padding: Spacing.three },
  continue: {
    alignItems: 'center',
    borderRadius: Spacing.two,
    flex: 1,
    padding: Spacing.three,
  },
});
