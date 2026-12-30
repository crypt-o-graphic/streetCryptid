import { Share } from 'react-native';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import type { PairingSnapshot } from '../../net/location-sharing';
import ActivePairingScreen from '../active-pairing-screen';

jest.mock('@/global.css', () => ({}));
jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn(async () => {}) }));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('react-native-reanimated', () => {
  const { View, Text } = jest.requireActual('react-native');
  return {
    __esModule: true,
    default: { View, Text },
    FadeIn: { duration: () => undefined },
    FadeOut: { duration: () => undefined },
    LinearTransition: { duration: () => undefined },
    useReducedMotion: () => true,
    // KeyboardLiftView: the keyboard is never up under Jest.
    useAnimatedStyle: () => ({}),
    useSharedValue: (value: unknown) => ({ value }),
  };
});
jest.mock('../../components/pressable-action', () => ({
  PressableAction: jest.requireActual('react-native').Pressable,
}));
jest.mock('../../components/pairing-signal-field', () => ({
  PairingSignalField: () => null,
}));
jest.mock('../../components/shaking-phones', () => ({ ShakingPhones: () => null }));
jest.mock('../../components/pairing-qr', () => ({ PairingQr: () => null }));
jest.mock('../../components/pairing-figure-view', () => ({
  PairingFigureView: () => null,
  PairingFigureChoices: () => null,
}));
jest.mock('../../components/persona-reveal', () => ({ PersonaReveal: () => null }));
const mockRepeaterOffer: { apply: jest.Mock } = { apply: jest.fn() };
const mockRepeaterCards = jest.fn((_props: { friendLabel: string | null }) => null);
jest.mock('@/features/repeaters/components/pairing-repeater-offer', () => ({
  usePairingRepeaterOffer: () => mockRepeaterOffer,
  PairingRepeaterCards: (props: { friendLabel: string | null }) => mockRepeaterCards(props),
}));
jest.mock('@/features/social/net/bluetooth-settings', () => ({ openBluetoothSettings: jest.fn() }));
jest.mock('@/features/social/net/location-sharing', () => ({
  TERMINAL_PAIR_STATES: ['complete', 'rejected', 'failed'],
}));
jest.mock('@/features/haptics/haptics', () => ({
  patternHaptic: jest.fn(async () => {}),
  successHaptic: jest.fn(async () => {}),
  tapHaptic: jest.fn(async () => {}),
  warningHaptic: jest.fn(async () => {}),
}));
const mockBump = {
  arming: false,
  error: null as string | null,
  sensor: { status: 'ready' },
  arm: jest.fn(async () => {}),
  commit: jest.fn(async () => {}),
  /** What the screen asked for: whether Bump may hold the radio open. */
  lastActive: null as boolean | null,
};
jest.mock('@/features/social/hooks/use-armed-bump', () => ({
  useArmedBump: (active: boolean) => {
    mockBump.lastActive = active;
    return mockBump;
  },
}));
jest.mock('@/features/social/hooks/use-pairing-haptics', () => ({
  usePairingHaptics: () => {},
}));
const mockRouter = {
  back: jest.fn(),
  replace: jest.fn(),
  setParams: jest.fn(),
  canGoBack: jest.fn(() => true),
};
jest.mock('expo-router', () => ({
  useIsFocused: () => true,
  useLocalSearchParams: () => ({}),
  useRouter: () => mockRouter,
  useFocusEffect: (effect: () => () => void) => {
    jest.requireActual('react').useEffect(effect, [effect]);
  },
}));

function pairing(): PairingSnapshot {
  return {
    available: true,
    ready: true,
    radio: 'poweredOn',
    capabilities: null,
    nearbyPeers: [],
    sessions: [],
    pendingRequests: [],
    verifications: [],
    bump: { stage: 'armed', expiresAt: null, rssi: null, peerCount: 0, error: null },
    discoveredFriend: null,
    inviteLink: null,
    inviteExpiresAt: null,
    activity: '',
  };
}

