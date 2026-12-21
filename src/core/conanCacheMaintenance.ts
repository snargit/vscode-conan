import * as fs from 'node:fs';
import * as path from 'node:path';
import { cacheItem, cacheItemText, ConanCacheItem, ConanListError } from './conanCache';
import { pathKey } from './conanCli';
import { graphPackages, InstallGraph, nodeCacheItem } from './installGraph';

/**
 * The disk use of a Conan cache, and the commands that free disk space: Clean Cache
 * (`conan cache clean`) and Remove Unused Packages (`conan remove --lru`). Ported from VsConan's
 * ConanCacheMaintenance.cs. Only the user can start a clean or a removal, from the Conan Explorer.
 * The status gives automation the sizes only.
 */

/**
 * The types of folder in the cache:
 * - packages: the package folders (`p`) and the finalize folders (`f`), which builds use
 * - recipes: the export folders (`e`) and the export sources folders (`es`)
 * - source: the source folders (`s`), which `conan cache clean --source` removes
 * - build: the build folders (`b`) of packages built from source, which `--build` removes
 * - download: the download folders (`d`), which also hold the metadata, and which `--download` removes
 * - temporary: the temporary folders, the git clones and the folders of builds that did not finish, which `--temp` removes
 * - other: the database and the other files
 */
export type CacheCategory = 'packages' | 'recipes' | 'source' | 'build' | 'download' | 'temporary' | 'other';

export const CACHE_CATEGORIES: readonly CacheCategory[] = ['packages', 'recipes', 'source', 'build', 'download', 'temporary', 'other'];

/** The labels of the categories, in the order of CACHE_CATEGORIES, for the details of Local Cache. */
export const CATEGORY_LABELS: Readonly<Record<CacheCategory, string>> = {
  packages: 'Packages',
  recipes: 'Recipes',
  source: 'Sources',
  build: 'Build folders',
  download: 'Downloads',
  temporary: 'Temporary files',
  other: 'Other',
};

/**
 * The disk use of a cache. The storage folder has a folder for each recipe revision and each
 * downloaded package, and a folder `b` with a folder for each package built from source. In each of
 * these folders, the name of a subfolder gives its type (for example, `s` for the source). This
 * layout is the same in Conan 2.0 to 2.35.
 */
export interface CacheSizes {
  readonly storageFolder: string;
  /** When the measurement started, in milliseconds since 1970. */
  readonly measuredAt: number;
  readonly bytes: Readonly<Record<CacheCategory, number>>;
  /**
   * The bytes in each folder of a recipe revision or a package, by pathKey, for the sizes in Remove
   * Unused Packages. A folder of a build that did not finish is not an item.
   */
  readonly itemFolders: ReadonlyMap<string, number>;
}

export function totalBytes(sizes: CacheSizes): number {
  return CACHE_CATEGORIES.reduce((total, category) => total + sizes.bytes[category], 0);
}

/** The type of a subfolder of a recipe or package folder, from its name. */
export function categoryOf(subfolder: string): CacheCategory {
  switch (subfolder.toLowerCase()) {
    case 'p':
    case 'f':
      return 'packages';
    case 'e':
    case 'es':
      return 'recipes';
    case 's':
      return 'source';
    case 'b':
      return 'build';
    case 'd':
      return 'download';
    default:
      return 'other';
  }
}

/** The folder of the item that `conan cache path` gave a folder of, for example the package folder `.../p`. */
export function itemFolderOf(cachePath: string): string {
  return path.dirname(cachePath.replace(/[\\/]+$/, ''));
}

/**
 * The files and folders in a folder. A folder that cannot be read, or that another process removes
 * during the measurement, has no entries. Links are neither files nor folders, so they are not followed.
 */
async function entries(folder: string): Promise<fs.Dirent[]> {
  try {
    return await fs.promises.readdir(folder, { withFileTypes: true });
  } catch {
    return [];
  }
}

async function fileSize(file: string): Promise<number> {
  try {
    return (await fs.promises.lstat(file)).size;
  } catch {
    // The file was removed during the measurement.
    return 0;
  }
}

/** The bytes in all the files of a folder and its subfolders. Links are not followed. */
export async function sizeOf(folder: string, signal?: AbortSignal): Promise<number> {
  let total = 0;
  const pending = [folder];
  while (pending.length > 0) {
    signal?.throwIfAborted();
    const current = pending.pop()!;
    const files: string[] = [];
    for (const entry of await entries(current)) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        pending.push(full);
      } else if (entry.isFile()) {
        files.push(full);
      }
    }
    total += (await Promise.all(files.map(fileSize))).reduce((sum, size) => sum + size, 0);
  }
  return total;
}

