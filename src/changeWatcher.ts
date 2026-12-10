import * as path from 'node:path';
import * as vscode from 'vscode';
import { pathKey } from './core/conanCli';
import { WORKSPACE_FILE_NAMES } from './core/conanProject';
import { CONAN_INPUT_FILES } from './core/fingerprint';

// A burst of saves (or a tool rewriting several files) is treated as one change.
const DEBOUNCE_MS = 2000;

/** What changed, for the user-facing message (e.g. "conanfile.txt changed"). */
export type ChangeHandler = (folder: vscode.WorkspaceFolder, reasons: string[]) => Promise<void>;

/** Where a folder's watch finds what to watch; each is undefined (or empty) if Conan can't say. */
export interface WatchSources {
  /** The folder's Conan home ('conan config home' run in the folder). */
  conanHome(folder: vscode.WorkspaceFolder): Promise<string | undefined>;
  /** For a Conan workspace, its packages' folders ('conan workspace info'); none otherwise. */
  packageFolders(folder: vscode.WorkspaceFolder): Promise<string[]>;
}

/**
 * Watches each managed folder's Conan inputs: the conanfile, conanws.py, conanws.yml, conan.lock,
 * conandata.yml and .conanrc in the folder, a workspace's packages' conanfiles, conan.lock and
 * conandata.yml, and the profiles in the folder's Conan home. A root CMakeLists.txt that appears or
 * goes counts too, as it changes how a workspace installs. A change only means "check": the handler
 * compares fingerprints, so saves that don't change anything are ignored there.
 */
export class ChangeWatcher implements vscode.Disposable {
  private readonly folders = new Map<string, FolderWatch>();

  constructor(private readonly onChange: ChangeHandler, private readonly sources: WatchSources) {}

  async watch(folder: vscode.WorkspaceFolder): Promise<void> {
    const key = folder.uri.toString();
    if (this.folders.has(key)) {
      return;
    }

    const watch = new FolderWatch(folder, this.onChange, this.sources);
    this.folders.set(key, watch);
    await watch.start();
  }

  unwatch(folder: vscode.WorkspaceFolder): void {
    const key = folder.uri.toString();
    this.folders.get(key)?.dispose();
    this.folders.delete(key);
  }

  dispose(): void {
    this.folders.forEach(watch => watch.dispose());
    this.folders.clear();
  }
}

class FolderWatch implements vscode.Disposable {
  private readonly inputs: vscode.FileSystemWatcher;
  private profiles?: vscode.FileSystemWatcher;
  private profilesFolder?: string;
  private readonly packages = new Map<string, vscode.FileSystemWatcher>();
  private timer?: NodeJS.Timeout;
  private readonly reasons = new Set<string>();
  private disposed = false;

  constructor(
    private readonly folder: vscode.WorkspaceFolder,
    private readonly onChange: ChangeHandler,
    private readonly sources: WatchSources,
  ) {
    const names = [...CONAN_INPUT_FILES, ...WORKSPACE_FILE_NAMES, '.conanrc', 'CMakeLists.txt'];
    this.inputs = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, `{${names.join(',')}}`));
    const onInput = (uri: vscode.Uri, kind: 'changed' | 'created' | 'deleted') => {
      const name = path.basename(uri.fsPath);
      if (name === 'CMakeLists.txt' && kind === 'changed') {
        return; // Only whether it's there matters to Conan.
      }
      if (name === '.conanrc') {
        // The Conan home (and so the profiles to watch) may have moved.
        void this.watchProfiles();
      }
      if ((WORKSPACE_FILE_NAMES as readonly string[]).includes(name)) {
        // The workspace's packages may have changed.
        void this.watchPackages();
      }
      this.schedule(kind === 'changed' ? `${name} changed` : `${name} was ${kind}`);
    };
    this.inputs.onDidChange(uri => onInput(uri, 'changed'));
    this.inputs.onDidCreate(uri => onInput(uri, 'created'));
    this.inputs.onDidDelete(uri => onInput(uri, 'deleted'));
  }

  async start(): Promise<void> {
    await Promise.all([this.watchProfiles(), this.watchPackages()]);
  }

  /** (Re)creates the watcher on <Conan home>/profiles, following the folder's current Conan home. */
  private async watchProfiles(): Promise<void> {
    const home = await this.sources.conanHome(this.folder);
    const profilesFolder = home ? path.join(home, 'profiles') : undefined;
    if (this.disposed || profilesFolder === this.profilesFolder) {
      return;
    }

    this.profiles?.dispose();
    this.profiles = undefined;
    this.profilesFolder = profilesFolder;
    if (!profilesFolder) {
      return;
    }

    this.profiles = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(profilesFolder), '**/*'));
    const onProfile = (uri: vscode.Uri) => {
      const name = path.relative(profilesFolder, uri.fsPath).split(path.sep).join('/');
      this.schedule(`Conan profile '${name}' changed`);
    };
    this.profiles.onDidChange(onProfile);
    this.profiles.onDidCreate(onProfile);
    this.profiles.onDidDelete(onProfile);
  }

  /** Watches the Conan inputs in each of a workspace's package folders, following its current packages. */
  private async watchPackages(): Promise<void> {
    const folders = await this.sources.packageFolders(this.folder);
    if (this.disposed) {
      return;
    }

    const root = pathKey(this.folder.uri.fsPath);
    const wanted = new Map(folders.filter(folder => pathKey(folder) !== root).map(folder => [pathKey(folder), folder]));
    for (const [key, watcher] of this.packages) {
      if (!wanted.has(key)) {
        watcher.dispose();
        this.packages.delete(key);
      }
    }

    for (const [key, folder] of wanted) {
      if (this.packages.has(key)) {
        continue;
      }

      const watcher = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(vscode.Uri.file(folder), `{${CONAN_INPUT_FILES.join(',')}}`));
      const onInput = (uri: vscode.Uri) => {
        const name = path.relative(this.folder.uri.fsPath, uri.fsPath).split(path.sep).join('/');
        this.schedule(`${name} changed`);
      };
      watcher.onDidChange(onInput);
      watcher.onDidCreate(onInput);
      watcher.onDidDelete(onInput);
      this.packages.set(key, watcher);
    }
  }

  private schedule(reason: string): void {
    this.reasons.add(reason);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      const reasons = [...this.reasons];
      this.reasons.clear();
      if (!this.disposed) {
        void this.onChange(this.folder, reasons);
      }
    }, DEBOUNCE_MS);
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.timer);
    this.inputs.dispose();
    this.profiles?.dispose();
    this.packages.forEach(watcher => watcher.dispose());
    this.packages.clear();
  }
}
