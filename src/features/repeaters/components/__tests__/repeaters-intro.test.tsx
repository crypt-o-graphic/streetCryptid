import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { Text } from 'react-native';

import { InMemoryKV } from '@/features/social/net/background/persistent-kv';

import {
  REPEATERS_INTRO_KEY,
  REPEATERS_INTRO_LIVE,
  loadRepeatersIntroSeen,
  markRepeatersIntroSeen,
  useRepeatersIntro,
} from '../../hooks/use-repeaters-intro';
import { REPEATERS_INTRO_ROWS, RepeatersIntroSheet } from '../repeaters-intro-sheet';

jest.mock('@/global.css', () => ({}));
jest.mock('@/features/social/components/pressable-action', () => ({
  PressableAction: jest.requireActual('react-native').Pressable,
}));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('@/features/social/net/persistence', () => ({
  createPersistentKV: () => {
    throw new Error('tests pass their own store');
  },
}));

function Probe({
  kv,
  live = true,
  onIntro,
}: {
  kv: InMemoryKV;
  live?: boolean;
  onIntro: (i: ReturnType<typeof useRepeatersIntro>) => void;
}) {
  const intro = useRepeatersIntro(kv, live);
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

  it('is off: the campaign is over, and an unseen phone is neither shown it nor marked', async () => {
    expect(REPEATERS_INTRO_LIVE).toBe(false);
    const kv = new InMemoryKV();
    let intro: ReturnType<typeof useRepeatersIntro> | undefined;
    await act(async () => {
      renderer = create(<Probe kv={kv} live={REPEATERS_INTRO_LIVE} onIntro={(i) => (intro = i)} />);
    });
    expect(intro?.visible).toBe(false);
    expect(await loadRepeatersIntroSeen(kv)).toBe(false);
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

  it('shows every row in the sheet, and routes NOT NOW and REPEATER SETTINGS', () => {
    const onDismiss = jest.fn();
    const onOpenSettings = jest.fn();
    act(() => {
      renderer = create(
        <RepeatersIntroSheet visible onDismiss={onDismiss} onOpenSettings={onOpenSettings} />
      );
    });
    const root = renderer!.root;
    const text = textOf(root);
    for (const row of REPEATERS_INTRO_ROWS) {
      expect(text).toContain(row.title);
      expect(text).toContain(row.text);
      if (row.cta) expect(text).toContain(row.cta);
    }

    act(() => root.findByProps({ accessibilityLabel: 'not now' }).props.onPress());
    expect(onDismiss).toHaveBeenCalledTimes(1);
    act(() => root.findByProps({ testID: 'repeaters-intro-settings' }).props.onPress());
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
    act(() => root.findByProps({ testID: 'repeaters-intro-friends' }).props.onPress());
    expect(onOpenSettings).toHaveBeenCalledTimes(2);
  });
});

function textOf(root: ReactTestRenderer['root']): string {
  return root
    .findAllByType(Text)
    .map((t) => t.props.children)
    .flat()
    .join(' ');
}
