import type { NativeRepeaterSetupNetwork } from 'iroh-location';

import type { BoardSetupClient } from '../net/board-setup-client';

/**
 * Setting a repeater board up from the phone (`repeater/protocol/src/setup.rs`): find it, give it
 * a Wi-Fi network, wait for it to come online, then claim it with the link it hands over, through
 * the same claim screen a scanned QR code opens. Pure apart from the client it is handed.
 */

/** How long a board may take from joining Wi-Fi to offering its claim link (SNTP, node start). */
export const CLAIM_WAIT_MS = 90_000;
const CLAIM_POLL_MS = 2_000;

/** The words for a rejected native call: the board's own reason, or ours for each code. */
export function setupErrorMessage(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  const raw = error instanceof Error ? error.message : String(error ?? '');
  // Expo wraps a native message: "Call to function … has been rejected. → Caused by: <reason>".
  const reason = raw.split('Caused by:').pop()?.trim() ?? '';
  switch (code) {
    case 'RepeaterSetupBoard':
      return reason || 'The repeater refused that.';
    case 'RepeaterSetupTimeout':
      return 'The repeater stopped answering. Keep the phone close to it and try again.';
    case 'RepeaterSetupDisconnected':
    case 'RepeaterSetupNotConnected':
      return 'Lost the Bluetooth connection to the repeater. Try again.';
    case 'RepeaterSetupUnsupported':
      return 'This phone can’t set up a repeater over Bluetooth.';
    default:
      return reason || 'Something went wrong talking to the repeater. Try again.';
  }
}

/** Signal strength as 1–4 bars. */
export function signalBars(rssi: number): 1 | 2 | 3 | 4 {
  if (rssi >= -55) return 4;
  if (rssi >= -67) return 3;
  if (rssi >= -78) return 2;
  return 1;
}

/** Strongest first, one row per name, hidden networks dropped. */
export function tidyNetworks(
  networks: readonly NativeRepeaterSetupNetwork[]
): NativeRepeaterSetupNetwork[] {
  const best = new Map<string, NativeRepeaterSetupNetwork>();
  for (const n of networks) {
    if (!n.ssid) continue;
    const seen = best.get(n.ssid);
    if (!seen || seen.rssi < n.rssi) best.set(n.ssid, n);
  }
  return [...best.values()].sort((a, b) => b.rssi - a.rssi);
}

export type ClaimWait =
  | { readonly kind: 'link'; readonly url: string }
  | { readonly kind: 'claimed' }
  | { readonly kind: 'timeout' };

/**
 * Ask the board for its claim link until it has one: it answers "starting" while it syncs its
 * clock and brings its node up after joining Wi-Fi.
 */
export async function waitForClaimLink(
  client: Pick<BoardSetupClient, 'claim'>,
  {
    timeoutMs = CLAIM_WAIT_MS,
    intervalMs = CLAIM_POLL_MS,
    now = () => Date.now(),
    sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    cancelled = () => false,
  }: {
    timeoutMs?: number;
    intervalMs?: number;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
    cancelled?: () => boolean;
  } = {}
): Promise<ClaimWait> {
  const deadline = now() + timeoutMs;
  while (!cancelled()) {
    const answer = await client.claim();
    if (answer.claimed) return { kind: 'claimed' };
    if (answer.url) return { kind: 'link', url: answer.url };
    if (now() >= deadline) break;
    await sleep(intervalMs);
  }
  return { kind: 'timeout' };
}
