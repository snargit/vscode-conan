import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { cleanCache, MaintenanceContext, removeUnused } from './cacheMaintenance';
import { ConanController, describeError } from './controller';
import {
  cacheItem,
  cacheItemText,
  ConanCacheItem,
  ConanPackageInfo,
  ConanRevision,
  groupByName,
  matchesSearch,
  packageSummary,
  withoutContained,
} from './core/conanCache';
import { totalBytes } from './core/conanCacheMaintenance';
import { CacheFolder, pathKey } from './core/conanCli';
import { parseProfileInfo } from './core/conanProfileInfo';
import { ConanProject } from './core/conanProject';
import { ConanRemote } from './core/conanRemote';
import {
  CacheNodeFacts,
  cacheFolderNames,
  diskUseSection,
  cacheNodeDetails,
  count,
  dependencyDescription,
  dependencyDetails,
  DetailSection,
  Details,
  detailsMarkdown,
  FolderRow,
  installedDescription,
  installedProfileDetails,
  KIND_TEXT,
  profileDetails,
  projectKindText,
  remoteDescription,
  remoteDetails,
  revisionDescription,
  sizeText,
  tooltipMarkdown,
} from './core/explorerText';
import { folderSize } from './core/files';
import { findNode, InstalledGraph, InstallGraph, InstallGraphNode, InstallGraphRequirement, nodeCacheItem } from './core/installGraph';
import { FolderState } from './core/settings';

/**
 * The Conan Explorer: a tree in the Conan view container with the install of each open Conan
 * project, and the profiles, remotes and local cache of the Conan home. Ported from VsConan's
 * Conan Explorer.
 *
 * Its commands act only on nodes of this tree, so another extension or an agent cannot give them an
 * item to remove. Remove from Cache, Clean Cache, Remove Unused Packages and Log Out always ask the
 * user first. The text it shows never
 * has a password, a token, an environment value or a configuration value that can be a secret.
 */

export const EXPLORER_VIEW = 'conan.explorer';
const DETAILS_SCHEME = 'conan-explorer';
const FILTERED_CONTEXT = 'conan.explorerFiltered';
const TITLE = 'Conan Explorer';

interface ExplorerFolder {
  readonly folder: vscode.WorkspaceFolder;
  readonly project: ConanProject;
  readonly state: FolderState;
}

type GroupKind = 'folder' | 'profiles' | 'remotes' | 'cache';

type Node =
  | { readonly kind: 'message'; readonly id: string; readonly text: string; readonly error?: boolean }
  | { readonly kind: 'group'; readonly id: string; readonly group: GroupKind; readonly folder?: ExplorerFolder; readonly label: string }
  | { readonly kind: 'installedProfile'; readonly id: string; readonly profile: string; readonly installed?: InstalledGraph }
  | {
    readonly kind: 'dependency';
    readonly id: string;
    readonly graph: InstallGraph;
    readonly node: InstallGraphNode;
    readonly requirement: InstallGraphRequirement;
  }
  | { readonly kind: 'profile'; readonly id: string; readonly name: string }
  | { readonly kind: 'remote'; readonly id: string; readonly remote: ConanRemote }
  | { readonly kind: 'name'; readonly id: string; readonly name: string; readonly references: readonly string[] }
  | { readonly kind: 'reference'; readonly id: string; readonly item: ConanCacheItem }
  | { readonly kind: 'recipeRevision'; readonly id: string; readonly item: ConanCacheItem; readonly revision: ConanRevision; readonly latest: boolean }
  | { readonly kind: 'package'; readonly id: string; readonly item: ConanCacheItem; readonly info: ConanPackageInfo }
  | { readonly kind: 'packageRevision'; readonly id: string; readonly item: ConanCacheItem; readonly revision: ConanRevision; readonly latest: boolean };

type CacheNode = Extract<Node, { kind: 'name' | 'reference' | 'recipeRevision' | 'package' | 'packageRevision' }>;

/** What the Conan home has. Each part is a value, or the error that Conan gave. */
interface HomeData {
  readonly home?: string;
  readonly storage?: string;
  readonly profiles: readonly string[] | Error;
  readonly remotes: readonly ConanRemote[] | Error;
  readonly references: readonly string[] | Error;
}

function isCacheNode(node: Node): node is CacheNode {
  return node.kind === 'name' || node.kind === 'reference' || node.kind === 'recipeRevision' || node.kind === 'package' || node.kind === 'packageRevision';
}

async function settle<T>(work: Promise<T>): Promise<T | Error> {
  try {
    return await work;
  } catch (error) {
    return new Error(describeError(error));
  }
}

