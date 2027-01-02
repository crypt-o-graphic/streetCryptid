import { randomBytes } from 'node:crypto';

import { StreamingBundleSource } from '../streaming-bundle-source';
import { MemoryBundleResumeStore } from '../bundle-resume-store';
import { TILE_STREAM3_MEDIA_TYPE, TILE_STREAM4_MEDIA_TYPE } from '../bundle-stream';
import {
  hashBytes,
  stream3Fixture,
  stream4Fixture,
  streamRequest,
} from '../__fixtures__/stream-fixture';

const url = 'https://tiles.test/planet/bundle/v4/164/357/11';
const etag = '"dataset:v4:164:357:11"';
const original = global.fetch;

function response(
  bytes: Uint8Array,
  extra: Record<string, string> = {},
  status = 200,
  fail = false
): Response {
  const headers = {
    'content-type': TILE_STREAM4_MEDIA_TYPE,
    etag,
    ...extra,
  };
  let sent = false;
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (name: string) => headers[name as keyof typeof headers] ?? null },
    body: {
      getReader: () => ({
        read: async () => {
          if (!sent) {
            sent = true;
            return { done: false, value: bytes };
          }
          if (fail) throw new Error('connection lost');
          return { done: true };
        },
        cancel: jest.fn(async () => {}),
      }),
    },
  } as unknown as Response;
}

beforeEach(() => jest.spyOn(console, 'warn').mockImplementation(() => {}));
afterEach(() => {
  global.fetch = original;
  jest.restoreAllMocks();
  jest.useRealTimers();
});

