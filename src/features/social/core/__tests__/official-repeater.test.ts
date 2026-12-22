import {
  carriesOnOfficialRepeater,
  effectiveOfficialRepeaterUse,
  parseOfficialRepeaterUse,
  readsFromOfficialRepeater,
  storedOfficialRepeaterUse,
  OFFICIAL_REPEATER_USES,
} from '../official-repeater';

describe('official repeater use', () => {
  it('carrying implies reading, and reading is not carrying', () => {
    expect(readsFromOfficialRepeater('carry')).toBe(true);
    expect(readsFromOfficialRepeater('read')).toBe(true);
    expect(readsFromOfficialRepeater('off')).toBe(false);
    expect(carriesOnOfficialRepeater('carry')).toBe(true);
    expect(carriesOnOfficialRepeater('read')).toBe(false);
  });

  it('uses none on a build that has none, keeping the stored choice', () => {
    expect(effectiveOfficialRepeaterUse('carry', { configured: false })).toBe('off');
    expect(effectiveOfficialRepeaterUse('read', { configured: true })).toBe('read');
  });

  it('round-trips every use through its stored spelling', () => {
    for (const use of OFFICIAL_REPEATER_USES) {
      expect(parseOfficialRepeaterUse(storedOfficialRepeaterUse(use))).toBe(use);
    }
  });
});
