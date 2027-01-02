import { createNativeTileDecoder } from '../native-tile-decoder';
import { withDecodeSlot } from '../native-tile-store';

const mockDecode = jest.fn<Promise<Uint8Array>, [Uint8Array, number, number, number, number]>();
jest.mock('iroh-location', () => ({
  tryGetIrohLocation: () => ({ mapTileDecode: mockDecode }),
}));

const TILE = { z: 14, x: 1, y: 2 };

describe('the native tile decoder', () => {
  beforeEach(() => mockDecode.mockReset());

  it('fails a tile Rust could not read, instead of taking it for an empty one', async () => {
    // Rust answers bytes it cannot read with nothing at all, and keeps nothing for them.
    mockDecode.mockResolvedValue(new Uint8Array(0));
    const decode = createNativeTileDecoder()!;
    await expect(decode([new Uint8Array([0x1f, 0x8b, 1])], TILE)).rejects.toThrow(
      'could not be decoded'
    );
    expect(mockDecode).toHaveBeenCalledTimes(1);
  });
});

describe('withDecodeSlot', () => {
  it('gives its slot back when the work throws before returning a promise', async () => {
    const thrower = () => {
      throw new Error('before any promise');
    };
    // More failures than there are slots: a leaked slot would leave the last call queued.
    for (let i = 0; i < 8; i++) {
      await expect(withDecodeSlot(thrower as () => Promise<void>)).rejects.toThrow('before');
    }
    await expect(withDecodeSlot(async () => 'ran')).resolves.toBe('ran');
  });
});
