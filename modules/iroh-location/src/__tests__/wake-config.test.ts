import { getWakeConfig } from '../wake-config';

describe('getWakeConfig', () => {
  afterEach(() => {
    delete process.env.EXPO_PUBLIC_WAKE_URL;
    delete process.env.EXPO_PUBLIC_WAKE_PSK;
  });

  it('is null when the build names no wake service', () => {
    expect(getWakeConfig()).toBeNull();
    process.env.EXPO_PUBLIC_WAKE_URL = '  ';
    expect(getWakeConfig()).toBeNull();
  });

  it('trims the URL and treats the key as optional', () => {
    process.env.EXPO_PUBLIC_WAKE_URL = ' https://wake.example.com/ ';
    expect(getWakeConfig()).toEqual({ baseUrl: 'https://wake.example.com', psk: '' });
    process.env.EXPO_PUBLIC_WAKE_PSK = ' key ';
    expect(getWakeConfig()).toEqual({ baseUrl: 'https://wake.example.com', psk: 'key' });
  });
});
