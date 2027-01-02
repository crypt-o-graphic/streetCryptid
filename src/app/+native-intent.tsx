import {
  checkClaimLink,
  isWebClaimLink,
  isWebSetupLink,
  setupLinkBoard,
} from '@/features/repeaters/core/repeaters';
import { decodePairLink, isWebPairLink } from '@/features/social/core/pair-link';

interface NativeIntentOptions {
  path: string;
  initial: boolean;
}

/**
 * Every pair link lands on the active pairing screen immediately, before the
 * sharing service is ready or the SAS challenge has arrived.
 *
 * Invites now arrive as `https://streetcrypt.id/pair#token=…` — an App Link on
 * Android, a Universal Link on iOS — because a messaging app only linkifies a
 * fixed set of schemes and never made the `streetcryptid://` form tappable. That
 * shape is handled by the codec rather than `URL` here: the token rides in the
 * fragment, and React Native's `URL` shim does not reliably expose `.hash`.
 *
 * `streetcryptid://dev?cmd=…&id=…` is the second shape: the e2e harness's command
 * channel (`scripts/e2e/lib/device.sh`, `device_dev_command`). It rides the same
 * deep link the invite does because, unlike Maestro's `launchApp`, opening a URL
 * foregrounds a RUNNING app instead of terminating and relaunching it — so a test
 * can drive the app without tearing the iroh node down and paying a cold dial.
 * The `id` nonce is what lets an identical command be issued twice and observed
 * twice; see `useDevCommand`.
 *
 * `https://streetcrypt.id/repeater/claim#t=…&s=…` is a repeater's claim link, as its console's QR
 * code carries it (`/repeater#…` from repeaters built before 2026-11-15, which arrive through the
 * web page's hand-off below, since only `/repeater/claim` is claimed now). It opens the claim screen (Settings → Repeaters → Add) on the scanned machine;
 * claiming still takes a tap, because the claim is where the roster's policy is chosen.
 *
 * `https://streetcrypt.id/repeater/setup#id=…` is the QR code a repeater board's screen shows while it
 * waits for setup. It opens Bluetooth setup (Settings → Repeaters → Add → New board), which starts
 * looking for that board at once.
 *
 * `streetcryptid://widget?friends=<endpoint id>,…` is a tap on a home or lock screen widget, and it
 * names who the widget was showing, never where: one friend opens that friend's view, several
 * (a stop on the friends map) put all of them on screen, and none (the ground) comes home to us.
 * The map reads their positions from what it holds, so a link carries no coordinate into a log
 * or a widget's saved timeline.
 *
 * Pure by contract: this is a sync path mapper, so it decides the route and
 * nothing else. Running the command is the map screen's job.
 */
/** An endpoint id as a widget link carries it: hex, and nothing that could be read as a path. */
const ENDPOINT_ID = /^[0-9a-f]{16,128}$/i;
/** More friends than any widget draws at one stop. */
const WIDGET_LINK_MAX_FRIENDS = 24;

export function redirectSystemPath({ path }: NativeIntentOptions): string {
  const trimmed = path.trim();
  if (isWebSetupLink(trimmed)) {
    const board = setupLinkBoard(trimmed);
    return board ? `/settings/repeaters/setup?board=${board}` : '/settings/repeaters/setup';
  }
  if (isWebClaimLink(trimmed)) {
    const claim = checkClaimLink(trimmed);
    return claim.ok
      ? `/settings/repeaters/claim?claim=${encodeURIComponent(claim.link)}`
      : '/settings/repeaters/claim';
  }
  if (isWebPairLink(trimmed)) {
    try {
      return `/pairing?token=${encodeURIComponent(decodePairLink(trimmed))}`;
    } catch {
      // A claimed URL with no usable token: the /pair page it would otherwise have
      // reached is not available to us, so open the map rather than nothing.
      return '/';
    }
  }

  try {
    const url = new URL(path, 'streetcryptid:///');
    if (url.protocol !== 'streetcryptid:') return path;

    const route = url.hostname || url.pathname.replace(/^\/+/, '').split('/')[0];

    if (route === 'dev') {
      const cmd = url.searchParams.get('cmd');
      const id = url.searchParams.get('id');
      // Both halves or nothing: a command with no nonce could not be observed, and a
      // nonce with no command names nothing to run.
      if (!cmd || !id) return '/';
      return `/?dev=${encodeURIComponent(cmd)}&devId=${encodeURIComponent(id)}`;
    }

    // The streetcrypt.id/repeater fallback page's "Open in app": the same claim, for a build or an
    // install where the App Link has not verified.
    if (route === 'repeater') {
      const claim = checkClaimLink(
        `https://streetcrypt.id/repeater?t=${url.searchParams.get('t') ?? ''}&s=${url.searchParams.get('s') ?? ''}`
      );
      return claim.ok
        ? `/settings/repeaters/claim?claim=${encodeURIComponent(claim.link)}`
        : '/settings/repeaters/claim';
    }

    if (route === 'widget') {
      const friends = (url.searchParams.get('friends') ?? '')
        .split(',')
        .filter((id) => ENDPOINT_ID.test(id))
        .slice(0, WIDGET_LINK_MAX_FRIENDS);
      if (friends.length === 0) return '/?me=1';
      return friends.length === 1 ? `/?friend=${friends[0]}` : `/?friends=${friends.join(',')}`;
    }

    if (route !== 'social' && route !== 'pair') return path;

    const token = url.searchParams.get('token');
    return token ? `/pairing?token=${encodeURIComponent(token)}` : '/pairing';
  } catch {
    return path;
  }
}
