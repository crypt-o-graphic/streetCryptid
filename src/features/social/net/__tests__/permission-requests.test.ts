import * as Location from 'expo-location';
import { AppState, Platform } from 'react-native';

import { readPermissionAnswer, requestPermissionStep } from '../permission-requests';

jest.mock('expo-location', () => ({
  PermissionStatus: { GRANTED: 'granted', DENIED: 'denied', UNDETERMINED: 'undetermined' },
  requestForegroundPermissionsAsync: jest.fn(),
  getForegroundPermissionsAsync: jest.fn(),
  requestBackgroundPermissionsAsync: jest.fn(),
  getBackgroundPermissionsAsync: jest.fn(),
}));
const mockNative = {
  requestBluetoothAccess: jest.fn(),
  bluetoothAuthorization: jest.fn(),
  requestLocalNetworkAccess: jest.fn(),
};
jest.mock('iroh-location', () => ({ tryGetIrohLocation: () => mockNative }));

const location = jest.mocked(Location);
const status = (value: string) => ({ status: value }) as never;

/**
 * What an iPhone's request says about an alert that may still be on screen. The page collapses a
 * row on `settled` alone, so "settled" while someone is still reading the alert is the bug where
 * the page changed before they had chosen anything.
 */
describe('requestPermissionStep on iOS', () => {
  const originalOS = Platform.OS;
  let emit: (state: string) => void;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
    const listeners = new Set<(state: string) => void>();
    emit = (state) => listeners.forEach((listener) => listener(state));
    jest.spyOn(AppState, 'addEventListener').mockImplementation((_, listener) => {
      listeners.add(listener as (state: string) => void);
      return { remove: () => listeners.delete(listener as (state: string) => void) } as never;
    });
    location.requestBackgroundPermissionsAsync.mockResolvedValue(status('denied'));
    location.getBackgroundPermissionsAsync.mockResolvedValue(status('denied'));
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
  });

  async function request(step: Parameters<typeof requestPermissionStep>[0]) {
    const answer = requestPermissionStep(step);
    await jest.advanceTimersByTimeAsync(5_000);
    return answer;
  }

  it.each([
    ['granted', { granted: true, settled: true }],
    ['denied', { granted: false, settled: true }],
    ['undetermined', { granted: undefined, settled: false }],
  ])('reads a %s location request', async (value, answer) => {
    location.requestForegroundPermissionsAsync.mockResolvedValue(status(value));
    expect(await request('location')).toEqual(answer);
  });

  it('does not take "Always" as refused when nothing showed the alert was answered', async () => {
    // expo-location's 1.5 s timer ran out under an alert that never made the app resign active.
    expect(await request('background-location')).toEqual({ granted: false, settled: false });
  });

  it('takes it as refused once the alert was seen to come and go', async () => {
    location.requestBackgroundPermissionsAsync.mockImplementation(async () => {
      emit('inactive');
      emit('active');
      return status('denied');
    });
    expect(await request('background-location')).toEqual({ granted: false, settled: true });
  });

  it('counts an app that comes back just after the answer', async () => {
    location.requestBackgroundPermissionsAsync.mockImplementation(async () => {
      emit('inactive');
      setTimeout(() => emit('active'), 2_600);
      return status('denied');
    });
    expect(await request('background-location')).toEqual({ granted: false, settled: true });
  });

  it('waits for an "Always" that arrives after the alert closes', async () => {
    location.getBackgroundPermissionsAsync
      .mockResolvedValueOnce(status('denied'))
      .mockResolvedValueOnce(status('denied'))
      .mockResolvedValue(status('granted'));
    expect(await request('background-location')).toEqual({ granted: true, settled: true });
  });

  it.each([
    ['granted', { granted: true, settled: true }],
    ['denied', { granted: false, settled: true }],
    ['undetermined', { granted: undefined, settled: false }],
  ])('reads a %s Bluetooth request', async (value, answer) => {
    mockNative.requestBluetoothAccess.mockResolvedValue(value);
    expect(await request('bluetooth')).toEqual(answer);
  });

  it.each([
    ['granted', { granted: true, settled: true }],
    // iOS refuses the first operation while its alert is still up (TN3179).
    ['denied', { granted: false, settled: false }],
    ['unknown', { granted: undefined, settled: true }],
  ])('reads a %s local network request', async (value, answer) => {
    mockNative.requestLocalNetworkAccess.mockResolvedValue(value);
    expect(await request('local-network')).toEqual(answer);
  });

  it('moves on from a request that throws', async () => {
    location.requestForegroundPermissionsAsync.mockRejectedValue(new Error('no Info.plist'));
    expect(await request('location')).toEqual({ granted: undefined, settled: true });
  });

  it('is certain only of what the OS can tell apart from an open alert', async () => {
    location.getForegroundPermissionsAsync.mockResolvedValue(status('undetermined'));
    expect(await readPermissionAnswer('location')).toBeUndefined();
    location.getForegroundPermissionsAsync.mockResolvedValue(status('denied'));
    expect(await readPermissionAnswer('location')).toBe(false);

    expect(await readPermissionAnswer('background-location')).toBeUndefined();
    location.getBackgroundPermissionsAsync.mockResolvedValue(status('granted'));
    expect(await readPermissionAnswer('background-location')).toBe(true);

    mockNative.requestLocalNetworkAccess.mockResolvedValue('denied');
    expect(await readPermissionAnswer('local-network')).toBeUndefined();
    mockNative.requestLocalNetworkAccess.mockResolvedValue('granted');
    expect(await readPermissionAnswer('local-network')).toBe(true);
  });
});