/**
 * True if a folder in `b` has a finished package. `conan cache clean --temp` removes the folders
 * that have no `p/conanmanifest.txt` or no `p/conaninfo.txt`.
 */
function isFinishedBuild(folder: string): boolean {
  return fs.existsSync(path.join(folder, 'p', 'conanmanifest.txt')) && fs.existsSync(path.join(folder, 'p', 'conaninfo.txt'));
}

/**
 * Measures the storage folder. This reads all the files in the cache, which can take a minute for a
 * large cache. A storage folder that does not exist has no bytes.
 */
export async function measureCache(storageFolder: string, signal?: AbortSignal, now = Date.now()): Promise<CacheSizes> {
  const bytes: Record<CacheCategory, number> = { packages: 0, recipes: 0, source: 0, build: 0, download: 0, temporary: 0, other: 0 };
  const itemFolders = new Map<string, number>();

  const measureItem = async (item: string) => {
    let total = 0;
    for (const entry of await entries(item)) {
      const full = path.join(item, entry.name);
      let size: number;
      let category: CacheCategory;
      if (entry.isFile()) {
        size = await fileSize(full);
        category = 'other';
      } else if (entry.isDirectory()) {
        size = await sizeOf(full, signal);
        category = categoryOf(entry.name);
      } else {
        continue;
      }
      bytes[category] += size;
      total += size;
    }
    itemFolders.set(pathKey(item), total);
  };

  for (const entry of await entries(storageFolder)) {
    signal?.throwIfAborted();
    const full = path.join(storageFolder, entry.name);
    if (entry.isFile()) {
      bytes.other += await fileSize(full);
    } else if (entry.isDirectory()) {
      const name = entry.name.toLowerCase();
      if (name === 't' || name === 'git_clones') {
        bytes.temporary += await sizeOf(full, signal);
      } else if (name === 'b') {
        for (const build of await entries(full)) {
          signal?.throwIfAborted();
          const buildFolder = path.join(full, build.name);
          if (build.isFile()) {
            bytes.other += await fileSize(buildFolder);
          } else if (build.isDirectory()) {
            if (isFinishedBuild(buildFolder)) {
              await measureItem(buildFolder);
            } else {
              bytes.temporary += await sizeOf(buildFolder, signal);
            }
          }
        }
      } else {
        await measureItem(full);
      }
    }
  }

  return { storageFolder, measuredAt: now, bytes, itemFolders };
}

/** The age of a measurement after which the status and the Conan Explorer start a new one. */
export const MAXIMUM_MEASUREMENT_AGE = 60 * 60 * 1000;

interface MeterEntry {
  latest?: CacheSizes;
  /** Goes up each time the cache changes. */
  generation: number;
  /** The generation when the latest measurement started. */
  latestGeneration: number;
  running?: Promise<CacheSizes>;
  runningAbort?: AbortController;
}

export type MeasureFunction = (storageFolder: string, signal: AbortSignal) => Promise<CacheSizes>;

/**
 * Measures Conan caches in the background, one measurement at a time for each storage folder, and
 * keeps the last measurement of each one in memory. The Conan Explorer and the status use the same
 * meter, so they show the same sizes.
 */
export class CacheMeter {
  private readonly entries = new Map<string, MeterEntry>();
  private readonly listeners = new Set<(storageFolder: string) => void>();
  private disposed = false;

  constructor(private readonly measureFolder: MeasureFunction = (folder, signal) => measureCache(folder, signal)) {}

