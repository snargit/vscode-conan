import * as fs from 'node:fs';
import * as path from 'node:path';
import { CMakeUsage, CMakeUsageCollector, stripEscapes } from './cmakeUsage';
import { AuthFailure, AuthFailureDetector, nonInteractive } from './conanAuth';
import { cleanArguments, CleanPart, findUnused, LruAge, UnusedItem } from './conanCacheMaintenance';
import {
  cacheItemText,
  ConanCacheItem,
  ConanPackageInfo,
  ConanRevision,
  parsePackageRevisions,
  parsePackages,
  parseRecipeRevisions,
  parseReferences,
} from './conanCache';
import { ConanLoginResult, loginArguments, logoutArguments, otherMatches, parseLoginResult, passwordVariable, redact } from './conanLogin';
import { ConanProjectKind } from './conanProject';
import { ConanRemote, parseRemotes } from './conanRemote';
import { InstallGraph, parseInstallGraph } from './installGraph';
import { OutputTail } from './outputTail';
import { preparePresetsLists, presetsListConfValue, presetsListPath, readPresetsList } from './packagePresetsList';
import { ProcessResult, runProcess, RunOptions } from './process';

/**
 * Arguments for a single install of one host profile: `conan install`, or for a workspace
 * `conan workspace super-install` or `conan workspace install`, which take the same options.
 */
export interface ConanInstallRequest {
  readonly projectDirectory: string;
  readonly hostProfile: string;
  readonly buildProfile: string;
  /**
   * What to install. A 'workspace' installs as one project: its packages' external dependencies,
   * with the generators of conanws.py's root conanfile. A 'workspacePerPackage' installs each
   * package, in dependency order, as an editable with its own generators. Conan finds a workspace
   * from the working directory, so neither command takes a folder. Default 'conanfile'.
   */
  readonly kind?: ConanProjectKind;
  /** CMake generator written into the presets. */
  readonly generator?: string;
  readonly buildMissing?: boolean;
  /**
   * For a 'workspacePerPackage': the package folders, as full paths. If none are given, the install
   * asks Conan for them.
   */
  readonly packageFolders?: readonly string[];
}

/** A CMakePresets.json that an install generated for one package of a workspace. */
export interface PackagePresetsFile {
  /** The package folder, as a full path. */
  readonly package: string;
  readonly file: string;
}

export interface ProfileInstallResult {
  readonly profile: string;
  readonly exitCode: number;
  /**
   * The CMakePresets.json files Conan generated for this profile, if the install succeeded: one, or
   * for a workspace whose packages build separately, one per package in the order they installed.
   */
  readonly presetsFiles: readonly string[];
  /**
   * For a workspace whose packages build separately, if the install succeeded: each package's
   * presets, in the order the install generated them, which is the dependency order.
   */
  readonly packagePresets?: readonly PackagePresetsFile[];
  /** If the install failed, the end of Conan's output, where it reports the error. */
  readonly errorOutput?: string;
  /** If the install failed because a remote needs a log-in or rejected the credentials, the remote and the problem. */
  readonly authFailure?: AuthFailure;
  /** If the install succeeded, the find_package names and targets CMakeDeps reported for the direct dependencies. */
  readonly cmakeUsage?: CMakeUsage;
  /**
   * If the install succeeded, its dependency graph. A workspace whose packages build separately has
   * none, because `conan workspace install` does not report one.
   */
  readonly graph?: InstallGraph;
}

/** The folders of a cache item that `conan cache path --folder` gives, besides the default folder. */
export type CacheFolder = 'export_source' | 'source' | 'build';

/** The configuration that moves the cache storage out of the Conan home. */
export const STORAGE_PATH_CONF = 'core.cache:storage_path';

/** A Conan version, as `conan --version` reports it. */
export interface ConanVersion {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
}

