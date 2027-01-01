import {
  type Href,
  useFocusEffect,
  useIsFocused,
  useLocalSearchParams,
  useRouter,
} from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BackHandler,
  Platform,
  StyleSheet,
  Text,
  View,
  type LayoutChangeEvent,
} from 'react-native';
import { useSharedValue, type SharedValue } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import type { CryptidTheme } from '@/constants/cryptid-theme';
import { resolveSignalColor } from '@/constants/signal-colors';
import { Spacing } from '@/constants/theme';
import { useCryptidProfile } from '@/features/account/hooks/use-cryptid-profile';
import {
  CompassControl,
  CoverageIsland,
  createLiveReadoutStore,
  useLiveReadout,
  type LiveReadout,
  type LiveReadoutStore,
  FriendsHeader,
  FriendsIsland,
  FriendsList,
  IslandColumn,
  hexToRgb,
  LocateMeControl,
  MapDrawer,
  MapLayersControl,
  MapView,
  rgbToHex,
  SettingsControl,
  useMapLayers,
  useMapTheme,
  type DrawerDetent,
  type IslandTab,
  type MapFriendLocation,
  type MapTrailLocation,
  type FriendPlace,
  type MapRosterFriend,
  type Rgb,
} from '@/features/map';
import { resolveMapBackAction } from '@/features/map/core/back-action';
import { islandLayout } from '@/features/map/core/island-layout';
import { useMapReleased } from '@/features/map/perf/map-release';
import { useSystemRail } from '@/hooks/use-system-rail';
import { sampleTrailForMap } from '@/features/map/core/trail-sampling';
import { friendPlaceName } from '@/features/map/core/readout';
import { FriendDetailIsland } from '@/features/social/components/friend-detail-island';
import {
  describePresence,
  presenceWarning,
  isPresenceNearby,
  distanceBetweenFixes,
  isPresenceOnline,
  isPresenceStale,
} from '@/features/social/core/presence';
import { RepeatersIntroSheet } from '@/features/repeaters/components/repeaters-intro-sheet';
import { useRepeatersIntro } from '@/features/repeaters/hooks/use-repeaters-intro';
import { SharingMutedBanner } from '@/features/social/components/sharing-muted-banner';
import type { LocationFix } from '@/features/social/core/types';
import { useLocationSharing } from '@/features/social/hooks/use-location-sharing';
import { SELF_AUTHOR, type TrailPoint } from '@/features/social/net/background/trail-store';

/**
 * Longest the map waits for somewhere to open on (a stored or live position)
 * before opening on the dataset's fallback home. The stored position is normally
 * read well inside this.
 */
const MAP_ANCHOR_WAIT_MS = 1500;

/** The map FABs' diameter (`islandStyles.fab`), for centring them in a rail. */
const FAB_SIZE = 48;
/** A live fix this far from the stored one the map opened on moves the camera to it. */
const MAP_REANCHOR_DISTANCE_M = 1000;

/**
 * The map IS the product: full-bleed dot field with a single floating bottom
 * island. The island doubles as the accessible text model for the canvas.
 *
 * There is no tab bar and no header. Everything else in the app is either an
 * island over this canvas, a sheet pulled over it, or Settings behind the one
 * piece of top chrome.
 */
/** A flight for the map: to one place, or (`frame`) to hold several at once. */
interface LocateTarget {
  requestId: number;
  location: MapFriendLocation['location'];
  frame?: readonly MapFriendLocation['location'][];
  /** A link from outside the app: land on the street, whatever zoom the map was at. */
  street?: boolean;
}

