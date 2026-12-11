import * as fs from 'node:fs';
import * as path from 'node:path';
import { asSpelledFrom, pathKey } from './conanCli';
import { ConanProject } from './conanProject';
import { presetFolders } from './dependencySync';
import { FolderStateStore } from './settings';
import { readUserPresetsIncludes, relativePath } from './userPresetsFile';

export type PackageBuildOutcome =
  /** Configured if it needed it, then built. */
  | 'built'
  /** The configure or build step failed, or CMake Tools couldn't run it. */
  | 'failed'
  /** An earlier package failed, and this one may need it, so it wasn't built. */
  | 'notBuilt'
  /** The package's presets have no configure preset of that name, so it couldn't be built. */
  | 'noConfiguration';

/** One package's part in a workspace build. */
export interface PackageBuildResult {
  /** The package folder, as a full path. */
  readonly folder: string;
  readonly outcome: PackageBuildOutcome;
  /** True if the package had no build files, so CMake's configure step ran first. */
  readonly configured: boolean;
  readonly exitCode?: number;
  /** For a failed package, the end of the output, where CMake or the compiler reports the error. */
  readonly errorOutput?: string;
}

export interface WorkspaceBuildResult {
  readonly configurePreset: string;
  /** The packages in the order they build: dependencies first. */
  readonly packages: readonly PackageBuildResult[];
}

export function buildSucceeded(result: WorkspaceBuildResult): boolean {
  return result.packages.every(p => p.outcome === 'built');
}

/** What configuring and building one package with one configure preset takes. */
export interface PackageConfiguration {
  readonly folder: string;
  readonly configurePreset: string;
  /** A build preset for `configurePreset`, if the presets have one. */
  readonly buildPreset?: string;
  /** The package's build folder for `configurePreset`, as a full path. */
  readonly binaryDirectory: string;
}

/** The result of one configure or build step. */
export interface StepResult {
  readonly exitCode: number;
  /** The end of the step's output, if there is any to show. */
  readonly errorOutput?: string;
}

/**
 * Runs a package's configure and build steps. The extension does this through CMake Tools, so the
 * package builds with the same kit, environment and build folder as when CMake Tools builds it.
 */
export interface PackageBuilder {
  /**
   * Makes the package ready to configure and build with `configuration`, or returns why it can't
   * be (as a step failure), e.g. CMake Tools hasn't loaded it.
   */
  prepare(configuration: PackageConfiguration, signal?: AbortSignal): Promise<StepResult | undefined>;
  configure(configuration: PackageConfiguration, signal?: AbortSignal): Promise<StepResult>;
  build(configuration: PackageConfiguration, signal?: AbortSignal): Promise<StepResult>;
}

/** The packages with a CMakeLists.txt, in the order they build: dependencies first. */
export function workspacePackages(project: ConanProject, store: FolderStateStore): string[] {
  return presetFolders(project, store).filter(folder => fs.existsSync(path.join(folder, 'CMakeLists.txt')));
}

/**
 * The packages that have no build files for `configurePreset`: CMake Tools hasn't configured them,
 * or failed to because their workspace dependencies aren't built.
 */
export function unconfiguredPackages(project: ConanProject, store: FolderStateStore, configurePreset: string): string[] {
  return workspacePackages(project, store).filter(folder => {
    const configuration = findConfiguration(folder, configurePreset);
    return configuration !== undefined && !isConfigured(configuration.binaryDirectory);
  });
}

/** True if a configure step has generated the build system in `binaryDirectory`. */
export function isConfigured(binaryDirectory: string): boolean {
  if (fs.existsSync(path.join(binaryDirectory, 'build.ninja')) || fs.existsSync(path.join(binaryDirectory, 'Makefile'))) {
    return true;
  }

  try {
    return fs.readdirSync(binaryDirectory).some(name => name.toLowerCase().endsWith('.sln'));
  } catch {
    return false;
  }
}

/**
 * The package's configuration for `configurePreset`, from the presets its CMakeUserPresets.json
 * includes; undefined if it has none.
 */
