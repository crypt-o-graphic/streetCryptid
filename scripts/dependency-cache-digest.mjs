#!/usr/bin/env node
/**
 * Prints a digest of `package.json` and `app.json` with the app's version left out, for the keys of
 * the CI caches that hold downloaded native dependencies (.github/actions/eas-local-build-setup).
 *
 * Both files decide what CocoaPods and Gradle download, so both belong in those keys. But every
 * release rewrites the version in each of them and nothing else (`scripts/apply-version.sh`), and
 * hashing the files whole gave every release a new key: another 1 GB Gradle entry with the same
 * downloads in it. By 2027-01-02 the repository held 10.8 GB of caches against GitHub's 10 GB
 * limit, and the Cargo entries the builds need most were gone before the next build could use them.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (name) => JSON.parse(readFileSync(join(repoRoot, name), 'utf8'));

const packageJson = readJson('package.json');
const appJson = readJson('app.json');
delete packageJson.version;
delete appJson.expo.version;

process.stdout.write(
  `${createHash('sha256')
    .update(JSON.stringify([packageJson, appJson]))
    .digest('hex')}\n`
);
