import * as fs from 'node:fs';
import * as path from 'node:path';
import { asSpelledFrom } from './conanCli';

/**
 * For a workspace whose packages build separately: the file in which Conan lists the presets that
 * one install generated for one package. The extension sets `tools.cmake.cmaketoolchain:user_presets`
 * to `.vscode-conan/presets-<profile>.json`. Conan then writes that file in each package folder, with
 * an include of the package's CMakePresets.json for the profile. CMake Tools does not read the file,
 * so it does not reload when Conan writes it. The extension deletes the files before each install, so
 * a file that is there after the install comes from that install.
 */

/** The folder, in each package folder, of the files that Conan writes. */
export const PRESETS_LIST_FOLDER = '.vscode-conan';

/** The value of `tools.cmake.cmaketoolchain:user_presets` for a host profile. Conan resolves it against each package folder. */
export function presetsListConfValue(hostProfile: string): string {
  return `${PRESETS_LIST_FOLDER}/presets-${safeName(hostProfile)}.json`;
}

export function presetsListPath(packageFolder: string, hostProfile: string): string {
  return path.join(packageFolder, PRESETS_LIST_FOLDER, `presets-${safeName(hostProfile)}.json`);
}

/**
 * Deletes the file of each package for the profile, so that an old file cannot give an incorrect
 * result. Also writes a .gitignore in each .vscode-conan folder, so that Git ignores the files.
 */
export function preparePresetsLists(packageFolders: readonly string[], hostProfile: string): void {
  for (const folder of packageFolders) {
    try {
      const file = presetsListPath(folder, hostProfile);
      fs.rmSync(file, { force: true });
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const gitignore = path.join(path.dirname(file), '.gitignore');
      if (!fs.existsSync(gitignore)) {
        fs.writeFileSync(gitignore, '# Written by Conan for CMake Tools. Conan writes the files in this folder at each install.\n*\n');
      }
    } catch {
      // The install reports the folder's problem, if it has one.
    }
  }
}

/**
 * The presets files that the package's file includes, as full paths spelled through the package
 * folder as given. Empty if the install generated no presets for the package (for example, its
 * conanfile does not use CMakeToolchain).
 */
export function readPresetsList(packageFolder: string, hostProfile: string): string[] {
  const file = presetsListPath(packageFolder, hostProfile);
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }

  // Conan writes an absolute include through the folder's real path (see asSpelledFrom).
  return parsePresetsListIncludes(text, path.dirname(file)).map(include => asSpelledFrom(packageFolder, include));
}

/** Reads the "include" list of Conan's file. Each relative path is relative to `folder`. */
export function parsePresetsListIncludes(json: string, folder: string): string[] {
  let includes: unknown;
  try {
    includes = JSON.parse(json)?.include;
  } catch {
    return [];
  }

  return (Array.isArray(includes) ? includes : [])
    .filter((include): include is string => typeof include === 'string' && include !== '')
    .map(include => path.resolve(folder, include));
}

/** The profile name with each character that is not safe in a file name changed to '_'. */
export function safeName(profile: string): string {
  return profile.replace(/[^\p{L}\p{N}._-]/gu, '_');
}