/** The read-only documents that Show Details opens. */
class DetailsDocuments implements vscode.TextDocumentContentProvider {
  private readonly contents = new Map<string, string>();
  private readonly changed = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.changed.event;

  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.contents.get(uri.toString()) ?? '';
  }

  /** Keeps the text of `details`, and gives the URI of its document. */
  add(details: Details): vscode.Uri {
    const name = details.title.replace(/[\\/:*?"<>|#%]/g, '-') || 'details';
    const uri = vscode.Uri.from({ scheme: DETAILS_SCHEME, path: `/${name} (Conan).md` });
    this.contents.set(uri.toString(), detailsMarkdown(details));
    this.changed.fire(uri);
    return uri;
  }

  dispose(): void {
    this.changed.dispose();
  }
}

export class ConanExplorer implements vscode.TreeDataProvider<Node>, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  private readonly view: vscode.TreeView<Node>;
  private readonly documents = new DetailsDocuments();
  private readonly disposables: vscode.Disposable[] = [];
  /** The nodes that this tree made. The commands act on these only. */
  private known = new WeakSet<Node>();
  private homeData?: Promise<HomeData>;
  private readonly children = new Map<string, Promise<Node[]>>();
  private filter = '';
  /** True while a removal or a clean runs. Only one runs at a time. */
  private removing = false;
  /** The Local Cache group, for a new description when a measurement of the cache finishes. */
  private cacheGroup?: Node;
  /** The document of the details of Local Cache, if Show Details opened it. It shows each new measurement. */
  private cacheDetails?: vscode.Uri;

  constructor(private readonly controller: ConanController, private readonly output: vscode.OutputChannel) {
    this.view = vscode.window.createTreeView(EXPLORER_VIEW, { treeDataProvider: this, canSelectMany: true, showCollapseAll: true });
    const command = (name: string, run: (node?: Node, nodes?: readonly Node[]) => unknown) =>
      vscode.commands.registerCommand(`conan.explorer.${name}`, (node?: Node, nodes?: readonly Node[]) => run(node, nodes));
    this.disposables.push(
      this.view,
      this.documents,
      this.changed,
      vscode.workspace.registerTextDocumentContentProvider(DETAILS_SCHEME, this.documents),
      controller.onDidChange(() => this.refresh()),
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.refresh()),
      controller.cacheMeter.onDidChange(storage => this.onCacheMeasured(storage)),
      command('refresh', () => this.refresh(true)),
      command('filter', () => this.askFilter()),
      command('clearFilter', () => this.setFilter('')),
      command('showDetails', node => this.showDetails(node)),
      command('openProfile', node => this.openProfile(node)),
      command('openFolder', node => this.openFolder(node, false)),
      command('copyPath', node => this.openFolder(node, true)),
      command('copyReference', (node, nodes) => this.copy(node, nodes)),
      command('copyName', (node, nodes) => this.copy(node, nodes)),
      command('remove', (node, nodes) => this.remove(node, nodes)),
      command('logIn', node => this.logIn(node)),
      command('logOut', node => this.logOut(node)),
      command('cleanCache', () => this.maintain(cleanCache)),
      command('removeUnused', () => this.maintain(removeUnused)),
    );
    void vscode.commands.executeCommand('setContext', FILTERED_CONTEXT, false);
  }

  dispose(): void {
    this.disposables.forEach(disposable => disposable.dispose());
  }

  /**
   * Reads everything again. The tree keeps the nodes that are still there, and their expanded state.
   * @param invalidate true to also record that the last measurement of the cache is not current.
   */
  refresh(invalidate = false): void {
    const storage = this.loaded?.storage;
    if (invalidate && storage) {
      this.controller.cacheMeter.invalidate(storage);
    }
    this.homeData = undefined;
    this.children.clear();
    this.known = new WeakSet();
    this.changed.fire(undefined);
  }

  // ---- The tree --------------------------------------------------------------------------------

  getTreeItem(node: Node): vscode.TreeItem {
    const item = new vscode.TreeItem(this.label(node), this.collapsible(node));
    item.id = node.id;
    item.description = this.description(node);
    item.iconPath = icon(node);
    item.contextValue = contextValue(node);
    const tooltip = this.tooltip(node);
    if (tooltip) {
      item.tooltip = new vscode.MarkdownString(tooltip);
    }
    if (node.kind === 'profile') {
      item.command = { command: 'conan.explorer.openProfile', title: 'Open Profile', arguments: [node] };
    }
    return item;
  }

  async getChildren(node?: Node): Promise<Node[]> {
    const children = await this.childrenOf(node);
    children.forEach(child => this.known.add(child));
    return children;
  }

  private childrenOf(node?: Node): Promise<Node[]> {
    if (!node) {
      return this.roots();
    }

    switch (node.kind) {
      case 'group':
        return this.groupChildren(node);
      case 'installedProfile':
        return Promise.resolve(node.installed ? this.dependencies(node.id, node.installed.graph, node.installed.graph.nodes[0]) : []);
      case 'dependency':
        return Promise.resolve(this.dependencies(node.id, node.graph, node.node));
      case 'name':
        return Promise.resolve(node.references.map(reference => ({ kind: 'reference', id: `cache/ref/${reference}`, item: cacheItem(reference) })));
      case 'reference':
        return this.lazy(node.id, async () => {
          const revisions = await this.homeCli().listRecipeRevisions(node.item.reference);
          return revisions.map((revision, index): Node => ({
            kind: 'recipeRevision',
            id: `cache/rrev/${node.item.reference}#${revision.id}`,
            item: cacheItem(node.item.reference, revision.id),
            revision,
            latest: index === 0,
          }));
        });
      case 'recipeRevision':
        return this.lazy(node.id, async () => {
          const packages = await this.homeCli().listPackages(node.item);
          return packages.map((info): Node => {
            const item = cacheItem(node.item.reference, node.item.recipeRevision, info.packageId);
            return { kind: 'package', id: `cache/pkg/${cacheItemText(item)}`, item, info };
          });
        });
      case 'package':
        return this.lazy(node.id, async () => {
          const revisions = await this.homeCli().listPackageRevisions(node.item);
          return revisions.map((revision, index): Node => {
            const item = cacheItem(node.item.reference, node.item.recipeRevision, node.item.packageId, revision.id);
            return { kind: 'packageRevision', id: `cache/prev/${cacheItemText(item)}`, item, revision, latest: index === 0 };
          });
        });
      default:
        return Promise.resolve([]);
    }
  }

  getParent(): undefined {
    return undefined;
  }

  private async roots(): Promise<Node[]> {
    const folders = this.controller.explorerFolders();
    const groups: Node[] = folders.map(folder => ({
      kind: 'group',
      id: `folder:${folder.folder.uri.toString()}`,
      group: 'folder',
      folder,
      label: folders.length === 1 ? 'This Folder' : folder.folder.name,
    }));
    groups.push(
      { kind: 'group', id: 'profiles', group: 'profiles', label: 'Profiles' },
      { kind: 'group', id: 'remotes', group: 'remotes', label: 'Remotes' },
      { kind: 'group', id: 'cache', group: 'cache', label: 'Local Cache' },
    );
    this.cacheGroup = groups[groups.length - 1];
    // The descriptions of the groups need the counts.
    await this.home();
    return groups;
  }

  private async groupChildren(node: Extract<Node, { kind: 'group' }>): Promise<Node[]> {
    if (node.group === 'folder') {
      return node.folder ? this.folderChildren(node.id, node.folder) : [];
    }

    const data = await this.home();
    switch (node.group) {
      case 'profiles':
        return data.profiles instanceof Error ? [message(node.id, data.profiles.message, true)]
          : data.profiles.length === 0 ? [message(node.id, 'The Conan home has no profiles. Run "conan profile detect" to make one.')]
            : data.profiles.map(name => ({ kind: 'profile', id: `profile:${name}`, name }));
      case 'remotes':
        return data.remotes instanceof Error ? [message(node.id, data.remotes.message, true)]
          : data.remotes.length === 0 ? [message(node.id, 'No remotes. Use "conan remote add" to add one.')]
            : data.remotes.map(remote => ({ kind: 'remote', id: `remote:${remote.name}`, remote }));
      default: {
        if (data.references instanceof Error) {
          return [message(node.id, data.references.message, true)];
        }
        const shown = data.references.filter(reference => matchesSearch(reference, this.filter));
        if (shown.length === 0) {
          return [message(node.id, data.references.length === 0 ? 'The local cache is empty.' : `No reference matches '${this.filter}'.`)];
        }
        return groupByName(shown).map(({ name, references }) => ({ kind: 'name', id: `cache/name/${name}`, name, references }));
      }
    }
  }

  private folderChildren(parent: string, info: ExplorerFolder): Node[] {
    if (info.project.kind === 'workspacePerPackage') {
      return [message(parent, 'Conan does not report the dependency graph of a workspace whose packages build separately.')];
    }

    const profiles = [...new Set(info.state.hostProfiles)];
    if (profiles.length === 0) {
      return [message(parent, 'Not installed. Use "Conan: Install Dependencies".')];
    }

    return profiles.map(profile => {
      const installed = info.state.installGraphs?.[profile];
      return { kind: 'installedProfile', id: `${parent}/installed/${profile}`, profile, ...(installed ? { installed } : {}) };
    });
  }

  /** The direct dependencies of `parent` in the graph. */
  private dependencies(parentId: string, graph: InstallGraph, parent: InstallGraphNode | undefined): Node[] {
    const keys = new Set<string>();
    const nodes: Node[] = [];
    for (const requirement of parent?.requires ?? []) {
      const node = findNode(graph, requirement.node);
      if (!node) {
        continue;
      }
      let key = node.ref + (requirement.build ? ':build' : '') + (requirement.test ? ':test' : '');
      if (keys.has(key)) {
        key += `:${node.id}`;
      }
      keys.add(key);
      nodes.push({ kind: 'dependency', id: `${parentId}/${key}`, graph, node, requirement });
    }
    return nodes;
  }

  /** Children that Conan gives, read once until the next refresh. A failure shows as a message. */
  private lazy(id: string, load: () => Promise<Node[]>): Promise<Node[]> {
    let children = this.children.get(id);
    if (!children) {
      children = load().catch(error => [message(id, describeError(error), true)]);
      this.children.set(id, children);
    }
    return children;
  }

  /** The folder whose .conanrc decides the Conan home: the first Conan project, or else the first folder. */
  private homeFolder(): vscode.WorkspaceFolder | undefined {
    return this.controller.explorerFolders()[0]?.folder ?? vscode.workspace.workspaceFolders?.[0];
  }

  private homeCli() {
    return this.controller.conanCli(this.homeFolder());
  }

  private home(): Promise<HomeData> {
    this.homeData ??= (async () => {
      const cli = this.homeCli();
      const [home, profiles, remotes, references] = await Promise.all([
        settle(cli.configHome()),
        settle(cli.listProfiles()),
        settle(cli.listRemotes()),
        settle(cli.listReferences()),
      ]);
      const storage = home instanceof Error ? undefined : await settle(cli.cacheStorageFolder(home));
      const data: HomeData = {
        ...(home instanceof Error ? {} : { home }),
        ...(storage === undefined || storage instanceof Error ? {} : { storage }),
        profiles,
        remotes,
        references,
      };
      this.loaded = data;
      return data;
    })();
    return this.homeData;
  }

  /** The home data if it is loaded. getTreeItem cannot wait. */
  private loaded?: HomeData;

  private label(node: Node): string {
    switch (node.kind) {
      case 'message':
        return node.text;
      case 'group':
        return node.label;
      case 'installedProfile':
        return node.profile;
      case 'dependency':
        return node.node.ref;
      case 'profile':
      case 'name':
        return node.name;
      case 'remote':
        return node.remote.name;
      case 'reference':
        return node.item.reference;
      case 'recipeRevision':
      case 'packageRevision':
        return node.revision.id;
      case 'package':
        return node.info.packageId;
    }
  }

  private collapsible(node: Node): vscode.TreeItemCollapsibleState {
    const { Collapsed, Expanded, None } = vscode.TreeItemCollapsibleState;
    switch (node.kind) {
      case 'group':
        return Expanded;
      case 'installedProfile':
        return (node.installed?.graph.nodes[0]?.requires.length ?? 0) > 0 ? Collapsed : None;
      case 'dependency':
        return node.node.requires.length > 0 ? Collapsed : None;
      case 'name':
      case 'reference':
      case 'recipeRevision':
      case 'package':
        return Collapsed;
      default:
        return None;
    }
  }

  private description(node: Node): string | undefined {
    switch (node.kind) {
      case 'group':
        return this.groupDescription(node);
      case 'installedProfile':
        return installedDescription(node.installed);
      case 'dependency':
        return dependencyDescription(node.node, node.requirement);
      case 'remote':
        return remoteDescription(node.remote);
      case 'name':
        return node.references.length > 1 ? count(node.references.length, 'reference') : undefined;
      case 'recipeRevision':
      case 'packageRevision':
        return revisionDescription(node.revision, node.latest);
      case 'package':
        return packageSummary(node.info);
      default:
        return undefined;
    }
  }

  private groupDescription(node: Extract<Node, { kind: 'group' }>): string | undefined {
    if (node.group === 'folder') {
      return node.label === 'This Folder' ? node.folder?.folder.name : node.folder && projectKindText(node.folder.project.kind);
    }

    const data = this.loaded;
    if (!data) {
      return undefined;
    }
    switch (node.group) {
      case 'profiles':
        return data.profiles instanceof Error ? undefined : count(data.profiles.length, 'profile');
      case 'remotes':
        return data.remotes instanceof Error ? undefined : count(data.remotes.length, 'remote');
      default: {
        if (data.references instanceof Error) {
          return undefined;
        }
        const total = count(data.references.length, 'reference');
        const sizes = data.storage ? this.controller.cacheMeter.latest(data.storage) : undefined;
        const size = sizes ? `, ${sizeText(totalBytes(sizes))}` : '';
        if (this.filter === '') {
          return total + size;
        }
        const shown = data.references.filter(reference => matchesSearch(reference, this.filter)).length;
        return `${shown} of ${total}${size}, filter: ${this.filter}`;
      }
    }
  }

  private tooltip(node: Node): string | undefined {
    if (node.kind === 'message') {
      return undefined;
    }
    if (node.kind === 'group' || node.kind === 'profile') {
      return `**${this.label(node)}**\n\n*${node.kind === 'group' ? KIND_TEXT.group : KIND_TEXT.profile}*\n\nUse Show Details for more.`;
    }
    return tooltipMarkdown(this.quickDetails(node));
  }

  /** The details that need no Conan command. */
  private quickDetails(node: Exclude<Node, { kind: 'message' | 'group' | 'profile' }>, folders?: readonly FolderRow[], size?: string): Details {
    switch (node.kind) {
      case 'installedProfile':
        return installedProfileDetails(node.profile, node.installed);
      case 'dependency':
        return dependencyDetails(node.node, node.requirement, folders, size);
      case 'remote':
        return remoteDetails(node.remote);
      default:
        return cacheNodeDetails(cacheFacts(node), folders, size);
    }
  }

  // ---- The commands ----------------------------------------------------------------------------

  /** The nodes that a command acts on: the clicked node and the selection, or the selection. Only nodes of this tree. */
  private selection(node?: Node, nodes?: readonly Node[]): Node[] {
    const picked = nodes && nodes.length > 0 ? nodes : node ? [node] : this.view.selection;
    return picked.filter(candidate => this.known.has(candidate));
  }

  private single(node?: Node): Node | undefined {
    const [first] = this.selection(node);
    return first;
  }

  private async askFilter(): Promise<void> {
    const text = await vscode.window.showInputBox({
      title: 'Filter the Local Cache',
      prompt: 'Show the references that contain this text. Use * and ? for a pattern that matches the full reference. Leave empty to show all.',
      value: this.filter,
    });
    if (text !== undefined) {
      this.setFilter(text);
    }
  }

  private setFilter(text: string): void {
    this.filter = text.trim();
    void vscode.commands.executeCommand('setContext', FILTERED_CONTEXT, this.filter !== '');
    this.changed.fire(undefined);
  }

  private async showDetails(target?: Node): Promise<void> {
    const node = this.single(target);
    if (!node || node.kind === 'message') {
      return;
    }

    try {
      const details = await vscode.window.withProgress({ location: { viewId: EXPLORER_VIEW } }, () => this.details(node));
      const uri = this.documents.add(details);
      if (node.kind === 'group' && node.group === 'cache') {
        this.cacheDetails = uri;
      }
      const document = await vscode.workspace.openTextDocument(uri);
      await vscode.window.showTextDocument(document, { preview: true });
    } catch (error) {
      void vscode.window.showErrorMessage(describeError(error));
    }
  }

  private async details(node: Exclude<Node, { kind: 'message' }>): Promise<Details> {
    const cli = this.homeCli();
    switch (node.kind) {
      case 'group':
        return this.groupDetails(node, true);
      case 'profile': {
        let file: string | undefined;
        try {
          file = await cli.profilePath(node.name);
          const info = parseProfileInfo(await cli.showProfiles(node.name, node.name));
          return profileDetails(node.name, file, info, info ? undefined : 'Conan gave no contents for the profile.');
        } catch (error) {
          return profileDetails(node.name, file, undefined, describeError(error));
        }
      }
      case 'dependency': {
        const item = nodeCacheItem(node.node);
        if (!item) {
          return this.quickDetails(node);
        }
        const isPackage = item.packageId !== undefined;
        const folders = await this.folders(item, [{ name: isPackage ? 'Package' : 'Recipe' }]);
        return this.quickDetails(node, folders.rows, isPackage ? sizeText(await folderSize(folders.paths[0] ?? '')) : undefined);
      }
      case 'installedProfile':
      case 'remote':
        return this.quickDetails(node);
      default: {
        const names = cacheFolderNames(node.kind);
        if (node.kind === 'name' || names.length === 0) {
          return this.quickDetails(node);
        }
        const folders = await this.folders(node.item, names);
        const isPackage = node.kind === 'package' || node.kind === 'packageRevision';
        return this.quickDetails(node, folders.rows, isPackage ? sizeText(await folderSize(folders.paths[0] ?? '')) : undefined);
      }
    }
  }

  /** The folders of an item, from `conan cache path`. A path is in `paths` only if the folder exists. */
  private async folders(item: ConanCacheItem, names: ReadonlyArray<{ name: string; folder?: CacheFolder }>): Promise<{ rows: FolderRow[]; paths: string[] }> {
    const cli = this.homeCli();
    const rows: FolderRow[] = [];
    const paths: string[] = [];
    for (const { name, folder } of names) {
      try {
        const found = await cli.cachePath(item, folder);
        const exists = fs.existsSync(found);
        rows.push({ name, text: exists ? found : `${found} (not present)` });
        if (exists && rows.length === 1) {
          paths.push(found);
        }
      } catch (error) {
        rows.push({ name, text: describeError(error) });
      }
    }
    return { rows, paths };
  }

  /** @param measure true to start a measurement of the cache if the last one is old or not current. */
  private async groupDetails(node: Extract<Node, { kind: 'group' }>, measure: boolean): Promise<Details> {
    if (node.group === 'folder' && node.folder) {
      const { project, state } = node.folder;
      return {
        title: node.label,
        subtitle: KIND_TEXT.group,
        sections: [{
          header: node.label,
          rows: [
            ['Folder', project.rootDirectory],
            ['Kind', projectKindText(project.kind)],
            ['Host profiles', state.hostProfiles.length === 0 ? '(not selected)' : state.hostProfiles.join(', ')],
            ['Build profile', state.buildProfile],
          ],
        }],
      };
    }

    const data = await this.home();
    const home = data.home ?? '(not known)';
    const length = (value: readonly unknown[] | Error) => value instanceof Error ? value.message : String(value.length);
    const rows: Array<readonly [string, string]> = node.group === 'profiles'
      ? [['Folder', data.home ? path.join(data.home, 'profiles') : home], ['Profiles', length(data.profiles)]]
      : node.group === 'remotes'
        ? [['File', data.home ? path.join(data.home, 'remotes.json') : home], ['Remotes', length(data.remotes)]]
        : [['Conan home', home], ...(data.storage ? [['Storage folder', data.storage] as const] : []), ['References', length(data.references)]];
    const sections: DetailSection[] = [{ header: node.label, rows }];
    if (node.group === 'cache' && data.storage) {
      const meter = this.controller.cacheMeter;
      const measuring = measure ? meter.measureIfOld(data.storage) : meter.isMeasuring(data.storage);
      sections.push(diskUseSection({ sizes: meter.latest(data.storage), measuring, current: meter.isCurrent(data.storage) }));
    }
    return { title: node.label, subtitle: KIND_TEXT.group, sections };
  }

  /** A measurement of a cache started or finished. Local Cache, and its details if they are open, show the new state. */
  private onCacheMeasured(storage: string): void {
    const ours = this.loaded?.storage;
    if (!ours || pathKey(ours) !== pathKey(storage)) {
      return;
    }
    const group = this.cacheGroup;
    if (group && this.known.has(group)) {
      this.changed.fire(group);
    }
    const uri = this.cacheDetails;
    if (uri && group?.kind === 'group' && vscode.workspace.textDocuments.some(document => document.uri.toString() === uri.toString())) {
      void this.groupDetails(group, false).then(details => this.documents.add(details), () => undefined);
    }
  }

  /** True if a removal or a clean can start now. If not, it tells the user why. */
  private mayChangeCache(): boolean {
    if (this.removing) {
      void vscode.window.showInformationMessage('The Conan Explorer is already removing items from the cache.');
      return false;
    }
    if (this.controller.isBusy()) {
      void vscode.window.showInformationMessage('A Conan install or a workspace build is running. Try again when it finishes.');
      return false;
    }
    return true;
  }

  /** Runs Clean Cache or Remove Unused Packages for the cache of the Conan home. */
  private async maintain(command: (context: MaintenanceContext) => Promise<void>): Promise<void> {
    if (!this.mayChangeCache()) {
      return;
    }
    const storage = (await this.home()).storage;
    if (!storage) {
      void vscode.window.showWarningMessage('Conan did not give the storage folder of its cache. See the Local Cache details.');
      return;
    }

    const meter = this.controller.cacheMeter;
    await command({
      cli: this.homeCli(),
      storage,
      meter,
      output: this.output,
      graphs: () => this.controller.explorerFolders()
        .flatMap(folder => Object.values(folder.state.installGraphs ?? {}).map(installed => installed.graph)),
      mayStart: () => this.mayChangeCache(),
      run: async work => {
        this.removing = true;
        try {
          await work();
        } finally {
          this.removing = false;
          meter.invalidate(storage);
          meter.measure(storage, true).catch(() => undefined);
          this.refresh();
        }
      },
    });
  }

  private async openProfile(target?: Node): Promise<void> {
    const node = this.single(target);
    const name = node?.kind === 'profile' ? node.name : node?.kind === 'installedProfile' ? node.profile : undefined;
    if (name === undefined) {
      return;
    }

    try {
      const file = await this.homeCli().profilePath(name);
      if (!fs.existsSync(file)) {
        void vscode.window.showInformationMessage(`The file '${file}' does not exist.`);
        return;
      }
      await vscode.window.showTextDocument(vscode.Uri.file(file), { preview: true });
    } catch (error) {
      void vscode.window.showWarningMessage(describeError(error));
    }
  }

  /** Opens the cache folder of the item (the export folder of a recipe) in the file manager, or copies its path. */
  private async openFolder(target: Node | undefined, copy: boolean): Promise<void> {
    const node = this.single(target);
    const item = node ? folderItem(node) : undefined;
    if (!item) {
      return;
    }

    try {
      const folder = await this.homeCli().cachePath(item);
      if (!fs.existsSync(folder)) {
        void vscode.window.showInformationMessage(`The folder '${folder}' does not exist.`);
      } else if (copy) {
        await vscode.env.clipboard.writeText(folder);
      } else {
        await vscode.env.openExternal(vscode.Uri.file(folder));
      }
    } catch (error) {
      void vscode.window.showWarningMessage(describeError(error));
    }
  }

  /** Copies the references of the selected items, or the names of the selected profiles and remotes, one on each line. */
  private async copy(node?: Node, nodes?: readonly Node[]): Promise<void> {
    const texts = this.selection(node, nodes).map(copyText).filter((text): text is string => text !== undefined);
    if (texts.length > 0) {
      await vscode.env.clipboard.writeText(texts.join('\n'));
    }
  }

  private async logIn(target?: Node): Promise<void> {
    const node = this.single(target);
    if (node?.kind === 'remote') {
      await this.controller.logInToRemote(this.homeFolder(), node.remote);
    }
  }

  private async logOut(target?: Node): Promise<void> {
    const node = this.single(target);
    if (node?.kind === 'remote') {
      await this.controller.logOutOfRemote(this.homeFolder(), node.remote);
    }
  }

  /**
   * Removes the selected items from the cache, after the user agrees. A recipe name removes all its
   * references that the tree shows. The progress shows in a notification, where the user can cancel
   * it, and Conan's log goes to the Conan output.
   */
  private async remove(node?: Node, nodes?: readonly Node[]): Promise<void> {
    const selected = this.selection(node, nodes).filter(isCacheNode);
    if (selected.length === 0) {
      return;
    }
    if (!this.mayChangeCache()) {
      return;
    }

    const items = withoutContained(selected.flatMap(selection => selection.kind === 'name'
      ? selection.references.map(reference => cacheItem(reference))
      : [selection.item]));
    if (items.length === 0) {
      return;
    }

    const listed = 15;
    const list = items.slice(0, listed).map(item => `    ${cacheItemText(item)}`);
    if (items.length > listed) {
      list.push(`    and ${items.length - listed} more`);
    }
    const question = items.length === 1
      ? 'Remove this item from the Conan cache, with all its revisions and packages?'
      : `Remove these ${items.length} items from the Conan cache, with all their revisions and packages?`;
    const remove = 'Remove';
    const choice = await vscode.window.showWarningMessage(question, {
      modal: true,
      detail: `${list.join('\n')}\n\nYou cannot undo this. Conan downloads or builds the packages again when a project needs them.`,
    }, remove);
    if (choice !== remove || !this.mayChangeCache()) {
      return;
    }

    this.removing = true;
    const cli = this.homeCli();
    let removed = 0;
    try {
      await vscode.window.withProgress({
        location: vscode.ProgressLocation.Notification,
        title: items.length === 1 ? 'Conan: removing a cache item' : `Conan: removing ${items.length} cache items`,
        cancellable: true,
      }, async (progress, token) => {
        const abort = new AbortController();
        token.onCancellationRequested(() => abort.abort());
        for (const item of items) {
          if (token.isCancellationRequested) {
            this.output.appendLine(`Conan Explorer: the removal was cancelled after ${removed} of ${items.length} items.`);
            return;
          }
          progress.report({ message: cacheItemText(item), increment: 100 / items.length });
          this.output.appendLine(`Conan Explorer: removing ${cacheItemText(item)} from the Conan cache.`);
          await cli.remove(item, line => this.output.appendLine(line), abort.signal);
          removed++;
        }
      });
    } catch (error) {
      this.output.appendLine(`Conan Explorer: ${describeError(error)}`);
      this.output.show(true);
      void vscode.window.showWarningMessage(
        `Conan could not remove all the items. ${removed} of ${items.length} were removed. See the Conan output for details.`);
    } finally {
      this.removing = false;
      this.refresh(true);
    }
  }
}

