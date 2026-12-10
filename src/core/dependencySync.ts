import * as fs from 'node:fs';
import * as path from 'node:path';
import { CMakeUsage } from './cmakeUsage';
import { compareVersions, ConanCli, ConanVersion, formatVersion, pathKey, ProfileInstallResult, uniquePaths } from './conanCli';
import { anchorToolchainFiles } from './conanPresetsFile';
import { ConanProject, isWorkspace } from './conanProject';
import { computeInstallFingerprint, ResolvedConanInputs } from './fingerprint';
import { FolderStateStore } from './settings';
import {
  canWriteUserPresets,
  readConfigurePresetNames,
  readUserPresetsIncludes,
  relativePath,
  userPresetsPath,
  writeUserPresets,
} from './userPresetsFile';

export type SyncOutcome =
  /** The last install is still current; nothing ran. */
  | 'upToDate'
  /** Every profile installed and CMakeUserPresets.json is current. */
  | 'installed'
  /** At least one profile failed; presets were published for the ones that succeeded. */
  | 'partiallyFailed'
  /** A hand-written CMakeUserPresets.json is in the way; nothing ran. */
  | 'userPresetsNotOwned'
  /** The project is a workspace and Conan is older than MINIMUM_WORKSPACE_CONAN_VERSION; nothing ran. */
  | 'conanTooOld';

export interface SyncResult {
  readonly outcome: SyncOutcome;
  readonly profiles: readonly ProfileInstallResult[];
  /** Configure presets now available through CMakeUserPresets.json, in profile order, each once. */
  readonly configurePresetNames: readonly string[];
  /** For 'conanTooOld', the Conan version found, if it could be read. */
  readonly conanVersion?: ConanVersion;
}

/**
 * The first Conan with workspaces on by default (experimental, no longer behind
 * CONAN_WORKSPACE_ENABLE), whose `workspace super-install` and `workspace install` are used.
 */
export const MINIMUM_WORKSPACE_CONAN_VERSION: ConanVersion = { major: 2, minor: 35, patch: 0 };

/** Whether this Conan version (undefined if unknown) can install a workspace. */
export function supportsWorkspaces(version: ConanVersion | undefined): boolean {
  return version !== undefined && compareVersions(version, MINIMUM_WORKSPACE_CONAN_VERSION) >= 0;
}

/**
 * The folders whose CMakeUserPresets.json this extension manages: the project's own, or for a
 * workspace whose packages build separately, the packages it published presets for in the last
 * install, dependencies first.
 */
export function presetFolders(project: ConanProject, store: FolderStateStore): string[] {
  if (project.kind !== 'workspacePerPackage') {
    return [project.rootDirectory];
  }

  return (store.load(project.rootDirectory).packagePresets ?? [])
    .map(folder => path.resolve(project.rootDirectory, folder));
}

/** The configure presets CMake Tools has from presetFolders(), each name once. */
export function currentConfigurePresetNames(project: ConanProject, store: FolderStateStore): string[] {
  const names = presetFolders(project, store).flatMap(folder => safeIncludes(folder).flatMap(readConfigurePresetNames));
  return [...new Set(names)];
}

/** What Conan reports for the project's fingerprint; undefined if a selected profile can't be resolved. */
async function resolveInputs(
  project: ConanProject,
  store: FolderStateStore,
  cli: ConanCli,
  signal?: AbortSignal,
): Promise<ResolvedConanInputs | undefined> {
  const state = store.load(project.rootDirectory);
  try {
    const home = await cli.configHome(signal);
    const profiles: string[] = [];
    for (const host of state.hostProfiles) {
      profiles.push(await cli.showProfiles(host, state.buildProfile, signal));
    }
    const workspacePackageFolders = isWorkspace(project) ? await cli.workspacePackageFolders(signal) : undefined;
    return { home, profiles, workspacePackageFolders };
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      throw error;
    }
    return undefined;
  }
}

/**
 * The fingerprint of the folder's current Conan inputs, or undefined if a selected profile can't
 * be resolved (e.g. it was deleted), which callers treat as out of date.
 */
export async function currentInstallFingerprint(
  project: ConanProject,
  store: FolderStateStore,
  cli: ConanCli,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const state = store.load(project.rootDirectory);
  const resolved = await resolveInputs(project, store, cli, signal);
  return resolved && computeInstallFingerprint(project, state.hostProfiles, state.buildProfile, resolved);
}