export function buildInstallArguments(request: ConanInstallRequest): string[] {
  const kind = request.kind ?? 'conanfile';
  const command = kind === 'workspace' ? ['workspace', 'super-install']
    : kind === 'workspacePerPackage' ? ['workspace', 'install']
      : ['install', request.projectDirectory];
  const args = [
    ...command,
    '-pr:h', request.hostProfile,
    '-pr:b', request.buildProfile,
    // Put the profile name into cmake_layout's build folder and preset names
    // (e.g. build/<profile>/Release, conan-<profile>-release) so profiles don't collide.
    '-c', `tools.cmake.cmake_layout:build_folder_vars=['const.${request.hostProfile}']`,
    '-c', `tools.cmake.cmaketoolchain:generator=${request.generator ?? 'Ninja'}`,
    // CMakeUserPresets.json is written once after all profiles, so CMake Tools reloads once. For a
    // workspace whose packages build separately, Conan lists each package's presets in a file that
    // CMake Tools does not read (see packagePresetsList.ts).
    '-c', 'tools.cmake.cmaketoolchain:user_presets='
      + (kind === 'workspacePerPackage' ? presetsListConfValue(request.hostProfile) : ''),
  ];

  // The JSON graph on stdout reports where the presets were generated. 'conan workspace install'
  // has no --format; each package's presets list gives its presets instead.
  if (kind !== 'workspacePerPackage') {
    args.push('--format=json');
  }

  if (request.buildMissing ?? true) {
    args.push('--build=missing');
  }

  return args;
}

/**
 * Thin wrapper over the Conan 2 command line. Commands run in `workingDirectory` (the project
 * folder): Conan picks its home, and so its profiles, from a .conanrc in the working directory or
 * any parent before CONAN_HOME and the default ~/.conan2, so the project's own setup applies. Every
 * command runs non-interactively (see nonInteractive), because there is no console to type into.
 */
export class ConanCli {
  constructor(readonly executable: string = 'conan', readonly workingDirectory?: string) {}

  private run(args: readonly string[], options: RunOptions = {}): Promise<ProcessResult> {
    return runProcess(this.executable, nonInteractive(args), { cwd: this.workingDirectory, ...options });
  }

  /**
   * Runs a command, and rejects with the end of Conan's log if it fails. Conan's log also goes to
   * `onLine`. Resolves with stdout.
   */
  private async runChecked(args: readonly string[], onLine?: (line: string) => void, signal?: AbortSignal): Promise<string> {
    const tail = new OutputTail();
    const result = await this.run(args, {
      signal,
      streamStdout: false,
      onLine: line => {
        tail.add(line);
        onLine?.(line);
      },
    });
    if (result.exitCode !== 0) {
      throw new Error(tail.text() || `'conan ${args.slice(0, 2).join(' ')}' failed with exit code ${result.exitCode}.`);
    }
    return result.stdout;
  }

  private list(pattern: string, signal?: AbortSignal): Promise<string> {
    return this.runChecked(['list', pattern, '--format=json'], undefined, signal);
  }

  /** The references in the local cache (`conan list "*"`), in Conan's order. */
  async listReferences(signal?: AbortSignal): Promise<string[]> {
    return parseReferences(await this.list('*', signal));
  }

  /** The revisions of a recipe in the local cache, the latest first. */
  async listRecipeRevisions(reference: string, signal?: AbortSignal): Promise<ConanRevision[]> {
    return parseRecipeRevisions(await this.list(`${reference}#*`, signal), reference);
  }

  /** The packages (binaries) of a recipe revision in the local cache, with their settings and options. */
  async listPackages(recipeRevision: ConanCacheItem, signal?: AbortSignal): Promise<ConanPackageInfo[]> {
    return parsePackages(await this.list(`${cacheItemText(recipeRevision)}:*`, signal), recipeRevision);
  }

  /** The revisions of a package in the local cache, the latest first. */
  async listPackageRevisions(item: ConanCacheItem, signal?: AbortSignal): Promise<ConanRevision[]> {
    return parsePackageRevisions(await this.list(`${cacheItemText(item)}#*`, signal), item);
  }

  /**
   * The cache folder of an item (`conan cache path`): the export folder of a recipe, or the package
   * folder of a package. `folder` selects another folder: the exported sources or the sources of a
   * recipe revision, or the build folder of a package revision.
   */
  async cachePath(item: ConanCacheItem, folder?: CacheFolder, signal?: AbortSignal): Promise<string> {
    const args = ['cache', 'path', cacheItemText(item), ...(folder ? ['--folder', folder] : [])];
    return (await this.runChecked(args, undefined, signal)).trim();
  }

