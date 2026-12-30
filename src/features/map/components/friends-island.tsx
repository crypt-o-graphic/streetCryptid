import { SymbolView } from 'expo-symbols';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import type { CryptidTheme } from '@/constants/cryptid-theme';
import { HexShimmer } from '@/components/hex-shimmer';
import { Spacing } from '@/constants/theme';
import { CryptidAvatar } from '@/features/account/components/cryptid-avatar';
import { formatDistanceValue, type DistanceUnit } from '@/features/settings/core/distance-units';
import { useDisplayPreferences } from '@/features/settings/hooks/use-display-preferences';
import { PresenceWarningGlyph } from '@/features/social/components/presence-warning-glyph';

import { islandBody } from './island-body';

/** One roster row's worth of friend, already resolved from live presence. */
export interface MapRosterFriend {
  readonly id: string;
  readonly handle: string;
  readonly sigil: string;
  readonly cryptidName?: string;
  /** The friend's chosen signal color — their one honest color everywhere. */
  readonly color: string;
  /** Metres from you, or null when either side has no fix yet. */
  readonly distanceM: number | null;
  /** Uppercase status line, e.g. `UPDATED 4 MIN AGO`. */
  readonly status: string;
  /**
   * What the friend's own phone said is wrong on its side (`presenceWarning`), e.g. `Low battery`.
   * Present ⇒ a triangle beside the name.
   */
  readonly warning?: string;
  /** Live presence — offline rows dim rather than disappear. */
  readonly online: boolean;
  /**
   * Reachable AND close enough to be worth the word (`isPresenceNearby`). This is what the header
   * counts; `online` alone counted a friend on another continent as NEARBY.
   */
  readonly nearby: boolean;
  /** Whether we have a location to fly the map to. */
  readonly locatable: boolean;
}

interface FriendsIslandProps {
  readonly friends: readonly MapRosterFriend[];
  readonly theme: CryptidTheme;
  /** Collapsed to the count alone; the drawer's grip is what reopens it. */
  readonly minimized: boolean;
  /**
   * The newest positions are still on their way after an open (`social/core/catch-up.ts`). What is
   * held is from before, so the count, the status lines and the distances shimmer instead of
   * claiming anything about now. The friends themselves stay, and stay tappable.
   */
  readonly updating: boolean;
  onSelect(friendId: string): void;
  onOpenProfile(friendId: string): void;
  /** Opens the pairing screen: a glyph beside the count, or the whole point of an empty list. */
  onOpenPairing(): void;
}

/**
 * The drawer's FRIENDS body (`renders/social-roster-*`): the same panel swapped from "where you
 * are" to "who is out there", without ever leaving the map.
 *
 * Hairline dividers, not cards. One signal color per friend. Offline rows follow reachable friends
 * and dim instead of vanishing. There is deliberately no "shared ground" bar here —
 * the mock showed one, but the app has no overlap metric yet and a fabricated number would break
 * the one-honest-signal rule.
 *
 * The list is no longer height-capped. It used to stop at 268px and scroll inside a fixed island;
 * now the drawer it sits in is the thing that grows, so capping here would put a second scroll
 * region inside a surface whose whole job is to get taller.
 *
 * The card surface and the FRIENDS label both belong to `MapDrawer`, so the header leads with the
 * one fact the tab cannot carry: how many are near you — and, beside it, the only way to add
 * anyone. Adding a friend used to be a full-width strip at the top of the list reading "PAIR WITH
 * SOMEONE / OPEN PAIRING", which said the same thing twice and cost a row of roster to do it. It
 * is a glyph on the header line now, present at every detent including the collapsed one, so the
 * roster starts with friends rather than with an advertisement for the pairing screen.
 *
 * With no friends at all, the advertisement is the content. That state used to be "0 NEARBY", a
 * grey line and the same small glyph, and people did not find their way from it to a first friend.
 * It is a filled button now: in the body when there is a body, on the header line when minimized,
 * and never both.
 *
 * The drawer owns minimizing through its grip; there is no collapse control in here.
 */
export function FriendsIsland(props: FriendsIslandProps) {
  return (
    <View style={props.minimized ? islandBody.minimized : islandBody.expanded}>
      <FriendsHeaderRow {...props} />
      {props.minimized ? null : <FriendsRows {...props} />}
    </View>
  );
}

