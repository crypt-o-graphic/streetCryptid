import { Linking, Text } from 'react-native';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import { InMemoryKV } from '@/features/social/net/background/persistent-kv';
import {
  loadLocationDisclosureChoice,
  loadPermissionsAsked,
  saveLocationDisclosureChoice,
  savePermissionAsked,
} from '@/features/social/net/persistence';

import type { PermissionContext, PermissionStepId } from '../../core/permission-steps';
import type { PermissionAnswer } from '../../net/permission-requests';
import { PermissionJourneyScreen } from '../../screens/permissions-journey-screen';
import { PermissionSteps, PermissionsGate } from '../permissions-gate';

jest.mock('@/global.css', () => ({}));
jest.mock('../../screens/permissions-journey-screen', () => ({
  PermissionJourneyScreen: () => null,
}));
jest.mock('@/features/dev/telemetry', () => ({
  getTelemetry: () => ({ startSpan: () => ({ end: () => undefined }) }),
}));

let mockKV = new InMemoryKV();
jest.mock('@/features/social/net/persistence', () => ({
  ...jest.requireActual('@/features/social/net/persistence'),
  createPersistentKV: () => mockKV,
}));

let mockFacts: Pick<PermissionContext, 'platform' | 'androidApi' | 'native' | 'granted'>;
const mockRequest = jest.fn<Promise<PermissionAnswer>, [PermissionStepId]>();
const mockRead = jest.fn<Promise<boolean | undefined>, [PermissionStepId]>();
jest.mock('../../net/permission-requests', () => ({
  readPermissionFacts: () => Promise.resolve(mockFacts),
  requestPermissionStep: (step: PermissionStepId) => mockRequest(step),
  readPermissionAnswer: (step: PermissionStepId) => mockRead(step),
}));
const mockFootprints = { on: true, ready: true, setOn: jest.fn() };
jest.mock('@/features/map/hooks/use-footprints', () => ({
  useFootprints: () => mockFootprints,
}));

const NATIVE = { bluetooth: true, localNetwork: true, battery: true, motion: true };

