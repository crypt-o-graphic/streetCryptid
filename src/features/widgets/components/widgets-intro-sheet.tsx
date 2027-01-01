import { Image, type ImageSource } from 'expo-image';
import {
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Spacing } from '@/constants/theme';
import {
  IslandPanel,
  PanelActions,
  PanelButton,
  PanelRow,
  useRepeaterChrome,
} from '@/features/repeaters/components/repeater-chrome';

const WIDE = 700 / 360;
const SMALL = 340 / 360;

/** Below this the full-size sheet (about 430 pt) would run off the top. */
const SHORT_WINDOW = 520;

/**
 * The widgets on show, in the order they scroll past. Names and descriptions are the ones the
 * system's widget picker uses (`FriendsWidget.swift`, `sc_widget.xml`), so what someone reads here
 * is what they then look for. The pictures are copies of the Android picker's previews: the real
 * painter's output, with invented friends in an invented place.
 */
export const WIDGETS_INTRO_CARDS: readonly {
  readonly title: string;
  readonly text: string;
  readonly image: ImageSource | number;
  /** The picture's width over its height. */
  readonly aspect: number;
}[] = [
  {
    title: 'Friends map',
    text: 'Cycles through everywhere your friends are.',
    image: require('@/assets/images/widgets/friends-map.webp'),
    aspect: WIDE,
  },
  {
    title: 'Friend map',
    text: 'One friend on the map.',
    image: require('@/assets/images/widgets/friend-map.webp'),
    aspect: SMALL,
  },
  {
    title: 'Friends',
    text: 'See where your friends are.',
    image: require('@/assets/images/widgets/friends.webp'),
    aspect: WIDE,
  },
  {
    title: 'Your map',
    text: 'See how much you’ve explored.',
    image: require('@/assets/images/widgets/your-map.webp'),
    aspect: SMALL,
  },
];

/** Neither system lets an app open its widget picker, so the sheet says where it is. */
export function addWidgetSteps(
  os: string = Platform.OS,
  version: string | number = Platform.Version
): string {
  if (os === 'android') {
    return 'Touch and hold an empty spot on your home screen, tap Widgets, then find streetCryptid.';
  }
  // iOS 18 moved the picker from a + in the corner to a menu under Edit.
  const button = parseInt(String(version), 10) >= 18 ? 'tap Edit, then Add Widget' : 'tap +';
  return `Touch and hold an empty spot on your Home Screen, ${button}, and search for streetCryptid.`;
}

/**
 * The one-off widgets announcement: a sheet the map opens by itself, once per install
 * (`useWidgetsIntro`). Every way out (the scrim, the back gesture, GOT IT) spends it.
 */
export function WidgetsIntroSheet({
  visible,
  onDismiss,
}: {
  readonly visible: boolean;
  readonly onDismiss: () => void;
}) {
  const { chrome } = useRepeaterChrome();
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  // The sheet does not scroll; a phone on its side gives its height back from the pictures.
  const pictureHeight = height < SHORT_WINDOW ? 84 : 150;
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
          accessibilityLabel="Close"
          accessibilityRole="button"
          onPress={onDismiss}
          style={StyleSheet.absoluteFill}
        />
        <IslandPanel chrome={chrome} marginBottom={Math.max(insets.bottom, Spacing.two)}>
          <PanelRow>
            <Text accessibilityRole="header" style={[styles.title, { color: chrome.ink }]}>
              Cryptids on your home screen
            </Text>
            <Text style={[styles.text, { color: chrome.steel }]}>
              New widgets, so you can see where your friends are without opening the app.
            </Text>
          </PanelRow>
          <ScrollView
            contentContainerStyle={styles.cards}
            horizontal
            showsHorizontalScrollIndicator={false}
            style={styles.strip}
            testID="widgets-intro-cards"
          >
            {WIDGETS_INTRO_CARDS.map((card) => (
              <View
                accessible
                accessibilityLabel={`${card.title}. ${card.text}`}
                key={card.title}
                style={[styles.card, { width: pictureHeight * card.aspect }]}
              >
                <Image contentFit="contain" source={card.image} style={{ height: pictureHeight }} />
                <Text style={[styles.cardTitle, { color: chrome.ink }]}>{card.title}</Text>
                <Text style={[styles.text, { color: chrome.steel }]}>{card.text}</Text>
              </View>
            ))}
          </ScrollView>
          <PanelRow>
            <Text style={[styles.text, { color: chrome.ink }]}>{addWidgetSteps()}</Text>
          </PanelRow>
          <PanelActions>
            <PanelButton
              chrome={chrome}
              label="GOT IT"
              onPress={onDismiss}
              testID="widgets-intro-done"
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
  },
  text: {
    fontFamily: 'IBMPlexMono_400Regular',
    fontSize: 11,
    lineHeight: 15,
  },
  strip: { flexGrow: 0, marginTop: Spacing.three },
  cards: { gap: Spacing.three, paddingHorizontal: 18 },
  card: { gap: 2 },
  cardTitle: {
    fontFamily: 'IBMPlexMono_500Medium',
    fontSize: 12,
    lineHeight: 16,
    marginTop: Spacing.two,
  },
});
