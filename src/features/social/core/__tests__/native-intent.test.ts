import { redirectSystemPath } from '@/app/+native-intent';

const TOKEN = 'scpair2:deadbeef';

describe('native pair intent rewriting', () => {
  it('routes the https App Link to active pairing, reading the token out of the fragment', () => {
    expect(
      redirectSystemPath({
        path: `https://streetcrypt.id/pair#token=${encodeURIComponent(TOKEN)}`,
        initial: true,
      })
    ).toBe(`/pairing?token=${encodeURIComponent(TOKEN)}`);
  });

  it('accepts the https App Link with the token in the query too', () => {
    expect(
      redirectSystemPath({
        path: `https://streetcrypt.id/pair?token=${encodeURIComponent(TOKEN)}`,
        initial: false,
      })
    ).toBe(`/pairing?token=${encodeURIComponent(TOKEN)}`);
  });

  it('opens the map when a claimed URL carries no usable token', () => {
    expect(redirectSystemPath({ path: 'https://streetcrypt.id/pair', initial: true })).toBe('/');
  });

  it('leaves an unrelated https URL alone', () => {
    // Only /pair is claimed; anything else on the host must reach the browser.
    expect(redirectSystemPath({ path: 'https://streetcrypt.id/privacy', initial: true })).toBe(
      'https://streetcrypt.id/privacy'
    );
  });

  it('routes Android-style host links to active pairing', () => {
    expect(
      redirectSystemPath({
        path: `streetcryptid://social?token=${encodeURIComponent(TOKEN)}`,
        initial: true,
      })
    ).toBe(`/pairing?token=${encodeURIComponent(TOKEN)}`);
  });

  it('routes triple-slash links to active pairing', () => {
    expect(
      redirectSystemPath({
        path: `streetcryptid:///social?token=${encodeURIComponent(TOKEN)}`,
        initial: true,
      })
    ).toBe(`/pairing?token=${encodeURIComponent(TOKEN)}`);
  });

  it('routes the pair alias to active pairing too', () => {
    expect(
      redirectSystemPath({
        path: `streetcryptid://pair?token=${encodeURIComponent(TOKEN)}`,
        initial: true,
      })
    ).toBe(`/pairing?token=${encodeURIComponent(TOKEN)}`);
  });

  it('sends a tokenless invite to the active pairing screen', () => {
    expect(redirectSystemPath({ path: 'streetcryptid://social', initial: true })).toBe('/pairing');
  });

  it('keeps unrelated native paths unchanged', () => {
    expect(redirectSystemPath({ path: '/settings', initial: false })).toBe('/settings');
  });
});

/**
 * The e2e command channel (`device_dev_command`). It exists because Maestro's `launchApp`
 * force-terminates and relaunches on iOS, which tears the iroh node down; opening a URL
 * foregrounds a running app instead.
 */
describe('native dev-command intent rewriting', () => {
  it('routes a dev command to the map with its nonce', () => {
    expect(
      redirectSystemPath({ path: 'streetcryptid://dev?cmd=sync-trail&id=abc123', initial: false })
    ).toBe('/?dev=sync-trail&devId=abc123');
  });

  it('routes triple-slash dev links too', () => {
    expect(
      redirectSystemPath({
        path: 'streetcryptid:///dev?cmd=replica-status&id=n7',
        initial: false,
      })
    ).toBe('/?dev=replica-status&devId=n7');
  });

  // A command with no nonce cannot be observed by the harness, and a nonce with no command
  // names nothing to run. Either half alone is a malformed link, not a command.
  it('sends a half-formed dev link to the map without a command', () => {
    expect(redirectSystemPath({ path: 'streetcryptid://dev?cmd=sync-trail', initial: false })).toBe(
      '/'
    );
    expect(redirectSystemPath({ path: 'streetcryptid://dev?id=abc123', initial: false })).toBe('/');
  });

  // Validation is the handler's job — the mapper is a pure path rewrite, so an unknown name
  // has to reach the app to be reported as a typed error rather than silently ignored here.
  it('passes an unknown command name through for the handler to reject', () => {
    expect(
      redirectSystemPath({ path: 'streetcryptid://dev?cmd=not-a-command&id=z', initial: false })
    ).toBe('/?dev=not-a-command&devId=z');
  });

  // A repeater's console QR code: the camera opens it as a Universal Link / App Link, and it lands
  // on the claim screen with the machine scanned (never claimed without a tap).
  it('routes a scanned repeater claim to the claim screen, filled in', () => {
    const secret = 'ab'.repeat(32);
    expect(
      redirectSystemPath({
        path: `https://streetcrypt.id/repeater#t=endpointabc&s=${secret}`,
        initial: true,
      })
    ).toBe(
      `/settings/repeaters/claim?claim=${encodeURIComponent(`streetcryptid-repeater:endpointabc#${secret}`)}`
    );
    expect(
      redirectSystemPath({ path: 'https://streetcrypt.id/repeater#t=cut', initial: true })
    ).toBe('/settings/repeaters/claim');
    // What repeaters print since /repeater became the setup guide.
    expect(
      redirectSystemPath({
        path: `https://streetcrypt.id/repeater/claim#t=endpointabc&s=${secret}`,
        initial: true,
      })
    ).toBe(
      `/settings/repeaters/claim?claim=${encodeURIComponent(`streetcryptid-repeater:endpointabc#${secret}`)}`
    );
    // The fallback page's custom-scheme hand-off lands in the same place.
    expect(
      redirectSystemPath({
        path: `streetcryptid:///repeater?t=endpointabc&s=${secret}`,
        initial: false,
      })
    ).toBe(
      `/settings/repeaters/claim?claim=${encodeURIComponent(`streetcryptid-repeater:endpointabc#${secret}`)}`
    );
  });

  // The QR code on a board's screen while it waits for setup opens Bluetooth setup for it.
  it('routes a board setup QR code to Bluetooth setup, naming the board', () => {
    expect(
      redirectSystemPath({ path: 'https://streetcrypt.id/repeater/setup#id=2F89', initial: true })
    ).toBe('/settings/repeaters/setup?board=2f89');
    expect(
      redirectSystemPath({ path: 'https://streetcrypt.id/repeater/setup', initial: true })
    ).toBe('/settings/repeaters/setup');
    expect(
      redirectSystemPath({ path: 'https://streetcrypt.id/repeater/setup#id=zz', initial: false })
    ).toBe('/settings/repeaters/setup');
  });
});

describe('widget links', () => {
  const A = 'a'.repeat(64);
  const B = 'b'.repeat(64);
  const open = (path: string) => redirectSystemPath({ path, initial: false });

  it('opens the friend a widget was showing', () => {
    expect(open(`streetcryptid://widget?friends=${A}`)).toBe(`/?friend=${A}`);
  });

  it('puts a stop with several friends on screen together', () => {
    expect(open(`streetcryptid://widget?friends=${A},${B}`)).toBe(`/?friends=${A},${B}`);
  });

  it('comes home for a widget that shows nobody', () => {
    expect(open('streetcryptid://widget')).toBe('/?me=1');
  });

  it('drops anything that is not an endpoint id', () => {
    expect(open(`streetcryptid://widget?friends=../settings,${A},47.6`)).toBe(`/?friend=${A}`);
    expect(open('streetcryptid://widget?friends=%2F..%2Fsettings')).toBe('/?me=1');
  });
});
