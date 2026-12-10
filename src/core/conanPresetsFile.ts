import * as fs from 'node:fs';
import * as path from 'node:path';
import { asSpelledFrom } from './conanCli';
import { writeFileIfChanged } from './files';

/**
 * Rewrites each configure preset's `toolchainFile` in a Conan-generated CMakePresets.json as
 * `${sourceDir}/...` when it lies under `sourceDirectory`. Since 2.3 Conan writes it relative to the
 * build folder, and CMake caches that relative value, so CMake reports the toolchain file as changed
 * on every reconfigure (and CMake before 4.5 warns that CMAKE_TOOLCHAIN_FILE was unused). The macro
 * expands to the same absolute path each time and keeps the file free of absolute paths. Paths
 * outside the source folder, or that already use a macro, are left alone.
 *
 * @returns true if the file changed.
 */
export function anchorToolchainFiles(presetsFile: string, sourceDirectory: string): boolean {
  let document: { configurePresets?: unknown };
  try {
    document = JSON.parse(fs.readFileSync(presetsFile, 'utf8'));
  } catch {
    return false;
  }

  if (!Array.isArray(document?.configurePresets)) {
    return false;
  }

  let changed = false;
  for (const preset of document.configurePresets) {
    if (typeof preset !== 'object' || preset === null) {
      continue;
    }

    const anchored = anchorToolchainFile(preset.toolchainFile, preset.binaryDir, sourceDirectory);
    if (anchored !== undefined) {
      preset.toolchainFile = anchored;
      changed = true;
    }
  }

  // Conan's own four-space indentation, so the file still reads like Conan's output.
  return changed && writeFileIfChanged(presetsFile, JSON.stringify(document, null, 4) + '\n');
}

/** The `${sourceDir}` form of a preset's toolchain file, or undefined to leave it as it is. */
export function anchorToolchainFile(toolchainFile: unknown, binaryDir: unknown, sourceDirectory: string): string | undefined {
  if (typeof toolchainFile !== 'string' || toolchainFile === '' || toolchainFile.includes('$')) {
    return undefined;
  }

  const root = path.resolve(sourceDirectory);
  let full: string;
  if (path.isAbsolute(toolchainFile)) {
    full = path.resolve(toolchainFile);
  } else {
    // CMake resolves a relative toolchainFile against the build folder (binaryDir), which is itself
    // relative to the source folder if it isn't absolute.
    if (typeof binaryDir !== 'string' || binaryDir === '' || binaryDir.includes('$')) {
      return undefined;
    }
    full = path.resolve(root, binaryDir, toolchainFile);
  }

  // Conan writes an absolute binaryDir through the source folder's real path (see asSpelledFrom).
  full = asSpelledFrom(root, full);
  const relative = path.relative(root, full);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    return undefined;
  }

  return '${sourceDir}/' + relative.split(path.sep).join('/');
}