  /** Calls `listener` when a measurement of a storage folder starts or finishes. */
  onDidChange(listener: (storageFolder: string) => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  /** The last measurement of the storage folder, or undefined if there is none. */
  latest(storageFolder: string): CacheSizes | undefined {
    return this.find(storageFolder)?.latest;
  }

  isMeasuring(storageFolder: string): boolean {
    return this.find(storageFolder)?.running !== undefined;
  }

  /** True if there is a measurement, and nothing changed the cache after the measurement started. */
  isCurrent(storageFolder: string): boolean {
    const entry = this.find(storageFolder);
    return entry?.latest !== undefined && entry.latestGeneration === entry.generation;
  }

  /** Records that the cache changed, for example after a removal. The last measurement stays available, but it is not current. */
  invalidate(storageFolder: string): void {
    this.get(storageFolder).generation++;
  }

  /** Records that all the caches changed, for example after an install in a Conan home that is not known. */
  invalidateAll(): void {
    for (const entry of this.entries.values()) {
      entry.generation++;
    }
  }

  /**
   * Measures the storage folder. If a measurement is running, this gives that measurement, unless
   * `restart` is true: then it stops that measurement and starts a new one, for example after a clean.
   */
  measure(storageFolder: string, restart = false): Promise<CacheSizes> {
    const entry = this.get(storageFolder);
    if (entry.running && !restart) {
      return entry.running;
    }
    if (this.disposed) {
      return Promise.reject(new Error('The cache meter is closed.'));
    }

    entry.runningAbort?.abort();
    const abort = new AbortController();
    const generation = entry.generation;
    const task = this.measureFolder(storageFolder, abort.signal);
    entry.running = task;
    entry.runningAbort = abort;
    const finish = (sizes?: CacheSizes) => {
      // A measurement that a restart stopped can still finish. Keep the newer result.
      if (sizes && (entry.latest === undefined || generation >= entry.latestGeneration)) {
        entry.latest = sizes;
        entry.latestGeneration = generation;
      }
      if (entry.running === task) {
        entry.running = undefined;
        entry.runningAbort = undefined;
      }
      this.fire(storageFolder);
    };
    task.then(finish, () => finish());
    this.fire(storageFolder);
    return task;
  }

  /**
   * Starts a measurement if there is no current measurement, or if the last one is older than
   * `maximumAge`, and no measurement is running. True if a measurement runs after the call.
   */
  measureIfOld(storageFolder: string, maximumAge = MAXIMUM_MEASUREMENT_AGE, now = Date.now()): boolean {
    const entry = this.find(storageFolder);
    if (entry?.running) {
      return true;
    }
    if (entry?.latest && entry.latestGeneration === entry.generation && now - entry.latest.measuredAt <= maximumAge) {
      return false;
    }
    if (this.disposed) {
      return false;
    }
    this.measure(storageFolder).catch(() => undefined);
    return true;
  }

  /** Stops all the measurements. */
  dispose(): void {
    this.disposed = true;
    for (const entry of this.entries.values()) {
      entry.runningAbort?.abort();
    }
    this.listeners.clear();
  }

  private fire(storageFolder: string): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(storageFolder);
      } catch {
        // A listener must not stop the others.
      }
    }
  }

  private find(storageFolder: string): MeterEntry | undefined {
    return this.entries.get(pathKey(storageFolder));
  }

  private get(storageFolder: string): MeterEntry {
    const key = pathKey(storageFolder);
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { generation: 0, latestGeneration: -1 };
      this.entries.set(key, entry);
    }
    return entry;
  }
}

// ---- Clean Cache ---------------------------------------------------------------------------------

/** The parts of the cache that `conan cache clean` can remove. */
export type CleanPart = 'source' | 'temporary' | 'build' | 'download';

/** The parts in the order that Clean Cache shows them. Sources and temporary files are selected by default. */
export const CLEAN_PARTS: ReadonlyArray<{ readonly part: CleanPart; readonly flag: string; readonly category: CacheCategory; readonly selected: boolean }> = [
  { part: 'source', flag: '--source', category: 'source', selected: true },
  { part: 'temporary', flag: '--temp', category: 'temporary', selected: true },
  { part: 'build', flag: '--build', category: 'build', selected: false },
  { part: 'download', flag: '--download', category: 'download', selected: false },
];

/**
 * The arguments of `conan cache clean` for the whole cache. There is always a flag: without a flag,
 * Conan removes all the parts, and the build and download folders are not selected by default.
 */
export function cleanArguments(parts: readonly CleanPart[]): string[] {
  const flags = CLEAN_PARTS.filter(entry => parts.includes(entry.part)).map(entry => entry.flag);
  if (flags.length === 0) {
    throw new Error('Select at least one part of the cache to clean.');
  }
  return ['cache', 'clean', ...flags];
}

/** The bytes that `conan cache clean` removes with `parts`. */
export function cleanableBytes(sizes: CacheSizes, parts: readonly CleanPart[]): number {
  return CLEAN_PARTS.filter(entry => parts.includes(entry.part)).reduce((total, entry) => total + sizes.bytes[entry.category], 0);
}

// ---- Remove Unused Packages ----------------------------------------------------------------------

/** A time limit for `conan remove --lru`: items that no install used in this time are unused. */
export interface LruAge {
  /** The text for the user, for example "4 weeks". */
  readonly label: string;
  /** The value of `--lru`, for example "4w". Conan has no unit for months ("m" is minutes), so months are weeks. */
  readonly argument: string;
}

export const LRU_AGES: readonly LruAge[] = [
  { label: '2 weeks', argument: '2w' },
  { label: '4 weeks', argument: '4w' },
  { label: '3 months', argument: '13w' },
  { label: '6 months', argument: '26w' },
];

