/**
 * A silent push reaches the app only if the build declares both of these, and a build missing one
 * says nothing: iOS just never delivers. `PushWake.swift` is the other half.
 */
import { readFileSync } from 'fs';
import path from 'path';

const { expo } = JSON.parse(
  readFileSync(path.resolve(__dirname, '../../../../app.json'), 'utf8')
) as { expo: { ios: { infoPlist: Record<string, unknown>; entitlements: object } } };

it('declares the background mode and the push entitlement', () => {
  expect(expo.ios.infoPlist.UIBackgroundModes).toContain('remote-notification');
  expect(expo.ios.entitlements).toHaveProperty('aps-environment');
});
