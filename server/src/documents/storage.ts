import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function getUserFilesDir(filesDir: string, userId: number): string {
  return path.join(filesDir, String(userId));
}

export function writeUserFile(
  filesDir: string,
  userId: number,
  ext: string,
  buffer: Buffer
): string {
  const dir = getUserFilesDir(filesDir, userId);
  fs.mkdirSync(dir, { recursive: true });
  const storageKey = `${crypto.randomUUID()}${ext}`;
  const fullPath = path.join(dir, storageKey);
  fs.writeFileSync(fullPath, buffer);
  return storageKey;
}

export function resolveUserFilePath(
  filesDir: string,
  userId: number,
  storageKey: string
): string | null {
  if (
    !storageKey ||
    storageKey.includes('/') ||
    storageKey.includes('\\') ||
    storageKey.includes('..') ||
    path.basename(storageKey) !== storageKey ||
    !/^[0-9a-f-]+\.(pdf|docx|txt|md)$/i.test(storageKey)
  ) {
    return null;
  }
  const dir = path.resolve(getUserFilesDir(filesDir, userId));
  const fullPath = path.resolve(dir, storageKey);
  if (!fullPath.startsWith(dir + path.sep)) {
    return null;
  }
  return fullPath;
}

export function deleteUserFile(filesDir: string, userId: number, storageKey: string): void {
  const fullPath = resolveUserFilePath(filesDir, userId, storageKey);
  if (fullPath && fs.existsSync(fullPath)) {
    fs.rmSync(fullPath, { force: true });
  }
}

export function deleteAllUserFiles(filesDir: string, userId: number): void {
  const dir = getUserFilesDir(filesDir, userId);
  if (fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
