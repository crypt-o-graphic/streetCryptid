// Globals the app's modules expect from React Native's runtime.
const g = globalThis as any;
const h = g.__h;
const fmt = (a: unknown[]) =>
  a.map((v) => (typeof v === 'string' ? v : v instanceof Error ? `${v.message}\n${v.stack}` : JSON.stringify(v))).join(' ');
g.console = {
  log: (...a: unknown[]) => h.log(fmt(a)),
  info: (...a: unknown[]) => h.log(fmt(a)),
  debug: (...a: unknown[]) => h.log(fmt(a)),
  warn: (...a: unknown[]) => h.log('[warn] ' + fmt(a)),
  error: (...a: unknown[]) => h.log('[error] ' + fmt(a)),
};
g.process = g.process ?? { env: {} };
g.__DEV__ = false;
g.__spikeShims = [];
if (typeof g.TextDecoder === 'undefined') {
  g.__spikeShims.push('TextDecoder polyfill (UTF-8 only)');
  g.TextDecoder = class {
    decode(bytes: Uint8Array): string {
      let out = '';
      for (let i = 0; i < bytes.length; ) {
        const b = bytes[i++];
        let cp = b;
        if (b >= 0xf0) cp = ((b & 7) << 18) | ((bytes[i++] & 63) << 12) | ((bytes[i++] & 63) << 6) | (bytes[i++] & 63);
        else if (b >= 0xe0) cp = ((b & 15) << 12) | ((bytes[i++] & 63) << 6) | (bytes[i++] & 63);
        else if (b >= 0xc0) cp = ((b & 31) << 6) | (bytes[i++] & 63);
        out += String.fromCodePoint(cp);
      }
      return out;
    }
  };
}
export {};
