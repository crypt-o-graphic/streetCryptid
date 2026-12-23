/**
 * Client-side config for the optional **wake service** (`wake/` in this repository): a timer that
 * sends every iPhone that has not turned it off the same empty location push, so a parked one runs often enough to
 * publish. Optional like the stash: a build without it has no setting for it.
 *
 * Set it only beside the stash it was deployed with, and only in builds Apple's production push
 * servers can reach (TestFlight, App Store, ad hoc): a development build's token belongs to the
 * sandbox servers, which the service does not use.
 */
export interface WakeConfig {
  /** Base URL of the wake service (`EXPO_PUBLIC_WAKE_URL`). */
  baseUrl: string;
  /** Its pre-shared key (`EXPO_PUBLIC_WAKE_PSK`), or `""` if it has none. */
  psk: string;
}

/** Read as static member expressions so Babel inlines them; see `stash-config.ts`. */
export function getWakeConfig(): WakeConfig | null {
  const baseUrl = process.env.EXPO_PUBLIC_WAKE_URL?.trim().replace(/\/+$/, '');
  if (!baseUrl) return null;
  return { baseUrl, psk: process.env.EXPO_PUBLIC_WAKE_PSK?.trim() ?? '' };
}
