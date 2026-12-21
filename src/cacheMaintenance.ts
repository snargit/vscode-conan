import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { describeError } from './controller';
import { cacheItemText, formatSize } from './core/conanCache';
import {
  CacheMeter,
  CLEAN_PARTS,
  CleanPart,
  DEFAULT_LRU_AGE,
  itemFolderOf,
  LRU_AGES,
  LruAge,
  sizeOf,
  toPackageList,
  UnusedItem,
} from './core/conanCacheMaintenance';
import { ConanCli, pathKey } from './core/conanCli';
import { count } from './core/explorerText';
import { InstallGraph } from './core/installGraph';

/**
 * Clean Cache (`conan cache clean`) and Remove Unused Packages (`conan remove --lru`) in the Conan
 * Explorer. Ported from VsConan's Clean Cache and Remove Unused Packages dialogs. Each command
 * shows the sizes, and removes nothing until the user agrees in a modal dialog. A clean or a
 * removal cannot be cancelled, because a stopped clean or removal can leave the cache in an
 * unknown state.
 */

/** What the commands need from the Conan Explorer. */
export interface MaintenanceContext {
  readonly cli: ConanCli;
  readonly storage: string;
  readonly meter: CacheMeter;
  readonly output: vscode.OutputChannel;
  /** The install graphs of the open folders. Remove Unused Packages keeps their packages. */
  graphs(): InstallGraph[];
  /** True if a clean or a removal can start now. If not, it tells the user why. */
  mayStart(): boolean;
  /** Runs a clean or a removal. The Conan Explorer starts no other removal until it ends, then measures the cache again and refreshes the tree. */
  run(work: () => Promise<void>): Promise<void>;
}

const CLEAN_TEXT: Readonly<Record<CleanPart, { readonly label: string; readonly detail: string }>> = {
  source: { label: 'Sources', detail: 'Conan gets the sources again if it must build a package from source.' },
  temporary: { label: 'Temporary files and builds that did not finish', detail: 'No effect on builds.' },
  build: {
    label: 'Build folders',
    detail: 'The debug files in the build folders of packages built from source are removed.',
  },
  download: {
    label: 'Downloads and metadata',
    detail: 'Conan downloads the archives again if it must. The metadata files are removed permanently.',
  },
};

const NO_OTHER_CONAN = 'Make sure that no other Conan command runs during this operation, for example in a terminal. You cannot undo or stop it.';

// ---- Clean Cache ---------------------------------------------------------------------------------

/** Asks which parts of the cache to clean, then cleans them after the user agrees. */
export async function cleanCache(context: MaintenanceContext): Promise<void> {
  const { meter, storage } = context;
  meter.measureIfOld(storage);
  const parts = await pickCleanParts(meter, storage);
  if (!parts || parts.length === 0) {
    return;
  }

  const sizes = meter.latest(storage);
  const chosen = CLEAN_PARTS.filter(entry => parts.includes(entry.part));
  const list = chosen.map(entry => `    ${CLEAN_TEXT[entry.part].label}${sizes ? `: ${formatSize(sizes.bytes[entry.category])}` : ''}`);
  const cautions: string[] = [];
  if (parts.includes('build')) {
    cautions.push('Do not clean the build folders if you debug packages that Conan built from source. '
      + 'The build folders can contain the debug files of these packages, which the debugger needs to show their source code.');
  }
  if (parts.includes('download')) {
    cautions.push('Do not clean the downloads and metadata if a recipe or a package keeps metadata files, for example logs. '
      + 'Conan removes the metadata files permanently.');
  }
  const clean = 'Clean';
  const choice = await vscode.window.showWarningMessage(
    'Clean these parts of all the recipes and packages in the Conan cache?',
    { modal: true, detail: [list.join('\n'), ...cautions, NO_OTHER_CONAN].join('\n\n') },
    clean);
  if (choice !== clean || !context.mayStart()) {
    return;
  }

  const args = chosen.map(entry => entry.flag).join(' ');
  await context.run(async () => {
    try {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'Conan: cleaning the cache', cancellable: false },
        async () => {
          context.output.appendLine(`Conan Explorer: cleaning the Conan cache (conan cache clean ${args}).`);
          await context.cli.cleanCache(parts, line => context.output.appendLine(line));
          context.output.appendLine('Conan Explorer: the clean finished.');
        });
    } catch (error) {
      context.output.appendLine(`Conan Explorer: ${describeError(error)}`);
      context.output.show(true);
      void vscode.window.showWarningMessage('Conan could not clean the cache. See the Conan output for details.');
    }
  });
}

