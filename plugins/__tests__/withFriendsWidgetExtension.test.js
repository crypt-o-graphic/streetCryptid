const withLocationPushExtension = require('../withLocationPushExtension');
const withFriendsWidgetExtension = require('../withFriendsWidgetExtension');

describe('withFriendsWidgetExtension', () => {
  const base = () => ({
    name: 'streetCryptid',
    slug: 'streetcryptid',
    version: '1.2.3',
    ios: { bundleIdentifier: 'com.example.app' },
  });
  it('joins the one App Group the push extension is in, as a second extension', () => {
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