export default function MapScreenBody() {
  const theme = useMapTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const repeatersIntro = useRepeatersIntro();
  const focused = useIsFocused();
  const { profile } = useCryptidProfile();
  const params = useLocalSearchParams<{
    friend?: string | string[];
    friends?: string | string[];
    me?: string | string[];
    dev?: string | string[];
    devId?: string | string[];
  }>();
  const requestedFriendId = Array.isArray(params.friend) ? params.friend[0] : params.friend;
  const requestedGroup = Array.isArray(params.friends) ? params.friends[0] : params.friends;
  const requestedSelf = Array.isArray(params.me) ? params.me[0] : params.me;
  const devCommand = Array.isArray(params.dev) ? params.dev[0] : params.dev;
  const devCommandId = Array.isArray(params.devId) ? params.devId[0] : params.devId;
  const {
    selfFix,
    hasLiveSelfFix,
    trail,
    friends,
    locationStatus,
    catchUp,
    snapshot,
    locateNow,
    toggleShare,
    removeFriend,
    runDevCommand,
  } = useLocationSharing();
  const routeFriendId = requestedFriendId ?? null;
  const [selection, setSelection] = useState(() => ({
    requestId: routeFriendId,
    selectedId: routeFriendId,
    sessionFocusId: routeFriendId,
  }));
  if (routeFriendId !== selection.requestId) {
    // A param that goes away selects nothing and closes nothing. It goes away because a pane was
    // closed, which cleared the selection already, and the route catches up a moment later: a
    // friend tapped in that moment was deselected again, a tap that pressed and opened nothing.
    setSelection({
      requestId: routeFriendId,
      selectedId: routeFriendId ?? selection.selectedId,
      sessionFocusId: routeFriendId ?? selection.sessionFocusId,
    });
  }
  const selectedEndpoint = selection.selectedId;
  const { layers, ready: layersReady, setLayer } = useMapLayers();
  const explorationEnabled = layers.exploration;
  // The layers panel is a popover over the map, so the screen owns whether it is open: it closes
  // on the next thing the user touches — the canvas, the drawer, Settings, locate — rather than
  // only on a second press of its own button. `useState`'s bail-out makes the already-closed case
  // free, which matters because the map reports every touch down through `closeLayers`.
  const [layersOpen, setLayersOpen] = useState(false);
  const closeLayers = useCallback(() => setLayersOpen(false), []);
  const [islandTab, setIslandTab] = useState<IslandTab>('me');
  const [detent, setDetent] = useState<DrawerDetent>('peek');
  // Both tabs minimize the same way: the drawer's grip, down to `collapsed`. There is no separate
  // chevron and no separate piece of state — "minimized" IS the detent, which is what stops the
  // panel from having two ideas about how big it is.
  const [screenHeight, setScreenHeight] = useState(0);
  const [screenWidth, setScreenWidth] = useState(0);
  // A wide window (tablet, unfolded foldable) gets the island as a leading column of cards instead
  // of the drawer; see `islandLayout` and `IslandColumn`. `detent` is left alone underneath, so
  // folding back to a phone-width window returns the drawer to where it was.
  const island = islandLayout(screenWidth, insets.left, insets.right, Spacing.three);
  const minimized = detent === 'collapsed';
  const [locateTarget, setLocateTarget] = useState<LocateTarget | null>(null);
  // Written by the map on the UI thread and followed there by the compass: neither re-renders this
  // screen while the map turns.
  const mapRotation = useSharedValue(0);
  const [northRequestId, setNorthRequestId] = useState(0);
  // The camera-centred readouts change mid-gesture, so they live in a store the map writes and the
  // chrome subscribes to field by field (`live-readout.ts`): this screen re-renders mid-gesture only
  // when the measurable band changes, and the live name and percentage re-render only `MeIsland`.
  const [readouts] = useState(createLiveReadoutStore);
  const placeName = useLiveReadout(readouts, selectSettledPlaceName);
  const sectorsVisible = useLiveReadout(readouts, selectSectorsVisible);
  const settledPct = useLiveReadout(readouts, selectSettledPct);
  const [friendPlace, setFriendPlace] = useState<FriendPlace | null>(null);

  const onScreenLayout = useCallback((event: LayoutChangeEvent) => {
    const height = Math.round(event.nativeEvent.layout.height);
    const width = Math.round(event.nativeEvent.layout.width);
    setScreenHeight((current) => (current === height ? current : height));
    setScreenWidth((current) => (current === width ? current : width));
  }, []);

  const onFriendPlace = useCallback((next: FriendPlace | null) => {
    setFriendPlace((current) => (sameFriendPlace(current, next) ? current : next));
  }, []);

  const mapFriends = useMemo(
    () =>
      friends.flatMap((presence) => {
        if (!presence.fix) return [];
        return [
          {
            id: presence.friend.endpointId,
            handle: presence.friend.handle,
            sigil: presence.friend.sigil,
            cryptidName: presence.friend.cryptidName,
            color: resolveSignalColor(presence.friend.color, theme.chrome.green),
            location: { lat: presence.fix.lat, lon: presence.fix.lon },
            latestTs: presence.fix.ts,
            // Parked is deliberately NOT stale. A friend who has stopped moving is showing you
            // the right position; dimming them says "this may be wrong", which is the opposite of
            // true. Only genuine loss of contact dims.
            stale: isPresenceStale(presence.state),
            parked: presence.state === 'parked',
          },
        ];
      }),
    [friends, theme.chrome.green]
  );
  // The roster carries EVERY friend, not just the ones with a fix — a friend who
  // has gone dark should dim rather than silently vanish from the list.
  const rosterFriends = useMemo<MapRosterFriend[]>(
    () =>
      friends.map((presence) => ({
        id: presence.friend.endpointId,
        handle: presence.friend.handle,
        sigil: presence.friend.sigil,
        cryptidName: presence.friend.cryptidName,
        color: resolveSignalColor(presence.friend.color, theme.chrome.green),
        distanceM: presence.distanceM,
        status: describePresence(presence).toUpperCase(),
        warning: presenceWarning(presence)?.label,
        online: isPresenceOnline(presence.state),
        nearby: isPresenceNearby(presence),
        locatable: presence.fix !== null,
      })),
    [friends, theme.chrome.green]
  );
  // Your own signal is the SAME color your friends already see for you — the one
  // you picked in Settings. The theme accent is only the pre-profile fallback,
  // which keeps amber for the frontier rim rather than for you.
  const selfSignal = useMemo(
    () => resolveSignalColor(profile?.color, rgbToHex(theme.canvas.accent)),
    [profile?.color, theme.canvas.accent]
  );
  const selfInk = useMemo(
    () => hexToRgb(selfSignal, theme.canvas.accent),
    [selfSignal, theme.canvas.accent]
  );
  // `trail` is our OWN retained trail — friends carry a current fix and nothing behind it.
  const selfHistory = useMemo(() => trailLocations(sampleTrailForMap(trail)), [trail]);
  // Selecting a locator highlights it (and draws OUR trail when it is us).
  const rosterOpen = islandTab === 'friends';

  // Anchored on a stored position, the first live fix may say the user has since
  // travelled. Then fly there — a camera move, not a remount. (Derived during
  // render, below, like `selfCenterSeen`.)
  const [storedAnchor, setStoredAnchor] = useState<{
    fix: LocationFix | null;
    settled: boolean;
  }>({ fix: null, settled: false });
  // Someone who has taken hold of the map, or picked a friend, is not flown home from it.
  const keepCamera = useCallback(
    () => setStoredAnchor((current) => (current.settled ? current : { ...current, settled: true })),
    []
  );
  const onMapInteraction = useCallback(() => {
    closeLayers();
    keepCamera();
  }, [closeLayers, keepCamera]);

  const closeHistory = useCallback(() => {
    setSelection((current) => ({ ...current, selectedId: null }));
    if (requestedFriendId) router.setParams({ friend: undefined });
  }, [requestedFriendId, router]);
  // Tapping a locator toggles its trace island: re-tapping the one already open
  // closes it, exactly like the island's X. Tapping a DIFFERENT locator still
  // swaps straight to it rather than closing, so moving between friends is one
  // tap, not two. Closing clears the `?friend=` param for the same reason
  // `closeHistory` does — otherwise a deep-linked friend leaves a stale param
  // that the route-change check would not fire on again.
  const toggleSelection = useCallback(
    (id: string) => {
      if (selectedEndpoint !== id) {
        // A friend opens their pane in the drawer at its summary height; selecting yourself only
        // lights up your own trail, so it belongs to whichever tab you were already reading.
        if (id !== SELF_AUTHOR) {
          setIslandTab('friends');
          setDetent('peek');
          const friend = mapFriends.find((candidate) => candidate.id === id);
          if (friend) {
            setLocateTarget((current) => ({
              requestId: (current?.requestId ?? 0) + 1,
              location: friend.location,
            }));
          }
        }
        setSelection((current) => ({ ...current, selectedId: id }));
        return;
      }
      setSelection((current) => ({ ...current, selectedId: null }));
      if (requestedFriendId) router.setParams({ friend: undefined });
    },
    [mapFriends, requestedFriendId, router, selectedEndpoint]
  );
  const selectFriend = useCallback(
    (friendId: string) => toggleSelection(friendId),
    [toggleSelection]
  );
  const selectSelf = useCallback(() => toggleSelection(SELF_AUTHOR), [toggleSelection]);
  const [locating, setLocating] = useState(false);
  /**
   * Take the user to where they are. Always — this is a map control, not a sharing control.
   *
   * It used to be disabled until `hasLiveSelfFix`, which is only set by something reaching the
   * PUBLISH path, so a freshly installed and correctly paired app sat with the button greyed out
   * because it had never sealed a fix. "Where am I" and "have I told anyone where I am" are
   * different questions, and only the second one needs the pipeline.
   *
   * Centres on what we already know first, so a press with a known position is instant, then asks
   * the OS and re-centres if the answer moved. From cold there is nothing to show first and the
   * read is the whole of it, which is what the spinner is for.
   */
  const centreOnSelf = useCallback(
    (ask: 'button' | 'quiet') => {
      if (selfFix) {
        setLocateTarget((current) => ({
          requestId: (current?.requestId ?? 0) + 1,
          location: { lat: selfFix.lat, lon: selfFix.lon },
        }));
      }
      const button = ask === 'button';
      if (button) setLocating(true);
      // Only the locate button may raise the OS permission dialog; a tab tap reads silently.
      void locateNow(button ? undefined : { prompt: false })
        .then((fix) => {
          if (!fix) return;
          setLocateTarget((current) => ({
            requestId: (current?.requestId ?? 0) + 1,
            location: { lat: fix.lat, lon: fix.lon },
          }));
        })
        .finally(() => {
          if (button) setLocating(false);
        });
    },
    [selfFix, locateNow]
  );
  const locateSelf = useCallback(() => {
    closeLayers();
    centreOnSelf('button');
  }, [closeLayers, centreOnSelf]);
  // The island's segmented bar is the app's only navigation. Either tab also
  // dismisses whatever trace was drilled into, so the bar can never look dead —
  // and so tapping the tab you are already "on" is a way back out of a trace.
  const selectIslandTab = useCallback(
    (tab: IslandTab) => {
      closeLayers();
      closeHistory();
      setIslandTab(tab);
      // Asking for a tab is asking to see it. Landing on `peek` rather than carrying the current
      // detent across is what keeps a tap from answering with the one-line collapsed panel.
      setDetent('peek');
      // ME is about you: bring the camera home, including from a friend the map flew to.
      if (tab === 'me') centreOnSelf('quiet');
    },
    [centreOnSelf, closeHistory, closeLayers]
  );
  // Tapping a roster row is the same gesture as tapping the locator: fly there
  // and open the trace. The roster steps aside so the map it just moved is
  // visible, but the FRIENDS tab stays lit — you drilled in from there, and
  // closing the trace should put you back on the roster, not on ME.
  const focusRosterFriend = useCallback(
    (friendId: string, openAt: DrawerDetent = 'peek') => {
      closeLayers();
      keepCamera();
      setIslandTab('friends');
      setSelection((current) => ({ ...current, selectedId: friendId }));
      setDetent(openAt);
      // A friend with no fix still opens their pane — that is where sharing and remove live, and
      // both have to work for someone whose phone has gone quiet. Only the fly-to needs a fix.
      const target = mapFriends.find((friend) => friend.id === friendId);
      if (!target) return;
      setLocateTarget((current) => ({
        requestId: (current?.requestId ?? 0) + 1,
        location: target.location,
      }));
    },
    [closeLayers, keepCamera, mapFriends]
  );

  // The friend whose pane the drawer is showing. Selecting a locator on the map and tapping a
  // roster row are the same act now, so there is one piece of state behind both.
  const detailPresence = useMemo(
    () =>
      selectedEndpoint && selectedEndpoint !== SELF_AUTHOR
        ? (friends.find((presence) => presence.friend.endpointId === selectedEndpoint) ?? null)
        : null,
    [friends, selectedEndpoint]
  );
  const closeDetail = useCallback(() => {
    closeHistory();
    setDetent('peek');
  }, [closeHistory]);
  /**
   * Android back dismisses what is open before it leaves the app.
   *
   * The map is the root route and everything layered over it — the layers popover, a friend's
   * detail pane, the drawer's raised detents — is local state rather than navigation state, so
   * there was nothing for the system back to pop and it went straight to exiting. Opening a friend
   * from the roster and then swiping back closed the app, which is the one thing back is never
   * supposed to do while something is plainly open on screen.
   *
   * Unwound in the order the user stacked it, most-nested first, one press per layer.
   *
   * `peek` and `collapsed` are deliberately NOT consumed: they are the drawer's resting states, not
   * something the user opened, and treating them as dismissible would make back feel like it could
   * never leave the app at all. So the contract is "back closes what you opened, then back exits" —
   * and from a map with nothing open the very first press still exits, as it always did.
   *
   * Registered through `useFocusEffect` rather than a bare effect because this screen stays MOUNTED
   * under anything pushed over it (Settings, pairing). A handler live behind a modal would eat that
   * modal's back press and dismiss the map's island underneath it instead.
   */
  useFocusEffect(
    useCallback(() => {
      if (Platform.OS !== 'android') return;
      const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
        switch (
          resolveMapBackAction({
            layersOpen,
            selectedEndpoint,
            detent,
            column: island.column,
          })
        ) {
          case 'close-layers':
            closeLayers();
            return true;
          case 'close-detail':
            closeDetail();
            return true;
          case 'collapse-drawer':
            setDetent('peek');
            return true;
          default:
            return false;
        }
      });
      return () => subscription.remove();
    }, [closeDetail, closeLayers, detent, island.column, layersOpen, selectedEndpoint])
  );
  // `streetcryptid://dev?cmd=…&id=…` — the e2e harness driving a RUNNING app (see
  // `features/dev/commands`). Dispatch keys off the `id` nonce rather than the command name, so
  // issuing the same command twice fires twice; clearing the params afterwards stops a re-render
  // from replaying it, exactly like the pair token above.
  const ranDevCommandId = useRef<string | null>(null);
  useEffect(() => {
    // Waiting on `ready` is what makes the acknowledgement worth more than `assertVisible`: it
    // says the sharing service answered, not that a view painted. A cold start opened by the
    // link therefore acknowledges once it can actually do the work, and a device that never gets
    // there times out in the harness with its event log dumped.
    if (!snapshot?.ready || !devCommand || !devCommandId) return;
    if (ranDevCommandId.current === devCommandId) return;
    ranDevCommandId.current = devCommandId;
    void runDevCommand(devCommand, devCommandId).finally(() => {
      router.setParams({ dev: undefined, devId: undefined });
    });
  }, [devCommand, devCommandId, router, runDevCommand, snapshot?.ready]);

  const friendNames = mapFriends.map((friend) => friend.handle).join(', ');
  const locationCopy =
    locationStatus === 'running'
      ? selfFix
        ? 'Your current location is shown.'
        : 'Finding your location.'
      : 'Your location is not available.';
  // The SETTLED name and percentage: this label is a prop on the map, and a live one would
  // re-render the whole map at every neighbourhood or step a pan crosses.
  const mapAccessibilityLabel = placeName
    ? `Map near ${placeName}. ${settledPct} percent of visible sectors explored. ${
        explorationEnabled ? 'Exploration overlay on.' : 'Exploration overlay off.'
      } ${layers.highways ? 'Highways shown.' : 'Highways hidden.'} ${
        layers.transit ? 'Transit overlay on.' : 'Transit overlay off.'
      } ${layers.structures ? 'Buildings shown.' : 'Buildings hidden.'} ${
        layers.peaks ? 'Peaks shown.' : 'Peaks hidden.'
      } ${locationCopy} ${
        mapFriends.length > 0
          ? `${mapFriends.length} friend${mapFriends.length === 1 ? '' : 's'} on the map: ${friendNames}.`
          : 'No friend locations are available.'
      }`
    : 'Map loading.';
  const sessionFocus = selection.sessionFocusId
    ? (mapFriends.find((friend) => friend.id === selection.sessionFocusId) ?? null)
    : null;
  // The last position on disk counts: it is where the user almost always still is,
  // and it is known within a few hundred ms of launch, long before a live read.
  // Identity-stable while the coordinates are, so a screen render does not hand the map new props.
  const focusCenter = useLatLon(sessionFocus?.location.lat, sessionFocus?.location.lon);
  const selfCenter = useLatLon(selfFix?.lat, selfFix?.lon);
  const initialCenter = focusCenter ?? selfCenter;
  // Once the map has been anchored on the user it stays so.
  // A fix going stale later must not recenter the session out from under the user.
  const [selfCenterSeen, setSelfCenterSeen] = useState(false);
  if (!selfCenterSeen && selfFix) setSelfCenterSeen(true);
  // `useMapEngine` fixes its session anchor at mount, and a re-anchor is a REMOUNT: a
  // new engine and render cache, and everything built for the old anchor thrown away.
  // Mounting at the dataset's fallback home and re-anchoring when the first fix landed
  // meant every launch first fetched and drew Seattle — for everyone, wherever they
  // were. So the map waits for an anchor, briefly: the stored position, a live fix, or
  // a friend to open on. Past `MAP_ANCHOR_WAIT_MS` it opens on the fallback home as
  // before, and re-anchors once (by remount) if a fix arrives after all.
  const [anchorWaitOver, setAnchorWaitOver] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setAnchorWaitOver(true), MAP_ANCHOR_WAIT_MS);
    return () => clearTimeout(timer);
  }, []);
  // It waits for the saved layers under the same limit, or it would draw its first region with the
  // default ones and then all over again.
  const mapReady = anchorWaitOver || (layersReady && (sessionFocus !== null || selfCenterSeen));
  // Off screen for 20 s, or under memory pressure off screen, the map unmounts and gives its
  // Skia surface, region bitmaps and tile cache back (`map-release.ts`): jetsam takes the biggest
  // background process first, and a killed one stops sharing. It remounts on the way back.
  const mapReleased = useMapReleased();
  // What we hold about friends is from before this open. Already true while the map is released,
  // so coming back starts shimmering instead of flashing the old roster first.
  const updating = friends.length > 0 && (catchUp.holding || mapReleased);
  // Friend by friend: one whose newest position is in says so while the others still wait.
  const isUpdating = (friendId: string) =>
    updating && (mapReleased || !catchUp.current.has(friendId));
  // A link that names friends (a tap on a widget: `+native-intent.tsx`) opens the FRIENDS tab
  // at once and flies when the map knows where any of them is, which on a cold start is after
  // the link. One friend is `?friend=`, which also selects them above; several are a stop on
  // the friends map, put on screen together over the roster. Not while the map is released:
  // that clears the flight it is handed. (Derived during render, like the selection.)
  const linkedFriends = requestedFriendId ?? requestedGroup ?? null;
  const [link, setLink] = useState<{ opened: string | null; flown: string | null }>({
    opened: null,
    flown: null,
  });
  if (!linkedFriends) {
    if (link.opened || link.flown) setLink({ opened: null, flown: null });
  } else if (link.opened !== linkedFriends) {
    setLink({ opened: linkedFriends, flown: null });
    setLayersOpen(false);
    setIslandTab('friends');
    setDetent('peek');
    if (requestedGroup) setSelection((current) => ({ ...current, selectedId: null }));
  } else if (!mapReleased && link.flown !== linkedFriends) {
    const ids = linkedFriends.split(',');
    const places = mapFriends.filter((friend) => ids.includes(friend.id)).map((f) => f.location);
    if (places.length > 0) {
      setLink({ opened: linkedFriends, flown: linkedFriends });
      setStoredAnchor((current) => (current.settled ? current : { ...current, settled: true }));
      setLocateTarget((current) => ({
        requestId: (current?.requestId ?? 0) + 1,
        location: places[0],
        frame: places,
        street: true,
      }));
    }
  }
  // `?me=1`, a widget that shows our own ground: the ME tab, and the camera home.
  const [selfLinkSeen, setSelfLinkSeen] = useState(false);
  if (!requestedSelf) {
    if (selfLinkSeen) setSelfLinkSeen(false);
  } else if (!selfLinkSeen && !mapReleased) {
    setSelfLinkSeen(true);
    setLayersOpen(false);
    setIslandTab('me');
    setDetent('peek');
    setSelection((current) => ({ ...current, selectedId: null }));
    if (selfFix) {
      setLocateTarget((current) => ({
        requestId: (current?.requestId ?? 0) + 1,
        location: { lat: selfFix.lat, lon: selfFix.lon },
        street: true,
      }));
    }
  }
  // A group and a homecoming are answered and done; a friend's param stays while their pane is
  // open, and closing the pane clears it.
  const groupAnswered = requestedGroup !== undefined && link.flown === requestedGroup;
  useEffect(() => {
    if (groupAnswered) router.setParams({ friends: undefined });
    if (selfLinkSeen) router.setParams({ me: undefined });
  }, [groupAnswered, router, selfLinkSeen]);
  // Not settled during a catch-up: after a resume the first "live" fix is the one from before
  // the app left, and the read that says otherwise has not landed.
  if (mapReleased) {
    // The next session opens afresh: no anchor, and no flight to whatever was last tapped.
    if (storedAnchor.fix || storedAnchor.settled) setStoredAnchor({ fix: null, settled: false });
    if (locateTarget) setLocateTarget(null);
  } else if (!storedAnchor.settled && mapReady && selfFix && !sessionFocus) {
    // (Not when the session opened on a friend: that camera belongs to them.)
    const settled = hasLiveSelfFix && !catchUp.selfPending;
    if (!storedAnchor.fix) {
      setStoredAnchor({ fix: selfFix, settled });
    } else if (hasLiveSelfFix) {
      const moved = distanceBetweenFixes(storedAnchor.fix, selfFix) >= MAP_REANCHOR_DISTANCE_M;
      if (moved || settled) setStoredAnchor({ fix: moved ? selfFix : storedAnchor.fix, settled });
      if (moved) {
        setLocateTarget((current) => ({
          requestId: (current?.requestId ?? 0) + 1,
          location: { lat: selfFix.lat, lon: selfFix.lon },
        }));
      }
    }
  }
  const mapSessionKey = sessionFocus
    ? `friend-${sessionFocus.id}`
    : selfCenterSeen
      ? 'self-anchored'
      : 'fallback-anchored';
  // What each body may be dragged to. ME has nothing below its own summary to reveal, so it stops
  // at `peek`; the roster is the one body that genuinely grows with its content and may go to
  // `full`. A friend's pane tops out at `mid`: it says everything it has by then, and `full`
  // docked it edge-to-edge with a screen of empty island under the last row.
  //
  // The one thing zoom decides: once the camera is pulled back past the band where coverage is
  // measurable (`sectorsVisible`), ME has nothing to expand INTO, so it is pinned at `collapsed`
  // and, with one stop, shows no grip. The pin is drawn, never stored (see `onDetentChange`
  // below), so zooming back in returns whatever size the user left. Everywhere else the size is
  // the user's — zoom never moves it.
  const drawerMax: DrawerDetent = detailPresence
    ? 'mid'
    : rosterOpen
      ? 'full'
      : sectorsVisible
        ? 'peek'
        : 'collapsed';
  // ...and how far down. ME and FRIENDS both collapse to their one-line summary; a friend's pane
  // does not, because its top line is a header for the rest of the pane rather than a summary that
  // stands on its own.
  const drawerMin: DrawerDetent = detailPresence ? 'peek' : 'collapsed';
  const detailSharing = detailPresence
    ? (snapshot?.sharingWith ?? []).includes(detailPresence.friend.endpointId)
    : false;

  // Chrome clears the horizontal insets too: landscape notches, iPadOS/Android split windows, and the
  // vertical system rail iPhone Duo draws on either edge (84pt). Beside a column it starts after it.
  const sides = { left: island.chromeLeft, right: insets.right + Spacing.three };
  // A rail that wide is empty below the status items, so the FABs live in it, centred, rather
  // than spending another column of map beside it. Settings joins them: alone at the top it would
  // sit under the clock.
  const rail = useSystemRail() > 0;
  const openSettings = () => {
    closeLayers();
    router.push('/settings');
  };
  // On a phone the layers button sits beside Settings, clear of the drawer. In a rail or beside a
  // column the FABs have a place of their own, and it stays with them.
  const layersOnTop = !rail && !island.column;
  const layersControl = (opens: 'up' | 'down') => (
    <MapLayersControl
      expanded={layersOpen}
      layers={layers}
      onChange={setLayer}
      onExpandedChange={setLayersOpen}
      opens={opens}
      theme={theme}
    />
  );
  const controls = (
    <View
      pointerEvents="box-none"
      style={[
        styles.controls,
        (island.column || rail) && {
          // Beside a column the map controls have the map's trailing corner to themselves.
          bottom: Math.max(insets.bottom, Spacing.two),
          position: 'absolute',
          right: insets.right,
        },
        rail && { paddingHorizontal: 0, right: (insets.right - FAB_SIZE) / 2 },
      ]}
    >
      {/* First, so that its coming and going moves none of the others. */}
      <CompassControl
        onPress={() => {
          closeLayers();
          setNorthRequestId((current) => current + 1);
        }}
        rotation={mapRotation}
        theme={theme}
      />
      {rail ? <SettingsControl onPress={openSettings} theme={theme} /> : null}
      {layersOnTop ? null : layersControl('up')}
      <LocateMeControl busy={locating} onPress={locateSelf} theme={theme} />
    </View>
  );

  const rosterProps = (rosterMinimized: boolean) => ({
    friends: rosterFriends,
    minimized: rosterMinimized,
    onOpenPairing: () => {
      closeLayers();
      router.push('/pairing' as Href);
    },
    onOpenProfile: (friendId: string) => focusRosterFriend(friendId, 'mid'),
    onSelect: focusRosterFriend,
    theme,
    updating,
    isUpdating,
  });
  // In the drawer the roster's title row floats over its list (see `MapDrawer`'s `header`).
  const drawerRoster = !detailPresence && rosterOpen;
  // The bodies, shared by the drawer (one at a time, behind the tabs) and the wide column (both).
  const meBody = () => <MeIsland readouts={readouts} signal={selfSignal} theme={theme} />;
  const friendsBody = (bodyDetent: DrawerDetent, bodyMinimized: boolean) =>
    detailPresence ? (
      <FriendDetailIsland
        key={detailPresence.friend.endpointId}
        detent={bodyDetent}
        onBack={closeDetail}
        onRemove={async () => {
          await removeFriend(detailPresence.friend.endpointId);
          closeDetail();
        }}
        onToggleShare={async (on) => {
          await toggleShare(detailPresence.friend.endpointId, on);
        }}
        peers={snapshot?.friends}
        placeName={friendPlaceName(
          friendPlace,
          detailPresence.friend.endpointId,
          detailPresence.fix
        )}
        presence={detailPresence}
        ratchetActivity={snapshot?.ratchetActivity[detailPresence.friend.endpointId]}
        sharing={detailSharing}
        stashEndpointId={snapshot?.stash.endpointId ?? null}
        theme={theme}
        updating={isUpdating(detailPresence.friend.endpointId)}
      />
    ) : (
      <FriendsIsland {...rosterProps(bodyMinimized)} />
    );

  return (
    <View
      onLayout={onScreenLayout}
      style={[styles.container, { backgroundColor: theme.chrome.bg }]}
    >
      <View style={styles.mapLayer}>
        {mapReady && !mapReleased && (
          <MapSession
            accessibilityLabel={mapAccessibilityLabel}
            explorationEnabled={explorationEnabled}
            highwaysEnabled={layers.highways}
            transitEnabled={layers.transit}
            structuresEnabled={layers.structures}
            peaksEnabled={layers.peaks}
            key={mapSessionKey}
            readouts={readouts}
            onFriendPlace={onFriendPlace}
            initialCenter={initialCenter}
            locateTarget={locateTarget}
            obscuredLeft={island.obscuredLeft}
            rotation={mapRotation}
            northRequestId={northRequestId}
            onSelectFriend={selectFriend}
            onSelectSelf={selectSelf}
            onInteraction={onMapInteraction}
            friends={mapFriends}
            selectedFriendId={selectedEndpoint === SELF_AUTHOR ? null : selectedEndpoint}
            selfHistory={selfHistory}
            selfSelected={selectedEndpoint === SELF_AUTHOR}
            selfColor={selfInk}
            selfLocation={hasLiveSelfFix ? selfCenter : null}
            selfFix={hasLiveSelfFix ? selfFix : null}
          />
        )}
      </View>
      {/* The one thing on this screen that is not a map affordance. See `SharingMutedBanner`:
          a phone that cannot share in the background looks completely healthy from in here, and
          the person who needs to know is the one holding it. */}
      {locationStatus === 'permission-denied' ? (
        <View
          pointerEvents="box-none"
          style={[styles.bannerLayer, sides, { top: insets.top + Spacing.five + Spacing.three }]}
        >
          <SharingMutedBanner theme={theme} />
        </View>
      ) : null}
      {/* The app's only top chrome: attribution on the left, layers and Settings on the right.
          `pointerEvents="box-none"` so the empty span between them still pans the map. After the banner, so the open layers panel is over it. */}
      <View
        pointerEvents="box-none"
        style={[styles.topLayer, sides, { top: insets.top + Spacing.three }]}
      >
        <View pointerEvents="none" style={styles.attributionFrame}>
          {/* Two lines on a narrow phone rather than cutting a credit short. */}
          <Text style={[styles.attribution, { color: theme.chrome.steel }]} numberOfLines={2}>
            © OPENSTREETMAP · COPERNICUS DEM
          </Text>
        </View>
        {rail ? null : (
          <View pointerEvents="box-none" style={styles.topControls}>
            {layersOnTop ? layersControl('down') : null}
            <SettingsControl onPress={openSettings} theme={theme} />
          </View>
        )}
      </View>
      {/* The repeaters announcement opens by itself, once per install, on a map that is in front and
          past startup. The muted banner goes first: this waits for as long as that applies. */}
      <RepeatersIntroSheet
        visible={
          repeatersIntro.visible &&
          focused &&
          !catchUp.holding &&
          locationStatus !== 'starting' &&
          locationStatus !== 'permission-denied'
        }
        onDismiss={repeatersIntro.dismiss}
        onOpenSettings={() => {
          repeatersIntro.dismiss();
          router.push('/settings/repeaters' as Href);
        }}
      />
      {rail && !island.column ? controls : null}
      {island.column ? (
        <>
          {controls}
          <View
            pointerEvents="box-none"
            style={[
              styles.columnLayer,
              island.frame,
              {
                top: insets.top + Spacing.three,
                bottom: Math.max(insets.bottom, Spacing.three),
              },
            ]}
          >
            <IslandColumn me={meBody()} theme={theme}>
              {friendsBody('mid', false)}
            </IslandColumn>
          </View>
        </>
      ) : (
        // Only map affordances float: the compass and locate. They ride above the drawer and are
        // pushed off-screen as it docks, which is correct — a full sheet is not a map view.
        <View pointerEvents="box-none" style={[styles.islandLayer, island.frame]}>
          {rail ? null : controls}
          <MapDrawer
            activeTab={islandTab}
            detent={detent}
            header={drawerRoster ? <FriendsHeader {...rosterProps(minimized)} /> : undefined}
            friendsUpdating={updating}
            insetBottom={insets.bottom}
            insetTop={insets.top}
            maxDetent={drawerMax}
            minDetent={drawerMin}
            onDetentChange={(next) => {
              // The zoom pin is temporary: the drawer draws `collapsed` whatever `detent` says, so
              // its correction is not stored, and zooming back in returns the size the user left.
              if (drawerMax === 'collapsed' && next === 'collapsed') return;
              closeLayers();
              setDetent(next);
            }}
            onSelectTab={selectIslandTab}
            screenHeight={screenHeight}
            signal={selfSignal}
            theme={theme}
          >
            {drawerRoster ? (
              <FriendsList {...rosterProps(minimized)} />
            ) : detailPresence || rosterOpen ? (
              friendsBody(detent, minimized)
            ) : (
              meBody()
            )}
          </MapDrawer>
        </View>
      )}
    </View>
  );
}

