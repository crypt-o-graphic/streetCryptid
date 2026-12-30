import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Pressable, StyleSheet, Switch, View, type ScrollViewInstance } from 'react-native';
import Animated, {
  Easing,
  FadeIn,
  interpolate,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';
import { SymbolView, type SymbolViewProps } from 'expo-symbols';

import { useColorScheme } from '@/hooks/use-color-scheme';
import { CopyText } from '@/components/copy-text';
import { ThemedText } from '@/components/themed-text';
import { CryptidThemes, Spacing, type CryptidChrome } from '@/constants/theme';
import { SettingsPage } from '@/features/settings/components/settings-page';
import { useTheme } from '@/hooks/use-theme';

import {
  permissionStepCanDecline,
  type PermissionJourneyRow,
  type PermissionPlatform,
  type PermissionStepId,
} from '../core/permission-steps';
import { PERMISSION_STEP_COPY, PERMISSIONS_PAGE_COPY } from '@/copy/permissions';

/**
 * `PermissionsGate`'s one page: every permission as a row on a journey, the one being asked open
 * with what it is for, and the button that raises the OS prompt behind it pinned underneath.
 * Answering collapses the row to its outcome and opens the next; `permissionJourney` says which
 * row is in which state. The rows to come are names and a lock, nothing to read: there is one
 * question at a time, and on a window with room for more people read ahead instead of answering.
 *
 * `waiting` is an iPhone that was asked and may not have been answered yet (`PermissionsGate`). The
 * row stays open and says so, with a way into Settings for a phone that did not ask at all.
 *
 * Every word on the page is in `src/copy/permissions.md` (regenerate with `just copy`). The open
 * location row IS the background-location disclosure Google Play requires before the OS prompt,
 * and is what is recorded for that declaration (`docs/play-store/record-location-disclosure-video.md`):
 * keep its title, its two feature cards and, off iOS, its "Turn on location" button as they are.
 * The web drivers (`store-shots`, `map-bench`, `island-preview`) find that button by its text.
 *
 * Off iOS every step offers "Not now". On iOS none does — see `permissionStepCanDecline`.
 */

/** The step's icon on the primary button. Its words are in `src/copy/permissions.md`. */
const STEP_ICON: Record<PermissionStepId, SymbolViewProps['name']> = {
  location: { ios: 'location.fill', android: 'my_location', web: 'my_location' },
  'background-location': {
    ios: 'location.circle',
    android: 'share_location',
    web: 'share_location',
  },
  bluetooth: { ios: 'antenna.radiowaves.left.and.right', android: 'bluetooth', web: 'bluetooth' },
  'local-network': { ios: 'wifi', android: 'wifi', web: 'wifi' },
  notifications: { ios: 'bell', android: 'notifications', web: 'notifications' },
  motion: { ios: 'figure.walk', android: 'directions_walk', web: 'directions_walk' },
  battery: { ios: 'battery.100', android: 'battery_full', web: 'battery_full' },
};

type Choice = (allow: boolean) => void;

/** The Footprints switch on the location card (`useFootprints`). */
export interface FootprintsSwitch {
  readonly on: boolean;
  readonly ready: boolean;
  readonly setOn: (on: boolean) => void;
}

const NODE = 28;
/**
 * One answer closes a row and opens the next in a single motion on the UI thread: each row's
 * detail animates its own height (see `Disclosure`), so what one row gives up the next takes and
 * the rows below barely move. Entering/exiting animations plus a layout transition did this in
 * three uncoordinated pieces — the open row grew empty and filled in late, the closing row's text
 * overlapped its neighbour while it faded, and a scroll on every layout raced both.
 */
const DISCLOSURE_MS = 300;
const DISCLOSURE_EASING = Easing.bezier(0.2, 0, 0, 1);

const PAGE = PERMISSIONS_PAGE_COPY;
const COPY = PERMISSION_STEP_COPY;

export function PermissionJourneyScreen({
  rows,
  platform,
  busy,
  waiting = false,
  footprints,
  onChoice,
  onOpenSettings,
}: {
  rows: readonly PermissionJourneyRow[];
  platform: PermissionPlatform;
  busy: boolean;
  waiting?: boolean;
  footprints: FootprintsSwitch;
  onChoice: Choice;
  onOpenSettings: () => void;
}) {
  const chrome = useChrome();
  const scroll = useRef<ScrollViewInstance>(null);
  const journeyTop = useRef(0);
  const rowTops = useRef<Partial<Record<PermissionStepId, number>>>({});
  const offset = useRef(0);
  const current = rows.find((row) => row.state === 'current')?.step;
  const canDecline = permissionStepCanDecline(platform);
  const action = current && canDecline ? COPY[current].action : PAGE.continue;

  // Once a row has finished opening, bring its top back into view if the reader was scrolled past
  // it — reading to the bottom of a long row and answering collapses the content above them.
  // After the motion, never during it: a scroll racing a height animation is what looked janky.
  const settle = (step: PermissionStepId) => {
    const top = journeyTop.current + (rowTops.current[step] ?? 0) - Spacing.three;
    if (offset.current > top) scroll.current?.scrollTo({ y: Math.max(0, top), animated: true });
  };

  // The second button is one of two things, never both: a way past the prompt before it is raised,
  // and a way to the setting behind it after.
  const secondary = waiting
    ? {
        label: PAGE.openSettings,
        railLabel: PAGE.railSettings,
        icon: { ios: 'gear', android: 'settings', web: 'settings' } as const,
        testID: 'permission-step-settings',
        onPress: onOpenSettings,
      }
    : canDecline
      ? {
          label: PAGE.notNow,
          railLabel: undefined,
          icon: { ios: 'xmark', android: 'close', web: 'close' } as const,
          testID: 'permission-step-skip',
          onPress: () => onChoice(false),
        }
      : undefined;

  return (
    <SettingsPage
      kind="onboarding"
      title={rows.length > 1 ? PAGE.title : PAGE.titleSingle}
      subtitle={PAGE.subtitle}
      testID="permissions-journey"
      scrollRef={scroll}
      onScrollOffset={(y) => {
        offset.current = y;
      }}
      footerRail={
        current
          ? {
              back: secondary ? { ...secondary, disabled: busy } : undefined,
              primary: {
                label: action,
                railLabel: PAGE.railOk,
                icon: STEP_ICON[current],
                disabled: busy,
                busy,
                color: chrome.amber,
                ink: chrome.panel,
                testID: 'permission-step-continue',
                onPress: () => onChoice(true),
              },
            }
          : undefined
      }
      footer={
        current ? (
          <View style={styles.actions}>
            <PrimaryButton
              label={action}
              color={chrome.amber}
              ink={chrome.panel}
              disabled={busy}
              testID="permission-step-continue"
              onPress={() => onChoice(true)}
            />
            {secondary ? (
              <Pressable
                accessibilityRole="button"
                disabled={busy}
                onPress={secondary.onPress}
                testID={secondary.testID}
                style={({ pressed }) => [styles.secondary, { opacity: pressed || busy ? 0.58 : 1 }]}
              >
                <ThemedText type="small" themeColor="textSecondary">
                  {secondary.label}
                </ThemedText>
              </Pressable>
            ) : null}
          </View>
        ) : undefined
      }
    >
      <View
        onLayout={(event) => {
          journeyTop.current = event.nativeEvent.layout.y;
        }}
      >
        {rows.map((row, index) => (
          <View
            key={row.step}
            onLayout={(event) => {
              rowTops.current[row.step] = event.nativeEvent.layout.y;
            }}
          >
            <JourneyRow
              row={row}
              number={index + 1}
              last={index === rows.length - 1}
              platform={platform}
              waiting={waiting && row.state === 'current'}
              footprints={footprints}
              onOpened={() => settle(row.step)}
            />
          </View>
        ))}
      </View>
    </SettingsPage>
  );
}

/**
 * One stop on the journey: a node on the rail (its number, then a check or a dash once answered)
 * and the step's name. The open row adds everything the step's own screen used to say.
 */
function JourneyRow({
  row,
  number,
  last,
  platform,
  waiting,
  footprints,
  onOpened,
}: {
  row: PermissionJourneyRow;
  number: number;
  last: boolean;
  platform: PermissionPlatform;
  waiting: boolean;
  footprints: FootprintsSwitch;
  onOpened: () => void;
}) {
  const chrome = useChrome();
  const theme = useTheme();
  const copy = COPY[row.step];
  const open = row.state === 'current';
  const outcome = row.state === 'done' ? row.outcome : row.state === 'skipped' ? 'skipped' : null;
  const granted = outcome === 'allowed' || outcome === 'asked';
  const note = copy.note[platform] ?? copy.note.default ?? null;
  // Copy left empty in permissions.md is left off; a row with none at all just names the step.
  const detailed = Boolean(copy.title || copy.lede || copy.cards.length || note);
  const locked = row.state === 'upcoming';

  return (
    <View
      accessibilityState={locked ? { disabled: true } : undefined}
      style={[styles.row, (locked || row.state === 'skipped') && styles.dim]}
      testID={open ? `permission-step-${row.step}` : undefined}
    >
      <View style={styles.rail}>
        <View
          style={[
            styles.node,
            open
              ? { backgroundColor: chrome.amber, borderColor: chrome.amber }
              : granted
                ? { backgroundColor: chrome.green, borderColor: chrome.green }
                : { borderColor: theme.backgroundSelected },
          ]}
        >
          {outcome ? (
            <SymbolView
              name={
                granted
                  ? { ios: 'checkmark', android: 'check', web: 'check' }
                  : { ios: 'minus', android: 'remove', web: 'remove' }
              }
              size={14}
              tintColor={granted ? chrome.bg : theme.textSecondary}
            />
          ) : (
            <ThemedText type="code" style={{ color: open ? chrome.panel : theme.textSecondary }}>
              {number}
            </ThemedText>
          )}
        </View>
        {last ? null : (
          <View style={[styles.connector, { backgroundColor: theme.backgroundSelected }]} />
        )}
      </View>

      <View style={[styles.body, !last && styles.bodySpaced]}>
        <View style={styles.heading}>
          <ThemedText
            type="smallBold"
            themeColor={open ? 'text' : 'textSecondary'}
            style={styles.name}
          >
            {copy.name}
          </ThemedText>
          {outcome ? (
            <Animated.View entering={FadeIn.duration(DISCLOSURE_MS)}>
              <ThemedText
                type="code"
                style={{ color: granted ? chrome.green : theme.textSecondary }}
              >
                {PAGE.outcome[outcome]}
              </ThemedText>
            </Animated.View>
          ) : locked ? (
            <SymbolView
              name={{ ios: 'lock.fill', android: 'lock', web: 'lock' }}
              size={13}
              tintColor={theme.textSecondary}
            />
          ) : null}
        </View>
        <Disclosure open={open && detailed} onOpened={onOpened}>
          <View style={styles.detail}>
            {copy.title ? <ThemedText style={styles.title}>{copy.title}</ThemedText> : null}
            {/* First, not where the note was: on a short window the end of the row is off screen. */}
            {waiting && copy.waiting ? (
              <View
                accessibilityLiveRegion="polite"
                style={[styles.card, styles.waiting, { borderColor: chrome.amber }]}
                testID="permission-step-waiting"
              >
                <CopyText text={copy.waiting} type="small" style={styles.paragraph} />
              </View>
            ) : null}
            {copy.lede ? (
              <CopyText
                text={copy.lede}
                type="small"
                themeColor="textSecondary"
                style={styles.paragraph}
              />
            ) : null}
            {copy.cards.map((card) => (
              <View
                key={card.label}
                style={[styles.card, { borderColor: theme.backgroundSelected }]}
              >
                <View style={styles.cardHeading}>
                  <ThemedText
                    type="smallBold"
                    style={[styles.cardLabel, { color: chrome[card.tone] }]}
                  >
                    {card.label}
                  </ThemedText>
                  {card.switch === 'footprints' ? (
                    <Switch
                      accessibilityLabel="Footprints"
                      accessibilityRole="switch"
                      disabled={!footprints.ready}
                      onValueChange={footprints.setOn}
                      testID="footprints-switch"
                      trackColor={{ true: chrome[card.tone], false: theme.backgroundSelected }}
                      value={footprints.on}
                    />
                  ) : null}
                </View>
                <CopyText
                  text={card.body}
                  type="small"
                  themeColor="textSecondary"
                  style={styles.paragraph}
                />
              </View>
            ))}
            {note && !waiting ? (
              <CopyText
                text={note}
                type="small"
                themeColor="textSecondary"
                style={styles.paragraph}
              />
            ) : null}
          </View>
        </Disclosure>
      </View>
    </View>
  );
}

/**
 * Content that opens and closes by animating its height between 0 and its measured height, the
 * text fading in over the second half of an opening and out over the first half of a closing, so
 * it is never seen squashed. While animating, the content is laid out absolutely inside a clipping
 * box, which is what lets it measure at full height while the box is still shut.
 *
 * Content open at mount is shown in place, unanimated (the page opening is its entrance). It stays
 * mounted only while open or closing, and reduced motion gets the end state at once.
 */
function Disclosure({
  open,
  onOpened,
  children,
}: {
  open: boolean;
  onOpened?: () => void;
  children: ReactNode;
}) {
  const reducedMotion = useReducedMotion();
  const [mounted, setMounted] = useState(open);
  // In normal flow until it first animates, so what is open at mount needs no measuring frame.
  const [inFlow, setInFlow] = useState(open);
  const height = useSharedValue(0);
  const progress = useSharedValue(open ? 1 : 0);
  const opened = useRef(onOpened);
  useEffect(() => {
    opened.current = onOpened;
  });
  // A change of `open` is adjusted during render (React's pattern for state that follows a prop):
  // opening mounts the content at once so the effect below has something to grow.
  const [prevOpen, setPrevOpen] = useState(open);
  if (open !== prevOpen) {
    setPrevOpen(open);
    setInFlow(false);
    if (open || reducedMotion) setMounted(open);
  }

  const animated = useRef(open);
  useEffect(() => {
    if (animated.current === open) return;
    animated.current = open;
    const notifyOpened = () => opened.current?.();
    if (reducedMotion) {
      progress.value = open ? 1 : 0;
      if (open) notifyOpened();
      return;
    }
    progress.value = withTiming(
      open ? 1 : 0,
      { duration: DISCLOSURE_MS, easing: DISCLOSURE_EASING },
      (finished) => {
        if (!finished) return;
        if (open) scheduleOnRN(notifyOpened);
        else scheduleOnRN(setMounted, false);
      }
    );
  }, [open, reducedMotion, progress]);

  const box = useAnimatedStyle(() => ({ height: height.value * progress.value }));
  const fade = useAnimatedStyle(() => ({
    opacity: interpolate(progress.value, [0.45, 1], [0, 1], 'clamp'),
  }));

  if (!mounted) return null;
  return (
    <Animated.View style={[styles.disclosure, !inFlow && box]}>
      <Animated.View
        style={[!inFlow && styles.disclosureContent, fade]}
        onLayout={(event) => {
          height.value = event.nativeEvent.layout.height;
        }}
      >
        {children}
      </Animated.View>
    </Animated.View>
  );
}

function PrimaryButton({
  label,
  color,
  ink,
  disabled = false,
  testID,
  onPress,
}: {
  label: string;
  color: string;
  ink: string;
  disabled?: boolean;
  testID: string;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled, busy: disabled }}
      disabled={disabled}
      onPress={onPress}
      testID={testID}
      style={({ pressed }) => [
        styles.primary,
        { backgroundColor: color, opacity: disabled ? 0.4 : pressed ? 0.72 : 1 },
      ]}
    >
      <ThemedText style={[styles.primaryText, { color: ink }]}>{label}</ThemedText>
    </Pressable>
  );
}

