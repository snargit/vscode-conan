import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  activeConfigurePreset,
  cmakeToolsApi,
  CMakeToolsPackageBuilder,
  configureWithConanPreset,
  ensureCMakeToolsWaitsForConan,
  projectConfigurePreset,
  reconcileSourceDirectory,
  selectConanPreset,
} from './cmakeTools';
import { CMakeUsage, cmakeUsageOf } from './core/cmakeUsage';
import { ConanCli, formatVersion } from './core/conanCli';
import { ConanProject, ConanProjectKind, findConanProject, isConanCMakeProject, isWorkspace, PROJECT_REQUIREMENT } from './core/conanProject';
import {
  currentConfigurePresetNames,
  isUpToDate,
  MINIMUM_WORKSPACE_CONAN_VERSION,
  supportsWorkspaces,
  SyncResult,
  syncDependencies,
} from './core/dependencySync';
import { ChangeWatcher } from './changeWatcher';
import { buildHints, Caller, installHints, layoutHint, operationName, statusHints } from './core/hints';
import { ProfileChoice, validateProfileChoice } from './core/profileChoice';
import { FolderStateStore } from './core/settings';
import { relativePath } from './core/userPresetsFile';
import {
  buildSucceeded,
  buildWorkspace,
  chooseConfigurePreset,
  PackageBuildOutcome,
  unconfiguredPackages,
  WorkspaceBuildResult,
  workspacePackages,
} from './core/workspaceBuild';
import { pickProfiles } from './profilePicker';

/** A problem with a request made without UI (command argument or agent tool); the message is for the caller. */
export class ConanRequestError extends Error {
  override readonly name = 'ConanRequestError';
}

/** Everything a caller needs to decide what to do next with a folder. */
export interface ConanStatus {
  readonly folder: string;
  readonly folderName: string;
  /**
   * 'conanfile', 'workspace' (a Conan workspace built as one CMake project) or
   * 'workspacePerPackage' (a Conan workspace whose packages are separate CMake projects).
   */
  readonly kind: ConanProjectKind;
  /** The file that defines the install: the conanfile, or conanws.py / conanws.yml. */
  readonly conanfile: string;
  readonly usesCmakeLayout: boolean;
  /** Host profiles selected for install; empty until profiles are chosen. */
  readonly hostProfiles: readonly string[];
  readonly buildProfile: string;
  /** True if the last install still matches the conanfile, conan.lock and profiles. */
  readonly upToDate: boolean;
  /** True while a Conan install is running for this folder. */
  readonly installing: boolean;
  /** True while a workspace build is running for this folder. */
  readonly building: boolean;
  /** conan-* configure presets currently available to CMake Tools. */
  readonly configurePresets: readonly string[];
  /** For a workspace, its packages' folders relative to the folder, from 'conan workspace info'. */
  readonly workspacePackages?: readonly string[];
  /** The output of 'conan profile list'; missing if Conan couldn't be run (a hint says why). */
  readonly availableProfiles?: readonly string[];
  /** Per selected host profile, what CMakeLists.txt needs to use its direct dependencies (from its last successful install). */
  readonly cmakeUsage?: Readonly<Record<string, CMakeUsage>>;
  /** What the caller should do next, in words meant for it; missing when there's nothing to do. */
  readonly hints?: readonly string[];
}

export interface InstallReport {
  readonly folder: string;
  readonly outcome: SyncResult['outcome'];
  readonly profiles: ReadonlyArray<{
    profile: string;
    succeeded: boolean;
    exitCode: number;
    /** For a failed profile, the end of Conan's output, where it reports the error. */
    errorOutput?: string;
  }>;
  readonly configurePresets: readonly string[];
  /**
   * The preset CMake Tools was configured with, if the configure was started. For a workspace whose
   * packages build separately, the preset selected (not configured: Build Workspace does that).
   */
  readonly configuredPreset?: string;
  /** Per selected host profile, what CMakeLists.txt needs to use its direct dependencies (from its last successful install). */
  readonly cmakeUsage?: Readonly<Record<string, CMakeUsage>>;
  /** What the caller should do next, in words meant for it; missing when there's nothing to do. */
  readonly hints?: readonly string[];
}

export interface BuildReport {
  readonly folder: string;
  /** True if every package built. */
  readonly succeeded: boolean;
  /** The install that ran first, which usually finds the dependencies up to date. */
  readonly install: InstallReport;
  /** The configure preset the packages were built with; missing if none could be chosen. */
  readonly configurePreset?: string;
  /** The packages in build order (dependencies first), relative to the folder. */
  readonly packages: ReadonlyArray<{
    path: string;
    outcome: PackageBuildOutcome;
    /** True if the package had no build files, so CMake's configure step ran first. */
    configured: boolean;
    exitCode?: number;
    /** For a failed package, the end of the output, where CMake or the compiler reports the error. */
    errorOutput?: string;
  }>;
  /** What the caller should do next, in words meant for it; missing when there's nothing to do. */
  readonly hints?: readonly string[];
}

