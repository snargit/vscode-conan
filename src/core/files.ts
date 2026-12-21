import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * Writes `content` unless the file already holds exactly that text, replacing the file in a
 * single step. CMake Tools watches the files written here, so a partial write or an identical
 * rewrite would each trigger a pointless reload.
 *
 * @returns true if the file was written.
 */
export function writeFileIfChanged(filePath: string, content: string): boolean {
  if (fs.existsSync(filePath) && fs.readFileSync(filePath, 'utf8') === content) {
    return false;
  }

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temp = `${filePath}.vscode-conan.tmp`;
  fs.writeFileSync(temp, content, 'utf8');
  fs.renameSync(temp, filePath);
  return true;
}

/**
 * The total size in bytes of the files in `folder` and its subfolders. Links are not followed, so a
 * file outside the folder is not counted. Undefined if the folder does not exist.
 */
export async function folderSize(folder: string, signal?: AbortSignal): Promise<number | undefined> {
  try {
    if (!(await fs.promises.lstat(folder)).isDirectory()) {
      return undefined;
    }
  } catch {
    return undefined;
  }

  let total = 0;
  const pending = [folder];
  while (pending.length > 0) {
    signal?.throwIfAborted();
    const current = pending.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const file = path.join(current, entry.name);
      if (entry.isDirectory()) {
        pending.push(file);
      } else if (entry.isFile()) {
        try {
          total += (await fs.promises.lstat(file)).size;
        } catch {
          // The file was deleted while it was counted.
        }
      }
    }
  }
  return total;
}
