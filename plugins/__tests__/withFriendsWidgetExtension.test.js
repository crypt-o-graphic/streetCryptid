const withLocationPushExtension = require('../withLocationPushExtension');
const withFriendsWidgetExtension = require('../withFriendsWidgetExtension');

describe('withFriendsWidgetExtension', () => {
  const base = () => ({
    name: 'streetCryptid',
    slug: 'streetcryptid',
    version: '1.2.3',
    ios: { bundleIdentifier: 'com.example.app' },
  });
  const saved = process.env.SC_WIDGET_EXTENSION;
  afterEach(() => {
    if (saved === undefined) delete process.env.SC_WIDGET_EXTENSION;
    else process.env.SC_WIDGET_EXTENSION = saved;
  });

  it('adds nothing unless it is asked for: an unfinished widget must not ship', () => {
    delete process.env.SC_WIDGET_EXTENSION;
    const config = withFriendsWidgetExtension(base());
    expect(config.extra).toBeUndefined();
  });

  it('joins the one App Group the push extension is in, as a second extension', () => {
    process.env.SC_WIDGET_EXTENSION = '1';
    const config = withFriendsWidgetExtension(withLocationPushExtension(base()));
    expect(config.extra.eas.build.experimental.ios.appExtensions).toEqual([
      {
        targetName: 'LocationPush',
        bundleIdentifier: 'com.example.app.LocationPush',
        entitlements: { 'com.apple.security.application-groups': ['group.com.example.app'] },
      },
      {
        targetName: 'FriendsWidget',
        bundleIdentifier: 'com.example.app.FriendsWidget',
        entitlements: { 'com.apple.security.application-groups': ['group.com.example.app'] },
      },
    ]);
  });
});
