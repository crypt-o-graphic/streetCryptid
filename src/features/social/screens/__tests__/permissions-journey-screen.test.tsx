import { Switch, Text } from 'react-native';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import { PERMISSION_STEP_COPY as COPY, PERMISSIONS_PAGE_COPY } from '@/copy/permissions';

import type { PermissionJourneyRow } from '../../core/permission-steps';
import { PermissionJourneyScreen } from '../permissions-journey-screen';

jest.mock('@/global.css', () => ({}));
jest.mock('expo-symbols', () => ({ SymbolView: () => null }));
jest.mock('expo-router', () => ({ useRouter: () => ({ back: jest.fn() }) }));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
// Animations finish at once, so a closing row unmounts in the same act() as the answer.
jest.mock('react-native-worklets', () => ({
  scheduleOnRN: (fn: (...args: unknown[]) => void, ...args: unknown[]) => fn(...args),
}));
jest.mock('react-native-reanimated', () => {
  const { View } = jest.requireActual('react-native');
  const { useRef } = jest.requireActual('react');
  const fadeIn = { duration: () => fadeIn };
  return {
    __esModule: true,
    default: { View },
    Easing: { bezier: () => (t: number) => t },
    FadeIn: fadeIn,
    interpolate: () => 1,
    useSharedValue: (value: unknown) => useRef({ value }).current,
    useAnimatedStyle: (factory: () => object) => factory(),
    useReducedMotion: () => false,
    withTiming: (to: number, _config: unknown, done?: (finished: boolean) => void) => {
      done?.(true);
      return to;
    },
  };
});

const FIRST: PermissionJourneyRow[] = [
  { step: 'location', state: 'current' },
  { step: 'background-location', state: 'upcoming' },
  { step: 'bluetooth', state: 'upcoming' },
];
const SECOND: PermissionJourneyRow[] = [
  { step: 'location', state: 'done', outcome: 'allowed' },
  { step: 'background-location', state: 'current' },
  { step: 'bluetooth', state: 'upcoming' },
];

describe('PermissionJourneyScreen', () => {
  let renderer: ReactTestRenderer;
  afterEach(() => act(() => renderer?.unmount()));

  const texts = () =>
    renderer.root.findAllByType(Text).map((node) => [node.props.children].flat().join(''));
  const byTestId = (id: string) => renderer.root.findAll((node) => node.props.testID === id);

  const onChoice = jest.fn();
  const onOpenSettings = jest.fn();
  const setFootprints = jest.fn();

  function render(
    rows: PermissionJourneyRow[],
    platform: 'android' | 'ios' = 'android',
    props: Partial<Parameters<typeof PermissionJourneyScreen>[0]> = {}
  ) {
    const element = (
      <PermissionJourneyScreen
        rows={rows}
        platform={platform}
        busy={false}
        footprints={{ on: true, ready: true, setOn: setFootprints }}
        onChoice={onChoice}
        onOpenSettings={onOpenSettings}
        {...props}
      />
    );
    act(() => {
      if (renderer) renderer.update(element);
      else renderer = create(element);
    });
  }

  beforeEach(() => {
    jest.clearAllMocks();
    renderer = undefined as unknown as ReactTestRenderer;
  });

  it('opens the current row in full, with nothing to read on the rows to come but their names', () => {
    render(FIRST);
    expect(texts()).toContain(COPY.location.title);
    for (const step of ['background-location', 'bluetooth'] as const) {
      expect(texts()).toContain(COPY[step].name);
      expect(texts()).not.toContain(COPY[step].title);
      expect(texts()).not.toContain(COPY[step].lede);
    }
    expect(texts()).toContain(COPY.location.action);
    expect(byTestId('permission-step-location').length).toBeGreaterThan(0);
  });

  it('collapses an answered row to its outcome and opens the next', () => {
    render(FIRST);
    render(SECOND);
    // The open row's lede, not its title: the location title is now just its name, which the
    // collapsed row shows too.
    expect(texts()).not.toContain(COPY.location.lede);
    expect(texts()).toContain(PERMISSIONS_PAGE_COPY.outcome.allowed);
    expect(texts()).toContain(COPY['background-location'].title);
    expect(byTestId('permission-step-background-location').length).toBeGreaterThan(0);
  });

  it('says Continue with no "Not now" on iOS', () => {
    render(FIRST, 'ios');
    expect(texts()).not.toContain(COPY.location.action);
    expect(byTestId('permission-step-skip')).toHaveLength(0);
  });

  it('puts the Footprints switch on the location card, where it is explained', () => {
    render(FIRST, 'ios');
    const toggle = renderer.root.findByType(Switch);
    expect(toggle.props.value).toBe(true);
    act(() => toggle.props.onValueChange(false));
    expect(setFootprints).toHaveBeenCalledWith(false);

    render(FIRST, 'ios', { footprints: { on: true, ready: false, setOn: setFootprints } });
    expect(renderer.root.findByType(Switch).props.disabled).toBe(true);
    render(SECOND, 'ios');
    expect(renderer.root.findAllByType(Switch)).toHaveLength(0);
  });

  it('says what to choose while an iPhone has not answered, with a way to Settings', () => {
    render(SECOND, 'ios', { waiting: true });
    expect(byTestId('permission-step-waiting').length).toBeGreaterThan(0);
    expect(texts()).toContain(COPY['background-location'].waiting);
    expect(texts()).not.toContain(COPY['background-location'].note.ios);
    // Still nothing of the next one.
    expect(texts()).not.toContain(COPY.bluetooth.lede);

    const press = (id: string) =>
      act(() =>
        renderer.root
          .findAll(
            (node) => node.props.testID === id && typeof node.props.onPress === 'function'
          )[0]
          .props.onPress()
      );
    press('permission-step-settings');
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
    expect(onChoice).not.toHaveBeenCalled();
    press('permission-step-continue');
    expect(onChoice).toHaveBeenCalledWith(true);
  });
});