/** How Build Workspace chooses its configure preset, if the caller didn't name one and there's a choice. */
interface PresetChoice {
  /** The preset the caller asked for. */
  readonly requested?: string;
  /** Lets the user choose; undefined if they cancelled. Without it, the report's hints ask for a preset. */
  readonly pick?: (presets: readonly string[]) => Thenable<string | undefined>;
}

const CHOOSE_PROFILES = 'Choose Profiles...';
const INSTALL_NOW = 'Install Now';
const ALWAYS_INSTALL = 'Always Install Automatically';
const NOT_NOW = 'Not now';
const BUILD_WORKSPACE = 'Build Workspace';

/**
 * Keeps each managed folder's Conan dependencies installed ahead of CMake Tools. The public methods
 * without UI (resolveFolder, listProfiles, getStatus, setProfiles, install, buildWorkspace) back the
 * commands' argument forms and the agent tools; the interactive flows are built on top of them.
 */
export class ConanController {
  /** The install running for each folder, by project directory. */
  private readonly running = new Map<string, Promise<InstallReport>>();
  /** The workspace build running for each folder, by project directory. */
  private readonly building = new Map<string, Promise<BuildReport>>();
  /** Folders whose inputs changed during an install or build, to recheck when it finishes. */
  private readonly recheckAfterInstall = new Set<string>();
  /** Folders with an out-of-date prompt showing, so changes don't stack prompts. */
  private readonly prompting = new Set<string>();
  readonly watcher: ChangeWatcher;

  constructor(private readonly store: FolderStateStore, private readonly output: vscode.OutputChannel) {
    this.watcher = new ChangeWatcher((folder, reasons) => this.onInputsChanged(folder, reasons), {
      conanHome: async folder => {
        try {
          return await this.cli(folder).configHome();
        } catch {
          return undefined; // Conan missing or broken: there's nothing to watch.
        }
      },
      packageFolders: async folder => {
        const project = findConanProject(folder.uri.fsPath);
        if (!project || !isWorkspace(project)) {
          return [];
        }
        try {
          return await this.cli(folder).workspacePackageFolders();
        } catch {
          return []; // Conan missing, too old or the workspace broken: its packages can't be listed.
        }
      },
    });
  }

  // ---- Operations without UI -------------------------------------------------------------------

  /**
   * The managed workspace folder for `spec`: a workspace folder's path, name or URI. With no spec,
   * the only managed folder.
   */
  resolveFolder(spec?: string | vscode.Uri): vscode.WorkspaceFolder {
    const managed = this.managedFolders();
    if (spec === undefined || spec === '') {
      if (managed.length === 1) {
        return managed[0];
      }
      throw new ConanRequestError(managed.length === 0
        ? `No Conan CMake project is open. A workspace folder needs ${PROJECT_REQUIREMENT}.`
        : `Several Conan CMake projects are open; specify the folder. Open projects: ${describeFolders(managed)}.`);
    }

    const folders = vscode.workspace.workspaceFolders ?? [];
    const folder = spec instanceof vscode.Uri
      ? vscode.workspace.getWorkspaceFolder(spec)
      : folders.find(f => f.name === spec || samePath(f.uri.fsPath, spec));
    if (!folder) {
      throw new ConanRequestError(`'${spec}' isn't an open workspace folder. Open Conan CMake projects: ${describeFolders(managed) || '(none)'}.`);
    }
    if (!managed.includes(folder)) {
      throw new ConanRequestError(`'${folder.name}' isn't a Conan CMake project: it needs ${PROJECT_REQUIREMENT}.`);
    }

    return folder;
  }

  async listProfiles(folder?: vscode.WorkspaceFolder, signal?: AbortSignal): Promise<string[]> {
    return this.cli(folder).listProfiles(signal);
  }