  /** The file of a profile (`conan profile path`). Rejects if the profile does not exist. */
  async profilePath(profile: string, signal?: AbortSignal): Promise<string> {
    return (await this.runChecked(['profile', 'path', profile], undefined, signal)).trim();
  }

  /**
   * Removes an item, and everything it contains, from the local cache (`conan remove -c`). A
   * reference without a revision removes all its revisions. Conan's log goes to `onLine`.
   */
  async remove(item: ConanCacheItem, onLine?: (line: string) => void, signal?: AbortSignal): Promise<void> {
    await this.runChecked(['remove', cacheItemText(item), '-c'], onLine, signal);
  }

  /**
   * Removes parts of all the recipes and packages in the cache (`conan cache clean`). Conan's log goes
   * to `onLine`. Throws if `parts` is empty, because without a flag Conan removes all the parts.
   */
  async cleanCache(parts: readonly CleanPart[], onLine?: (line: string) => void, signal?: AbortSignal): Promise<void> {
    await this.runChecked(cleanArguments(parts), onLine, signal);
  }

  /**
   * The recipes and binaries that no install used in the time limit, from two dry runs of
   * `conan remove --lru`. The dry runs do not remove anything. The binaries of each recipe revision
   * come from `conan list "*#*:*#*"`.
   *
   * @param graphs the install graphs of the open folders. Their packages are kept.
   */
  async findUnused(age: LruAge, graphs: readonly InstallGraph[], signal?: AbortSignal): Promise<UnusedItem[]> {
    // Conan asks for a confirmation for each item, also in a dry run, and the question fails in
    // non-interactive mode. -c answers yes, but --dry-run removes nothing.
    const lru = `--lru=${age.argument}`;
    const recipes = await this.runChecked(['remove', '*', lru, '--dry-run', '-c', '--format=json'], undefined, signal);
    const binaries = await this.runChecked(['remove', '*:*', lru, '--dry-run', '-c', '--format=json'], undefined, signal);
    const all = await this.list('*#*:*#*', signal);
    return findUnused(recipes, binaries, all, graphs);
  }

  /** Removes the items in a package list file from the local cache (`conan remove --list -c`). Conan's log goes to `onLine`. */
  async removeList(packageListFile: string, onLine?: (line: string) => void, signal?: AbortSignal): Promise<void> {
    await this.runChecked(['remove', '--list', packageListFile, '-c'], onLine, signal);
  }

  /**
   * The folder that holds the recipes, the packages and the database of the cache: the configuration
   * core.cache:storage_path, or the folder 'p' in the Conan home.
   */
  async cacheStorageFolder(home?: string, signal?: AbortSignal): Promise<string> {
    const storage = parseStoragePath(await this.runChecked(['config', 'show', STORAGE_PATH_CONF, '--format=json'], undefined, signal));
    if (storage !== undefined) {
      return path.resolve(this.workingDirectory ?? process.cwd(), storage);
    }
    return path.join(home ?? await this.configHome(signal), 'p');
  }

  async listProfiles(signal?: AbortSignal): Promise<string[]> {
    const result = await this.run(['profile', 'list', '--format=json'], { signal });
    if (result.exitCode !== 0) {
      throw new Error(`'conan profile list' failed with exit code ${result.exitCode}.`);
    }

    return parseProfileList(result.stdout);
  }

  /**
   * The profiles as Conan resolves them for an install (includes, templates and defaults applied),
   * as JSON text. Rejects if a profile doesn't exist or can't be parsed.
   */
  async showProfiles(hostProfile: string, buildProfile: string, signal?: AbortSignal): Promise<string> {
    const result = await this.run(['profile', 'show', '-pr:h', hostProfile, '-pr:b', buildProfile, '--format=json'], { signal });
    if (result.exitCode !== 0) {
      throw new Error(`'conan profile show' failed for profile '${hostProfile}' (exit code ${result.exitCode}).`);
    }

    return result.stdout.trim();
  }

