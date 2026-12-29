/**
 * Build the widget map renderer's bundle: the app's own map raster, for the bare Hermes
 * runtime a home screen widget draws its maps on (`src/features/map/widget/entry.ts`,
 * `modules/iroh-location/cpp/widget-map`).
 *
 *   bun scripts/build-widget-map.ts --out <file.hbc> [--hermesc <path>] [--keep-js]
 *
 * The output is Hermes bytecode, and bytecode only loads in the Hermes version that
 * compiled it, so the compiler must be the one the app's Hermes ships with. A native build
 * passes its own (`--hermesc`); otherwise it is React Native's `hermes-compiler` package,
 * which is what the app's JavaScript is compiled with. Run through
 * `scripts/build-widget-map.sh`, which a native build calls; nothing built here is committed.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Everything under `scripts/` is type-checked without Bun's types, so the one Bun API used
// here is declared by hand (as `shot-server.ts` avoids `Bun.serve`).
type Resolver = {
  onResolve(match: { filter: RegExp }, resolve: () => { path: string }): void;
};
declare const Bun: {
  build(options: {
    entrypoints: string[];
    root: string;
    target: 'browser';
    format: 'iife';
    minify: boolean;
    define: Record<string, string>;
    plugins: { name: string; setup(build: Resolver): void }[];
  }): Promise<{ success: boolean; outputs: { text(): Promise<string> }[]; logs: unknown[] }>;
};

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const value = (name: string): string | undefined => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
};

const out = value('--out');
if (!out) {
  console.error('usage: bun scripts/build-widget-map.ts --out <file.hbc> [--hermesc <path>]');
  process.exit(2);
}
const outFile = resolve(out);
const jsFile = outFile.replace(/\.hbc$/, '') + '.js';

function defaultHermesc(): string {
  const dir = { darwin: 'osx-bin', linux: 'linux64-bin', win32: 'win64-bin' }[
    process.platform as 'darwin' | 'linux' | 'win32'
  ];
  const name = process.platform === 'win32' ? 'hermesc.exe' : 'hermesc';
  return resolve(repo, 'node_modules/hermes-compiler/hermesc', dir ?? 'osx-bin', name);
}
const hermesc = resolve(value('--hermesc') ?? defaultHermesc());
if (!existsSync(hermesc)) {
  console.error(`build-widget-map: no Hermes compiler at ${hermesc}`);
  process.exit(1);
}

const result = await Bun.build({
  entrypoints: [resolve(repo, 'src/features/map/widget/entry.ts')],
  root: repo,
  target: 'browser',
  format: 'iife',
  minify: false,
  define: { __DEV__: 'false' },
  plugins: [
    {
      // The one module that cannot come along: RN Skia's package entry is React Native.
      // The renderer's stand-in hands out the same JSI object (`widget/skia.ts`).
      name: 'widget-map-skia',
      setup(build) {
        build.onResolve({ filter: /^@shopify\/react-native-skia$/ }, () => ({
          path: resolve(repo, 'src/features/map/widget/skia.ts'),
        }));
      },
    },
  ],
});
if (!result.success || result.outputs.length !== 1) {
  for (const log of result.logs) console.error(log);
  console.error('build-widget-map: the bundle did not build');
  process.exit(1);
}
const source = await result.outputs[0].text();
// React Native and its world must not have been pulled in: the runtime has none of it,
// and a widget process has no memory to spare for it.
for (const banned of ['node_modules/react-native/', 'node_modules/react/', 'h3-js', 'expo-']) {
  if (source.includes(banned)) {
    console.error(`build-widget-map: the bundle reaches into ${banned}`);
    process.exit(1);
  }
}
mkdirSync(dirname(outFile), { recursive: true });
writeFileSync(jsFile, source);
const compiled = spawnSync(hermesc, ['-O', '-emit-binary', '-out', outFile, jsFile], {
  stdio: 'inherit',
});
if (compiled.status !== 0) {
  console.error('build-widget-map: hermesc failed');
  process.exit(1);
}
if (!args.includes('--keep-js')) rmSync(jsFile);
console.log(`build-widget-map: ${outFile} (${statSync(outFile).size} bytes of bytecode)`);
