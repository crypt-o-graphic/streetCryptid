import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { Text } from 'react-native';

import { InMemoryKV } from '@/features/social/net/background/persistent-kv';

import {
  WIDGETS_INTRO_KEY,
  loadWidgetsIntroSeen,
  markWidgetsIntroSeen,
  useWidgetsIntro,
  widgetsAvailable,
} from '../../hooks/use-widgets-intro';
import { addWidgetSteps, WIDGETS_INTRO_CARDS, WidgetsIntroSheet } from '../widgets-intro-sheet';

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
  available = true,
  onIntro,
}: {
  kv: InMemoryKV;
  available?: boolean;
  onIntro: (i: ReturnType<typeof useWidgetsIntro>) => void;
}) {
  const intro = useWidgetsIntro(kv, available);
  onIntro(intro);
  return null;
}

describe('widgets intro', () => {
  let renderer: ReactTestRenderer | undefined;

  afterEach(() => {
    act(() => renderer?.unmount());
    renderer = undefined;
  });

  it('is unseen until marked, and marking survives a fresh read', async () => {
    const kv = new InMemoryKV();
    expect(await loadWidgetsIntroSeen(kv)).toBe(false);
    await markWidgetsIntroSeen(kv, 1);
    expect(await kv.get(WIDGETS_INTRO_KEY)).toBe('1');
    expect(await loadWidgetsIntroSeen(kv)).toBe(true);
  });

  it('shows once the read lands, and dismissing hides it and spends it', async () => {
    const kv = new InMemoryKV();
    let intro: ReturnType<typeof useWidgetsIntro> | undefined;
    await act(async () => {
      renderer = create(<Probe kv={kv} onIntro={(i) => (intro = i)} />);
    });
    expect(intro?.visible).toBe(true);

    await act(async () => intro?.dismiss());
    expect(intro?.visible).toBe(false);
    expect(await loadWidgetsIntroSeen(kv)).toBe(true);
  });

  it('stays hidden for a phone that already closed it', async () => {
    const kv = new InMemoryKV();
    await markWidgetsIntroSeen(kv);
    let intro: ReturnType<typeof useWidgetsIntro> | undefined;
    await act(async () => {
      renderer = create(<Probe kv={kv} onIntro={(i) => (intro = i)} />);
    });
    expect(intro?.visible).toBe(false);
  });

  it('shows for a phone that closed the repeaters announcement before it', async () => {
    const kv = new InMemoryKV();
    await kv.set('whatsNew.repeaters-2026-12', '1');
    let intro: ReturnType<typeof useWidgetsIntro> | undefined;
    await act(async () => {
      renderer = create(<Probe kv={kv} onIntro={(i) => (intro = i)} />);
    });
    expect(intro?.visible).toBe(true);
  });

  it('stays hidden and unspent where the OS has no widgets to add', async () => {
    const kv = new InMemoryKV();
    let intro: ReturnType<typeof useWidgetsIntro> | undefined;
    await act(async () => {
      renderer = create(<Probe available={false} kv={kv} onIntro={(i) => (intro = i)} />);
    });
    expect(intro?.visible).toBe(false);
    expect(await loadWidgetsIntroSeen(kv)).toBe(false);

    expect(widgetsAvailable('ios', '16.7.2')).toBe(false);
    expect(widgetsAvailable('ios', '17.0')).toBe(true);
    expect(widgetsAvailable('android', 26)).toBe(true);
  });

  it('says where each system keeps its widget picker', () => {
    expect(addWidgetSteps('ios', '17.5')).toContain('tap +');
    expect(addWidgetSteps('ios', '27.2')).toContain('tap Edit, then Add Widget');
    expect(addWidgetSteps('android', 36)).toContain('tap Widgets');
  });

  it('shows every widget in the sheet, and every way out dismisses it', () => {
    const onDismiss = jest.fn();
    act(() => {
      renderer = create(<WidgetsIntroSheet visible onDismiss={onDismiss} />);
    });
    const root = renderer!.root;
    const text = textOf(root);
    for (const card of WIDGETS_INTRO_CARDS) {
      expect(text).toContain(card.title);
      expect(text).toContain(card.text);
    }

    act(() => root.findByProps({ testID: 'widgets-intro-done' }).props.onPress());
    expect(onDismiss).toHaveBeenCalledTimes(1);
    act(() => root.findByProps({ accessibilityLabel: 'Close' }).props.onPress());
    expect(onDismiss).toHaveBeenCalledTimes(2);
  });
});

function textOf(root: ReactTestRenderer['root']): string {
  return root
    .findAllByType(Text)
    .map((t) => t.props.children)
    .flat()
    .join(' ');
}