  /** Conan's home folder (`conan config home`), which holds the profiles, as seen from `workingDirectory`. */
  async configHome(signal?: AbortSignal): Promise<string> {
    const result = await this.run(['config', 'home'], { signal });
    if (result.exitCode !== 0) {
      throw new Error(`'conan config home' failed with exit code ${result.exitCode}.`);
    }

    return result.stdout.trim();
  }

  /** Conan's version (`conan --version`), or undefined if its output isn't understood. */
  async version(signal?: AbortSignal): Promise<ConanVersion | undefined> {
    const result = await this.run(['--version'], { signal });
    if (result.exitCode !== 0) {
      throw new Error(`'conan --version' failed with exit code ${result.exitCode}.`);
    }

    return parseVersion(result.stdout);
  }

  /**
   * The folders of the workspace's packages (`conan workspace info`, run in `workingDirectory`), as
   * full paths. Conan reports them even when conanws.py computes them.
   */
  async workspacePackageFolders(signal?: AbortSignal): Promise<string[]> {
    const result = await this.run(['workspace', 'info', '--format=json'], { signal });
    const folders = result.exitCode === 0 ? parseWorkspacePackageFolders(result.stdout) : undefined;
    if (!folders) {
      throw new Error(`'conan workspace info' failed with exit code ${result.exitCode}.`);
    }

    return folders.map(folder => asSpelledFrom(this.workingDirectory, folder));
  }

  /**
   * The remotes in the Conan home, in Conan's order, with the user that Conan has for each one. Both
   * commands read the Conan home only, and do not connect to the remotes. If Conan cannot list the
   * users, the remotes have no user.
   */
  async listRemotes(signal?: AbortSignal): Promise<ConanRemote[]> {
    const remotes = await this.run(['remote', 'list', '--format=json'], { signal, streamStdout: false });
    if (remotes.exitCode !== 0) {
      throw new Error(`'conan remote list' failed with exit code ${remotes.exitCode}.`);
    }

    const users = await this.run(['remote', 'list-users', '--format=json'], { signal, streamStdout: false });
    return parseRemotes(remotes.stdout, users.exitCode === 0 ? users.stdout : undefined);
  }

  /**
   * Logs in to `remote` as `user` (`conan remote login`). The password goes to Conan only in the
   * environment of this one process, never on the command line. If the password occurs in Conan's
   * log, `onLine` and the result get MASK in its place. Conan keeps a token in the Conan home, not
   * the password. Rejects if the remote does not exist, or its name also matches another remote.
   */
  async login(remote: string, user: string, password: string, onLine?: (line: string) => void, signal?: AbortSignal): Promise<ConanLoginResult> {
    if (user === '') {
      throw new Error('A user name is necessary.');
    }
    if (password === '') {
      throw new Error('A password is necessary.');
    }

    const env = { [passwordVariable(remote)]: password };
    await this.checkRemote(remote, signal);
    return this.runLogin(loginArguments(remote, user), remote, env, password, onLine, signal);
  }

  /** Logs out of `remote` (`conan remote logout`): Conan deletes its token. */
  async logout(remote: string, onLine?: (line: string) => void, signal?: AbortSignal): Promise<ConanLoginResult> {
    await this.checkRemote(remote, signal);
    return this.runLogin(logoutArguments(remote), remote, undefined, undefined, onLine, signal);
  }

  /** Makes sure that the Conan home has `remote`, and that its pattern matches no other remote. */
  private async checkRemote(remote: string, signal?: AbortSignal): Promise<void> {
    const names = (await this.listRemotes(signal)).map(r => r.name);
    if (!names.includes(remote)) {
      throw new Error(`The Conan home has no remote '${remote}'.`);
    }

    const others = otherMatches(names, remote);
    if (others.length > 0) {
      throw new Error(`Conan cannot select only the remote '${remote}', because its name also matches '${others.join("', '")}'. Rename one of the remotes.`);
    }
  }

