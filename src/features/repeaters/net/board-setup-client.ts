import {
  tryGetIrohLocation,
  type NativeRepeaterSetupAccessory,
  type NativeRepeaterSetupClaim,
  type NativeRepeaterSetupInfo,
  type NativeRepeaterSetupJoin,
  type NativeRepeaterSetupNetwork,
} from 'iroh-location';

/**
 * Setting a repeater board up over Bluetooth (`modules/iroh-location/rust/src/repeater_setup.rs`):
 * the native calls, or `null` on a binary or platform without them (web, Expo Go, an installed
 * build older than this bundle). The protocol lives in the core; these only find the board,
 * connect, and pass requests through.
 */
export interface BoardSetupClient {
  supported(): Promise<boolean>;
  /** The system picker (Android) or a short scan for the nearest board (iOS); `null` if none. */
  pick(): Promise<NativeRepeaterSetupAccessory | null>;
  connect(accessoryId: string): Promise<NativeRepeaterSetupInfo>;
  scan(): Promise<NativeRepeaterSetupNetwork[]>;
  join(ssid: string, password: string): Promise<NativeRepeaterSetupJoin>;
  claim(): Promise<NativeRepeaterSetupClaim>;
  /**
   * Name the board (`null` clears it); resolves with the name as it kept it. `null` itself on a
   * binary without the call, where setup goes on without a name step.
   */
  readonly name: ((name: string | null) => Promise<string | null>) | null;
  /** Never rejects. */
  end(forget: boolean): Promise<void>;
}

export function getBoardSetupClient(): BoardSetupClient | null {
  const mod = tryGetIrohLocation();
  if (
    !mod ||
    typeof mod.repeaterSetupSupported !== 'function' ||
    typeof mod.repeaterSetupPick !== 'function' ||
    typeof mod.repeaterSetupConnect !== 'function' ||
    typeof mod.repeaterSetupScan !== 'function' ||
    typeof mod.repeaterSetupJoin !== 'function' ||
    typeof mod.repeaterSetupClaim !== 'function' ||
    typeof mod.repeaterSetupEnd !== 'function'
  ) {
    return null;
  }
  const {
    repeaterSetupSupported,
    repeaterSetupPick,
    repeaterSetupConnect,
    repeaterSetupScan,
    repeaterSetupJoin,
    repeaterSetupClaim,
    repeaterSetupEnd,
    repeaterSetupName,
  } = mod;
  return {
    supported: () => repeaterSetupSupported.call(mod).catch(() => false),
    pick: () => repeaterSetupPick.call(mod),
    connect: (accessoryId) => repeaterSetupConnect.call(mod, accessoryId),
    scan: () => repeaterSetupScan.call(mod),
    join: (ssid, password) => repeaterSetupJoin.call(mod, ssid, password),
    claim: () => repeaterSetupClaim.call(mod),
    name:
      typeof repeaterSetupName === 'function'
        ? async (name) => (await repeaterSetupName.call(mod, name)).name
        : null,
    end: (forget) => repeaterSetupEnd.call(mod, forget).catch(() => undefined),
  };
}