type ServicePhase = 'idle' | 'initializing' | 'ready' | 'failed' | 'stalled';

function service(phase: ServicePhase = 'ready', error: string | null = null) {
  return { phase, attempt: 1, error, initPhase: null };
}

const mockSharing = {
  snapshot: { ready: true },
  pairing: pairing(),
  service: service(),
  retryService: jest.fn(),
  createPairInvite: jest.fn<Promise<string | undefined>, [number]>(),
  cancelPairInvite: jest.fn<Promise<'cancelled' | 'absent' | 'unsupported'>, []>(),
  pairFromInput: jest.fn(async () => {}),
  cancelBump: jest.fn(async () => {}),
  clearPairingFailure: jest.fn(),
  submitPairChoice: jest.fn(async () => {}),
  confirmPairDisplay: jest.fn(async () => {}),
  cancelPair: jest.fn(async () => {}),
  standDownPairing: jest.fn(async () => {}),
  refreshPairing: jest.fn(async () => {}),
  acknowledgeDiscoveredFriend: jest.fn(async () => {}),
  rejectDiscoveredFriend: jest.fn(async () => {}),
};
jest.mock('@/features/social/hooks/use-location-sharing', () => ({
  useLocationSharing: () => mockSharing,
}));

const LINK = 'https://streetcrypt.id/pair#token=scpair2:cafef00d';