  /**
   * @param caller decides how the hints name the operations.
   * @param availableProfiles the output of `conan profile list`, if the caller already has it.
   */
  async getStatus(folder: vscode.WorkspaceFolder, caller: Caller = 'command', availableProfiles?: readonly string[]): Promise<ConanStatus> {
    const project = this.project(folder);
    const directory = project.rootDirectory;
    const cli = this.cli(folder);
    let profilesError: string | undefined;
    if (!availableProfiles) {
      try {
        availableProfiles = await this.listProfiles(folder);
      } catch (error) {
        profilesError = describeError(error);
      }
    }

    let conanTooOld: { found?: string } | undefined;
    let packages: string[] | undefined;
    if (isWorkspace(project) && !profilesError) {
      try {
        const version = await cli.version();
        conanTooOld = supportsWorkspaces(version) ? undefined : { found: version && formatVersion(version) };
        if (!conanTooOld) {
          packages = (await cli.workspacePackageFolders()).map(folder => relativePath(directory, folder));
        }
      } catch {
        // Conan couldn't run or read the workspace: there's nothing more to report.
      }
    }

    const state = this.store.load(directory);
    const upToDate = state.hostProfiles.length > 0 && !conanTooOld && await isUpToDate(project, this.store, cli);
    const installing = this.running.has(directory);
    const building = this.building.has(directory);
    const configurePresets = currentConfigurePresetNames(project, this.store);

    let configurePreset: string | undefined;
    let unconfigured: string[] | undefined;
    if (project.kind === 'workspacePerPackage' && !building) {
      const active = await activeConfigurePreset().catch(() => undefined);
      configurePreset = active !== undefined && configurePresets.includes(active) ? active : undefined;
      unconfigured = configurePreset === undefined
        ? undefined
        : unconfiguredPackages(project, this.store, configurePreset).map(folder => relativePath(directory, folder));
    }

    return {
      folder: folder.uri.fsPath,
      folderName: folder.name,
      kind: project.kind,
      conanfile: path.basename(project.conanfilePath),
      usesCmakeLayout: project.usesCmakeLayout,
      hostProfiles: state.hostProfiles,
      buildProfile: state.buildProfile,
      upToDate,
      installing,
      building,
      configurePresets,
      workspacePackages: packages,
      availableProfiles,
      cmakeUsage: cmakeUsageOf(state.cmakeUsage, state.hostProfiles),
      hints: statusHints({
        kind: project.kind,
        usesCmakeLayout: project.usesCmakeLayout,
        hasRootConanfile: project.hasRootConanfile,
        hostProfiles: state.hostProfiles,
        upToDate,
        installing,
        building,
        profilesError,
        conanTooOld,
        minimumWorkspaceConanVersion: formatVersion(MINIMUM_WORKSPACE_CONAN_VERSION),
        unconfiguredPackages: unconfigured,
        configurePreset,
      }, caller),
    };
  }

  /** Saves a profile choice (validated against `conan profile list`) and makes CMake Tools wait for Conan. Doesn't install. */
  async setProfiles(
    folder: vscode.WorkspaceFolder,
    hostProfiles: readonly string[],
    buildProfile?: string,
    caller: Caller = 'command',
  ): Promise<ConanStatus> {
    const project = this.project(folder);
    const available = await this.listProfiles(folder);
    const current = this.store.load(project.rootDirectory);
    const validation = validateProfileChoice(available, hostProfiles, buildProfile ?? current.buildProfile);
    if ('error' in validation) {
      throw new ConanRequestError(validation.error);
    }

    await this.saveChoice(folder, project, validation.choice);
    return this.getStatus(folder, caller, available);
  }

  /**
   * Runs the install for the folder's saved profiles, then configures CMake Tools. If an install or
   * workspace build is already running for the folder, waits for it first.
   */
  async install(
    folder: vscode.WorkspaceFolder,
    force: boolean,
    cancellation?: vscode.CancellationToken,
    caller: Caller = 'command',
  ): Promise<InstallReport> {
    const project = this.project(folder);
    if (this.store.load(project.rootDirectory).hostProfiles.length === 0) {
      throw new ConanRequestError(`No Conan profiles are selected for '${folder.name}'. `
        + `Select some first (${operationName(caller, 'selectProfiles')}, or "Conan: Select Profiles..." in the Command Palette).`);
    }

    await this.whileBusy(project.rootDirectory);
    return this.sync(folder, project, force, cancellation, caller);
  }

  /**
   * For a workspace whose packages build separately: installs if the dependencies are out of date,
   * then configures (where needed) and builds each package through CMake Tools, dependencies first,
   * with `preset`, or else the configure preset selected in CMake Tools, or the only one there is.
   * Waits for a running install first.
   */
  buildWorkspace(
    folder: vscode.WorkspaceFolder,
    preset?: string,
    cancellation?: vscode.CancellationToken,
    caller: Caller = 'command',
  ): Promise<BuildReport> {
    return this.startBuild(folder, { requested: preset }, cancellation, caller);
  }

