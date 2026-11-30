import {
  describeDelivery,
  fixTransportBadge,
  fixTransportDescription,
  shortEndpoint,
} from '../fix-transport';

const MAYA = 'aa'.repeat(32);
const OWLBEAR = 'bb'.repeat(32);
const STASH = 'cc'.repeat(32);
const STRANGER = '3f9c1a' + 'dd'.repeat(29) + 'dd';

const PC = 'ee'.repeat(32);
const MY_BOX = 'ff'.repeat(32);
const THEIR_BOX = '12'.repeat(32);
const STRANGER_OWNER = '7a2b9c' + '00'.repeat(29);

const pool = new Map([[OWLBEAR, '@owlbear']]);
const repeaters = new Map([
  [PC, { owner: OWLBEAR, mine: false, name: 'Living room PC' }],
  [MY_BOX, { owner: 'ab'.repeat(32), mine: true, name: null }],
  [THEIR_BOX, { owner: STRANGER_OWNER, mine: false, name: null }],
]);

function describe_(overrides: Partial<Parameters<typeof describeDelivery>[0]> = {}) {
  return describeDelivery({
    viaPeer: OWLBEAR,
    author: MAYA,
    authorHandle: '@maya',
    friendHandles: pool,
    stashEndpointId: STASH,
    repeaters,
    ...overrides,
  });
}

describe('describeDelivery', () => {
  it('names a mutual who served the fix', () => {
    const result = describe_();
    expect(result.kind).toBe('friend');
    expect(result.headline).toBe('Served by @owlbear');
    expect(result.detail).toContain("copy of @maya's location");
    // No id for someone we can name — the handle is the identity that matters.
    expect(result.peerId).toBeUndefined();
  });

  it('says so plainly when the fix came straight from its author', () => {
    const result = describe_({ viaPeer: MAYA });
    expect(result.kind).toBe('author');
    expect(result.headline).toBe("Straight from @maya's phone");
  });

  it('recognises the stash rather than calling it a stranger', () => {
    const result = describe_({ viaPeer: STASH });
    expect(result.kind).toBe('stash');
    expect(result.headline).toBe('Served by the official hosted repeater');
  });

  /**
   * The author's friends are not ours, so many servers are devices we have never paired with.
   * That is an ordinary case and must never be dressed up as an identity.
   */
  it('shows an unpaired server as a short id and no name', () => {
    const result = describe_({ viaPeer: STRANGER });
    expect(result.kind).toBe('stranger');
    expect(result.headline).toBe("Served by a device you haven't paired with");
    expect(result.peerId).toBe('3f9c1a…');
    expect(result.detail).not.toContain('@owlbear');
  });

  it("names a friend's repeater by its owner instead of calling it unpaired", () => {
    const result = describe_({ viaPeer: PC });
    expect(result.kind).toBe('repeater');
    expect(result.headline).toBe('Delivered by @owlbear — repeater');
    expect(result.detail).toContain("Living room PC (@owlbear's repeater)");
    expect(result.peerId).toBeUndefined();
  });

  it('recognises our own repeater', () => {
    const result = describe_({ viaPeer: MY_BOX.toUpperCase() });
    expect(result.kind).toBe('repeater');
    expect(result.headline).toBe('Delivered by your repeater');
    expect(result.detail).toMatch(/^Your repeater held @maya's/);
  });

  it("gives a stranger's repeater its owner's short id, never a name", () => {
    const result = describe_({ viaPeer: THEIR_BOX });
    expect(result.kind).toBe('repeater');
    expect(result.headline).toBe('Delivered by 7a2b9c… — repeater');
  });

  it('falls back to an unpaired device when the roster book is not read yet', () => {
    expect(describe_({ viaPeer: PC, repeaters: undefined }).kind).toBe('stranger');
  });

  it('never invents a delivery when no peer was recorded', () => {
    // A replica read is not a delivery: nobody served it on that pass, and the sentence says that
    // rather than falling back to the friendlier-sounding "straight from her phone".
    const result = describe_({ viaPeer: undefined });
    expect(result.kind).toBe('unknown');
    expect(result.headline).toBe('Server not recorded');
    expect(result.detail).toContain("this phone's own copy");
    expect(result.peerId).toBeUndefined();
  });

  it('matches endpoints case-insensitively', () => {
    expect(describe_({ viaPeer: OWLBEAR.toUpperCase() }).kind).toBe('friend');
    expect(describe_({ viaPeer: MAYA.toUpperCase() }).kind).toBe('author');
    expect(describe_({ viaPeer: STASH.toUpperCase() }).kind).toBe('stash');
  });

  it('falls back to an unpaired device when the stash id is unknown', () => {
    // No `endpointIdFromTicket` on this binary: uninformative, never wrong.
    expect(describe_({ viaPeer: STASH, stashEndpointId: null }).kind).toBe('stranger');
  });
});

describe('fixTransport labels', () => {
  it('has a distinct badge and spoken form for every label, including none', () => {
    const labels = ['docs', 'sync', undefined] as const;
    const badges = labels.map(fixTransportBadge);
    const spoken = labels.map(fixTransportDescription);
    expect(new Set(badges).size).toBe(labels.length);
    expect(new Set(spoken).size).toBe(labels.length);
    expect(fixTransportBadge(undefined)).toBe('—');
  });
});

describe('shortEndpoint', () => {
  it('keeps enough to tell two neighbours apart', () => {
    expect(shortEndpoint(STRANGER)).toBe('3f9c1a…');
    expect(shortEndpoint(OWLBEAR)).not.toBe(shortEndpoint(STRANGER));
  });
});
