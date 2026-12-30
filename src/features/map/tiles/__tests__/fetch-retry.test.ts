import { HttpStatusError, isTransient, withRetry } from '../fetch-retry';

const quiet = { sleep: async () => {}, random: () => 1 };

describe('withRetry', () => {
  it('returns the first answer without waiting', async () => {
    const sleep = jest.fn(async () => {});
    await expect(withRetry(async () => 7, { sleep })).resolves.toBe(7);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('asks again after a busy server, doubling the wait each time', async () => {
    const waits: number[] = [];
    let calls = 0;
    const value = await withRetry(
      async () => {
        if (++calls < 4) throw new HttpStatusError('busy', 503);
        return 'tile';
      },
      { sleep: async (ms) => void waits.push(ms), random: () => 1 }
    );
    expect(value).toBe('tile');
    expect(waits).toEqual([400, 800, 1600]);
  });

  it('jitters each wait between half of it and all of it', async () => {
    const waits: number[] = [];
    await withRetry(
      async (n) => {
        if (n === 0) throw new TypeError('Network request failed');
        return null;
      },
      { sleep: async (ms) => void waits.push(ms), random: () => 0 }
    );
    expect(waits).toEqual([200]);
  });

  it('gives up with the last failure after its tries', async () => {
    let calls = 0;
    await expect(
      withRetry(
        async () => {
          calls++;
          throw new HttpStatusError('still busy', 503);
        },
        { ...quiet, tries: 3 }
      )
    ).rejects.toThrow('still busy');
    expect(calls).toBe(3);
  });

  it('waits as long as the server asked, up to ten seconds', async () => {
    const waits: number[] = [];
    let calls = 0;
    await withRetry(
      async () => {
        calls++;
        if (calls === 1) throw new HttpStatusError('busy', 429, 3_000);
        if (calls === 2) throw new HttpStatusError('busy', 503, 120_000);
        return null;
      },
      { sleep: async (ms) => void waits.push(ms), random: () => 1 }
    );
    expect(waits).toEqual([3_000, 10_000]);
  });

  it('does not ask again for an answer the server meant, a cancel, or a deadline', async () => {
    const notFound = new HttpStatusError('gone', 404);
    const aborted = Object.assign(new Error('Aborted'), { name: 'AbortError' });
    const late = Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    for (const error of [notFound, aborted, late, new Error('bad magic')]) {
      expect(isTransient(error)).toBe(false);
      const attempt = jest.fn(async () => {
        throw error;
      });
      await expect(withRetry(attempt, quiet)).rejects.toBe(error);
      expect(attempt).toHaveBeenCalledTimes(1);
    }
  });

  it('stops when its signal is aborted during a wait', async () => {
    const controller = new AbortController();
    const attempt = jest.fn(async () => {
      throw new HttpStatusError('busy', 503);
    });
    await expect(
      withRetry(attempt, {
        signal: controller.signal,
        sleep: async () => controller.abort(),
      })
    ).rejects.toThrow('busy');
    expect(attempt).toHaveBeenCalledTimes(1);
  });
});