/**
 * The roster's title row on its own, for the drawer to float over the list (`MapDrawer`'s
 * `header`). Carries the body's top padding — and, collapsed, the whole minimized shape — so the
 * header plus `FriendsList` measure exactly what `FriendsIsland` does.
 */
export function FriendsHeader(props: FriendsIslandProps) {
  return (
    <View style={props.minimized ? islandBody.minimized : styles.headerPad}>
      <FriendsHeaderRow {...props} />
    </View>
  );
}

/** The roster's rows, under a `FriendsHeader` the drawer floats. Nothing at all when minimized. */
export function FriendsList(props: FriendsIslandProps) {
  if (props.minimized) return null;
  return (
    <View style={styles.listPad}>
      <FriendsRows {...props} />
    </View>
  );
}

function FriendsHeaderRow({
  friends,
  minimized,
  theme,
  updating,
  onOpenPairing,
}: FriendsIslandProps) {
  const { chrome } = theme;
  const nearby = friends.filter((friend) => friend.nearby).length;
  if (friends.length === 0) {
    return (
      <View style={islandBody.header}>
        <View accessible accessibilityRole="summary" style={islandBody.summary}>
          <Text numberOfLines={1} style={[styles.title, { color: chrome.ink }]}>
            NO CRYPTIDS YET
          </Text>
        </View>
        {minimized ? <AddFriend compact onPress={onOpenPairing} theme={theme} /> : null}
      </View>
    );
  }
  return (
    <View style={islandBody.header}>
      <View
        accessible
        accessibilityRole="summary"
        accessibilityLabel={`${friends.length} friend${friends.length === 1 ? '' : 's'}, ${updating ? 'updating' : `${nearby} nearby`}.`}
        style={islandBody.summary}
      >
        {updating ? (
          <>
            <HexShimmer color={chrome.green} count={3} size={14} />
            <Text style={[styles.title, { color: chrome.ink }]}>NEARBY</Text>
          </>
        ) : (
          <Text style={[styles.title, { color: chrome.ink }]}>{nearby} NEARBY</Text>
        )}
      </View>
      {/* The pairing screen's only entrance once there is a friend to list, so it is on the
          header line at every detent. */}
      <Pressable
        accessibilityHint="Opens the active pairing screen and starts nearby listening"
        accessibilityLabel="Open pairing"
        accessibilityRole="button"
        hitSlop={8}
        onPress={onOpenPairing}
        style={({ pressed }) => [
          styles.add,
          { backgroundColor: chrome.seg, opacity: pressed ? 0.55 : 1 },
        ]}
      >
        <SymbolView
          name={{ ios: 'person.badge.plus', android: 'person_add', web: 'person_add' }}
          size={18}
          tintColor={chrome.green}
        />
      </Pressable>
    </View>
  );
}

/** The way to a first friend. Filled, because on an empty roster it is the only thing to do. */
function AddFriend({
  compact = false,
  onPress,
  theme,
}: {
  readonly compact?: boolean;
  readonly theme: CryptidTheme;
  onPress(): void;
}) {
  const { chrome } = theme;
  return (
    <Pressable
      accessibilityHint="Opens the pairing screen, where you shake your phones together"
      accessibilityLabel="Open pairing"
      accessibilityRole="button"
      hitSlop={compact ? 8 : undefined}
      onPress={onPress}
      style={({ pressed }) => [
        styles.addFriend,
        compact ? styles.addFriendCompact : null,
        { backgroundColor: chrome.green, opacity: pressed ? 0.7 : 1 },
      ]}
    >
      <SymbolView
        name={{ ios: 'person.badge.plus', android: 'person_add', web: 'person_add' }}
        size={compact ? 16 : 22}
        tintColor={ON_GREEN}
      />
      <Text style={[styles.addFriendLabel, compact ? styles.addFriendLabelCompact : null]}>
        {compact ? 'ADD' : 'ADD A FRIEND'}
      </Text>
    </Pressable>
  );
}

