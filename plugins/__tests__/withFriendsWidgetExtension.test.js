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

describe('the widget target and its maps', () => {
  const fs = require('fs');
  const path = require('path');
  const repo = path.join(__dirname, '..', '..');

  // The maps are drawn by the Rust core the target already links (`drawWidgetMap`). The
  // target carried a Hermes runtime, React Native Skia and a compiled bundle of the app's
  // map code until the renderer moved into the core; none of it may come back.
  it('adds nothing to the target beyond the Swift and the Rust library', () => {
    const plugin = fs.readFileSync(
      path.join(repo, 'plugins', 'withFriendsWidgetExtension.js'),
      'utf8'
    );
    expect(plugin).not.toMatch(/customize|hermesvm|libskia|\.hbc|shellScript|SEARCH_PATHS/);
    expect(withFriendsWidgetExtension.addMapRenderer).toBeUndefined();
  });

  it('draws with the core, and with nothing else', () => {
    const swift = fs.readFileSync(
      path.join(repo, 'modules', 'iroh-location', 'ios', 'widget', 'FriendsWidget.swift'),
      'utf8'
    );
    expect(swift).toMatch(/drawWidgetMap\(/);
    expect(swift).not.toMatch(/SCWidgetMapRenderer|bytecode/);
    expect(fs.existsSync(path.join(repo, 'modules', 'iroh-location', 'cpp', 'widget-map'))).toBe(
      false
    );
  });
});
