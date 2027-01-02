import { DEFAULT_MAP_LAYERS } from '../../core/map-layers';
import { createMapLayersStore } from '../map-layers-store';

function memoryKv(initial: string | null = null) {
  let value = initial;
  return {
    get: jest.fn(async () => value),
    set: jest.fn(async (_key: string, next: string) => {
      value = next;
    }),
  } as unknown as ReturnType<Parameters<typeof createMapLayersStore>[0]> & {
    get: jest.Mock;
    set: jest.Mock;
  };
}

describe('map layers store', () => {
  it('opens nothing until it is loaded', () => {
    const build = jest.fn(() => memoryKv());
    const store = createMapLayersStore(build);
    expect(store.getSnapshot()).toEqual({ layers: DEFAULT_MAP_LAYERS, ready: false });
    expect(build).not.toHaveBeenCalled();
  });

  it('gives the next launch what this one chose', async () => {
    const kv = memoryKv();
    const first = createMapLayersStore(() => kv);
    await first.load();
    await first.setLayer('transit', true);
    await first.setLayer('exploration', false);

    const second = createMapLayersStore(() => kv);
    await second.load();
    expect(second.getSnapshot()).toEqual({
      layers: { ...DEFAULT_MAP_LAYERS, transit: true, exploration: false },
      ready: true,
    });
  });

  it('shows a toggle before it is saved', () => {
    const store = createMapLayersStore(() => memoryKv());
    void store.setLayer('peaks', false);
    expect(store.getSnapshot().layers.peaks).toBe(false);
  });

  it('keeps a toggle made before the load landed, and the saved rest', async () => {
    const kv = memoryKv(JSON.stringify({ ...DEFAULT_MAP_LAYERS, transit: true, peaks: false }));
    const store = createMapLayersStore(() => kv);
    const loading = store.load();
    const saved = store.setLayer('highways', false);
    await loading;
    await saved;
    const expected = { ...DEFAULT_MAP_LAYERS, transit: true, peaks: false, highways: false };
    expect(store.getSnapshot().layers).toEqual(expected);
    expect(JSON.parse(kv.set.mock.calls[0][1])).toEqual(expected);
  });

  it.each(['not json', 'null', '7', '{"transit":"yes"}'])('falls back on %s', async (raw) => {
    const store = createMapLayersStore(() => memoryKv(raw));
    await store.load();
    expect(store.getSnapshot()).toEqual({ layers: DEFAULT_MAP_LAYERS, ready: true });
  });

  it('defaults only the layers a save does not know', async () => {
    const store = createMapLayersStore(() => memoryKv('{"highways":false,"gone":true}'));
    await store.load();
    expect(store.getSnapshot().layers).toEqual({ ...DEFAULT_MAP_LAYERS, highways: false });
  });

  it('is ready, on the defaults, when storage fails', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const kv = memoryKv();
    kv.get.mockRejectedValue(new Error('locked'));
    kv.set.mockRejectedValue(new Error('locked'));
    const store = createMapLayersStore(() => kv);
    await store.setLayer('transit', true);
    expect(store.getSnapshot()).toEqual({
      layers: { ...DEFAULT_MAP_LAYERS, transit: true },
      ready: true,
    });
    warn.mockRestore();
  });
});