function FriendsRows({
  friends,
  theme,
  updating,
  onOpenPairing,
  onOpenProfile,
  onSelect,
}: FriendsIslandProps) {
  const { chrome } = theme;
  const { distanceUnit, ready: displayPreferencesReady } = useDisplayPreferences();
  const sortedFriends = [...friends].sort((a, b) => Number(b.online) - Number(a.online));
  return friends.length === 0 ? (
    <View style={styles.empty}>
      <Text style={[styles.emptyCopy, { color: chrome.steel }]}>
        Find someone with streetCryptid and shake your phones together. Then you’re on each other’s
        maps.
      </Text>
      <AddFriend onPress={onOpenPairing} theme={theme} />
    </View>
  ) : (
    <View style={styles.list}>
      {sortedFriends.map((friend, index) => (
        <FriendRow
          distanceUnit={displayPreferencesReady ? distanceUnit : null}
          divider={index > 0}
          friend={friend}
          key={friend.id}
          onOpenProfile={onOpenProfile}
          onSelect={onSelect}
          theme={theme}
          updating={updating}
        />
      ))}
    </View>
  );
}

function FriendRow({
  distanceUnit,
  divider,
  friend,
  onOpenProfile,
  onSelect,
  theme,
  updating,
}: {
  readonly distanceUnit: DistanceUnit | null;
  readonly divider: boolean;
  readonly friend: MapRosterFriend;
  readonly theme: CryptidTheme;
  readonly updating: boolean;
  onOpenProfile(friendId: string): void;
  onSelect(friendId: string): void;
}) {
  const { chrome } = theme;
  const distance = distanceUnit === null ? null : compactDistance(friend.distanceM, distanceUnit);
  const trailing = updating
    ? null
    : !friend.online
      ? 'OFFLINE'
      : distanceUnit === null
        ? null
        : (distance ?? 'NO FIX');
  const warning = updating ? undefined : friend.warning;
  const dimmed = !updating && !friend.online;

  return (
    <View
      style={[
        styles.row,
        divider && {
          borderTopColor: chrome.islandBorder,
          borderTopWidth: StyleSheet.hairlineWidth,
        },
      ]}
    >
      <Pressable
        accessibilityHint={
          friend.locatable ? 'Centers the map on them and shows their trail' : undefined
        }
        accessibilityLabel={`${friend.handle}. ${trailing ? `${trailing.toLowerCase()}. ` : ''}${updating ? 'updating' : friend.status.toLowerCase()}.${warning ? ` ${warning}.` : ''}`}
        accessibilityRole="button"
        accessibilityState={{ disabled: !friend.locatable }}
        disabled={!friend.locatable}
        onPress={() => onSelect(friend.id)}
        style={({ pressed }) => [
          styles.rowMain,
          { opacity: dimmed ? 0.58 : !friend.locatable ? 0.55 : pressed ? 0.58 : 1 },
        ]}
      >
        <CryptidAvatar
          art={friend.sigil || 'unknown'}
          color={friend.color}
          name={friend.cryptidName ?? 'Unknown form'}
          style={styles.avatar}
        />
        <View style={styles.copy}>
          <View style={styles.handleRow}>
            <Text numberOfLines={1} style={[styles.handle, { color: friend.color }]}>
              {friend.handle}
            </Text>
            {warning ? <PresenceWarningGlyph color={chrome.amber} /> : null}
          </View>
          {updating ? (
            <View style={styles.statusShimmer}>
              <HexShimmer color={friend.color} count={6} size={9} />
            </View>
          ) : (
            <Text numberOfLines={1} style={[styles.status, { color: chrome.steel }]}>
              {friend.status}
            </Text>
          )}
        </View>
        {trailing ? (
          <Text style={[styles.trailing, { color: friend.online ? chrome.ink : chrome.steel }]}>
            {trailing}
          </Text>
        ) : null}
      </Pressable>
      {/* Two targets, two questions: the row asks "where are they", this one
          asks "who are they, and what do I want to do about it".

          It is a filled target with a "more" glyph rather than a hairline
          chevron because everything destructive or consequential lives behind
          it — sharing, the retained trail, and removing the friend entirely.
          As a faint chevron it read as decoration, and people concluded the app
          had no way to remove anyone. */}
      <Pressable
        accessibilityHint="Profile, location sharing, trail and remove"
        accessibilityLabel={`Manage ${friend.handle}`}
        accessibilityRole="button"
        hitSlop={8}
        onPress={() => onOpenProfile(friend.id)}
        style={({ pressed }) => [
          styles.manage,
          { backgroundColor: chrome.seg, opacity: pressed ? 0.55 : 1 },
        ]}
      >
        <SymbolView
          name={{ ios: 'ellipsis', android: 'more_horiz', web: 'more_horiz' }}
          size={18}
          tintColor={chrome.ink}
        />
      </Pressable>
    </View>
  );
}