describe('PermissionsGate', () => {
  let renderer: ReactTestRenderer;

  beforeEach(() => {
    jest.clearAllMocks();
    mockKV = new InMemoryKV();
    mockFacts = { platform: 'android', androidApi: 37, native: NATIVE, granted: {} };
    mockRequest.mockResolvedValue({ granted: true, settled: true });
    mockRead.mockResolvedValue(undefined);
  });
  afterEach(() => {
    act(() => renderer?.unmount());
  });

  async function render() {
    await act(async () => {
      renderer = create(
        <PermissionsGate>
          <Text>app</Text>
        </PermissionsGate>
      );
    });
  }

  const app = () => renderer.root.findAllByType(Text).length > 0;
  const page = () => renderer.root.findByType(PermissionJourneyScreen).props;
  const asking = () => renderer.root.findAllByType(PermissionJourneyScreen).length > 0;
  const current = () => page().rows.find((row: { state: string }) => row.state === 'current').step;
  const states = () =>
    page().rows.map((row: { step: string; state: string; outcome?: string }) =>
      [row.step, row.state, row.outcome].filter(Boolean).join(' ')
    );

  async function choose(allow: boolean) {
    await act(async () => page().onChoice(allow));
  }

  it('walks a fresh install down one page, one prompt per row, then opens the app', async () => {
    await render();
    expect(states()).toEqual([
      'location current',
      'background-location upcoming',
      'bluetooth upcoming',
      'local-network upcoming',
      'notifications upcoming',
      'motion upcoming',
      'battery upcoming',
    ]);

    const seen: string[] = [];
    while (!app()) {
      seen.push(current());
      await choose(true);
      if (asking()) expect(states()).toContain(`${seen[seen.length - 1]} done allowed`);
    }
    expect(seen).toEqual([
      'location',
      'background-location',
      'bluetooth',
      'local-network',
      'notifications',
      'motion',
      'battery',
    ]);
    expect(mockRequest.mock.calls.map(([id]) => id)).toEqual([
      'location',
      'background-location',
      'bluetooth',
      'local-network',
      'notifications',
      'motion',
      'battery',
    ]);
    expect(await loadLocationDisclosureChoice(mockKV)).toBe('accepted');
    expect([...((await loadPermissionsAsked(mockKV)) ?? [])]).toHaveLength(7);
  });

  it('hands the page the Footprints switch', async () => {
    await render();
    expect(page().footprints).toBe(mockFootprints);
  });

  // An iPhone's request can return with its alert still on screen (see `PermissionAnswer`).
  describe('when the prompt may still be up', () => {
    beforeEach(() => {
      jest.useFakeTimers();
      mockFacts = {
        ...mockFacts,
        platform: 'ios',
        androidApi: 0,
        granted: { location: true },
      };
    });
    afterEach(() => jest.useRealTimers());

    const advance = (ms: number) => act(async () => jest.advanceTimersByTimeAsync(ms));

    async function askForAlways() {
      await saveLocationDisclosureChoice(mockKV, 'accepted');
      await savePermissionAsked(mockKV, 'location');
      await render();
      expect(current()).toBe('background-location');
      mockRequest.mockResolvedValue({ granted: false, settled: false });
      await choose(true);
    }

    it('stays on the row, answers nothing and keeps the next one shut', async () => {
      await askForAlways();
      await advance(30_000);
      expect(states()).toEqual([
        'background-location current',
        'bluetooth upcoming',
        'local-network upcoming',
      ]);
      expect(page()).toMatchObject({ waiting: true, busy: false });
      expect([...((await loadPermissionsAsked(mockKV)) ?? [])]).toEqual(['location']);
    });

    it('moves on by itself when the OS reports the choice', async () => {
      await askForAlways();
      mockRead.mockResolvedValue(true);
      await advance(1_000);
      expect(states()[0]).toBe('background-location done allowed');
      expect(current()).toBe('bluetooth');
      expect(page().waiting).toBe(false);
      // Asked once: the poll reads, it never raises the prompt again.
      expect(mockRequest).toHaveBeenCalledTimes(1);
    });

    it('takes Continue as the answer, since nobody can press it behind an alert', async () => {
      await askForAlways();
      await choose(true);
      expect(states()[0]).toBe('background-location done refused');
      expect(current()).toBe('bluetooth');
    });

    it('looks once more on Continue, so a "yes" a moment ago is not shown as a "no"', async () => {
      await askForAlways();
      mockRead.mockResolvedValue(true);
      await choose(true);
      expect(states()[0]).toBe('background-location done allowed');
    });

    it('settles a step once when the poll and Continue both answer', async () => {
      await askForAlways();
      let release: (granted: boolean | undefined) => void = () => undefined;
      mockRead.mockImplementation(() => new Promise((resolve) => (release = resolve)));
      await advance(1_000); // the poll is reading
      const poll = release;
      await act(async () => page().onChoice(true)); // Continue is reading too
      const pressed = release;
      await act(async () => poll(true));
      expect(current()).toBe('bluetooth');
      await act(async () => pressed(undefined));
      expect(states().slice(0, 2)).toEqual([
        'background-location done allowed',
        'bluetooth current',
      ]);
    });

    it('opens the phone settings for one that never asked', async () => {
      const open = jest.spyOn(Linking, 'openSettings').mockResolvedValue(undefined);
      await askForAlways();
      act(() => page().onOpenSettings());
      expect(open).toHaveBeenCalledTimes(1);
      expect(current()).toBe('background-location');
      open.mockRestore();
    });
  });

  it('drops what sharing needs after "Not now" on location, without prompting', async () => {
    await render();
    await choose(false);
    expect(mockRequest).not.toHaveBeenCalled();
    expect(await loadLocationDisclosureChoice(mockKV)).toBe('declined');
    expect(states()).toEqual([
      'location done declined',
      'background-location skipped',
      'bluetooth current',
      'local-network upcoming',
      'notifications skipped',
      'motion skipped',
      'battery skipped',
    ]);
  });

  it('opens straight on the steps an install that onboarded before them is owed', async () => {
    await saveLocationDisclosureChoice(mockKV, 'accepted');
    mockFacts = { ...mockFacts, androidApi: 34, granted: { location: true } };
    await render();
    expect(states()).toEqual(['motion current', 'battery upcoming']);
    await choose(false);
    await choose(false);
    expect(app()).toBe(true);
    // The answer created the record; the next launch must not read it as an install never asked.
    act(() => renderer.unmount());
    await render();
    expect(app()).toBe(true);
  });

  it('opens the app when there is nothing to ask', async () => {
    await saveLocationDisclosureChoice(mockKV, 'declined');
    mockFacts = { ...mockFacts, platform: 'ios', androidApi: 0 };
    await render();
    expect(app()).toBe(true);
  });

  it('replays every step on an onboarded phone, granted ones included, then calls onDone', async () => {
    await saveLocationDisclosureChoice(mockKV, 'accepted');
    mockFacts = {
      ...mockFacts,
      granted: {
        location: true,
        'background-location': true,
        bluetooth: true,
        'local-network': true,
        notifications: true,
        battery: true,
      },
    };
    const onDone = jest.fn();
    const saveLocationChoice = jest.fn(() => Promise.resolve());
    await act(async () => {
      renderer = create(
        <PermissionSteps replay onDone={onDone} saveLocationChoice={saveLocationChoice} />
      );
    });
    const seen: string[] = [];
    while (asking()) {
      seen.push(current());
      await choose(true);
    }
    expect(seen).toEqual([
      'location',
      'background-location',
      'bluetooth',
      'local-network',
      'notifications',
      'motion',
      'battery',
    ]);
    expect(saveLocationChoice).toHaveBeenCalledWith(true);
    expect(onDone).toHaveBeenCalled();
  });
});