function message(parent: string, text: string, error = false): Node {
  return { kind: 'message', id: `${parent}/message`, text, ...(error ? { error } : {}) };
}

function cacheFacts(node: CacheNode): CacheNodeFacts {
  switch (node.kind) {
    case 'name':
      return { kind: 'name', name: node.name, references: node.references };
    case 'reference':
      return { kind: 'reference', item: node.item };
    case 'package':
      return { kind: 'package', item: node.item, package: node.info };
    default:
      return { kind: node.kind, item: node.item, revision: node.revision, latest: node.latest };
  }
}

/** The cache item whose folder Open Folder opens. Undefined if the node has no folder in the cache. */
function folderItem(node: Node): ConanCacheItem | undefined {
  switch (node.kind) {
    case 'reference':
    case 'recipeRevision':
    case 'package':
    case 'packageRevision':
      return node.item;
    case 'dependency':
      return nodeCacheItem(node.node);
    default:
      return undefined;
  }
}

/** The text that Copy puts on the clipboard: a reference, or a name. Undefined if the node has none. */
function copyText(node: Node): string | undefined {
  switch (node.kind) {
    case 'name':
    case 'profile':
      return node.name;
    case 'reference':
    case 'recipeRevision':
    case 'package':
    case 'packageRevision':
      return cacheItemText(node.item);
    case 'dependency': {
      const item = nodeCacheItem(node.node);
      return item ? cacheItemText(item) : node.node.ref;
    }
    case 'installedProfile':
      return node.profile;
    case 'remote':
      return node.remote.name;
    default:
      return undefined;
  }
}

