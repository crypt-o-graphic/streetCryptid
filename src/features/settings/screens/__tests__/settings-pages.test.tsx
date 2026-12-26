import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { Switch } from 'react-native';

import { SettingsMenuRow } from '../../components/settings-menu-row';
import { SettingsPage, SettingsSection } from '../../components/settings-page';
import { FriendConnectionDetailsRow } from '../../components/friend-connection-details-row';
import { OnboardingReplayRow } from '../../components/onboarding-replay-row';
import AdvancedScreen from '../advanced-screen';
import AppearanceScreen from '../appearance-screen';
import AppDataScreen from '../app-data-screen';
import DebugScreen from '../debug-screen';
import TransportsScreen from '../transports-screen';

jest.mock('@/global.css', () => ({}));
jest.mock('expo-symbols', () => ({ SymbolView: () => null }));
jest.mock('expo-router', () => ({
  useRouter: () => ({ push: jest.fn(), back: jest.fn() }),
  useFocusEffect: () => {},
}));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('@/features/map/hooks/use-exploration-backup', () => ({
  useExplorationBackup: () => ({ busy: false, exportBackup: jest.fn(), restoreBackup: jest.fn() }),
}));
jest.mock('../../components/map-color-scheme-row', () => ({ MapColorSchemeRow: () => null }));
jest.mock('../../components/distance-units-row', () => ({ DistanceUnitsRow: () => null }));
jest.mock('../../components/debug-location-controls', () => ({
  DebugLocationControls: () => null,
}));
jest.mock('../../components/friend-connection-details-row', () => ({
  FriendConnectionDetailsRow: () => null,
}));
jest.mock('../../components/event-log-panel', () => ({ EventLogPanel: () => null }));
jest.mock('../../components/onboarding-replay-row', () => ({ OnboardingReplayRow: () => null }));

const mockSetTransportEnabled = jest.fn();
jest.mock('@/features/social/hooks/use-location-sharing', () => ({
  useLocationSharing: () => ({
    snapshot: { officialRepeater: { use: 'off', effectiveUse: 'off', configured: true } },
    transportReport: { rows: [], error: null, updatedAt: null },
    refreshTransportDiagnostics: jest.fn(),
    setTransportEnabled: (...args: unknown[]) => mockSetTransportEnabled(...args),
    disclosureStatus: 'accepted',
    acknowledgeLocationDisclosure: jest.fn(),
    forceLocationPush: jest.fn(),
  }),
}));

describe('settings pages', () => {
  let renderer: ReactTestRenderer;
  afterEach(() => {
    act(() => renderer?.unmount());
    jest.clearAllMocks();
  });

  it('groups transports and debug under Advanced', () => {
    act(() => {
      renderer = create(<AdvancedScreen />);
    });
    expect(renderer.root.findAllByType(SettingsMenuRow).map((row) => row.props.label)).toEqual([
      'Transports',
      'Debug',
    ]);
  });

  // Each group is labelled because there are now three of them, and two are both
  // about colour: without headings the map palette grid and the light/dark picker
  // read as one control with two rows of choices.
  it('labels every appearance group and repeats nothing from the title', () => {
    act(() => {
      renderer = create(<AppearanceScreen />);
    });
    expect(renderer.root.findByType(SettingsPage).props.subtitle).toBeUndefined();
    expect(
      renderer.root.findAllByType(SettingsSection).map((section) => section.props.label)
    ).toEqual(['LIGHT & DARK', 'COLOR THEME', 'DISTANCE UNITS']);
  });

  it('groups backups separately from app provenance', () => {
    act(() => {
      renderer = create(<AppDataScreen />);
    });
    expect(renderer.root.findByType(SettingsPage).props.subtitle).toBeUndefined();
    expect(
      renderer.root.findAllByType(SettingsSection).map((section) => section.props.label)
    ).toEqual(['BACKUPS', 'APP']);
    expect(JSON.stringify(renderer.toJSON())).toContain('Export is unencrypted');
  });

  it('shows enabled transports before detailed status', () => {
    act(() => {
      renderer = create(<TransportsScreen />);
    });
    expect(
      renderer.root.findAllByType(SettingsSection).map((section) => section.props.label)
    ).toEqual(['ENABLED TRANSPORTS', 'DETAILED STATUS']);
    expect(renderer.root.findByType(SettingsPage).props.subtitle).toBeUndefined();
  });

  it('holds the switches while a transport change applies, and says why one failed', async () => {
    let fail!: (error: Error) => void;
    mockSetTransportEnabled.mockReturnValue(
      new Promise((_, reject) => {
        fail = reject;
      })
    );
    act(() => {
      renderer = create(<TransportsScreen />);
    });
    const switches = () => renderer.root.findAllByType(Switch);
    act(() => switches()[1].props.onValueChange(false));
    expect(mockSetTransportEnabled).toHaveBeenCalledWith('ip', false);
    expect(switches().every((item) => item.props.disabled)).toBe(true);

    await act(async () => fail(new Error('the node did not restart')));
    expect(switches().some((item) => item.props.disabled)).toBe(false);
    expect(JSON.stringify(renderer.toJSON())).toContain('the node did not restart');
  });

  it('offers friend diagnostics and an onboarding replay', () => {
    act(() => {
      renderer = create(<DebugScreen />);
    });
    expect(renderer.root.findAllByType(FriendConnectionDetailsRow)).toHaveLength(1);
    expect(renderer.root.findAllByType(OnboardingReplayRow)).toHaveLength(1);
  });
});