interface PartItem extends vscode.QuickPickItem {
  readonly part: CleanPart;
}

/** A pick with a check box for each part, with its size from the last measurement. The sizes change when a measurement finishes. */
function pickCleanParts(meter: CacheMeter, storage: string): Promise<CleanPart[] | undefined> {
  return new Promise(resolve => {
    const pick = vscode.window.createQuickPick<PartItem>();
    pick.title = 'Clean Cache';
    pick.placeholder = 'Select the parts to remove from all the recipes and packages in the Conan cache';
    pick.canSelectMany = true;
    pick.ignoreFocusOut = true;
    let selected = new Set(CLEAN_PARTS.filter(entry => entry.selected).map(entry => entry.part));
    const render = () => {
      const sizes = meter.latest(storage);
      const measuring = meter.isMeasuring(storage);
      pick.items = CLEAN_PARTS.map(entry => ({
        part: entry.part,
        label: CLEAN_TEXT[entry.part].label,
        description: sizes ? formatSize(sizes.bytes[entry.category]) : measuring ? 'measuring...' : undefined,
        detail: CLEAN_TEXT[entry.part].detail,
      }));
      pick.selectedItems = pick.items.filter(item => selected.has(item.part));
      pick.busy = measuring;
    };
    render();
    let accepted = false;
    const subscriptions = [
      meter.onDidChange(folder => {
        if (pathKey(folder) === pathKey(storage)) {
          render();
        }
      }),
      pick.onDidChangeSelection(items => {
        selected = new Set(items.map(item => item.part));
      }),
      pick.onDidAccept(() => {
        accepted = true;
        pick.hide();
      }),
      pick.onDidHide(() => {
        subscriptions.forEach(subscription => subscription.dispose());
        pick.dispose();
        resolve(accepted ? [...selected] : undefined);
      }),
    ];
    pick.show();
  });
}

// ---- Remove Unused Packages ----------------------------------------------------------------------

