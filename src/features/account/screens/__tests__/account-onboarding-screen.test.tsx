import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import { InMemoryKV } from '@/features/social/net/background/persistent-kv';
import {
  loadOfficialRepeaterUse,
  saveOfficialRepeaterUse,
  saveStashOptIn,
} from '@/features/social/net/persistence';

import { CryptidProfileEditor } from '../../components/cryptid-profile-editor';
import { OnboardingSplash } from '../../components/onboarding-splash';
import type { CryptidProfile } from '../../core/profile';
import { AccountOnboardingScreen } from '../account-onboarding-screen';

jest.mock('@/global.css', () => ({}));
jest.mock('expo-router', () => ({ useRouter: () => ({ back: jest.fn() }) }));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('../../components/cryptid-profile-editor', () => ({
  CryptidProfileEditor: () => null,
}));
jest.mock('../../components/onboarding-splash', () => ({
  OnboardingSplash: () => null,
}));

const mockSaveProfile = jest.fn();
let mockKV = new InMemoryKV();
jest.mock('../../hooks/use-cryptid-profile', () => ({
  useCryptidProfile: () => ({ profile: null, error: null, saveProfile: mockSaveProfile }),
}));
jest.mock('@/features/social/net/persistence', () => ({
  ...jest.requireActual('@/features/social/net/persistence'),
  createPersistentKV: () => mockKV,
}));

const PROFILE: CryptidProfile = {
  version: 1,
  handle: '@cryptid',
  cryptidName: 'Moth',
  sigil: '(oo)',
  color: '#00FFFF',
  presetId: null,
};

describe('account onboarding', () => {
  let renderer: ReactTestRenderer;
  const onSaveStart = jest.fn();
  const onComplete = jest.fn();

  beforeEach(() => {
    jest.clearAllMocks();
    mockKV = new InMemoryKV();
    mockSaveProfile.mockResolvedValue(PROFILE);
  });
  afterEach(() => {
    act(() => renderer?.unmount());
  });

  /** Mounts setup and turns past the splash, which every fresh install opens on. */
  async function render() {
    await act(async () => {
      renderer = create(
        <AccountOnboardingScreen onSaveStart={onSaveStart} onComplete={onComplete} />
      );
    });
    act(() => renderer.root.findByType(OnboardingSplash).props.onContinue());
  }

  /** Past the persona step, onto the privacy letter — the last screen. */
  async function openPrivacy() {
    await act(async () => {
      const editor = renderer.root.findByType(CryptidProfileEditor);
      await editor.props.onSave(PROFILE);
      editor.props.onDone();
    });
  }

  async function finish() {
    await act(async () => {
      renderer.root.findByProps({ testID: 'onboarding-privacy-continue' }).props.onPress();
    });
  }

  it('opens on the splash and reaches the persona only through it', async () => {
    await act(async () => {
      renderer = create(
        <AccountOnboardingScreen onSaveStart={onSaveStart} onComplete={onComplete} />
      );
    });
    expect(renderer.root.findAllByType(CryptidProfileEditor)).toHaveLength(0);

    act(() => renderer.root.findByType(OnboardingSplash).props.onContinue());

    expect(renderer.root.findAllByType(OnboardingSplash)).toHaveLength(0);
    expect(renderer.root.findByType(CryptidProfileEditor)).toBeTruthy();
    expect(onSaveStart).not.toHaveBeenCalled();
  });

  it('shows the privacy letter after the persona and stores nothing until it continues', async () => {
    const writes = jest.spyOn(mockKV, 'set');
    await render();
    await openPrivacy();
    expect(renderer.root.findByProps({ testID: 'privacy-onboarding' })).toBeTruthy();
    expect(writes).not.toHaveBeenCalled();
    expect(mockSaveProfile).not.toHaveBeenCalled();
    expect(onComplete).not.toHaveBeenCalled();
  });

  it('starts a new install carrying on the official repeater, before the completion marker', async () => {
    mockSaveProfile.mockImplementation(async () => {
      expect(await loadOfficialRepeaterUse(mockKV)).toBe('carry');
      expect(onSaveStart).toHaveBeenCalledTimes(1);
      return PROFILE;
    });
    await render();
    await openPrivacy();
    await finish();
    expect(mockSaveProfile).toHaveBeenCalledWith(PROFILE);
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it.each(['explicit', 'legacy'])('keeps an existing %s choice not to use it', async (kind) => {
    if (kind === 'explicit') await saveOfficialRepeaterUse(mockKV, 'off');
    else await saveStashOptIn(mockKV, false);
    await render();
    await openPrivacy();
    await finish();
    expect(await loadOfficialRepeaterUse(mockKV)).toBe('off');
  });

  it('keeps the draft when going back from the letter', async () => {
    await render();
    await openPrivacy();
    act(() => {
      renderer.root.findByProps({ accessibilityLabel: 'Back to profile' }).props.onPress();
    });
    expect(renderer.root.findByType(CryptidProfileEditor).props.initialProfile).toEqual(PROFILE);
  });

  it('keeps setup open after a failed profile save and permits retry', async () => {
    mockSaveProfile.mockRejectedValueOnce(new Error('full'));
    await render();
    await openPrivacy();
    await finish();
    expect(onComplete).not.toHaveBeenCalled();
    expect(JSON.stringify(renderer.toJSON())).toContain('Couldn’t finish setup');
    await finish();
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it('does not save a profile if the repeater default cannot be stored', async () => {
    jest.spyOn(mockKV, 'set').mockRejectedValueOnce(new Error('full'));
    await render();
    await openPrivacy();
    await finish();
    expect(mockSaveProfile).not.toHaveBeenCalled();
    expect(onComplete).not.toHaveBeenCalled();
  });
});
