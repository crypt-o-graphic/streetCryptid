import { InMemoryKV } from '../background/persistent-kv';
import { NEW_USER_OFFICIAL_REPEATER_USE } from '../../core/official-repeater';
import {
  loadOfficialRepeaterUse,
  loadStashOptIn,
  saveOfficialRepeaterUse,
  saveStashOptIn,
  seedOfficialRepeaterUse,
} from '../persistence';

describe('official repeater persistence', () => {
  it('reads as off on an install that never chose — what upgrades were doing', async () => {
    expect(await loadOfficialRepeaterUse(new InMemoryKV())).toBe('off');
  });

  it('round-trips every use', async () => {
    for (const use of ['off', 'read', 'carry'] as const) {
      const kv = new InMemoryKV();
      await saveOfficialRepeaterUse(kv, use);
      expect(await loadOfficialRepeaterUse(kv)).toBe(use);
    }
  });

  it('writes the old picker spellings, so a rolled-back build reads the same choice', async () => {
    const kv = new InMemoryKV();
    await saveOfficialRepeaterUse(kv, 'carry');
    expect(await kv.get('sc.social.deliveryMode')).toBe('stash');
    await saveOfficialRepeaterUse(kv, 'off');
    expect(await kv.get('sc.social.deliveryMode')).toBe('mutual');
    // An older build reads `read` as its default, `mutual`: it stops using the repeater rather
    // than pushing to one the user had stopped carrying on.
    await saveOfficialRepeaterUse(kv, 'read');
    expect(await kv.get('sc.social.deliveryMode')).toBe('read');
  });

  it('reads what the old delivery picker wrote', async () => {
    const kv = new InMemoryKV();
    await kv.set('sc.social.deliveryMode', 'stash');
    expect(await loadOfficialRepeaterUse(kv)).toBe('carry');
    await kv.set('sc.social.deliveryMode', 'mutual');
    expect(await loadOfficialRepeaterUse(kv)).toBe('off');
  });

  describe('seeding a fresh install', () => {
    it('carries on it when nothing is stored', async () => {
      const kv = new InMemoryKV();
      await seedOfficialRepeaterUse(kv, NEW_USER_OFFICIAL_REPEATER_USE);
      expect(await loadOfficialRepeaterUse(kv)).toBe('carry');
    });

    it('keeps a choice already made, including the legacy boolean', async () => {
      const chosen = new InMemoryKV();
      await saveOfficialRepeaterUse(chosen, 'read');
      await seedOfficialRepeaterUse(chosen, 'carry');
      expect(await loadOfficialRepeaterUse(chosen)).toBe('read');

      const legacy = new InMemoryKV();
      await saveStashOptIn(legacy, false);
      await seedOfficialRepeaterUse(legacy, 'carry');
      expect(await loadOfficialRepeaterUse(legacy)).toBe('off');
    });
  });

  describe('migration off the legacy boolean', () => {
    it('keeps an install that had offline delivery switched on', async () => {
      const kv = new InMemoryKV();
      await saveStashOptIn(kv, true);
      expect(await loadOfficialRepeaterUse(kv)).toBe('carry');
    });

    it('prefers an explicitly written choice over the legacy key', async () => {
      const kv = new InMemoryKV();
      await saveStashOptIn(kv, true);
      await saveOfficialRepeaterUse(kv, 'read');
      expect(await loadOfficialRepeaterUse(kv)).toBe('read');
    });
  });

  // A build that only understands the boolean still reads it. Only carrying sets it: a reading
  // phone sends nothing, and a stale `true` would keep a rolled-back build uploading.
  it('mirrors carrying, and only carrying, onto the legacy boolean', async () => {
    const kv = new InMemoryKV();
    await saveOfficialRepeaterUse(kv, 'carry');
    expect(await loadStashOptIn(kv)).toBe(true);
    await saveOfficialRepeaterUse(kv, 'read');
    expect(await loadStashOptIn(kv)).toBe(false);
  });

  it('reads an unrecognised stored value as off', async () => {
    const kv = new InMemoryKV();
    await kv.set('sc.social.deliveryMode', 'carrier-pigeon');
    expect(await loadOfficialRepeaterUse(kv)).toBe('off');
  });
});
