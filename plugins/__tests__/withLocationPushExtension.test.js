const fs = require('fs');
const os = require('os');
const path = require('path');
const { compileModsAsync } = require('@expo/config-plugins/build/plugins/mod-compiler');
const withLocationPushExtension = require('../withLocationPushExtension');

describe('withLocationPushExtension', () => {
  const base = () => ({
    name: 'streetCryptid',
    slug: 'streetcryptid',
    version: '1.2.3',
    ios: { bundleIdentifier: 'com.example.app' },
  });

  it('tells EAS about the second bundle id and its App Group', () => {
    const config = withLocationPushExtension(base());
    expect(config.extra.eas.build.experimental.ios.appExtensions).toEqual([
      {
        targetName: 'LocationPush',
        bundleIdentifier: 'com.example.app.LocationPush',
        entitlements: { 'com.apple.security.application-groups': ['group.com.example.app'] },
      },
    ]);
    // Applying it twice (a config evaluated more than once) does not list it twice.
    const again = withLocationPushExtension(config);
    expect(again.extra.eas.build.experimental.ios.appExtensions).toHaveLength(1);
  });

  it('keeps an extension another plugin declared', () => {
    const config = base();
    config.extra = {
      eas: { build: { experimental: { ios: { appExtensions: [{ targetName: 'Other' }] } } } },
    };
    const names = withLocationPushExtension(
      config
    ).extra.eas.build.experimental.ios.appExtensions.map((e) => e.targetName);
    expect(names).toEqual(['Other', 'LocationPush']);
  });
});
