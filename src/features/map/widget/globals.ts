/**
 * The globals the app's modules expect and a bare Hermes runtime does not have. Imported
 * first by `./entry`, because modules read some of these as they load.
 */
interface Host {
  log(line: string): void;
}

const scope = globalThis as unknown as {
  __scWidgetHost?: Host;
  console?: unknown;
  process?: unknown;
  TextDecoder?: unknown;
};

const text = (values: unknown[]): string =>
  values
    .map((value) =>
      typeof value === 'string'
        ? value
        : value instanceof Error
          ? `${value.message}\n${value.stack ?? ''}`
          : JSON.stringify(value)
    )
    .join(' ');
const say =
  (prefix: string) =>
  (...values: unknown[]) =>
    scope.__scWidgetHost?.log(prefix + text(values));
scope.console = {
  log: say(''),
  info: say(''),
  debug: say(''),
  warn: say('[warn] '),
  error: say('[error] '),
};
scope.process ??= { env: {} };
// The tile reader decodes its string table with TextDecoder (`tiles/scg1.ts`), which a
// bare Hermes may not have. UTF-8 is all it is asked for.
scope.TextDecoder ??= class {
  decode(bytes: Uint8Array): string {
    let out = '';
    for (let i = 0; i < bytes.length;) {
      const b = bytes[i++];
      let point = b;
      if (b >= 0xf0) {
        point =
          ((b & 7) << 18) |
          ((bytes[i++] & 63) << 12) |
          ((bytes[i++] & 63) << 6) |
          (bytes[i++] & 63);
      } else if (b >= 0xe0) {
        point = ((b & 15) << 12) | ((bytes[i++] & 63) << 6) | (bytes[i++] & 63);
      } else if (b >= 0xc0) {
        point = ((b & 31) << 6) | (bytes[i++] & 63);
      }
      out += String.fromCodePoint(point);
    }
    return out;
  }
};

export {};