export const DEFAULT_LRU_AGE = LRU_AGES[1];

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A recipe revision or a binary that no install used in the time limit. */
export interface UnusedItem {
  /** `ref#rrev` for a recipe revision, or `ref#rrev:package_id#prev` for a binary. */
  readonly item: ConanCacheItem;
  /** True for a recipe revision. Conan removes it with all its binaries. */
  readonly isRecipe: boolean;
  /** For a recipe revision, its binaries in the cache, for the size. Empty for a binary. */
  readonly packages: readonly ConanCacheItem[];
  /** True if an install of an open folder uses the item, so the Conan Explorer does not remove it. */
  readonly kept: boolean;
  /** The entry of the recipe revision in Conan's package list, without its packages. */
  readonly revisionEntry: Json;
  /** For a binary, the entry of its package revision in Conan's package list. */
  readonly packageEntry?: Json;
}

const LOCAL_CACHE = 'Local Cache';

function listOrigin(json: string): Json {
  let root: unknown;
  try {
    root = JSON.parse(json);
  } catch (error) {
    throw new ConanListError(`Conan's package list is not valid JSON: ${(error as Error).message}`);
  }
  const first = isObject(root) ? (isObject(root[LOCAL_CACHE]) ? root[LOCAL_CACHE] : Object.values(root)[0]) : undefined;
  const place = isObject(first) ? first : {};
  if (place.error !== undefined && place.error !== null) {
    throw new ConanListError(typeof place.error === 'string' ? place.error : 'Conan reported an error.');
  }
  return place;
}

function* recipeRevisions(place: Json): Generator<{ reference: string; revision: string; entry: Json }> {
  for (const [reference, recipe] of Object.entries(place)) {
    const revisions = isObject(recipe) ? recipe.revisions : undefined;
    if (!isObject(revisions)) {
      continue;
    }
    for (const [revision, entry] of Object.entries(revisions)) {
      if (isObject(entry)) {
        yield { reference, revision, entry };
      }
    }
  }
}

function* packageRevisions(revisionEntry: Json, reference: string, revision: string): Generator<{ item: ConanCacheItem; entry: Json }> {
  const packages = revisionEntry.packages;
  if (!isObject(packages)) {
    return;
  }
  for (const [packageId, value] of Object.entries(packages)) {
    const revisions = isObject(value) ? value.revisions : undefined;
    if (!isObject(revisions)) {
      continue;
    }
    for (const [packageRevision, entry] of Object.entries(revisions)) {
      if (isObject(entry)) {
        yield { item: cacheItem(reference, revision, packageId, packageRevision), entry };
      }
    }
  }
}

function withoutPackages(entry: Json): Json {
  const copy: Json = structuredClone(entry);
  delete copy.packages;
  return copy;
}

/**
 * The unused items, from two dry runs of `conan remove --lru`. The pattern `"*"` gives the recipe
 * revisions that are not used, and Conan removes them with all their binaries. The pattern `"*:*"`
 * gives the binaries that are not used, and Conan removes only the binaries. A binary of an unused
 * recipe revision is not in the list, because the recipe revision contains it, unless an install of
 * an open folder uses the recipe revision.
 *
 * @param recipesJson the output of `conan remove "*" --lru=X --dry-run --format=json`.
 * @param binariesJson the output of `conan remove "*:*" --lru=X --dry-run --format=json`.
 * @param allPackagesJson the output of `conan list "*#*:*#*" --format=json`, for the binaries of each recipe revision, or undefined.
 * @param graphs the install graphs of the open folders. Their packages are kept.
 */