/** Asks for a time, finds the packages that no install used in that time, and removes those that the user selects. */
export async function removeUnused(context: MaintenanceContext): Promise<void> {
  const age = await pickAge();
  if (!age) {
    return;
  }

  let found: UnusedItem[] | undefined;
  try {
    found = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'Conan: finding unused packages', cancellable: true },
      async (_progress, token) => {
        const abort = new AbortController();
        token.onCancellationRequested(() => abort.abort());
        // Read the graphs now, because an install can change them after the last refresh.
        const items = await context.cli.findUnused(age, context.graphs(), abort.signal);
        return token.isCancellationRequested ? undefined : items;
      });
  } catch (error) {
    if (!(error instanceof Error && error.name === 'AbortError')) {
      context.output.appendLine(`Conan Explorer: ${describeError(error)}`);
      void vscode.window.showWarningMessage(`Conan could not find the unused packages. ${describeError(error)}`);
    }
    return;
  }
  if (!found) {
    return;
  }

  const kept = found.filter(item => item.kept).length;
  const keptText = kept === 0 ? '' : ` ${count(kept, 'item')} that an install of an open folder uses ${kept === 1 ? 'is' : 'are'} kept.`;
  const removable = found.filter(item => !item.kept);
  if (removable.length === 0) {
    void vscode.window.showInformationMessage(`No recipe or binary in the Conan cache is unused for ${age.label}.${keptText}`);
    return;
  }

  const picked = await pickUnused(context, age, removable, keptText);
  if (!picked || picked.items.length === 0) {
    return;
  }

  const { items, bytes } = picked;
  const listed = 15;
  const list = items.slice(0, listed).map(item => `    ${cacheItemText(item.item)}${item.isRecipe ? ` (${binaryCount(item.packages.length)})` : ''}`);
  if (items.length > listed) {
    list.push(`    and ${items.length - listed} more`);
  }
  const total = bytes === undefined ? '' : `\n\nTotal size: ${formatSize(bytes)}`;
  const remove = 'Remove';
  const choice = await vscode.window.showWarningMessage(
    items.length === 1 ? 'Remove this unused item from the Conan cache?' : `Remove these ${items.length} unused items from the Conan cache?`,
    {
      modal: true,
      detail: `${list.join('\n')}${total}\n\nConan removes a recipe revision with all its binaries. Other projects can use these packages. `
        + `Conan downloads or builds them again when a project needs them.\n\n${NO_OTHER_CONAN}`,
    },
    remove);
  if (choice !== remove || !context.mayStart()) {
    return;
  }

  await context.run(async () => {
    const file = path.join(os.tmpdir(), `vscode-conan-remove-${crypto.randomUUID()}.json`);
    try {
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: items.length === 1 ? 'Conan: removing an unused item' : `Conan: removing ${items.length} unused items`,
          cancellable: false,
        },
        async () => {
          await fs.promises.writeFile(file, toPackageList(items), 'utf8');
          context.output.appendLine(`Conan Explorer: removing ${count(items.length, 'unused item')} from the Conan cache:`);
          items.forEach(item => context.output.appendLine(`    ${cacheItemText(item.item)}`));
          await context.cli.removeList(file, line => context.output.appendLine(line));
          context.output.appendLine('Conan Explorer: the removal finished.');
        });
    } catch (error) {
      context.output.appendLine(`Conan Explorer: ${describeError(error)}`);
      context.output.show(true);
      void vscode.window.showWarningMessage('Conan could not remove all the items. See the Conan output for details.');
    } finally {
      await fs.promises.rm(file, { force: true }).catch(() => undefined);
    }
  });
}

interface AgeItem extends vscode.QuickPickItem {
  readonly age: LruAge;
}

function pickAge(): Promise<LruAge | undefined> {
  return new Promise(resolve => {
    const pick = vscode.window.createQuickPick<AgeItem>();
    pick.title = 'Remove Unused Packages';
    pick.placeholder = 'Find the recipes and binaries that no install or build used for this time';
    pick.items = LRU_AGES.map(age => ({ label: `Not used for ${age.label}`, age }));
    pick.activeItems = pick.items.filter(item => item.age === DEFAULT_LRU_AGE);
    let chosen: LruAge | undefined;
    const subscriptions = [
      pick.onDidAccept(() => {
        chosen = pick.activeItems[0]?.age;
        pick.hide();
      }),
      pick.onDidHide(() => {
        subscriptions.forEach(subscription => subscription.dispose());
        pick.dispose();
        resolve(chosen);
      }),
    ];
    pick.show();
  });
}

interface UnusedPickItem extends vscode.QuickPickItem {
  readonly unused: UnusedItem;
}

/**
 * A pick with a check box for each unused item, all selected. The sizes come in the background:
 * from the last measurement of the cache if it has the folder, else from a count of the files.
 * `bytes` is the total of the selected items, or undefined if a size is not known yet.
 */
