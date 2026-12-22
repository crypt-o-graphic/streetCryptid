/**
 * How this phone uses the official repeater: the first-party hosted one (in code, the trail stash —
 * `stashTicket`, `trail-stash`, `delivery.rs`; "stash" is no longer a word the app shows anyone).
 *
 * Two questions, kept apart because they really are separate operations and people need them
 * apart: a phone carried by its own always-on repeater has no reason to hand its trail to the
 * official one, while most of its friends can only be read from there.
 *
 * - `carry`: our sealed trail goes to it, and friends' are read from it.
 * - `read`: friends' trails are read from it; ours never goes there. The core withholds our own
 *   namespace from it in a pull, never pushes or uploads to it, and grants it only friends'
 *   namespaces (`DeliveryConfig::stash_receive_only`). It still learns this phone's endpoint id
 *   and which friends it reads, and a friend who carries on it may register our namespace there
 *   from their side; what `read` promises is that this phone never sends it our trail.
 * - `off`: neither. Friends' phones and repeaters are all that is left.
 *
 * Carrying implies reading: the push path's batch already brings friends' news back, and there is
 * nothing a carrying phone would gain by refusing to read.
 *
 * Every mode moves only sealed envelopes; no repeater can read a trail it holds.
 *
 * Pure data and pure functions: no storage, no native module, no React.
 */
export const OFFICIAL_REPEATER_USES = ['off', 'read', 'carry'] as const;

export type OfficialRepeaterUse = (typeof OFFICIAL_REPEATER_USES)[number];

/** An install that upgrades with no choice stored did not use it (the old `mutual` default). */
export const DEFAULT_OFFICIAL_REPEATER_USE: OfficialRepeaterUse = 'off';
/** A fresh install carries on it: the only route that works before anyone runs a repeater. */
export const NEW_USER_OFFICIAL_REPEATER_USE: OfficialRepeaterUse = 'carry';

/**
 * The longest the official repeater holds a sealed envelope before dropping it.
 *
 * MUST match the deployed trail-stash's own retention setting (buttercup
 * `apps/trail-stash/helmrelease.yaml`, `retentionHours: 48`) — this is a promise made in the UI
 * about someone else's data. It said 30 minutes until 2026-11-08 while the server kept 48 hours.
 * It is the backstop, not the usual case: it keeps only each author's latest fix, so a newer one
 * replaces the last long before the window ends (trail-stash `retention.rs`).
 */
export const OFFICIAL_REPEATER_RETENTION_MS = 48 * 60 * 60 * 1000;

/** Whether this build has an official repeater at all (`EXPO_PUBLIC_TRAIL_STASH_URL`/`TICKET`). */
export interface OfficialRepeaterAvailability {
  readonly configured: boolean;
}

/**
 * What the app will actually do: a build with no official repeater uses none, whatever the stored
 * preference says. The preference is kept as given, because the same install can gain one on a
 * later build and should come back to what was asked for.
 */
export function effectiveOfficialRepeaterUse(
  chosen: OfficialRepeaterUse,
  availability: OfficialRepeaterAvailability
): OfficialRepeaterUse {
  return availability.configured ? chosen : 'off';
}

export function readsFromOfficialRepeater(use: OfficialRepeaterUse): boolean {
  return use !== 'off';
}

export function carriesOnOfficialRepeater(use: OfficialRepeaterUse): boolean {
  return use === 'carry';
}

/**
 * The value stored under `sc.social.deliveryMode`. `off` and `carry` keep the spellings the old
 * delivery picker wrote (`mutual`, `stash`), so a build rolled back to it reads them unchanged;
 * `read` is new, and an older build reads it as its default `mutual` — the safe direction, since
 * that build would otherwise push to a repeater the user had just stopped carrying on.
 */
export function storedOfficialRepeaterUse(use: OfficialRepeaterUse): string {
  return use === 'carry' ? 'stash' : use === 'off' ? 'mutual' : 'read';
}

/**
 * Read a stored value back. Anything unrecognised — a value from a newer build since rolled back
 * from, a corrupted row, the short-lived `direct` an early picker offered — reads as the default.
 */
export function parseOfficialRepeaterUse(raw: string | null | undefined): OfficialRepeaterUse {
  switch (raw) {
    case 'stash':
    case 'carry':
      return 'carry';
    case 'read':
      return 'read';
    case 'mutual':
    case 'off':
      return 'off';
    default:
      return DEFAULT_OFFICIAL_REPEATER_USE;
  }
}

/**
 * Legacy migration. Before the picker this was one boolean, "offline delivery via the trail stash",
 * and an install that had it off was pushing to its friends only.
 */
export function officialRepeaterUseFromLegacyOptIn(optedIn: boolean): OfficialRepeaterUse {
  return optedIn ? 'carry' : 'off';
}