function MapSession({
  accessibilityLabel,
  initialCenter,
  locateTarget,
  obscuredLeft,
  rotation,
  northRequestId,
  selfLocation,
  selfFix,
  friends,
  selectedFriendId,
  explorationEnabled,
  highwaysEnabled,
  transitEnabled,
  structuresEnabled,
  peaksEnabled,
  readouts,
  onFriendPlace,
  onSelectFriend,
  onSelectSelf,
  onInteraction,
  selfHistory,
  selfSelected,
  selfColor,
}: {
  accessibilityLabel: string;
  initialCenter: MapFriendLocation['location'] | null;
  locateTarget: LocateTarget | null;
  obscuredLeft: number;
  rotation: SharedValue<number>;
  northRequestId: number;
  selfLocation: MapFriendLocation['location'] | null;
  selfFix: LocationFix | null;
  friends: readonly MapFriendLocation[];
  selectedFriendId: string | null;
  explorationEnabled: boolean;
  highwaysEnabled: boolean;
  transitEnabled: boolean;
  structuresEnabled: boolean;
  peaksEnabled: boolean;
  readouts: LiveReadoutStore;
  onFriendPlace(place: FriendPlace | null): void;
  onSelectFriend(friendId: string): void;
  onSelectSelf(): void;
  onInteraction(): void;
  selfHistory: readonly MapTrailLocation[];
  selfSelected: boolean;
  selfColor: Rgb;
}) {
  const [sessionCenter] = useState(initialCenter);

  return (
    <MapView
      accessibilityLabel={accessibilityLabel}
      explorationEnabled={explorationEnabled}
      highwaysEnabled={highwaysEnabled}
      transitEnabled={transitEnabled}
      structuresEnabled={structuresEnabled}
      peaksEnabled={peaksEnabled}
      readouts={readouts}
      onFriendPlace={onFriendPlace}
      initialCenter={sessionCenter}
      locateTarget={locateTarget}
      obscuredLeft={obscuredLeft}
      rotation={rotation}
      northRequestId={northRequestId}
      onSelectFriend={onSelectFriend}
      onSelectSelf={onSelectSelf}
      onInteraction={onInteraction}
      friends={friends}
      selectedFriendId={selectedFriendId}
      selfHistory={selfHistory}
      selfLocation={selfLocation}
      selfFix={selfFix}
      selfSelected={selfSelected}
      selfColor={selfColor}
    />
  );
}