/** The words that the menus in package.json look for, each separated by a space. */
function contextValue(node: Node): string | undefined {
  const words: string[] = [];
  if (node.kind === 'message') {
    return undefined;
  }
  words.push(node.kind, 'details');
  if (isCacheNode(node)) {
    words.push('remove');
  }
  if (node.kind === 'group' && node.group === 'cache') {
    words.push('maintainCache');
  }
  if (folderItem(node)) {
    words.push('openFolder');
  }
  if (node.kind === 'profile' || node.kind === 'installedProfile') {
    words.push('openProfile', 'copyName');
  } else if (node.kind === 'remote') {
    words.push('copyName', 'logIn');
    if (node.remote.user !== undefined || node.remote.authenticated) {
      words.push('logOut');
    }
  } else if (copyText(node) !== undefined) {
    words.push('copyReference');
  }
  return words.join(' ');
}

const DEPENDENCY_ICONS: Readonly<Record<string, string>> = {
  Download: 'cloud-download',
  Update: 'cloud-download',
  Build: 'tools',
  Skip: 'circle-slash',
  Editable: 'edit',
  EditableBuild: 'edit',
  Missing: 'error',
  Invalid: 'error',
  Platform: 'library',
};

const GROUP_ICONS: Readonly<Record<GroupKind, string>> = {
  folder: 'root-folder',
  profiles: 'settings',
  remotes: 'cloud',
  cache: 'database',
};

function icon(node: Node): vscode.ThemeIcon {
  switch (node.kind) {
    case 'message':
      return new vscode.ThemeIcon(node.error ? 'error' : 'info');
    case 'group':
      return new vscode.ThemeIcon(GROUP_ICONS[node.group]);
    case 'installedProfile':
      return new vscode.ThemeIcon('gear');
    case 'dependency':
      return new vscode.ThemeIcon(DEPENDENCY_ICONS[node.node.binary ?? ''] ?? 'package');
    case 'profile':
      return new vscode.ThemeIcon('file');
    case 'remote':
      return node.remote.enabled ? new vscode.ThemeIcon('cloud') : new vscode.ThemeIcon('cloud', new vscode.ThemeColor('disabledForeground'));
    case 'name':
      return new vscode.ThemeIcon('package');
    case 'reference':
      return new vscode.ThemeIcon('library');
    case 'package':
      return new vscode.ThemeIcon('file-binary');
    default:
      return new vscode.ThemeIcon('tag');
  }
}

export { TITLE as EXPLORER_TITLE };