  private async runLogin(
    args: readonly string[],
    remote: string,
    env: Readonly<Record<string, string>> | undefined,
    password: string | undefined,
    onLine: ((line: string) => void) | undefined,
    signal: AbortSignal | undefined,
  ): Promise<ConanLoginResult> {
    const tail = new OutputTail();
    const auth = new AuthFailureDetector();
    // The arguments already have -cc core:non_interactive=True, before the "--".
    const result = await runProcess(this.executable, args, {
      cwd: this.workingDirectory,
      env,
      streamStdout: false,
      signal,
      onLine: line => {
        const safe = redact(line, password);
        tail.add(safe);
        auth.add(safe);
        onLine?.(safe);
      },
    });

    if (result.exitCode !== 0) {
      const authFailure = auth.result;
      return {
        succeeded: false,
        authenticated: false,
        error: tail.text() || `'conan ${args.slice(0, 2).join(' ')}' failed with exit code ${result.exitCode}.`,
        ...(authFailure ? { authFailure } : {}),
      };
    }

    return { succeeded: true, ...parseLoginResult(redact(result.stdout, password), remote) };
  }

  /**
   * Runs the install. Conan's log goes to `onLine`; the JSON graph on stdout is parsed. For a
   * workspace whose packages build separately, the presets come from each package's presets list,
   * and there is no CMake usage because each package has its own.
   */
  async install(request: ConanInstallRequest, onLine: (line: string) => void, signal?: AbortSignal): Promise<ProfileInstallResult> {
    const perPackage = request.kind === 'workspacePerPackage';
    let packages: readonly string[] = [];
    if (perPackage) {
      packages = request.packageFolders ?? [];
      if (packages.length === 0) {
        try {
          packages = await this.workspacePackageFolders(signal);
        } catch (error) {
          if (error instanceof Error && error.name === 'AbortError') {
            throw error;
          }
          // The install reports what is wrong with the workspace.
        }
      }
      preparePresetsLists(packages, request.hostProfile);
    }

    const tail = new OutputTail();
    const usage = new CMakeUsageCollector();
    const auth = new AuthFailureDetector();
    const generated: string[] = [];
    const result = await this.run(buildInstallArguments(request), {
      cwd: request.projectDirectory,
      onLine: line => {
        tail.add(line);
        usage.add(line);
        auth.add(line);
        const file = perPackage ? parseGeneratedFileLine(line) : undefined;
        if (file !== undefined) {
          generated.push(asSpelledFrom(request.projectDirectory, file));
        }
        onLine(line);
      },
      streamStdout: false,
      signal,
    });

    if (result.exitCode !== 0) {
      const authFailure = auth.result;
      return {
        profile: request.hostProfile,
        exitCode: result.exitCode,
        presetsFiles: [],
        errorOutput: tail.text(),
        ...(authFailure ? { authFailure } : {}),
      };
    }

    if (perPackage) {
      const packagePresets = installOrder(packages, request.hostProfile, generated)
        .flatMap(folder => readPresetsList(folder, request.hostProfile).map(file => ({ package: folder, file })));
      return {
        profile: request.hostProfile,
        exitCode: result.exitCode,
        presetsFiles: uniquePaths(packagePresets.map(p => p.file)),
        packagePresets,
      };
    }

    const generatorsFolder = parseGeneratorsFolder(result.stdout);
    return {
      profile: request.hostProfile,
      exitCode: result.exitCode,
      presetsFiles: generatorsFolder ? [path.join(asSpelledFrom(request.projectDirectory, generatorsFolder), 'CMakePresets.json')] : [],
      cmakeUsage: usage.result(),
      graph: parseInstallGraph(result.stdout),
    };
  }
}

/** Reads `conan config show core.cache:storage_path --format=json`. Undefined if the configuration has no storage path. */
export function parseStoragePath(json: string): string | undefined {
  try {
    const value: unknown = JSON.parse(json)?.[STORAGE_PATH_CONF];
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
  } catch {
    return undefined;
  }
}