const selectPlaceName = (readout: LiveReadout) => readout.placeName;
const selectSettledPlaceName = (readout: LiveReadout) => readout.settledPlaceName;
const selectSectorsVisible = (readout: LiveReadout) => readout.sectorsVisible;
const selectSettledPct = (readout: LiveReadout) => Math.round(readout.settledCoverage * 100);
const selectCoverage = (readout: LiveReadout) => readout.coverage;

/**
 * The ME body, subscribed to the live readouts itself: the percentage changes at every step of a
 * pan, and this is the only component that re-renders for it.
 */
function MeIsland({
  readouts,
  signal,
  theme,
}: {
  readouts: LiveReadoutStore;
  signal: string;
  theme: CryptidTheme;
}) {
  return (
    <CoverageIsland
      coverage={useLiveReadout(readouts, selectCoverage)}
      placeName={useLiveReadout(readouts, selectPlaceName)}
      sectorsVisible={useLiveReadout(readouts, selectSectorsVisible)}
      signal={signal}
      theme={theme}
    />
  );
}

/** `{ lat, lon }` that keeps its identity for as long as the coordinates do. */
function useLatLon(
  lat: number | undefined,
  lon: number | undefined
): MapFriendLocation['location'] | null {
  return useMemo(() => (lat === undefined || lon === undefined ? null : { lat, lon }), [lat, lon]);
}