/**
 * True if the last successful install still matches the conanfile, conan.lock, conandata.yml and
 * the Conan home and selected profiles as Conan resolves them now. Runs 'conan config home' and
 * 'conan profile show' (once per host profile), and for a workspace 'conan workspace info', so
 * `cli` should run in the project folder.
 */
export async function isUpToDate(project: ConanProject, store: FolderStateStore, cli: ConanCli, signal?: AbortSignal): Promise<boolean> {
  const state = store.load(project.rootDirectory);
  const folders = presetFolders(project, store);
  const hasPresets = (folder: string) => {
    const includes = safeIncludes(folder);
    return includes.length > 0 && includes.every(file => fs.existsSync(file));
  };
  if (!state.installFingerprint || folders.length === 0 || !folders.every(hasPresets)) {
    return false;
  }

  return state.installFingerprint === await currentInstallFingerprint(project, store, cli, signal);
}

/**
 * Brings a project's Conan dependencies up to date for the profiles in its saved state.
 * CMakeUserPresets.json is written once at the end, so CMake Tools reloads once. Keeping CMake
 * Tools from configuring in the meantime is the caller's job (see cmakeTools.ts), as is pointing
 * cmake.sourceDirectory at a workspace's packages.
 */
export async function syncDependencies(
  project: ConanProject,
  store: FolderStateStore,
  cli: ConanCli,
  options: { force: boolean; onLine: (line: string) => void; signal?: AbortSignal },
): Promise<SyncResult> {
  const directory = project.rootDirectory;
  const { onLine, signal } = options;
  const perPackage = project.kind === 'workspacePerPackage';

  if (!options.force && await isUpToDate(project, store, cli, signal)) {
    return { outcome: 'upToDate', profiles: [], configurePresetNames: currentConfigurePresetNames(project, store) };
  }

  if (isWorkspace(project)) {
    const version = await cli.version(signal);
    if (!supportsWorkspaces(version)) {
      onLine(`This folder is a Conan workspace, which needs Conan ${formatVersion(MINIMUM_WORKSPACE_CONAN_VERSION)} or later; `
        + `this is Conan ${version ? formatVersion(version) : 'of an unknown version'}. Upgrade it (e.g. pip install -U conan), `
        + 'then install again.');
      return { outcome: 'conanTooOld', profiles: [], configurePresetNames: [], conanVersion: version };
    }
  }

  // Fingerprint the inputs before installing: if they change during the install, the saved
  // fingerprint no longer matches them and the next check reports the install as out of date.
  const state = store.load(directory);
  const resolved = await resolveInputs(project, store, cli, signal);
  const fingerprint = resolved && computeInstallFingerprint(project, state.hostProfiles, state.buildProfile, resolved);
  const packages = resolved?.workspacePackageFolders ?? [];

  const notOwned = (perPackage ? packages : [directory]).find(folder => !canWriteUserPresets(folder));
  if (notOwned !== undefined) {
    onLine(`${userPresetsPath(notOwned)} wasn't generated by Conan, so it won't be overwritten. `
      + 'Delete or rename it to let this extension manage it.');
    return { outcome: 'userPresetsNotOwned', profiles: [], configurePresetNames: [] };
  }

  const command = project.kind === 'workspace' ? 'conan workspace super-install'
    : perPackage ? 'conan workspace install' : 'conan install';
  const results: ProfileInstallResult[] = [];

  // Sequential on purpose: concurrent installs into the same Conan cache aren't safe.
  for (const profile of state.hostProfiles) {
    signal?.throwIfAborted();
    onLine(`========== ${command}: profile '${profile}' ==========`);
    results.push(await cli.install(
      { projectDirectory: directory, hostProfile: profile, buildProfile: state.buildProfile, kind: project.kind },
      onLine,
      signal));
  }

  for (const result of results) {
    if (result.exitCode === 0 && !result.presetsFiles.some(file => fs.existsSync(file))) {
      onLine(perPackage
        ? `Warning: profile '${result.profile}' produced no CMakePresets.json for any package. `
          + "Do the packages' conanfiles use the CMakeToolchain generator?"
        : `Warning: profile '${result.profile}' produced no CMakePresets.json. `
          + 'Does the conanfile use the CMakeToolchain generator?');
    }
  }

  const allSucceeded = results.every(r => r.exitCode === 0);
  const succeededPresets = results
    .filter(r => r.exitCode === 0)
    .flatMap(r => r.presetsFiles)
    .filter(file => fs.existsSync(file));

  if (perPackage) {
    await publishPackagePresets(project, store, packages, succeededPresets, allSucceeded, onLine);
  } else {
    for (const file of succeededPresets) {
      anchorToolchainFiles(file, directory);
    }

    // Keep the presets of failed profiles from their last good install rather than dropping them.
    const presets = allSucceeded
      ? uniquePaths(succeededPresets)
      : uniquePaths([...safeIncludes(directory).filter(file => fs.existsSync(file)), ...succeededPresets]);
    writeUserPresets(directory, presets);
  }

  const latest = store.load(directory);
  latest.installFingerprint = allSucceeded ? fingerprint : undefined;
  latest.cmakeUsage = rememberCMakeUsage(latest.cmakeUsage, state.hostProfiles, results);
  if (!perPackage) {
    // The folder may have been a workspace without a root CMakeLists.txt before.
    delete latest.packagePresets;
  }
  await store.save(directory, latest);

  return {
    outcome: allSucceeded ? 'installed' : 'partiallyFailed',
    profiles: results,
    configurePresetNames: currentConfigurePresetNames(project, store),
  };
}