it('resumes a dropped response after a new source instance from the durable prefix, not zero', async () => {
  const store = new MemoryBundleResumeStore();
  const { all } = stream4Fixture(streamRequest, new Uint8Array(randomBytes(100_000)));
  expect(all.length).toBeGreaterThan(262144);
  const fetchMock = jest
    .fn()
    .mockResolvedValueOnce(response(all.slice(0, 280_000), {}, 200, true))
    .mockImplementationOnce(async (_url, init) => {
      expect(init.headers.Range).toBe('bytes=262144-');
      expect(init.headers['If-Range']).toBe(etag);
      return response(
        all.slice(262144),
        { 'content-range': `bytes 262144-${all.length - 1}/${all.length}` },
        206
      );
    });
  global.fetch = fetchMock;
  await expect(
    new StreamingBundleSource(
      'https://tiles.test/planet',
      async () => store,
      hashBytes,
      undefined,
      { tries: 1 }
    ).getBundle(streamRequest)
  ).rejects.toThrow('connection lost');
  expect((await store.state(url))?.size).toBe(262144);
  const entries = await new StreamingBundleSource(
    'https://tiles.test/planet',
    async () => store,
    hashBytes
  ).getBundle(streamRequest);
  expect(entries).toHaveLength(4);
  expect(await store.state(url)).toBeNull();
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it('starts fresh if If-Range produces 200 for a changed representation', async () => {
  const store = new MemoryBundleResumeStore();
  await store.append(url, '"old"', 0, new Uint8Array([1, 2, 3]));
  global.fetch = jest.fn(async () => response(stream4Fixture().all));
  const result = await new StreamingBundleSource(
    'https://tiles.test/planet',
    async () => store,
    hashBytes
  ).getBundle(streamRequest);
  expect(result).toHaveLength(4);
  expect(await store.state(url)).toBeNull();
});

it('rejects inconsistent resumed ranges and discards the poisoned journal', async () => {
  const store = new MemoryBundleResumeStore();
  await store.append(url, etag, 0, new Uint8Array([1, 2, 3]));
  global.fetch = jest.fn(async () =>
    response(stream4Fixture().all, { 'content-range': 'bytes 4-10/11' }, 206)
  );
  await expect(
    new StreamingBundleSource('https://tiles.test/planet', async () => store, hashBytes).getBundle(
      streamRequest
    )
  ).rejects.toThrow('resume response');
  expect(await store.state(url)).toBeNull();
});

it('recognizes a journal completed before process shutdown with a validated 416', async () => {
  const store = new MemoryBundleResumeStore();
  const { all } = stream4Fixture();
  await store.append(url, etag, 0, all);
  global.fetch = jest.fn(async () =>
    response(new Uint8Array(), { 'content-range': `bytes */${all.length}` }, 416)
  );
  expect(
    await new StreamingBundleSource(
      'https://tiles.test/planet',
      async () => store,
      hashBytes
    ).getBundle(streamRequest)
  ).toHaveLength(4);
  expect(await store.state(url)).toBeNull();
});

it('resumes a dropped response by itself, from the durable prefix', async () => {
  const store = new MemoryBundleResumeStore();
  const { all } = stream4Fixture(streamRequest, new Uint8Array(randomBytes(100_000)));
  const fetchMock = jest
    .fn()
    .mockResolvedValueOnce(response(all.slice(0, 280_000), {}, 200, true))
    .mockImplementationOnce(async (_url, init) => {
      expect(init.headers.Range).toBe('bytes=262144-');
      return response(
        all.slice(262144),
        { 'content-range': `bytes 262144-${all.length - 1}/${all.length}` },
        206
      );
    });
  global.fetch = fetchMock;
  const entries = await new StreamingBundleSource(
    'https://tiles.test/planet',
    async () => store,
    hashBytes,
    undefined,
    { sleep: async () => {} }
  ).getBundle(streamRequest);
  expect(entries).toHaveLength(4);
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it('asks v4, and v3 only of a server that does not have v4 yet', async () => {
  const store = new MemoryBundleResumeStore();
  const v3 = { 'content-type': TILE_STREAM3_MEDIA_TYPE, etag: '"dataset:v3:164:357:11"' };
  let clock = 1_000_000;
  global.fetch = jest.fn(async (input) =>
    String(input).includes('/bundle/v4/')
      ? response(new Uint8Array(), {}, 404)
      : response(
          stream3Fixture({ ...streamRequest, anchorX: Number(String(input).split('/')[6]) }).all,
          v3
        )
  ) as unknown as typeof fetch;
  const source = new StreamingBundleSource(
    'https://tiles.test/planet',
    async () => store,
    hashBytes,
    undefined,
    {},
    () => clock
  );
  const asked = () => jest.mocked(fetch).mock.calls.map((call) => String(call[0]).split('/')[5]);
  expect(await source.getBundle(streamRequest)).toHaveLength(4);
  expect(asked()).toEqual(['v4', 'v3']);
  // The answer is remembered: the next bundle does not pay for the question again.
  expect(await source.getBundle({ ...streamRequest, anchorX: 165 })).toHaveLength(4);
  expect(asked()).toEqual(['v4', 'v3', 'v3']);
  // And asked again later, which is how a server that gained v4 is found out.
  clock += 6 * 60 * 60_000;
  global.fetch = jest.fn(async () =>
    response(stream4Fixture({ ...streamRequest, anchorX: 166 }).all)
  ) as unknown as typeof fetch;
  expect(await source.getBundle({ ...streamRequest, anchorX: 166 })).toHaveLength(4);
  expect(asked()).toEqual(['v4']);
});

it('never answers a failure by asking for an older version', async () => {
  const store = new MemoryBundleResumeStore();
  global.fetch = jest.fn(async () => response(new Uint8Array(), {}, 403));
  await expect(
    new StreamingBundleSource('https://tiles.test/planet', async () => store, hashBytes).getBundle(
      streamRequest
    )
  ).rejects.toThrow('403');
  expect(jest.mocked(fetch).mock.calls.map((call) => String(call[0]))).toEqual([url]);
});

it('delivers a z14 stream ground first, then buildings, resolving with the labels', async () => {
  const request = { ...streamRequest, tileZoom: 14 };
  const { all } = stream4Fixture(request, new Uint8Array([0x1a, 0]));
  global.fetch = jest.fn(async () => response(all));
  const stages: string[] = [];
  const entries = await new StreamingBundleSource(
    'https://tiles.test/planet',
    async () => new MemoryBundleResumeStore(),
    hashBytes
  ).getBundle(request, async (_r, e, stage) => {
    stages.push(`${stage.tileZoom}:${stage.part}:${e.length}`);
  });
  expect(stages).toEqual(['13:ground:64', '14:ground:256', '14:buildings:256', '14:labels:256']);
  expect(entries).toHaveLength(256);
  expect([...entries[0].bytes!.subarray(0, 3)]).toEqual([0x1f, 0x8b, 0x08]);
  expect(jest.mocked(fetch).mock.calls[0][1]?.headers).toMatchObject({
    Accept: TILE_STREAM4_MEDIA_TYPE,
  });
});

it('reads a v3 server as overview, structure, then labels', async () => {
  const request = { ...streamRequest, tileZoom: 14 };
  const { all } = stream3Fixture(request, new Uint8Array([0x1a, 0]));
  global.fetch = jest.fn(async (input) =>
    String(input).includes('/bundle/v4/')
      ? response(new Uint8Array(), {}, 404)
      : response(all, { 'content-type': TILE_STREAM3_MEDIA_TYPE })
  ) as unknown as typeof fetch;
  const stages: string[] = [];
  await new StreamingBundleSource(
    'https://tiles.test/planet',
    async () => new MemoryBundleResumeStore(),
    hashBytes
  ).getBundle(request, async (_r, e, stage) => {
    stages.push(`${stage.tileZoom}:${stage.part}:${e.length}`);
  });
  expect(stages).toEqual(['13:full:64', '14:structure:256', '14:labels:256']);
});

it('asks again after a server failure, then gives up with the failure', async () => {
  const store = new MemoryBundleResumeStore();
  global.fetch = jest.fn(async () => response(new Uint8Array(), {}, 503));
  const waits: number[] = [];
  await expect(
    new StreamingBundleSource(
      'https://tiles.test/planet',
      async () => store,
      hashBytes,
      undefined,
      {
        sleep: async (ms) => void waits.push(ms),
      }
    ).getBundle(streamRequest)
  ).rejects.toThrow('503');
  expect(fetch).toHaveBeenCalledTimes(3);
  // The same route every time.
  expect(new Set(jest.mocked(fetch).mock.calls.map((call) => String(call[0])))).toEqual(
    new Set([url])
  );
  expect(waits).toHaveLength(2);
  expect(waits[1]).toBeGreaterThan(0);
});

it('comes back from one server failure without the caller seeing it', async () => {
  global.fetch = jest
    .fn()
    .mockResolvedValueOnce(response(new Uint8Array(), { 'retry-after': '2' }, 503))
    .mockImplementation(async () => response(stream4Fixture().all));
  const waits: number[] = [];
  const entries = await new StreamingBundleSource(
    'https://tiles.test/planet',
    async () => new MemoryBundleResumeStore(),
    hashBytes,
    undefined,
    { sleep: async (ms) => void waits.push(ms) }
  ).getBundle(streamRequest);
  expect(entries).toHaveLength(4);
  // The server said when to come back, and that is how long it waited.
  expect(waits).toEqual([2000]);
});

it('allows transfers longer than sixty seconds while bytes keep arriving', async () => {
  jest.useFakeTimers();
  const { all } = stream4Fixture();
  const base = response(all);
  let read = 0;
  const reader = {
    read: () =>
      new Promise((resolve) =>
        setTimeout(() => {
          read++;
          resolve(
            read === 1
              ? { done: false, value: all.slice(0, 25) }
              : read === 2
                ? { done: false, value: all.slice(25) }
                : { done: true }
          );
        }, 40_000)
      ),
    cancel: jest.fn(async () => {}),
  };
  global.fetch = jest.fn(
    async () =>
      ({
        ...base,
        body: { getReader: () => reader },
      }) as unknown as Response
  );
  const store = new MemoryBundleResumeStore();
  const pending = new StreamingBundleSource(
    'https://tiles.test/planet',
    async () => store,
    hashBytes
  ).getBundle(streamRequest);
  const assertion = expect(pending).resolves.toHaveLength(4);
  await jest.advanceTimersByTimeAsync(120_000);
  await assertion;
});

it('releases a stalled reader at the no-progress deadline even if cancellation never settles', async () => {
  jest.useFakeTimers();
  const base = response(new Uint8Array());
  global.fetch = jest.fn(
    async () =>
      ({
        ...base,
        body: {
          getReader: () => ({
            read: () => new Promise(() => {}),
            cancel: () => new Promise(() => {}),
          }),
        },
      }) as unknown as Response
  );
  const pending = new StreamingBundleSource(
    'https://tiles.test/planet',
    async () => new MemoryBundleResumeStore(),
    hashBytes
  ).getBundle(streamRequest);
  const assertion = expect(pending).rejects.toThrow('45000ms');
  await jest.advanceTimersByTimeAsync(45_000);
  await assertion;
});

it('admits at most two active streams across source instances', async () => {
  const releases: (() => void)[] = [];
  global.fetch = jest.fn(
    (input) =>
      new Promise<Response>((resolve) => {
        const anchorX = Number(String(input).split('/').at(-3));
        releases.push(() => resolve(response(stream4Fixture({ ...streamRequest, anchorX }).all)));
      })
  );
  const pending = [164, 165, 166].map((anchorX) =>
    new StreamingBundleSource(
      'https://tiles.test/planet',
      async () => new MemoryBundleResumeStore(),
      hashBytes
    ).getBundle({ ...streamRequest, anchorX })
  );
  for (let i = 0; i < 20; i++) await Promise.resolve();
  expect(fetch).toHaveBeenCalledTimes(2);
  releases[0]();
  await pending[0];
  for (let i = 0; i < 20; i++) await Promise.resolve();
  expect(fetch).toHaveBeenCalledTimes(3);
  releases[1]();
  releases[2]();
  await Promise.all(pending);
});

it('admits the newest waiting stream first, and one the map wants again ahead of it', async () => {
  const releases = new Map<number, () => void>();
  const order: number[] = [];
  global.fetch = jest.fn(
    (input) =>
      new Promise<Response>((resolve) => {
        const anchorX = Number(String(input).split('/').at(-3));
        order.push(anchorX);
        releases.set(anchorX, () =>
          resolve(response(stream4Fixture({ ...streamRequest, anchorX }).all))
        );
      })
  );
  const source = new StreamingBundleSource(
    'https://tiles.test/planet',
    async () => new MemoryBundleResumeStore(),
    hashBytes
  );
  const settle = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  // One view: wanted together, so none of them stops another.
  for (const anchorX of [164, 165, 166, 167, 168]) source.want({ ...streamRequest, anchorX });
  const pending = [164, 165, 166, 167, 168].map((anchorX) =>
    source.getBundle({ ...streamRequest, anchorX })
  );
  await settle();
  expect(order).toEqual([164, 165]);

  source.want({ ...streamRequest, anchorX: 166 }); // the view needs it again
  releases.get(164)!();
  await pending[0];
  await settle();
  expect(order).toEqual([164, 165, 166]);

  releases.get(165)!();
  await pending[1];
  await settle();
  expect(order).toEqual([164, 165, 166, 168]); // newest of the rest

  releases.get(166)!();
  await pending[2];
  await settle();
  releases.get(167)!();
  releases.get(168)!();
  await Promise.all(pending);
  expect(order).toEqual([164, 165, 166, 168, 167]);
});

describe('a stream the map no longer wants', () => {
  /** Ends every stream still stalled: the slots are the module's, and outlive a test. */
  const drops: (() => void)[] = [];
  afterEach(async () => {
    // Ending one lets a waiting stream in, which stalls in its turn.
    while (drops.length) {
      for (const drop of drops.splice(0)) drop();
      await settle();
    }
  });

  /** A response that sends the first bytes of a stream and then nothing more. */
  function stalled(bytes: Uint8Array): Response {
    const base = response(new Uint8Array());
    let read = 0;
    return {
      ...base,
      body: {
        getReader: () => ({
          read: () =>
            read++ === 0
              ? Promise.resolve({ done: false, value: bytes.slice(0, 30) })
              : new Promise((_resolve, reject) =>
                  drops.push(() => reject(new Error('connection lost')))
                ),
          cancel: jest.fn(async () => {}),
        }),
      },
    } as unknown as Response;
  }
  const settle = async () => {
    for (let i = 0; i < 40; i++) await Promise.resolve();
  };
  const anchorOf = (input: unknown) => Number(String(input).split('/').at(-3));
  // What the map wants is kept per stream, for the process: a tileset of its own per test.
  let planets = 0;
  const planet = () => `https://tiles.test/planet-${++planets}`;

  it('gives its slot to a stream the map wants now, and picks up again afterwards', async () => {
    let clock = 1_000;
    const asked: number[] = [];
    const finish = new Map<number, () => void>();
    global.fetch = jest.fn((input) => {
      const anchorX = anchorOf(input);
      asked.push(anchorX);
      const all = stream4Fixture({ ...streamRequest, anchorX }).all;
      // The first two streams stall part way, as a big download on a slow link does.
      if (asked.filter((x) => x === anchorX).length === 1 && anchorX !== 166) {
        return Promise.resolve(stalled(all));
      }
      return new Promise<Response>((resolve) => finish.set(anchorX, () => resolve(response(all))));
    });
    const source = new StreamingBundleSource(
      planet(),
      async () => new MemoryBundleResumeStore(),
      hashBytes,
      undefined,
      { tries: 1 },
      () => clock
    );
    const view = (...anchors: number[]) => {
      // As the map does: everything a region needs is wanted before any of it is asked for.
      for (const anchorX of anchors) source.want({ ...streamRequest, anchorX });
      return anchors.map((anchorX) => source.getBundle({ ...streamRequest, anchorX }));
    };
    const old = view(164, 165);
    await settle();
    expect(asked).toEqual([164, 165]);

    // The user pans somewhere else. Both slots are held by ground they have left.
    clock += 5_000;
    const [now] = view(166);
    await settle();
    // It used to wait for one of them to finish, however long that took, and then share
    // the link with the other.
    expect(asked).toEqual([164, 165, 166]);

    finish.get(166)!();
    await expect(now).resolves.toHaveLength(4);
    await settle();
    // The streams that gave way are asked for again, each once, now that nothing the map
    // wants more is running.
    expect(asked.slice(3).sort()).toEqual([164, 165]);
    finish.get(164)!();
    finish.get(165)!();
    await expect(Promise.all(old)).resolves.toHaveLength(2);
  });

  it('does not stop a stream wanted at the same time: one view is many bundles', async () => {
    let clock = 1_000;
    const asked: number[] = [];
    global.fetch = jest.fn((input) => {
      const anchorX = anchorOf(input);
      asked.push(anchorX);
      return Promise.resolve(stalled(stream4Fixture({ ...streamRequest, anchorX }).all));
    });
    const source = new StreamingBundleSource(
      planet(),
      async () => new MemoryBundleResumeStore(),
      hashBytes,
      undefined,
      { tries: 1 },
      () => clock
    );
    const ask = (anchorX: number) =>
      void source.getBundle({ ...streamRequest, anchorX }).catch(() => {});
    for (const anchorX of [164, 165, 166]) source.want({ ...streamRequest, anchorX });
    ask(164);
    ask(165);
    // The third bundle's store read took a little longer.
    clock += 200;
    ask(166);
    await settle();
    expect(asked).toEqual([164, 165]);

    // The region retries a missing tile, and says again that it wants all of it. Judged
    // one call at a time, the first would have stopped a stream the next call still wants.
    clock += 5_000;
    for (const anchorX of [166, 164, 165]) source.want({ ...streamRequest, anchorX });
    await settle();
    expect(asked).toEqual([164, 165]);
  });

  it('runs a stream nobody said they wanted only when nothing wanted is in line', async () => {
    let clock = 1_000;
    const asked: number[] = [];
    global.fetch = jest.fn((input) => {
      const anchorX = anchorOf(input);
      asked.push(anchorX);
      return Promise.resolve(stalled(stream4Fixture({ ...streamRequest, anchorX }).all));
    });
    const source = new StreamingBundleSource(
      planet(),
      async () => new MemoryBundleResumeStore(),
      hashBytes,
      undefined,
      { tries: 1 },
      () => clock
    );
    const ask = (anchorX: number) =>
      void source.getBundle({ ...streamRequest, anchorX }).catch(() => {});
    // Idle warming: asked for, wanted by nobody. With nothing else to do, both run.
    ask(164);
    ask(165);
    await settle();
    expect(asked).toEqual([164, 165]);

    // The map moves: its bundle takes the link, and both warms stop.
    clock += 5_000;
    source.want({ ...streamRequest, anchorX: 166 });
    ask(166);
    await settle();
    expect(asked).toEqual([164, 165, 166]);

    // More warming, however much later, waits for it: there is a free slot, and it stays free.
    clock += 60_000;
    ask(167);
    await settle();
    expect(asked).toEqual([164, 165, 166]);
  });

  it('stops for a waiting stream that is wanted again', async () => {
    let clock = 1_000;
    const asked: number[] = [];
    global.fetch = jest.fn((input) => {
      const anchorX = anchorOf(input);
      asked.push(anchorX);
      return Promise.resolve(stalled(stream4Fixture({ ...streamRequest, anchorX }).all));
    });
    const source = new StreamingBundleSource(
      planet(),
      async () => new MemoryBundleResumeStore(),
      hashBytes,
      undefined,
      { tries: 1 },
      () => clock
    );
    for (const anchorX of [164, 165, 166]) {
      source.want({ ...streamRequest, anchorX });
      void source.getBundle({ ...streamRequest, anchorX }).catch(() => {});
    }
    await settle();
    expect(asked).toEqual([164, 165]);
    // The view comes back to the bundle that is still in line.
    clock += 5_000;
    source.want({ ...streamRequest, anchorX: 166 });
    await settle();
    expect(asked).toEqual([164, 165, 166]);
  });
});