export function parseProfileList(json: string): string[] {
  const value: unknown = JSON.parse(json);
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

/** Reads "Conan version 2.35.0" (`conan --version`). */
export function parseVersion(output: string): ConanVersion | undefined {
  const match = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(output);
  return match
    ? { major: Number(match[1]), minor: Number(match[2]), patch: match[3] ? Number(match[3]) : 0 }
    : undefined;
}

/** "2.35.0". */
export function formatVersion(version: ConanVersion): string {
  return `${version.major}.${version.minor}.${version.patch}`;
}

/** Negative if `a` is older than `b`, 0 if they're the same, positive if newer. */
export function compareVersions(a: ConanVersion, b: ConanVersion): number {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch;
}

/**
 * Reads the package folders from `conan workspace info --format=json`:
 * `{ "folder": "<root>", "packages": [ { "path": "liba", "ref": "liba/0.1" } ] }`, where a path is
 * relative to the root unless it's absolute. Undefined if the output isn't understood.
 */
export function parseWorkspacePackageFolders(json: string): string[] | undefined {
  try {
    const info = JSON.parse(json);
    const root: unknown = info?.folder;
    if (typeof root !== 'string') {
      return undefined;
    }

    const packages: unknown = info.packages;
    return (Array.isArray(packages) ? packages : [])
      .map(item => item?.path)
      .filter((folder): folder is string => typeof folder === 'string' && folder !== '')
      .map(folder => path.resolve(root, folder));
  } catch {
    return undefined;
  }
}

/**
 * The packages in the order that the install generated their presets, which is the dependency
 * order. Conan logs "CMakeToolchain generated: <file>" when it writes a package's presets list (see
 * packagePresetsList.ts). The packages that have no such line come last, in their original order.
 */
export function installOrder(packages: readonly string[], hostProfile: string, generatedFiles: readonly string[]): string[] {
  const generated = generatedFiles.map(pathKey);
  return packages
    .map((folder, index) => {
      const position = generated.indexOf(pathKey(presetsListPath(folder, hostProfile)));
      return { folder, index, position: position < 0 ? Number.MAX_SAFE_INTEGER : position };
    })
    .sort((a, b) => a.position - b.position || a.index - b.index)
    .map(entry => entry.folder);
}

/**
 * Reads "CMakeToolchain generated: <path>", which Conan logs for each file that CMakeToolchain
 * writes. Conan 2.35 logs it unscoped in the log of `conan workspace install`. A
 * "conanfile.py (pkg/1.0): " scope before it is accepted too.
 */
export function parseGeneratedFileLine(line: string): string | undefined {
  const prefix = 'CMakeToolchain generated:';
  const text = stripEscapes(line).trim();
  const scoped = text.indexOf(': ' + prefix);
  const start = text.startsWith(prefix) ? 0 : scoped >= 0 ? scoped + 2 : -1;
  if (start < 0) {
    return undefined;
  }

  const file = text.slice(start + prefix.length).trim();
  return file.length > 0 ? file : undefined;
}

/** Reads the consumer's (node "0") generators folder from `conan install --format=json`. */
export function parseGeneratorsFolder(json: string): string | undefined {
  try {
    const folder = JSON.parse(json)?.graph?.nodes?.['0']?.generators_folder;
    return typeof folder === 'string' ? folder : undefined;
  } catch {
    return undefined;
  }
}

/** `files` with each path once, comparing case-insensitively on Windows; first occurrence wins. */
export function uniquePaths(files: readonly string[]): string[] {
  const seen = new Set<string>();
  return files.filter(file => {
    const key = pathKey(file);
    return seen.has(key) ? false : (seen.add(key), true);
  });
}

/**
 * `file`, a path Conan reported, spelled through `directory` as given when it's under the
 * directory's real path. Conan resolves symlinks in its working directory (on macOS, /var is a
 * link to /private/var), while VS Code, CMake Tools and the folder's state use the folder as it
 * was opened, so a path through the real folder would match none of them.
 */
export function asSpelledFrom(directory: string | undefined, file: string): string {
  if (!directory) {
    return file;
  }

  let real: string;
  try {
    real = fs.realpathSync.native(directory);
  } catch {
    return file;
  }

  if (pathKey(real) === pathKey(directory)) {
    return file;
  }

  const relative = path.relative(real, file);
  const inside = relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
  return inside ? path.join(path.resolve(directory), relative) : file;
}

/** A key for comparing paths: resolved, and lower-cased on Windows. */
export function pathKey(file: string): string {
  const resolved = path.resolve(file);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}