export function findConfiguration(folder: string, configurePreset: string): PackageConfiguration | undefined {
  let includes: string[];
  try {
    includes = readUserPresetsIncludes(folder);
  } catch {
    return undefined;
  }

  for (const file of includes) {
    let document: { configurePresets?: unknown; buildPresets?: unknown };
    try {
      document = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      continue;
    }

    const preset = asArray(document?.configurePresets).find(p => p?.name === configurePreset);
    const binaryDir: unknown = preset?.binaryDir;
    if (typeof binaryDir !== 'string' || binaryDir === '') {
      continue;
    }

    const buildPreset = asArray(document.buildPresets)
      .filter(p => p?.configurePreset === configurePreset)
      .map(p => p?.name)
      .find((name): name is string => typeof name === 'string' && name !== '');
    return {
      folder,
      configurePreset,
      buildPreset,
      // Conan writes an absolute binaryDir through the folder's real path (see asSpelledFrom).
      binaryDirectory: asSpelledFrom(folder, path.resolve(folder, binaryDir.split('${sourceDir}').join(folder))),
    };
  }

  return undefined;
}

/**
 * The configure preset to build the workspace with: `requested` if given; else `active` (the one
 * CMake Tools has selected) if the packages have it; else the only one they have. Undefined when
 * there's a choice to make, or `requested` isn't one of `presets`.
 */
export function chooseConfigurePreset(
  presets: readonly string[],
  requested: string | undefined,
  active: string | undefined,
): string | undefined {
  if (requested !== undefined) {
    return presets.includes(requested) ? requested : undefined;
  }

  if (active !== undefined && presets.includes(active)) {
    return active;
  }

  return presets.length === 1 ? presets[0] : undefined;
}

/**
 * Builds each package with `configurePreset`, dependencies first, running CMake's configure step
 * first for a package with no build files. As editables a package finds its workspace dependencies'
 * libraries in their build folders, so it can't even configure until they're built; CMake Tools
 * builds only one project at a time. Stops at the first failure: the packages after it may need it.
 */
export async function buildWorkspace(
  project: ConanProject,
  store: FolderStateStore,
  configurePreset: string,
  builder: PackageBuilder,
  onLine: (line: string) => void,
  signal?: AbortSignal,
): Promise<WorkspaceBuildResult> {
  const packages: PackageBuildResult[] = [];
  let failed = false;
  for (const folder of workspacePackages(project, store)) {
    const name = relativePath(project.rootDirectory, folder);
    if (failed) {
      packages.push({ folder, outcome: 'notBuilt', configured: false });
      continue;
    }

    signal?.throwIfAborted();
    const configuration = findConfiguration(folder, configurePreset);
    if (!configuration) {
      onLine(`${name} has no '${configurePreset}' configure preset, so it can't be built.`);
      packages.push({ folder, outcome: 'noConfiguration', configured: false });
      failed = true;
      continue;
    }

    const configure = !isConfigured(configuration.binaryDirectory);
    onLine(`========== Building ${name} (${configurePreset}${configure ? ', configuring first' : ''}) ==========`);
    let outcome = await builder.prepare(configuration, signal);
    if (!outcome && configure) {
      const configured = await builder.configure(configuration, signal);
      outcome = configured.exitCode !== 0 ? configured : undefined;
    }
    outcome ??= await builder.build(configuration, signal);
    if (outcome.exitCode === 0) {
      onLine(`${name}: built`);
      packages.push({ folder, outcome: 'built', configured: configure });
      continue;
    }

    onLine(`${name}: FAILED (exit code ${outcome.exitCode})`);
    if (outcome.errorOutput) {
      onLine(outcome.errorOutput);
    }
    packages.push({ folder, outcome: 'failed', configured: configure, exitCode: outcome.exitCode, errorOutput: outcome.errorOutput });
    failed = true;
  }

  return { configurePreset, packages };
}

/** True if `a` and `b` name the same path, comparing case-insensitively on Windows. */
export function samePath(a: string, b: string): boolean {
  return pathKey(a) === pathKey(b);
}

/**
 * The cmake.sourceDirectory value that loads `folders` (full paths) as CMake Tools projects of the
 * folder `directory`, in that order: `${workspaceFolder}/<relative path>` each.
 */
export function sourceDirectorySetting(directory: string, folders: readonly string[]): string[] {
  return folders.map(folder => {
    const relative = relativePath(directory, folder);
    return path.isAbsolute(relative) ? relative.split(path.sep).join('/') : '${workspaceFolder}/' + relative;
  });
}

/**
 * True if the folder's cmake.sourceDirectory (`current`, undefined if unset) is this extension's to
 * change: unset, or what it last wrote (`recorded`).
 */
export function isOurSourceDirectory(current: unknown, recorded: readonly string[] | undefined): boolean {
  return current === undefined
    || (recorded !== undefined && Array.isArray(current)
      && current.length === recorded.length && current.every((value, index) => value === recorded[index]));
}

function asArray(value: unknown): any[] {
  return Array.isArray(value) ? value : [];
}