  private async startBuild(
    folder: vscode.WorkspaceFolder,
    preset: PresetChoice,
    cancellation: vscode.CancellationToken | undefined,
    caller: Caller,
  ): Promise<BuildReport> {
    const project = this.project(folder);
    const directory = project.rootDirectory;
    if (project.kind !== 'workspacePerPackage') {
      throw new ConanRequestError(buildHints({ kind: project.kind, configurePresets: [], packages: [] }, caller)![0]);
    }
    if (this.store.load(directory).hostProfiles.length === 0) {
      throw new ConanRequestError(`No Conan profiles are selected for '${folder.name}'. `
        + `Select some first (${operationName(caller, 'selectProfiles')}, or "Conan: Select Profiles..." in the Command Palette).`);
    }
    if (this.building.has(directory)) {
      throw new ConanRequestError(`A workspace build is already running for '${folder.name}'.`);
    }

    await this.whileBusy(directory);
    if (this.building.has(directory)) {
      throw new ConanRequestError(`A workspace build is already running for '${folder.name}'.`);
    }

    const running = this.runBuild(folder, project, preset, cancellation, caller).finally(() => {
      this.building.delete(directory);
      if (this.recheckAfterInstall.delete(directory)) {
        void this.onInputsChanged(folder, ['files changed during the workspace build']);
      }
    });
    this.building.set(directory, running);
    return running;
  }

  // ---- Interactive flows -----------------------------------------------------------------------

  async updateContext(): Promise<void> {
    const managed = this.managedFolders();
    await vscode.commands.executeCommand('setContext', 'conan.hasConanCMakeProject', managed.length > 0);
    await vscode.commands.executeCommand('setContext', 'conan.hasWorkspacePerPackage',
      managed.some(folder => findConanProject(folder.uri.fsPath)?.kind === 'workspacePerPackage'));
  }

  /**
   * Managed folders have CMake Tools' configureOnOpen turned off, so this runs Conan first and then
   * configures. Any other folder is left alone.
   */
  async onFolderOpened(folder: vscode.WorkspaceFolder): Promise<void> {
    try {
      const project = findConanProject(folder.uri.fsPath);
      if (!project) {
        return;
      }

      void this.watcher.watch(folder);

      const state = this.store.load(project.rootDirectory);
      if (state.hostProfiles.length === 0) {
        if (!state.firstRunPromptShown) {
          await this.runFirstTimeSetup(folder, project);
        }
        return;
      }

      await this.sync(folder, project, false);
    } catch (error) {
      this.reportError(error);
    }
  }

  /** "Conan: Install Dependencies" from the UI: picks the folder and profiles if needed. */
  async installInteractive(): Promise<InstallReport | undefined> {
    try {
      const folder = await this.pickManagedFolder();
      if (!folder) {
        return undefined;
      }

      const project = this.project(folder);
      if (this.store.load(project.rootDirectory).hostProfiles.length === 0 && !await this.promptForProfiles(folder, project)) {
        return undefined;
      }

      await this.whileBusy(project.rootDirectory);
      return await this.sync(folder, project, true);
    } catch (error) {
      this.reportError(error);
      return undefined;
    }
  }

  /** "Conan: Select Profiles..." from the UI: picks profiles, then installs if the selection changed. */
  async selectProfilesInteractive(): Promise<InstallReport | undefined> {
    try {
      const folder = await this.pickManagedFolder();
      if (!folder) {
        return undefined;
      }

      const project = this.project(folder);
      return await this.promptForProfiles(folder, project) ? await this.sync(folder, project, false) : undefined;
    } catch (error) {
      this.reportError(error);
      return undefined;
    }
  }

  /** "Conan: Build Workspace" from the UI: picks the folder, and the configure preset if there's a choice. */
  async buildWorkspaceInteractive(): Promise<BuildReport | undefined> {
    try {
      const folder = await this.pickManagedFolder(
        project => project.kind === 'workspacePerPackage',
        "No Conan workspace whose packages build separately is open. Build Workspace builds a workspace's packages "
          + 'in dependency order when it has no root CMakeLists.txt.');
      if (!folder) {
        return undefined;
      }

      const project = this.project(folder);
      if (this.store.load(project.rootDirectory).hostProfiles.length === 0 && !await this.promptForProfiles(folder, project)) {
        return undefined;
      }

      // The presets to choose from are only known once the install (if one is needed) has run.
      const pick = (presets: readonly string[]) =>
        vscode.window.showQuickPick(presets, { placeHolder: `Choose the configure preset to build ${folder.name} with` });
      const report = await this.startBuild(folder, { pick }, undefined, 'command');
      if (report.succeeded) {
        void vscode.window.showInformationMessage(
          `Conan: built the ${report.packages.length} package(s) of ${folder.name} with '${report.configurePreset}'.`);
      } else if (report.configurePreset !== undefined) {
        const failed = report.packages.find(p => p.outcome === 'failed' || p.outcome === 'noConfiguration');
        void vscode.window.showErrorMessage(failed
          ? `Conan: building ${folder.name} stopped at ${failed.path}. See the Conan output for details.`
          : `Conan: ${folder.name} has no packages with presets to build. See the Conan output for details.`);
      } else if (report.install.configurePresets.length === 0) {
        void vscode.window.showWarningMessage(
          `Conan: '${folder.name}' has no Conan configure presets to build. See the Conan output for details.`);
      }
      return report;
    } catch (error) {
      this.reportError(error);
      return undefined;
    }
  }