function pickUnused(
  context: MaintenanceContext, age: LruAge, items: readonly UnusedItem[], keptText: string,
): Promise<{ items: UnusedItem[]; bytes?: number } | undefined> {
  return new Promise(resolve => {
    const pick = vscode.window.createQuickPick<UnusedPickItem>();
    pick.title = `Remove Unused Packages: not used for ${age.label}`;
    pick.placeholder = `Clear the items to keep.${keptText}`;
    pick.canSelectMany = true;
    pick.ignoreFocusOut = true;
    pick.matchOnDescription = true;
    const sizes = new Map<UnusedItem, number | null>();
    let selected = new Set(items);
    const render = () => {
      // New items reset the active item, so keep it.
      const active = pick.activeItems[0]?.unused;
      pick.items = items.map(unused => ({ unused, label: unused.item.reference, description: unusedDescription(unused, sizes.get(unused)) }));
      pick.selectedItems = pick.items.filter(item => selected.has(item.unused));
      pick.activeItems = pick.items.filter(item => item.unused === active);
    };
    render();

    // Show the new sizes twice a second at most.
    let timer: NodeJS.Timeout | undefined;
    const renderSoon = () => {
      timer ??= setTimeout(() => {
        timer = undefined;
        render();
      }, 500);
    };
    const abort = new AbortController();
    pick.busy = true;
    void measureItems(context, items, abort.signal, (unused, bytes) => {
      sizes.set(unused, bytes);
      renderSoon();
    }).finally(() => {
      pick.busy = false;
    });

    let accepted = false;
    const subscriptions = [
      pick.onDidChangeSelection(chosen => {
        selected = new Set(chosen.map(item => item.unused));
      }),
      pick.onDidAccept(() => {
        accepted = true;
        pick.hide();
      }),
      pick.onDidHide(() => {
        abort.abort();
        clearTimeout(timer);
        subscriptions.forEach(subscription => subscription.dispose());
        pick.dispose();
        if (!accepted) {
          resolve(undefined);
          return;
        }
        const chosen = items.filter(item => selected.has(item));
        const known = chosen.map(item => sizes.get(item));
        resolve({
          items: chosen,
          ...(known.every((bytes): bytes is number => typeof bytes === 'number') ? { bytes: known.reduce((sum, bytes) => sum + bytes, 0) } : {}),
        });
      }),
    ];
    pick.show();
  });
}

function binaryCount(value: number): string {
  return value === 1 ? '1 binary' : `${value} binaries`;
}

function short(id: string | undefined): string {
  return id === undefined ? '' : id.slice(0, 8);
}

/** For example "recipe revision 1a2b3c4d, 3 binaries, 12 MB" or "binary 5e6f7a8b#9c0d1e2f, measuring...". */
function unusedDescription(unused: UnusedItem, bytes: number | null | undefined): string {
  const { item } = unused;
  const what = unused.isRecipe
    ? `recipe revision ${short(item.recipeRevision)}, ${binaryCount(unused.packages.length)}`
    : `binary ${short(item.packageId)}#${short(item.packageRevision)}`;
  const size = bytes === undefined ? 'measuring...' : bytes === null ? 'size not known' : formatSize(bytes);
  return `${what}, ${size}`;
}

/**
 * Gives the size of each item to `found`: null if Conan cannot give its folder. The size of a
 * recipe revision includes its binaries, because Conan removes them with it. Four items at a time.
 */
async function measureItems(
  context: MaintenanceContext, items: readonly UnusedItem[], signal: AbortSignal, found: (item: UnusedItem, bytes: number | null) => void,
): Promise<void> {
  const latest = context.meter.latest(context.storage);
  const queue = [...items];
  const worker = async () => {
    for (let unused = queue.shift(); unused && !signal.aborted; unused = queue.shift()) {
      let total: number | null = 0;
      for (const item of [unused.item, ...unused.packages]) {
        try {
          const folder = itemFolderOf(await context.cli.cachePath(item, undefined, signal));
          total += latest?.itemFolders.get(pathKey(folder)) ?? await sizeOf(folder, signal);
        } catch {
          total = null;
          break;
        }
      }
      if (!signal.aborted) {
        found(unused, total);
      }
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
}