/**
 * Distance for a roster row: short, uppercase, and rounded to a precision the
 * fix actually supports — never a false-precision metre count.
 */
export function compactDistance(
  distanceM: number | null,
  unit: DistanceUnit = 'km'
): string | null {
  return formatDistanceValue(distanceM, unit)?.toUpperCase() ?? null;
}

/** Shared by the status line and its shimmer, so a row does not move when the words arrive. */
const STATUS_LINE_HEIGHT = 12;

/** Ink on a filled green button, in both themes. The pairing screen's buttons use the same. */
const ON_GREEN = '#07131f';

const styles = StyleSheet.create({
  // `islandBody.expanded`'s padding, divided between the floated header and the list under it.
  headerPad: {
    paddingHorizontal: Spacing.three,
    paddingTop: Spacing.one,
  },
  listPad: {
    paddingBottom: Spacing.one,
    paddingHorizontal: Spacing.three,
  },
  title: {
    fontFamily: 'Rajdhani_700Bold',
    fontSize: 22,
    letterSpacing: 3,
    lineHeight: 26,
  },
  add: {
    alignItems: 'center',
    borderRadius: 15,
    height: 30,
    justifyContent: 'center',
    width: 30,
  },
  empty: {
    gap: Spacing.three,
    paddingBottom: Spacing.two,
    paddingTop: Spacing.one,
  },
  emptyCopy: {
    fontFamily: 'IBMPlexMono_400Regular',
    fontSize: 13,
    lineHeight: 19,
  },
  addFriend: {
    alignItems: 'center',
    borderRadius: Spacing.three,
    flexDirection: 'row',
    gap: Spacing.two,
    justifyContent: 'center',
    minHeight: 52,
    paddingHorizontal: Spacing.three,
  },
  // The collapsed row is exactly 30pt tall (`COLLAPSED_ROW_HEIGHT`), so this may be no taller.
  addFriendCompact: {
    borderRadius: 15,
    gap: 6,
    height: 30,
    minHeight: 30,
    paddingHorizontal: 12,
  },
  addFriendLabel: {
    color: ON_GREEN,
    fontFamily: 'Rajdhani_700Bold',
    fontSize: 20,
    letterSpacing: 1.5,
    lineHeight: 24,
  },
  addFriendLabelCompact: {
    fontSize: 14,
    letterSpacing: 1,
    lineHeight: 18,
  },
  list: {
    paddingBottom: Spacing.half,
  },
  row: {
    alignItems: 'center',
    flexDirection: 'row',
  },
  rowMain: {
    alignItems: 'center',
    flex: 1,
    flexDirection: 'row',
    gap: Spacing.three,
    // The sigil is what sets a row's height — four lines of art plus its caption
    // clears 56 on its own — so the padding here is a separator, not a floor.
    // At Spacing.two the roster read as a list of cards with air between them.
    minHeight: 52,
    minWidth: 0,
    paddingVertical: Spacing.half,
  },
  manage: {
    alignItems: 'center',
    borderRadius: 15,
    height: 30,
    justifyContent: 'center',
    marginLeft: Spacing.two,
    width: 30,
  },
  avatar: {
    // Do NOT narrow this to shorten rows. `CryptidAvatar` only scales the art
    // down once `onTextLayout` has measured it, and where that never fires —
    // react-native-web, which is what the screenshot harness renders — the art
    // WRAPS instead, which mangles it and makes the row taller, not shorter.
    width: 72,
  },
  copy: {
    flex: 1,
    gap: 2,
    minWidth: 0,
  },
  handle: {
    flexShrink: 1,
    fontFamily: 'Rajdhani_700Bold',
    fontSize: 20,
    lineHeight: 23,
  },
  handleRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: 6,
  },
  status: {
    fontFamily: 'IBMPlexMono_500Medium',
    fontSize: 9,
    letterSpacing: 1,
    lineHeight: STATUS_LINE_HEIGHT,
  },
  statusShimmer: {
    height: STATUS_LINE_HEIGHT,
    justifyContent: 'center',
  },
  trailing: {
    fontFamily: 'Rajdhani_600SemiBold',
    fontSize: 16,
    lineHeight: 19,
  },
});