  /**
   * The first time a Conan folder opens, offers to set it up rather than leaving the user to find the
   * commands. Shown once per folder: after "Not now" the folder is left to CMake Tools as usual.
   */
  private async runFirstTimeSetup(folder: vscode.WorkspaceFolder, project: ConanProject): Promise<void> {
    const what = isWorkspace(project)
      ? `'${folder.name}' is a Conan workspace (${path.basename(project.conanfilePath)}).`
      : `'${folder.name}' has a ${path.basename(project.conanfilePath)} and a CMakeLists.txt.`;
    const choice = await vscode.window.showInformationMessage(
      `${what} Install its Conan dependencies so CMake Tools can configure and build it?`,
      CHOOSE_PROFILES,
      NOT_NOW);

    // Profiles may have been chosen meanwhile (e.g. by an agent), in which case there's nothing to do.
    const state = this.store.load(project.rootDirectory);
    state.firstRunPromptShown = true;
    await this.store.save(project.rootDirectory, state);
    if (state.hostProfiles.length > 0) {
      return;
    }

    if (choice !== CHOOSE_PROFILES || !await this.promptForProfiles(folder, project)) {
      this.output.appendLine(`Conan dependencies for '${folder.name}' weren't installed. `
        + 'To set them up later, run "Conan: Select Profiles..." from the Command Palette.');
      return;
    }

    await this.sync(folder, project, false);
  }

  /** Lets the user pick profiles and saves them. False if cancelled. */
  private async promptForProfiles(folder: vscode.WorkspaceFolder, project: ConanProject): Promise<boolean> {
    const profiles = await this.listProfiles(folder);
    if (profiles.length === 0) {
      void vscode.window.showWarningMessage("No Conan profiles found. Create one with 'conan profile detect'.");
      return false;
    }

    const choice = await pickProfiles(profiles, this.store.load(project.rootDirectory), folder.name);
    if (!choice) {
      return false;
    }

    await this.saveChoice(folder, project, choice);
    return true;
  }

  private async saveChoice(folder: vscode.WorkspaceFolder, project: ConanProject, choice: ProfileChoice): Promise<void> {
    const state = this.store.load(project.rootDirectory);
    // Once profiles are chosen, by whatever means, the first-run prompt has nothing left to offer.
    await this.store.save(project.rootDirectory, { ...state, ...choice, firstRunPromptShown: true });

    const changed = await ensureCMakeToolsWaitsForConan(folder);
    if (changed.length > 0) {
      this.output.appendLine(`Set ${changed.join(' and ')} in ${folder.name}/.vscode/settings.json so that `
        + 'CMake Tools waits for Conan before configuring. This extension runs the configure instead.');
    }
  }

  /** Waits until no install or workspace build is running for the folder. */
  private async whileBusy(directory: string): Promise<void> {
    for (let busy = this.busy(directory); busy; busy = this.busy(directory)) {
      await busy.catch(() => undefined);
    }
  }

  private busy(directory: string): Promise<unknown> | undefined {
    return this.running.get(directory) ?? this.building.get(directory);
  }

  private sync(
    folder: vscode.WorkspaceFolder,
    project: ConanProject,
    force: boolean,
    cancellation?: vscode.CancellationToken,
    caller: Caller = 'command',
  ): Promise<InstallReport> {
    const directory = project.rootDirectory;
    if (this.running.has(directory)) {
      return Promise.reject(new ConanRequestError(`A Conan install is already running for '${folder.name}'.`));
    }
    if (this.building.has(directory)) {
      return Promise.reject(new ConanRequestError(`A workspace build is running for '${folder.name}'; install once it finishes.`));
    }

    return this.startSync(folder, project, force, cancellation, caller);
  }