describe('ActivePairingScreen', () => {
  let renderer: ReactTestRenderer;

  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    mockSharing.pairing = pairing();
    mockSharing.service = service();
    mockBump.error = null;
    mockBump.lastActive = null;
    mockBump.sensor = { status: 'ready' };
    mockSharing.cancelPairInvite.mockResolvedValue('cancelled');
    mockSharing.createPairInvite.mockResolvedValue(LINK);
    mockSharing.acknowledgeDiscoveredFriend.mockResolvedValue(undefined);
    mockSharing.rejectDiscoveredFriend.mockResolvedValue(undefined);
    mockRepeaterCards.mockClear();
    jest
      .spyOn(Share, 'share')
      .mockResolvedValue({ action: Share.sharedAction, activityType: undefined });
  });

  afterEach(async () => {
    await act(async () => renderer?.unmount());
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  async function renderLiveLink() {
    mockSharing.pairing = {
      ...pairing(),
      inviteLink: LINK,
      inviteExpiresAt: Date.now() + 120_000,
    };
    await act(async () => {
      renderer = create(<ActivePairingScreen />);
    });
  }

  function action(label: string) {
    return renderer.root.findAllByProps({ accessibilityLabel: label })[0];
  }

  async function renderDiscovery() {
    mockSharing.pairing.discoveredFriend = {
      endpointId: 'peer',
      recvPublic: 'key',
      ticket: 'ticket',
      handle: '@morgan',
      sigil: ':)',
      pairedAt: 1,
    };
    await act(async () => {
      renderer = create(<ActivePairingScreen />);
    });
  }

  it('waits for rejection, prevents a simultaneous acknowledgement, and then closes', async () => {
    let finish = () => {};
    mockSharing.rejectDiscoveredFriend.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finish = resolve;
      })
    );
    await renderDiscovery();
    await act(async () => {
      action('reject').props.onPress();
      action('acknowledge').props.onPress();
      action('reject').props.onPress();
    });
    expect(mockSharing.rejectDiscoveredFriend).toHaveBeenCalledTimes(1);
    expect(mockSharing.acknowledgeDiscoveredFriend).not.toHaveBeenCalled();
    expect(mockRouter.back).not.toHaveBeenCalled();
    await act(async () => finish());
    expect(mockRouter.back).toHaveBeenCalledTimes(1);
  });

  it('shows rejection failures without closing or enabling acknowledgement', async () => {
    await renderDiscovery();
    mockSharing.rejectDiscoveredFriend.mockRejectedValueOnce(new Error('Could not cancel pairing'));
    await act(async () => action('reject').props.onPress());
    expect(JSON.stringify(renderer.toJSON())).toContain('Could not cancel pairing');
    expect(mockRouter.back).not.toHaveBeenCalled();
    expect(action('acknowledge').props.disabled).toBe(true);
    await act(async () => action('reject').props.onPress());
    expect(mockRouter.back).toHaveBeenCalledTimes(1);
  });

  it('replaces onto the map when a link cold-launched the app and there is nothing to go back to', async () => {
    mockRouter.canGoBack.mockReturnValueOnce(false);
    await renderDiscovery();
    await act(async () => action('acknowledge').props.onPress());
    expect(mockRouter.back).not.toHaveBeenCalled();
    expect(mockRouter.replace).toHaveBeenCalledWith('/');
  });

  it('waits for acknowledgement and reports persistence failures', async () => {
    await renderDiscovery();
    mockSharing.acknowledgeDiscoveredFriend.mockRejectedValueOnce(
      new Error('Could not save friend')
    );
    await act(async () => action('acknowledge').props.onPress());
    expect(JSON.stringify(renderer.toJSON())).toContain('Could not save friend');
    expect(mockRouter.back).not.toHaveBeenCalled();
    await act(async () => action('acknowledge').props.onPress());
    expect(mockRouter.back).toHaveBeenCalledTimes(1);
  });

  it('never cancels an acknowledged discovery whose native session snapshot is stale', async () => {
    mockSharing.pairing.sessions = [
      {
        sessionId: 'completed',
        peerEndpointId: 'peer',
        state: 'localAccepted',
        localAccepted: true,
        peerAccepted: false,
        sasVerified: true,
        localSasConfirmed: true,
        initiator: true,
        nearby: true,
      },
    ];
    mockSharing.pairing.completedSessionIds = ['completed'];
    await renderDiscovery();
    await act(async () => action('acknowledge').props.onPress());
    expect(mockSharing.acknowledgeDiscoveredFriend).toHaveBeenCalledTimes(1);
    // Nothing that merely LEAVES the screen may cancel a pair that completed: the snapshot's
    // completed ids are held back here, and `standDownPairing` re-reads whatever does go through.
    expect(mockSharing.cancelPair).not.toHaveBeenCalled();
    expect(mockSharing.standDownPairing).toHaveBeenCalledWith([]);
    expect(mockRouter.back).toHaveBeenCalledTimes(1);
  });

  /**
   * The repeater choices are made before ACKNOWLEDGE — mine before the shake, theirs on the
   * reveal — so ACKNOWLEDGE applies them and leaves. There is no question after it any more.
   */
  it('applies the repeater choices on acknowledge and leaves at once', async () => {
    await renderDiscovery();
    expect(mockRepeaterCards).toHaveBeenLastCalledWith(
      expect.objectContaining({ friendLabel: expect.any(String) })
    );
    await act(async () => action('acknowledge').props.onPress());
    expect(mockSharing.acknowledgeDiscoveredFriend).toHaveBeenCalledTimes(1);
    expect(mockRepeaterOffer.apply).toHaveBeenCalledTimes(1);
    expect(mockRouter.back).toHaveBeenCalledTimes(1);
  });

  it('applies nothing on reject', async () => {
    await renderDiscovery();
    await act(async () => action('reject').props.onPress());
    expect(mockRepeaterOffer.apply).not.toHaveBeenCalled();
  });

  it('treats closing an unconfirmed discovery as rejection, not silent acceptance', async () => {
    await renderDiscovery();
    await act(async () => action('Close pairing').props.onPress());
    expect(mockSharing.rejectDiscoveredFriend).toHaveBeenCalledTimes(1);
    expect(mockSharing.acknowledgeDiscoveredFriend).not.toHaveBeenCalled();
  });

  describe('a service that did not start', () => {
    /**
     * 2026-10-03: init rejected after the background runtime took the store claim, Bump's arm threw
     * "Friend sync is not ready yet.", and this screen showed "NOTHING FOUND" — with a TRY AGAIN
     * that re-ran the same arm — for 13.7 hours.
     */
    it('says so, with the reason, instead of a Bump that found nobody', async () => {
      mockSharing.service = service('failed', 'session store is already open');
      mockSharing.pairing = { ...pairing(), bump: { ...pairing().bump, stage: 'idle' } };
      await act(async () => {
        renderer = create(<ActivePairingScreen />);
      });
      const text = JSON.stringify(renderer.toJSON());
      expect(text).toContain('PAIRING IS NOT READY');
      expect(text).toContain('session store is already open');
      expect(text).not.toContain('NOTHING FOUND');
    });

    it('retries the SERVICE, not the Bump, when TRY AGAIN is pressed', async () => {
      mockSharing.service = service('failed', 'boom');
      await act(async () => {
        renderer = create(<ActivePairingScreen />);
      });
      await act(async () => action('try again').props.onPress());
      expect(mockSharing.retryService).toHaveBeenCalledTimes(1);
      expect(mockBump.arm).not.toHaveBeenCalled();
    });

    it('treats a stalled start the same way', async () => {
      mockSharing.service = service('stalled');
      await act(async () => {
        renderer = create(<ActivePairingScreen />);
      });
      expect(JSON.stringify(renderer.toJSON())).toContain('taking longer than it should');
    });

    it('never lets Bump hold the radio open against a service that is not up', async () => {
      for (const phase of ['initializing', 'failed', 'stalled'] as const) {
        mockSharing.service = service(phase);
        await act(async () => {
          renderer = create(<ActivePairingScreen />);
        });
        expect({ phase, active: mockBump.lastActive }).toEqual({ phase, active: false });
        await act(async () => renderer.unmount());
      }
      mockSharing.service = service('ready');
      await act(async () => {
        renderer = create(<ActivePairingScreen />);
      });
      expect(mockBump.lastActive).toBe(true);
    });

    it('waits out a start that is still in flight', async () => {
      mockSharing.service = service('initializing');
      await act(async () => {
        renderer = create(<ActivePairingScreen />);
      });
      expect(JSON.stringify(renderer.toJSON())).toContain('PREPARING PAIRING');
    });
  });

  it('names the reason when pairing could not start, rather than reporting a miss', async () => {
    mockBump.error = 'Another pairing action is already in progress.';
    mockSharing.pairing = { ...pairing(), bump: { ...pairing().bump, stage: 'idle' } };
    await act(async () => {
      renderer = create(<ActivePairingScreen />);
    });
    const text = JSON.stringify(renderer.toJSON());
    expect(text).toContain('PAIRING COULD NOT START');
    expect(text).toContain('Another pairing action is already in progress.');
    expect(text).not.toContain('NOTHING FOUND');
  });

  it('keeps the miss copy for a real miss', async () => {
    mockSharing.pairing = { ...pairing(), bump: { ...pairing().bump, stage: 'failed' } };
    await act(async () => {
      renderer = create(<ActivePairingScreen />);
    });
    expect(JSON.stringify(renderer.toJSON())).toContain('NOTHING FOUND');
  });

  it('says it is still listening when only its own search came back empty', async () => {
    mockSharing.pairing = { ...pairing(), bump: { ...pairing().bump, stage: 'waiting' } };
    await act(async () => {
      renderer = create(<ActivePairingScreen />);
    });
    const text = JSON.stringify(renderer.toJSON());
    expect(text).toContain('LISTENING');
    expect(text).not.toContain('NOTHING FOUND');
    expect(action('try again')).toBeTruthy();
  });

  /**
   * People standing next to each other were making links, because MAKE A LINK was the only button
   * here and the shake was a line of 10pt text above it.
   */
  describe('with someone beside you', () => {
    async function open() {
      await act(async () => {
        renderer = create(<ActivePairingScreen />);
      });
      return JSON.stringify(renderer.toJSON());
    }

    it('says SHAKE, and keeps the links folded away', async () => {
      const text = await open();
      expect(text).toContain('"SHAKE"');
      expect(text).toContain('BOTH PHONES AT ONCE');
      expect(text).toContain('Open this screen on both phones');
      expect(text).not.toContain('READY TO SHAKE');
      expect(action('make a link')).toBeUndefined();
      expect(action('Pairing link or code')).toBeUndefined();
    });

    it('starts the same search from a button as from a shake', async () => {
      await open();
      await act(async () => action('pair now').props.onPress());
      expect(mockBump.commit).toHaveBeenCalledTimes(1);
    });

    it('does not ask for a shake the phone cannot feel', async () => {
      mockBump.sensor = { status: 'unavailable' };
      const text = await open();
      expect(text).not.toContain('"SHAKE"');
      expect(text).toContain('can’t feel a shake');
      expect(action('pair now')).toBeTruthy();
    });

    it('unfolds both halves of a link on request, still as the secondary action', async () => {
      await open();
      const toggle = () => action('Not together? Use a link');
      expect(toggle().props.accessibilityState).toEqual({ expanded: false });
      await act(async () => toggle().props.onPress());
      expect(toggle().props.accessibilityState).toEqual({ expanded: true });
      expect(action('Pairing link or code')).toBeTruthy();
      expect(action('make a link').props.style[1].backgroundColor).toBe('transparent');
      await act(async () => toggle().props.onPress());
      expect(action('make a link')).toBeUndefined();
    });

    it('offers another shake after a miss, not a link', async () => {
      mockSharing.pairing = { ...pairing(), bump: { ...pairing().bump, stage: 'failed' } };
      await open();
      expect(action('try again')).toBeTruthy();
      expect(action('make a link')).toBeUndefined();
      expect(action('Not together? Use a link')).toBeTruthy();
    });

    it('leaves the links in the open where shaking cannot work at all', async () => {
      for (const without of [{ available: false }, { radio: 'unsupported' as const }]) {
        mockSharing.pairing = { ...pairing(), ...without };
        await open();
        expect(action('make a link')).toBeTruthy();
        expect(action('Pairing link or code')).toBeTruthy();
        expect(action('Not together? Use a link')).toBeUndefined();
        await act(async () => renderer.unmount());
      }
    });
  });

  it('cancels a live link exactly once and releases the screen', async () => {
    await renderLiveLink();
    const cancel = action('cancel link');
    await act(async () => {
      cancel.props.onPress();
      cancel.props.onPress();
    });
    expect(mockSharing.cancelPairInvite).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(renderer.toJSON())).toContain('BOTH PHONES AT ONCE');
    expect(action('make a link')).toBeUndefined();
    expect(JSON.stringify(renderer.toJSON())).not.toContain(LINK);
  });

  it('keeps a link visible rather than claiming success when cancellation fails', async () => {
    await renderLiveLink();
    mockSharing.cancelPairInvite.mockRejectedValueOnce(new Error('Revocation failed'));
    await act(async () => action('cancel link').props.onPress());
    expect(JSON.stringify(renderer.toJSON())).toContain('Revocation failed');
    expect(JSON.stringify(renderer.toJSON())).toContain(LINK);

    mockSharing.cancelPairInvite.mockResolvedValueOnce('unsupported');
    await act(async () => action('cancel link').props.onPress());
    expect(JSON.stringify(renderer.toJSON())).toContain('cannot withdraw a link');
    expect(JSON.stringify(renderer.toJSON())).toContain(LINK);
  });

  it('does not share a link that finishes minting after the screen closes', async () => {
    let finishMint!: (link: string) => void;
    mockSharing.createPairInvite.mockReturnValueOnce(
      new Promise((resolve) => {
        finishMint = resolve;
      })
    );
    await act(async () => {
      renderer = create(<ActivePairingScreen />);
    });
    await act(async () => action('Not together? Use a link').props.onPress());
    await act(async () => action('make a link').props.onPress());
    await act(async () => action('Close pairing').props.onPress());
    await act(async () => finishMint(LINK));

    expect(mockSharing.cancelPairInvite).toHaveBeenCalled();
    expect(mockRouter.back).toHaveBeenCalledTimes(1);
    expect(Share.share).not.toHaveBeenCalled();
  });
});
