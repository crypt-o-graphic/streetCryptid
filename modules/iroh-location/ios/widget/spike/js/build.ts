// Bundles entry.ts for bare Hermes: the app's sources by absolute path, with
// '@shopify/react-native-skia' and render/offscreen swapped for the shims.
import { resolve } from 'node:path';
const HERE = resolve(import.meta.dir, '..');
const REPO = '/Users/june/enterprise/streetCryptid/.claude/worktrees/peaceful-chatterjee-cdc145';
const seen = new Set<string>();
const result = await Bun.build({
  entrypoints: [`${HERE}/js/${process.argv[2] ?? 'entry'}.ts`],
  outdir: `${HERE}/out`,
  naming: `${process.argv[2] === 'entry-ref' ? 'bundle-ref' : process.argv[2] === 'entry-widget' ? 'bundle-widget' : 'bundle'}.js`,
  target: 'browser',
  format: 'iife',
  minify: false,
  define: { __DEV__: 'false' },
  plugins: [
    {
      name: 'spike-alias',
      setup(build) {
        build.onResolve({ filter: /^@shopify\/react-native-skia$/ }, () => ({
          path: `${HERE}/shims/rn-skia.ts`,
        }));
        build.onResolve({ filter: /^@app\// }, (a) => ({
          path: Bun.resolveSync(`${REPO}/src/${a.path.slice(5)}`, REPO),
        }));
        build.onResolve({ filter: /^@\// }, (a) => ({
          path: Bun.resolveSync(`${REPO}/src/${a.path.slice(2)}`, REPO),
        }));
        build.onResolve({ filter: /^\.\/offscreen$/ }, (a) =>
          a.importer.includes('/src/features/map/render/')
            ? { path: `${HERE}/shims/offscreen.ts` }
            : undefined
        );
        build.onLoad({ filter: /\.(ts|tsx|js)$/ }, (a) => {
          seen.add(a.path);
          return undefined;
        });
      },
    },
  ],
});
if (!result.success) {
  for (const l of result.logs) console.error(l);
  process.exit(1);
}
if (!process.argv[2] || process.argv[2] === 'entry') await Bun.write(`${HERE}/out/bundle-modules.txt`, [...seen].sort().join('\n') + '\n');
console.log(`bundle.js ${result.outputs[0].size} bytes, ${seen.size} modules`);
