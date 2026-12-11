import * as vscode from 'vscode';
import { asSpelledFrom } from './core/conanCli';
import { OutputTail } from './core/outputTail';
import { FolderStateStore } from './core/settings';
import {
  isOurSourceDirectory,
  PackageBuilder,
  PackageConfiguration,
  samePath,
  sourceDirectorySetting,
  StepResult,
} from './core/workspaceBuild';

/**
 * CMake Tools settings that make it wait for Conan. They're written to the folder's
 * .vscode/settings.json, so they're in force from the moment the folder next opens.
 */
const WAIT_FOR_CONAN_SETTINGS: ReadonlyArray<readonly [key: string, value: unknown]> = [
  // Don't configure when the folder opens; this extension configures once Conan has run.
  ['configureOnOpen', false],
  // Use presets even though CMakeUserPresets.json may not exist yet when the folder opens:
  // with the default "auto", CMake Tools decides at open time and would fall back to kits.
  ['useCMakePresets', 'always'],
];

/**
 * Makes CMake Tools wait for Conan in `folder`.
 * @returns the settings that had to be changed, for telling the user.
 */
export async function ensureCMakeToolsWaitsForConan(folder: vscode.WorkspaceFolder): Promise<string[]> {
  const config = vscode.workspace.getConfiguration('cmake', folder.uri);
  const changed: string[] = [];
  for (const [key, value] of WAIT_FOR_CONAN_SETTINGS) {
    if (config.inspect(key)?.workspaceFolderValue !== value) {
      await config.update(key, value, vscode.ConfigurationTarget.WorkspaceFolder);
      changed.push(`cmake.${key}`);
    }
  }

  return changed;
}

/**
 * Selects one of the Conan configure presets in CMake Tools, unless one already is, then
 * configures. Uses CMake Tools' commands, so it acts on CMake Tools' active folder.
 *
 * @returns the preset that was configured, or undefined if none could be selected.
 */
export async function configureWithConanPreset(presetNames: readonly string[], log: (line: string) => void): Promise<string | undefined> {
  const active = await selectConanPreset(presetNames, log);
  if (active !== undefined) {
    await vscode.commands.executeCommand('cmake.configure');
  }
  return active;
}

/**
 * Selects one of the Conan configure presets in CMake Tools, unless one already is, without
 * configuring. For a workspace whose packages build separately, a package fails to configure until
 * its workspace dependencies are built, so Build Workspace configures them in order instead.
 *
 * @returns the preset that is selected, or undefined if none could be.
 */
export async function selectConanPreset(presetNames: readonly string[], log: (line: string) => void): Promise<string | undefined> {
  if (presetNames.length === 0) {
    return undefined;
  }

  const active = await activeConfigurePreset();
  if (active !== undefined && presetNames.includes(active)) {
    return active;
  }

  const target = presetNames[0];
  if (!await trySelectConfigurePreset(target)) {
    log(`Couldn't select the '${target}' configure preset in CMake Tools. `
      + 'Choose one with "CMake: Select Configure Preset", then run "CMake: Configure".');
    return undefined;
  }
  return target;
}

/**
 * CMake Tools reloads presets asynchronously after CMakeUserPresets.json changes, and selecting a
 * preset it hasn't loaded yet just clears the selection. So retry until the selection sticks.
 */
async function trySelectConfigurePreset(name: string): Promise<boolean> {
  for (let attempt = 0; attempt < 20; attempt++) {
    await vscode.commands.executeCommand('cmake.setConfigurePreset', name);
    if (await activeConfigurePreset() === name) {
      return true;
    }

    await delay(500);
  }

  return false;
}

/** The configure preset selected in CMake Tools' active project, if any. */
export async function activeConfigurePreset(): Promise<string | undefined> {
  const name = await vscode.commands.executeCommand<string | undefined>('cmake.activeConfigurePresetName');
  return name ? name : undefined;
}

// ---- cmake.sourceDirectory ---------------------------------------------------------------------

/**
 * Makes CMake Tools load `folders` (full paths, in order) as the CMake projects of `folder`, through
 * cmake.sourceDirectory in its .vscode/settings.json. With no folders, it removes the setting if
 * this extension wrote it. A value the user wrote is left alone.
 *
 * @returns false if the user's own setting is in the way, so nothing changed.
 */
export async function reconcileSourceDirectory(
  folder: vscode.WorkspaceFolder,
  store: FolderStateStore,
  directory: string,
  folders: readonly string[],
): Promise<boolean> {
  const config = vscode.workspace.getConfiguration('cmake', folder.uri);
  const current = config.inspect('sourceDirectory')?.workspaceFolderValue;
  const state = store.load(directory);
  const ours = isOurSourceDirectory(current, state.sourceDirectories);
  if (folders.length === 0) {
    if (state.sourceDirectories === undefined) {
      return true;
    }
    if (ours && current !== undefined) {
      await config.update('sourceDirectory', undefined, vscode.ConfigurationTarget.WorkspaceFolder);
    }
    delete state.sourceDirectories;
    await store.save(directory, state);
    return true;
  }

  if (!ours) {
    return false;
  }

  const value = sourceDirectorySetting(directory, folders);
  if (current !== undefined && isOurSourceDirectory(current, value)) {
    return true;
  }

  // Record ownership first: a stale record is harmless, an unrecorded list would look like the user's.
  state.sourceDirectories = value;
  await store.save(directory, state);
  await config.update('sourceDirectory', value, vscode.ConfigurationTarget.WorkspaceFolder);
  return true;
}

