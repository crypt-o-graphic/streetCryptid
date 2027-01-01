import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { BUILT_IN_MAP_COLOR_SCHEMES, DEFAULT_MAP_COLOR_SCHEME_ID } from '../map-color-schemes';

/**
 * The map renderer (`modules/iroh-location/map-render`) draws a widget placed before the
 * app was next opened with the default scheme, and carries its palettes as a file. This
 * holds the file to the scheme: change the scheme and the test names the file to rewrite.
 */
describe('the renderer’s built-in palette', () => {
  it('is the default colour scheme', () => {
    const file = join(
      __dirname,
      '../../../../../modules/iroh-location/map-render/src/default_palette.json'
    );
    const scheme = BUILT_IN_MAP_COLOR_SCHEMES.find((s) => s.id === DEFAULT_MAP_COLOR_SCHEME_ID);
    expect(scheme).toBeDefined();
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(
      JSON.parse(JSON.stringify({ light: scheme?.light, dark: scheme?.dark }))
    );
  });
});