export function findUnused(
  recipesJson: string, binariesJson: string, allPackagesJson: string | undefined, graphs: readonly InstallGraph[],
): UnusedItem[] {
  const used = graphs.flatMap(graph => graphPackages(graph).map(nodeCacheItem)).filter((item): item is ConanCacheItem => item !== undefined);
  const recipeUsed = (recipe: ConanCacheItem) =>
    used.some(item => item.reference === recipe.reference && item.recipeRevision === recipe.recipeRevision);
  const packageUsed = (binary: ConanCacheItem) =>
    used.some(item => item.reference === binary.reference && item.recipeRevision === binary.recipeRevision
      && item.packageId === binary.packageId && (item.packageRevision === undefined || item.packageRevision === binary.packageRevision));

  const all = allPackagesJson === undefined ? undefined : listOrigin(allPackagesJson);
  const packagesInList = (reference: string, revision: string): ConanCacheItem[] => {
    const recipe = all?.[reference];
    const revisions = isObject(recipe) ? recipe.revisions : undefined;
    const entry = isObject(revisions) ? revisions[revision] : undefined;
    return isObject(entry) ? [...packageRevisions(entry, reference, revision)].map(found => found.item) : [];
  };

  const result: UnusedItem[] = [];
  for (const { reference, revision, entry } of recipeRevisions(listOrigin(recipesJson))) {
    const item = cacheItem(reference, revision);
    result.push({
      item,
      isRecipe: true,
      packages: packagesInList(reference, revision),
      kept: recipeUsed(item),
      revisionEntry: withoutPackages(entry),
    });
  }

  const removedRecipes = new Set(result.filter(unused => !unused.kept).map(unused => cacheItemText(unused.item)));
  for (const { reference, revision, entry } of recipeRevisions(listOrigin(binariesJson))) {
    if (removedRecipes.has(cacheItemText(cacheItem(reference, revision)))) {
      continue;
    }
    for (const binary of packageRevisions(entry, reference, revision)) {
      result.push({
        item: binary.item,
        isRecipe: false,
        packages: [],
        kept: packageUsed(binary.item),
        revisionEntry: withoutPackages(entry),
        packageEntry: binary.entry,
      });
    }
  }
  return result;
}

/**
 * The package list for `conan remove --list`. A recipe revision has no "packages" key, so Conan
 * removes the recipe revision and all its binaries. A binary is under its recipe revision in
 * "packages", so Conan removes only the binary. Kept items are not in the list. Throws if there are
 * no items to remove.
 */
export function toPackageList(items: readonly UnusedItem[]): string {
  const selected = items.filter(item => !item.kept);
  const wholeRecipes = new Set(selected.filter(item => item.isRecipe).map(item => cacheItemText(item.item)));
  const references: Record<string, { revisions: Record<string, Json> }> = {};
  for (const unused of selected) {
    const { reference, recipeRevision, packageId, packageRevision } = unused.item;
    if (recipeRevision === undefined) {
      continue;
    }
    if (!unused.isRecipe && wholeRecipes.has(cacheItemText(cacheItem(reference, recipeRevision)))) {
      // Conan removes the binary with its recipe revision.
      continue;
    }

    const revisions = (references[reference] ??= { revisions: {} }).revisions;
    if (unused.isRecipe) {
      revisions[recipeRevision] = structuredClone(unused.revisionEntry);
      continue;
    }
    if (packageId === undefined || packageRevision === undefined || !unused.packageEntry) {
      continue;
    }

    const revision = (revisions[recipeRevision] ??= structuredClone(unused.revisionEntry));
    const packages = (isObject(revision.packages) ? revision.packages : (revision.packages = {})) as Json;
    const binary = (isObject(packages[packageId]) ? packages[packageId] : (packages[packageId] = { revisions: {} })) as Json;
    const binaryRevisions = (isObject(binary.revisions) ? binary.revisions : (binary.revisions = {})) as Json;
    binaryRevisions[packageRevision] = structuredClone(unused.packageEntry);
  }

  if (Object.keys(references).length === 0) {
    throw new Error('There are no items to remove.');
  }
  return JSON.stringify({ [LOCAL_CACHE]: references }, null, 2);
}

// ---- The status ----------------------------------------------------------------------------------

/** The disk use of the cache in the status, for automation. It has sizes only. */
export interface CacheStatus {
  /** True while the extension measures the cache. The status does not wait for the measurement. */
  readonly measuring: boolean;
  /** When the measurement of `bytes` started, as an ISO 8601 time. Missing if there is no measurement yet. */
  readonly measuredAt?: string;
  readonly bytes?: Readonly<Record<CacheCategory | 'total', number>>;
}

/** The status of the cache in `storageFolder`. It starts a measurement if necessary. */
export function cacheStatus(meter: CacheMeter, storageFolder: string, now = Date.now()): CacheStatus {
  const measuring = meter.measureIfOld(storageFolder, MAXIMUM_MEASUREMENT_AGE, now);
  const latest = meter.latest(storageFolder);
  return {
    measuring,
    ...(latest ? { measuredAt: new Date(latest.measuredAt).toISOString(), bytes: { total: totalBytes(latest), ...latest.bytes } } : {}),
  };
}

/** The bytes in the source, build and temporary folders of the cache, from which the status has a hint. */
export const LARGE_CACHE_BYTES = 2 * 1024 * 1024 * 1024;

/** The bytes that Clean Cache can remove without a new download: the source, build and temporary folders. */
export function cleanableWithoutDownload(bytes: Readonly<Record<CacheCategory, number>>): number {
  return bytes.source + bytes.build + bytes.temporary;
}