  /** Runs the install, recording it as running; the caller has checked that nothing else is. */
  private startSync(
    folder: vscode.WorkspaceFolder,
    project: ConanProject,
    force: boolean,
    cancellation: vscode.CancellationToken | undefined,
    caller: Caller,
  ): Promise<InstallReport> {
    const directory = project.rootDirectory;
    const running = this.runSync(folder, project, force, cancellation, caller).finally(() => {
      this.running.delete(directory);
      if (this.recheckAfterInstall.delete(directory)) {
        void this.onInputsChanged(folder, ['files changed during the install']);
      }
    });
    this.running.set(directory, running);
    return running;
  }

  private async runSync(
    folder: vscode.WorkspaceFolder,
    project: ConanProject,
    force: boolean,
    cancellation: vscode.CancellationToken | undefined,
    caller: Caller,
  ): Promise<InstallReport> {
    const directory = project.rootDirectory;
    const perPackage = project.kind === 'workspacePerPackage';
    const log = (line: string) => this.output.appendLine(line);
    let result: SyncResult;
    if (!force && await isUpToDate(project, this.store, this.cli(folder))) {
      result = { outcome: 'upToDate', profiles: [], configurePresetNames: currentConfigurePresetNames(project, this.store) };
    } else {
      const layout = layoutHint(project);
      if (layout) {
        log(`Warning: ${layout}`);
      }

      this.output.show(true);
      result = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Conan: installing dependencies for ${folder.name}`, cancellable: true },
        (_progress, token) => {
          const abort = new AbortController();
          token.onCancellationRequested(() => abort.abort());
          cancellation?.onCancellationRequested(() => abort.abort());
          // Already known to be out of date (or forced), so don't check again.
          return syncDependencies(project, this.store, this.cli(folder), { force: true, onLine: log, signal: abort.signal });
        });
      this.reportResult(folder, result);
    }

    await this.updateSourceDirectory(folder, project);
    void this.updateContext();

    let configuredPreset: string | undefined;
    if (result.outcome !== 'userPresetsNotOwned' && result.outcome !== 'conanTooOld') {
      // A package fails to configure until its workspace dependencies are built, so for a workspace
      // whose packages build separately, only select the preset: Build Workspace configures them.
      configuredPreset = perPackage
        ? await selectConanPreset(result.configurePresetNames, () => undefined)
        : await configureWithConanPreset(result.configurePresetNames, log);
      if (perPackage && result.outcome !== 'upToDate' && result.configurePresetNames.length > 0 && !this.building.has(directory)) {
        log(`The packages of '${folder.name}' build as separate CMake projects, and a package fails to configure until its `
          + 'workspace dependencies are built. Run "Conan: Build Workspace" to configure and build them in dependency order.');
      }
    }

    const state = this.store.load(directory);
    return {
      folder: folder.uri.fsPath,
      outcome: result.outcome,
      profiles: result.profiles.map(p => ({
        profile: p.profile,
        succeeded: p.exitCode === 0,
        exitCode: p.exitCode,
        errorOutput: p.exitCode === 0 ? undefined : p.errorOutput,
      })),
      configurePresets: result.configurePresetNames,
      configuredPreset,
      cmakeUsage: cmakeUsageOf(state.cmakeUsage, state.hostProfiles),
      hints: installHints({
        kind: project.kind,
        usesCmakeLayout: project.usesCmakeLayout,
        hasRootConanfile: project.hasRootConanfile,
        outcome: result.outcome,
        profiles: result.profiles.map(p => ({
          profile: p.profile,
          succeeded: p.exitCode === 0,
          hasPresets: p.presetsFiles.some(file => fs.existsSync(file)),
        })),
        configurePresets: result.configurePresetNames,
        configuredPreset,
        minimumWorkspaceConanVersion: formatVersion(MINIMUM_WORKSPACE_CONAN_VERSION),
      }, caller),
    };
  }

  /**
   * Points cmake.sourceDirectory at a workspace's packages when they build separately, so CMake Tools
   * loads each as a project; otherwise removes the setting if this extension wrote it.
   */
  private async updateSourceDirectory(folder: vscode.WorkspaceFolder, project: ConanProject): Promise<void> {
    const directory = project.rootDirectory;
    const packages = project.kind === 'workspacePerPackage' ? workspacePackages(project, this.store) : [];
    try {
      if (!await reconcileSourceDirectory(folder, this.store, directory, packages)) {
        this.output.appendLine(`Warning: cmake.sourceDirectory in ${folder.name}/.vscode/settings.json wasn't set by this extension, so it's left as it is. `
          + "CMake Tools loads the CMake projects it lists rather than the workspace's packages: "
          + packages.map(p => relativePath(directory, p)).join(', ') + '.');
      }
    } catch (error) {
      this.output.appendLine(`Couldn't update cmake.sourceDirectory for '${folder.name}': ${describeError(error)}`);
    }
  }