/**
 * Out here, not inline in `onFriendPlace`: optional chains inside a `&&` test are a shape the React
 * Compiler cannot lower, and it bails on the WHOLE component when it meets one — `MapScreenBody`
 * ran uncompiled (every render re-rendering the map) from 43d78fa until this moved.
 * `react-compiler.test.ts` holds the screen to compiling.
 */
function sameFriendPlace(a: FriendPlace | null, b: FriendPlace | null): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.id === b.id &&
    a.name === b.name &&
    a.location.lat === b.location.lat &&
    a.location.lon === b.location.lon
  );
}

function trailLocations(points: readonly TrailPoint[]): MapTrailLocation[] {
  return points.map((point) => ({
    id: `${point.author}:${point.seq}`,
    location: { lat: point.fix.lat, lon: point.fix.lon },
  }));
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  mapLayer: {
    ...StyleSheet.absoluteFill,
  },
  islandLayer: {
    bottom: 0,
    position: 'absolute',
  },
  columnLayer: {
    position: 'absolute',
  },
  controls: {
    alignItems: 'flex-end',
    gap: Spacing.two,
    marginBottom: Spacing.three,
    paddingHorizontal: Spacing.three,
  },
  topLayer: {
    position: 'absolute',
    flexDirection: 'row',
    // The top, not the middle: the open layers panel makes the row taller.
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: Spacing.three,
  },
  topControls: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: Spacing.two,
  },
  attributionFrame: {
    flexShrink: 1,
    justifyContent: 'center',
    minHeight: FAB_SIZE,
  },
  bannerLayer: {
    position: 'absolute',
  },
  attribution: {
    fontFamily: 'IBMPlexMono_500Medium',
    fontSize: 10,
    letterSpacing: 1.2,
    opacity: 0.55,
  },
});
