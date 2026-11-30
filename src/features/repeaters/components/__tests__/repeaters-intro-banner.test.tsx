import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { Text } from 'react-native';

import { CryptidThemes } from '@/constants/cryptid-theme';
import { InMemoryKV } from '@/features/social/net/background/persistent-kv';

import {
  REPEATERS_INTRO_KEY,
  loadRepeatersIntroSeen,
  markRepeatersIntroSeen,
  useRepeatersIntro,
} from '../../hooks/use-repeaters-intro';
import { RepeatersIntroBanner } from '../repeaters-intro-banner';

jest.mock('@/global.css', () => ({}));
jest.mock('@/features/social/components/pressable-action', () => ({
  PressableAction: jest.requireActual('react-native').Pressable,
}));
jest.mock('@/features/social/net/persistence', () => ({
  createPersistentKV: () => {
    throw new Error('tests pass their own store');
  },
}));

function Probe({
  kv,
  onIntro,
}: {
  kv: InMemoryKV;
  onIntro: (i: ReturnType<typeof useRepeatersIntro>) => void;
}) {
  const intro = useRepeatersIntro(kv);
  onIntro(intro);
  return null;
}

describe('repeaters intro', () => {
  let renderer: ReactTestRenderer | undefined;

  afterEach(() => {
    act(() => renderer?.unmount());
    renderer = undefined;
  });

  it('is unseen until marked, and marking survives a fresh read', async () => {
    const kv = new InMemoryKV();
    expect(await loadRepeatersIntroSeen(kv)).toBe(false);
    await markRepeatersIntroSeen(kv, 1);
    expect(await kv.get(REPEATERS_INTRO_KEY)).toBe('1');
    expect(await loadRepeatersIntroSeen(kv)).toBe(true);
  });

  it('shows once the read lands, and dismissing hides it and spends it', async () => {
    const kv = new InMemoryKV();
    let intro: ReturnType<typeof useRepeatersIntro> | undefined;
    await act(async () => {
      renderer = create(<Probe kv={kv} onIntro={(i) => (intro = i)} />);
    });
    expect(intro?.visible).toBe(true);

    await act(async () => intro?.dismiss());
    expect(intro?.visible).toBe(false);
    expect(await loadRepeatersIntroSeen(kv)).toBe(true);
  });

  it('stays hidden for a phone that already closed it', async () => {
    const kv = new InMemoryKV();
    await markRepeatersIntroSeen(kv);
    let intro: ReturnType<typeof useRepeatersIntro> | undefined;
    await act(async () => {
      renderer = create(<Probe kv={kv} onIntro={(i) => (intro = i)} />);
    });
    expect(intro?.visible).toBe(false);
  });

  it('routes the close and the settings button', () => {
    const onDismiss = jest.fn();
    const onOpenSettings = jest.fn();
    act(() => {
      renderer = create(
        <RepeatersIntroBanner
          theme={CryptidThemes.daybreak}
          onDismiss={onDismiss}
          onOpenSettings={onOpenSettings}
        />
      );
    });
    const root = renderer!.root;
    const text = root
      .findAllByType(Text)
      .map((t) => t.props.children)
      .flat()
      .join(' ');
    expect(text).toContain('NEW! · REPEATERS');
    expect(text).toContain('REPEATER SETTINGS');

    act(() => root.findByProps({ testID: 'repeaters-intro-dismiss' }).props.onPress());
    expect(onDismiss).toHaveBeenCalledTimes(1);
    act(() => root.findByProps({ testID: 'repeaters-intro-open' }).props.onPress());
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });
});
