import {
  claimUntilAnswered,
  setupErrorMessage,
  signalBars,
  tidyNetworks,
  waitForClaimLink,
} from '../board-setup';
import { NO_ANSWER } from '../repeaters';

describe('setupErrorMessage', () => {
  it('passes the board’s own reason through Expo’s wrapping', () => {
    const e = Object.assign(
      new Error(
        "Call to function 'IrohLocation.repeaterSetupJoin' has been rejected.\n→ Caused by: The repeater is already online."
      ),
      { code: 'RepeaterSetupBoard' }
    );
    expect(setupErrorMessage(e)).toBe('The repeater is already online.');
  });

  it('has its own words for a lost link or a timeout', () => {
    expect(
      setupErrorMessage(Object.assign(new Error('x'), { code: 'RepeaterSetupTimeout' }))
    ).toMatch(/stopped answering/);
    expect(
      setupErrorMessage(Object.assign(new Error('x'), { code: 'RepeaterSetupDisconnected' }))
    ).toMatch(/Lost the Bluetooth connection/);
  });

  it('says something even about nothing', () => {
    expect(setupErrorMessage(undefined)).toMatch(/Try again/);
  });
});

describe('networks', () => {
  it('keeps the strongest row per name, strongest first, and drops hidden ones', () => {
    expect(
      tidyNetworks([
        { ssid: 'home', rssi: -70, open: false },
        { ssid: '', rssi: -30, open: true },
        { ssid: 'cafe', rssi: -50, open: true },
        { ssid: 'home', rssi: -60, open: false },
      ])
    ).toEqual([
      { ssid: 'cafe', rssi: -50, open: true },
      { ssid: 'home', rssi: -60, open: false },
    ]);
  });

  it('turns dBm into bars', () => {
    expect([-40, -60, -70, -90].map(signalBars)).toEqual([4, 3, 2, 1]);
  });
});

describe('waitForClaimLink', () => {
  function clock() {
    let t = 0;
    return { now: () => t, sleep: async (ms: number) => void (t += ms) };
  }

  it('asks until the board has its link', async () => {
    const answers = [
      { url: null, claimed: false },
      { url: null, claimed: false },
      { url: 'https://streetcrypt.id/repeater/claim#t=a&s=b', claimed: false },
    ];
    const claim = jest.fn(async () => answers.shift()!);
    await expect(waitForClaimLink({ claim }, clock())).resolves.toEqual({
      kind: 'link',
      url: 'https://streetcrypt.id/repeater/claim#t=a&s=b',
    });
    expect(claim).toHaveBeenCalledTimes(3);
  });

  it('stops at a board that is already claimed', async () => {
    const claim = jest.fn(async () => ({ url: null, claimed: true }));
    await expect(waitForClaimLink({ claim }, clock())).resolves.toEqual({ kind: 'claimed' });
  });

  it('gives up after its window', async () => {
    const claim = jest.fn(async () => ({ url: null, claimed: false }));
    const c = clock();
    await expect(
      waitForClaimLink({ claim }, { ...c, timeoutMs: 10_000, intervalMs: 2_000 })
    ).resolves.toEqual({ kind: 'timeout' });
    expect(claim.mock.calls.length).toBe(6);
  });

  it('stops asking once the screen has gone', async () => {
    const claim = jest.fn(async () => ({ url: null, claimed: false }));
    let left = 2;
    await expect(
      waitForClaimLink({ claim }, { ...clock(), cancelled: () => left-- <= 0 })
    ).resolves.toEqual({ kind: 'timeout' });
    expect(claim).toHaveBeenCalledTimes(2);
  });
});

describe('claimUntilAnswered', () => {
  function clock() {
    let t = 0;
    return { now: () => t, sleep: async (ms: number) => void (t += ms) };
  }

  it('tries a board that does not answer yet again, until it does', async () => {
    const outcomes = [NO_ANSWER, NO_ANSWER, null];
    const attempt = jest.fn(async () => outcomes.shift()!);
    await expect(claimUntilAnswered(attempt, clock())).resolves.toBeNull();
    expect(attempt).toHaveBeenCalledTimes(3);
  });

  it('takes a refusal as the answer', async () => {
    const attempt = jest.fn(async () => 'Someone has already claimed this repeater.');
    await expect(claimUntilAnswered(attempt, clock())).resolves.toBe(
      'Someone has already claimed this repeater.'
    );
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it('gives up on silence at the deadline', async () => {
    const attempt = jest.fn(async () => NO_ANSWER);
    await expect(
      claimUntilAnswered(attempt, { ...clock(), timeoutMs: 9_000, intervalMs: 3_000 })
    ).resolves.toBe(NO_ANSWER);
    expect(attempt).toHaveBeenCalledTimes(4);
  });
});