function useChrome(): CryptidChrome {
  const scheme = useColorScheme();
  return CryptidThemes[scheme === 'dark' ? 'deepsea' : 'daybreak'].chrome;
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', gap: Spacing.three },
  dim: { opacity: 0.6 },
  rail: { alignItems: 'center', width: NODE },
  node: {
    alignItems: 'center',
    borderRadius: NODE / 2,
    borderWidth: 1.5,
    height: NODE,
    justifyContent: 'center',
    width: NODE,
  },
  connector: { flex: 1, marginVertical: Spacing.one, minHeight: Spacing.three, width: 1.5 },
  body: { flex: 1, paddingTop: 4 },
  bodySpaced: { paddingBottom: Spacing.four },
  heading: { alignItems: 'baseline', flexDirection: 'row', gap: Spacing.two },
  name: { flex: 1 },
  detail: { gap: Spacing.three, paddingTop: Spacing.three },
  disclosure: { overflow: 'hidden' },
  disclosureContent: { left: 0, position: 'absolute', right: 0, top: 0 },
  title: { fontSize: 20, fontWeight: 700, lineHeight: 26 },
  card: {
    borderRadius: Spacing.two,
    borderWidth: StyleSheet.hairlineWidth,
    gap: Spacing.one,
    padding: Spacing.three,
  },
  cardHeading: { alignItems: 'center', flexDirection: 'row', gap: Spacing.two },
  cardLabel: { flex: 1 },
  waiting: { borderWidth: 1 },
  paragraph: { lineHeight: 21 },
  actions: { gap: Spacing.two },
  primary: {
    alignItems: 'center',
    borderRadius: 12,
    justifyContent: 'center',
    minHeight: 54,
    paddingHorizontal: Spacing.three,
  },
  primaryText: { fontSize: 16, fontWeight: '700', lineHeight: 22 },
  secondary: { alignItems: 'center', justifyContent: 'center', minHeight: 44 },
});
