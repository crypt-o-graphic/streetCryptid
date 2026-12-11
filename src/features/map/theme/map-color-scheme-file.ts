/**
 * Hand a map colour scheme's JSON to the system share sheet as a `.json` file.
 *
 * Same shape as `exploration-backup-file.ts`: lazy-required native modules, so web and any build
 * without them resolve `false` instead of crashing settings, and the file lives in the CACHE
 * directory (never captured by Android Auto Backup) only long enough for the share to read it.
 */

type FileHandle = {
  readonly uri: string;
  create(options?: { overwrite?: boolean }): void;
  /** Async since SDK 58. */
  write(content: string): Promise<void>;
};

type DirectoryHandle = {
  list(): { name?: string; delete(): void }[];
};

type FileSystemModule = {
  Paths: { cache: DirectoryHandle };
  File: new (...uris: unknown[]) => FileHandle;
};

type SharingModule = {
  isAvailableAsync(): Promise<boolean>;
  shareAsync(
    url: string,
    options?: { mimeType?: string; dialogTitle?: string; UTI?: string }
  ): Promise<void>;
};

const FILE_PREFIX = 'streetcryptid-map-colors-';

function loadFileSystem(): FileSystemModule | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- lazy native load, same pattern as exploration-backup-file.ts
    return require('expo-file-system') as FileSystemModule;
  } catch {
    return null;
  }
}

function loadSharing(): SharingModule | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- lazy native load, same pattern as exploration-backup-file.ts
    return require('expo-sharing') as SharingModule;
  } catch {
    return null;
  }
}

export function mapColorSchemeFileName(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return `${FILE_PREFIX}${slug || 'palette'}.json`;
}

/** Resolves false when this build cannot share files (web / missing native module). */
export async function shareMapColorScheme(name: string, json: string): Promise<boolean> {
  const fs = loadFileSystem();
  const sharing = loadSharing();
  if (!fs || !sharing) return false;
  if (!(await sharing.isAvailableAsync())) return false;

  // Earlier exports are cleared here rather than after sharing: Android's receiver reads the
  // content URI after shareAsync() resolves.
  try {
    for (const entry of fs.Paths.cache.list()) {
      if (entry.name?.startsWith(FILE_PREFIX)) entry.delete();
    }
  } catch {
    // Best-effort cleanup.
  }

  const file = new fs.File(fs.Paths.cache, mapColorSchemeFileName(name));
  file.create({ overwrite: true });
  await file.write(json);
  await sharing.shareAsync(file.uri, {
    mimeType: 'application/json',
    UTI: 'public.json',
    dialogTitle: `Export ${name} map colors`,
  });
  return true;
}