// ---- Building through the CMake Tools API ------------------------------------------------------

/** The parts of CMake Tools' API (vscode-cmake-tools, version 5) that Build Workspace uses. */
export interface CMakeToolsApi {
  getProject(path: vscode.Uri): Promise<CMakeToolsProject | undefined>;
}

interface CMakeToolsProject {
  readonly configurePreset?: { readonly name: string };
  getBuildDirectory(): Promise<string | undefined>;
  configureWithResult?(cancellationToken?: vscode.CancellationToken): Promise<CMakeToolsCommandResult>;
  buildWithResult?(targets?: string[], cancellationToken?: vscode.CancellationToken): Promise<CMakeToolsCommandResult>;
}

interface CMakeToolsCommandResult {
  readonly exitCode: number;
  readonly stdout?: string;
  readonly stderr?: string;
}

const CMAKE_TOOLS_API_VERSION = 5;

/** CMake Tools' API, or undefined if CMake Tools isn't installed or is too old to have version 5. */
export async function cmakeToolsApi(): Promise<CMakeToolsApi | undefined> {
  const extension = vscode.extensions.getExtension<{ getApi(version: number): CMakeToolsApi }>('ms-vscode.cmake-tools');
  if (!extension) {
    return undefined;
  }

  try {
    const exports = extension.isActive ? extension.exports : await extension.activate();
    return exports?.getApi(CMAKE_TOOLS_API_VERSION);
  } catch {
    return undefined;
  }
}

/** The configure preset CMake Tools has selected for the project in `folder`, if it has loaded one there. */
export async function projectConfigurePreset(api: CMakeToolsApi, folder: string): Promise<string | undefined> {
  try {
    return (await api.getProject(vscode.Uri.file(folder)))?.configurePreset?.name;
  } catch {
    return undefined;
  }
}

/**
 * Configures and builds a workspace's packages through CMake Tools, so each builds with the same kit,
 * environment and build folder as when the user builds it there. Its output goes to CMake Tools'
 * own output channel.
 */
export class CMakeToolsPackageBuilder implements PackageBuilder {
  private readonly projects = new Map<string, CMakeToolsProject>();

  constructor(private readonly api: CMakeToolsApi) {}

  async prepare(configuration: PackageConfiguration, signal?: AbortSignal): Promise<StepResult | undefined> {
    const name = configuration.configurePreset;
    // CMake Tools loads the packages, and then their presets, asynchronously after
    // cmake.sourceDirectory or CMakeUserPresets.json change, so wait for both.
    for (let attempt = 0; attempt < 40; attempt++) {
      signal?.throwIfAborted();
      const project = await this.api.getProject(vscode.Uri.file(configuration.folder));
      const buildDirectory = project?.configurePreset?.name === name ? await project.getBuildDirectory() : undefined;
      // getProject falls back to an enclosing project, so check that it's really this package's.
      // CMake Tools takes the build folder from the preset, which may go through the real path.
      if (project && buildDirectory && samePath(asSpelledFrom(configuration.folder, buildDirectory), configuration.binaryDirectory)) {
        if (!project.configureWithResult || !project.buildWithResult) {
          return problem("This version of CMake Tools can't build on request. Update CMake Tools, then build the workspace again.");
        }
        this.projects.set(configuration.folder, project);
        return undefined;
      }

      // Selecting without a folder selects the preset in every CMake Tools project.
      if (attempt % 4 === 0) {
        await vscode.commands.executeCommand('cmake.setConfigurePreset', name);
      }
      await delay(500);
    }

    return problem(`CMake Tools hasn't loaded ${configuration.folder} with the '${name}' configure preset. `
      + 'Check that cmake.sourceDirectory lists it, select the preset with "CMake: Select Configure Preset", then build the workspace again.');

    function problem(message: string): StepResult {
      return { exitCode: -1, errorOutput: message };
    }
  }

  async configure(configuration: PackageConfiguration, signal?: AbortSignal): Promise<StepResult> {
    const project = this.projects.get(configuration.folder)!;
    return withToken(signal, async token => toStepResult(await project.configureWithResult!(token)));
  }

  async build(configuration: PackageConfiguration, signal?: AbortSignal): Promise<StepResult> {
    const project = this.projects.get(configuration.folder)!;
    return withToken(signal, async token => toStepResult(await project.buildWithResult!(undefined, token)));
  }
}

function toStepResult(result: CMakeToolsCommandResult): StepResult {
  if (result.exitCode === 0) {
    return { exitCode: 0 };
  }

  const tail = new OutputTail();
  for (const line of `${result.stdout ?? ''}\n${result.stderr ?? ''}`.split(/\r?\n/)) {
    tail.add(line);
  }
  return { exitCode: result.exitCode, errorOutput: tail.text() ?? `CMake Tools' "CMake/Build" output channel has the output.` };
}

async function withToken<T>(signal: AbortSignal | undefined, action: (token: vscode.CancellationToken) => Promise<T>): Promise<T> {
  const source = new vscode.CancellationTokenSource();
  const cancel = () => source.cancel();
  signal?.addEventListener('abort', cancel);
  try {
    return await action(source.token);
  } finally {
    signal?.removeEventListener('abort', cancel);
    source.dispose();
  }
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}