  private async runBuild(
    folder: vscode.WorkspaceFolder,
    project: ConanProject,
    choice: PresetChoice,
    cancellation: vscode.CancellationToken | undefined,
    caller: Caller,
  ): Promise<BuildReport> {
    const directory = project.rootDirectory;
    // Called before anything is awaited, so the install is recorded as running at once.
    const install = await this.startSync(folder, project, false, cancellation, caller);
    const presets = currentConfigurePresetNames(project, this.store);
    const requested = choice.requested;
    const report = (configurePreset: string | undefined, result?: WorkspaceBuildResult): BuildReport => {
      const packages = (result?.packages ?? []).map(p => ({
        path: relativePath(directory, p.folder),
        outcome: p.outcome,
        configured: p.configured,
        exitCode: p.exitCode,
        errorOutput: p.errorOutput,
      }));
      return {
        folder: folder.uri.fsPath,
        succeeded: result !== undefined && packages.length > 0 && buildSucceeded(result),
        install,
        configurePreset,
        packages,
        hints: buildHints({ kind: project.kind, configurePresets: presets, requestedPreset: requested, configurePreset, packages }, caller),
      };
    };

    let preset = chooseConfigurePreset(presets, requested, await this.packagePreset(project));
    if (preset === undefined && requested === undefined && choice.pick && presets.length > 0) {
      preset = await choice.pick(presets);
      if (preset === undefined) {
        throw cancelled();
      }
    }
    if (preset === undefined) {
      return report(undefined);
    }

    const api = await cmakeToolsApi();
    if (!api) {
      throw new ConanRequestError("CMake Tools' API isn't available, so the workspace can't be built. "
        + 'Check that the CMake Tools extension is installed, enabled and up to date.');
    }

    // CMake Tools must load the packages, in case cmake.sourceDirectory was changed by hand.
    await this.updateSourceDirectory(folder, project);
    this.output.show(true);
    const result = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Conan: building the packages of ${folder.name}`, cancellable: true },
      (_progress, token) => {
        const abort = new AbortController();
        token.onCancellationRequested(() => abort.abort());
        cancellation?.onCancellationRequested(() => abort.abort());
        return buildWorkspace(project, this.store, preset, new CMakeToolsPackageBuilder(api), line => this.output.appendLine(line), abort.signal);
      });

    this.output.appendLine('========== Build Workspace summary ==========');
    for (const p of result.packages) {
      this.output.appendLine(`  ${relativePath(directory, p.folder)}: ${p.outcome}${p.configured ? ' (configured first)' : ''}`);
    }
    return report(preset, result);
  }

  /** The configure preset CMake Tools has selected for the workspace's first package, if any. */
  private async packagePreset(project: ConanProject): Promise<string | undefined> {
    const first = workspacePackages(project, this.store)[0];
    const api = first && await cmakeToolsApi();
    return api ? projectConfigurePreset(api, first) : undefined;
  }

  /**
   * Called (debounced) when a folder's conanfile, conanws.py, conanws.yml, conan.lock, conandata.yml,
   * .conanrc, workspace packages or Conan profiles change. If the install is now out of date, offers
   * to reinstall, or reinstalls straight away when conan.autoInstallOnChange is on.
   */
  private async onInputsChanged(folder: vscode.WorkspaceFolder, reasons: string[]): Promise<void> {
    try {
      void this.updateContext();
      const project = findConanProject(folder.uri.fsPath);
      if (!project || this.store.load(project.rootDirectory).hostProfiles.length === 0) {
        return;
      }

      const directory = project.rootDirectory;
      if (this.busy(directory)) {
        this.recheckAfterInstall.add(directory);
        return;
      }

      if (this.prompting.has(directory) || await isUpToDate(project, this.store, this.cli(folder))) {
        return;
      }

      const why = reasons.join('; ');
      this.output.appendLine(`Conan dependencies for '${folder.name}' are out of date: ${why}.`);
      if (vscode.workspace.getConfiguration('conan', folder.uri).get<boolean>('autoInstallOnChange')) {
        await this.sync(folder, project, false);
        return;
      }

      this.prompting.add(directory);
      let choice: string | undefined;
      try {
        choice = await vscode.window.showInformationMessage(
          `Conan dependencies for '${folder.name}' are out of date (${why}).`, INSTALL_NOW, ALWAYS_INSTALL);
      } finally {
        this.prompting.delete(directory);
      }

      if (choice === ALWAYS_INSTALL) {
        await vscode.workspace.getConfiguration('conan', folder.uri)
          .update('autoInstallOnChange', true, vscode.ConfigurationTarget.Global);
      }
      if (choice === INSTALL_NOW || choice === ALWAYS_INSTALL) {
        await this.whileBusy(directory);
        await this.sync(folder, project, false);
      }
    } catch (error) {
      this.reportError(error);
    }
  }

  private reportResult(folder: vscode.WorkspaceFolder, result: SyncResult): void {
    if (result.outcome === 'conanTooOld') {
      void vscode.window.showErrorMessage(`Conan: '${folder.name}' is a Conan workspace, which needs Conan `
        + `${formatVersion(MINIMUM_WORKSPACE_CONAN_VERSION)} or later. Upgrade Conan (e.g. pip install -U conan), then install again.`);
      return;
    }

    if (result.outcome === 'upToDate' || result.outcome === 'userPresetsNotOwned') {
      return;
    }

    this.output.appendLine('========== Conan install summary ==========');
    for (const profile of result.profiles) {
      this.output.appendLine(profile.exitCode === 0
        ? `  ${profile.profile}: succeeded`
        : `  ${profile.profile}: FAILED (exit code ${profile.exitCode})`);
    }

    const failed = result.profiles.filter(profile => profile.exitCode !== 0).length;
    if (failed > 0) {
      void vscode.window.showErrorMessage(
        `Conan: ${failed} of ${result.profiles.length} profile(s) failed for ${folder.name}. See the Conan output for details.`);
    } else if (findConanProject(folder.uri.fsPath)?.kind === 'workspacePerPackage' && result.configurePresetNames.length > 0
      && !this.building.has(folder.uri.fsPath)) {
      // Not when the install is Build Workspace's own first step.
      void vscode.window.showInformationMessage(
        `Conan: installed the dependencies of ${folder.name}. Its packages build separately: build them in dependency order with Build Workspace.`,
        BUILD_WORKSPACE).then(choice => {
        if (choice === BUILD_WORKSPACE) {
          void vscode.commands.executeCommand('conan.buildWorkspace');
        }
      });
    }
  }

  /** The managed folder to act on: the only one, or the user's pick if there are several. */
  private async pickManagedFolder(
    filter: (project: ConanProject) => boolean = () => true,
    noneMessage = `No Conan CMake project is open. A folder needs ${PROJECT_REQUIREMENT}.`,
  ): Promise<vscode.WorkspaceFolder | undefined> {
    const folders = this.managedFolders().filter(folder => {
      const project = findConanProject(folder.uri.fsPath);
      return project !== undefined && filter(project);
    });
    if (folders.length <= 1) {
      if (folders.length === 0) {
        void vscode.window.showWarningMessage(noneMessage);
      }
      return folders[0];
    }

    const pick = await vscode.window.showQuickPick(folders.map(folder => ({ label: folder.name, folder })), {
      placeHolder: 'Choose the Conan project folder',
    });
    return pick?.folder;
  }

  private managedFolders(): vscode.WorkspaceFolder[] {
    return (vscode.workspace.workspaceFolders ?? []).filter(folder => isConanCMakeProject(folder.uri.fsPath));
  }

  private project(folder: vscode.WorkspaceFolder): ConanProject {
    const project = findConanProject(folder.uri.fsPath);
    if (!project) {
      throw new ConanRequestError(`'${folder.name}' isn't a Conan CMake project: it needs ${PROJECT_REQUIREMENT}.`);
    }
    return project;
  }

  private cli(folder?: vscode.WorkspaceFolder): ConanCli {
    // Run in the folder so Conan honours a .conanrc there (see ConanCli).
    return new ConanCli(vscode.workspace.getConfiguration('conan', folder?.uri).get<string>('executable') || 'conan', folder?.uri.fsPath);
  }

  /** Reports a failure from an interactive flow to the user. */
  reportError(error: unknown): void {
    const message = describeError(error);
    this.output.appendLine(message);
    if (!isAbort(error)) {
      void vscode.window.showErrorMessage(message);
    }
  }
}

/** A message for a failure, worded for both people and agents. */
export function describeError(error: unknown): string {
  if (isAbort(error)) {
    return 'Cancelled.';
  }
  if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
    return "Couldn't run Conan. Install Conan 2, or set 'conan.executable' to its full path.";
  }
  return error instanceof ConanRequestError ? error.message : `Conan: ${error instanceof Error ? error.message : String(error)}`;
}

function cancelled(): Error {
  const error = new Error('Cancelled.');
  error.name = 'AbortError';
  return error;
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function describeFolders(folders: readonly vscode.WorkspaceFolder[]): string {
  return folders.map(folder => `${folder.name} (${folder.uri.fsPath})`).join(', ');
}

function samePath(a: string, b: string): boolean {
  const normalize = (p: string) => {
    const resolved = path.resolve(p);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return normalize(a) === normalize(b);
}