/**
 * For a workspace whose packages build separately: writes each package's CMakeUserPresets.json and
 * remembers the packages in install order (dependencies first). Conan logs each package's presets
 * in that order.
 */
async function publishPackagePresets(
  project: ConanProject,
  store: FolderStateStore,
  packages: readonly string[],
  succeededPresets: readonly string[],
  allSucceeded: boolean,
  onLine: (line: string) => void,
): Promise<void> {
  const directory = project.rootDirectory;
  const presets = new Map<string, { folder: string; files: string[] }>();
  const add = (folder: string, file: string) => {
    const key = pathKey(folder);
    let entry = presets.get(key);
    if (!entry) {
      entry = { folder, files: [] };
      presets.set(key, entry);
    }
    if (!entry.files.some(existing => pathKey(existing) === pathKey(file))) {
      entry.files.push(file);
    }
  };

  if (!allSucceeded) {
    // Keep the presets of failed profiles from their last good install rather than dropping them.
    for (const folder of presetFolders(project, store)) {
      for (const file of safeIncludes(folder).filter(file => fs.existsSync(file))) {
        add(folder, file);
      }
    }
  }

  for (const file of succeededPresets) {
    const owner = owningPackage(file, packages);
    if (owner === undefined) {
      onLine(`Warning: ${file} isn't in any of the workspace's package folders, so CMake Tools won't use it.`);
      continue;
    }

    anchorToolchainFiles(file, owner);
    add(owner, file);
  }

  for (const { folder, files } of presets.values()) {
    writeUserPresets(folder, files);
  }

  const state = store.load(directory);
  state.packagePresets = [...presets.values()].map(({ folder }) => relativePath(directory, folder));
  await store.save(directory, state);
}

/** The package folder `file` is in (the innermost, if they nest), or undefined. */
export function owningPackage(file: string, packages: readonly string[]): string | undefined {
  const full = pathKey(file);
  return packages
    .map(folder => path.resolve(folder).replace(/[\\/]+$/, ''))
    .filter(folder => full.startsWith(pathKey(folder) + path.sep))
    .sort((a, b) => b.length - a.length)[0];
}

/**
 * The CMake usage to remember after an install, for the selected profiles: a profile that succeeded
 * has this install's (none if CMakeDeps reported none), and one that failed keeps its last.
 */
export function rememberCMakeUsage(
  remembered: Readonly<Record<string, CMakeUsage>> | undefined,
  hostProfiles: readonly string[],
  results: readonly ProfileInstallResult[],
): Record<string, CMakeUsage> | undefined {
  const usage: Record<string, CMakeUsage> = {};
  for (const profile of hostProfiles) {
    const result = results.find(r => r.profile === profile);
    const kept = result?.exitCode === 0 ? result.cmakeUsage : remembered?.[profile];
    if (kept) {
      usage[profile] = kept;
    }
  }

  return Object.keys(usage).length > 0 ? usage : undefined;
}

/** A folder's CMakeUserPresets.json includes, or none if it can't be read. */
function safeIncludes(folder: string): string[] {
  try {
    return readUserPresetsIncludes(folder);
  } catch {
    return [];
  }
}
