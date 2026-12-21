/**
 * Items in a Conan cache, and the package lists that `conan list --format=json` writes. Ported from
 * VsConan's ConanCache.cs.
 */

/**
 * An item in a Conan cache: a recipe reference, optionally narrowed to a recipe revision, a package
 * ID and a package revision. `cacheItemText` gives Conan's form,
 * `name/version@user/channel#rrev:package_id#prev`, which the list, cache path and remove commands take.
 */
export interface ConanCacheItem {
  /** `name/version`, with `@user/channel` when the recipe has them. */
  readonly reference: string;
  readonly recipeRevision?: string;
  readonly packageId?: string;
  readonly packageRevision?: string;
}

/** Makes an item, and rejects a package ID without a recipe revision or a package revision without a package ID. */
export function cacheItem(reference: string, recipeRevision?: string, packageId?: string, packageRevision?: string): ConanCacheItem {
  if (reference === '') {
    throw new Error('A reference is necessary.');
  }
  if (packageId !== undefined && recipeRevision === undefined) {
    throw new Error('A package ID needs a recipe revision.');
  }
  if (packageRevision !== undefined && packageId === undefined) {
    throw new Error('A package revision needs a package ID.');
  }

  return {
    reference,
    ...(recipeRevision !== undefined ? { recipeRevision } : {}),
    ...(packageId !== undefined ? { packageId } : {}),
    ...(packageRevision !== undefined ? { packageRevision } : {}),
  };
}

export function cacheItemText(item: ConanCacheItem): string {
  let text = item.reference;
  if (item.recipeRevision !== undefined) {
    text += '#' + item.recipeRevision;
  }
  if (item.packageId !== undefined) {
    text += ':' + item.packageId;
  }
  if (item.packageRevision !== undefined) {
    text += '#' + item.packageRevision;
  }
  return text;
}

/** The recipe name: the part of a reference before the slash. */
export function nameOf(reference: string): string {
  const slash = reference.indexOf('/');
  return slash < 0 ? reference : reference.slice(0, slash);
}

/**
 * True if `outer` contains `inner`: removing `outer` also removes `inner`. A reference contains all
 * its revisions, a recipe revision all its packages, and so on.
 */
export function containsItem(outer: ConanCacheItem, inner: ConanCacheItem): boolean {
  const narrows = (mine: string | undefined, theirs: string | undefined) => mine === undefined || mine === theirs;
  return outer.reference === inner.reference
    && narrows(outer.recipeRevision, inner.recipeRevision)
    && narrows(outer.packageId, inner.packageId)
    && narrows(outer.packageRevision, inner.packageRevision);
}

/**
 * The items to remove for a selection: each item once, and none that another selected item
 * contains. The order of the selection is kept.
 */
export function withoutContained(items: readonly ConanCacheItem[]): ConanCacheItem[] {
  const seen = new Set<string>();
  const distinct = items.filter(item => {
    const key = cacheItemText(item);
    return seen.has(key) ? false : (seen.add(key), true);
  });
  return distinct.filter(item => !distinct.some(other => other !== item && containsItem(other, item)));
}

/** A revision of a recipe or a package, with the time Conan created it. */
export interface ConanRevision {
  readonly id: string;
  /** Milliseconds since 1970, or undefined if Conan gave no time. */
  readonly timestamp?: number;
}

/** A binary of a recipe revision: its package ID and the information Conan computed it from. */
export interface ConanPackageInfo {
  readonly packageId: string;
  readonly settings: ReadonlyArray<readonly [string, string]>;
  readonly options: ReadonlyArray<readonly [string, string]>;
  /** The requirements that are part of the package ID, as Conan gives them. */
  readonly requires: readonly string[];
}

/** A short label from the main settings, for example "Windows x86_64 msvc 195 Release". */
export function packageSummary(info: ConanPackageInfo): string {
  const value = (key: string) => info.settings.find(([name]) => name === key)?.[1];
  const parts = ['os', 'arch', 'compiler', 'compiler.version', 'build_type']
    .map(value)
    .filter((part): part is string => part !== undefined && part !== '');
  if (info.options.some(([name, option]) => name === 'shared' && option === 'True')) {
    parts.push('shared');
  }
  return parts.length > 0 ? parts.join(' ') : 'no settings';
}

/** A `conan list` that Conan answered with an error, such as a reference that is not in the cache. */
export class ConanListError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConanListError';
  }
}

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The one search place in the list ("Local Cache", or a remote name). The list has one key for each
 * place it searched, then the references, their recipe revisions, their packages and the package
 * revisions, as far as the pattern went.
 */
function origin(json: string): Json {
  let root: unknown;
  try {
    root = JSON.parse(json);
  } catch (error) {
    throw new ConanListError(`Conan's package list is not valid JSON: ${(error as Error).message}`);
  }

  const first = isObject(root) ? Object.values(root)[0] : undefined;
  const place = isObject(first) ? first : {};
  if (place.error !== undefined && place.error !== null) {
    throw new ConanListError(typeof place.error === 'string' ? place.error : 'Conan reported an error.');
  }
  return place;
}

function recipe(place: Json, reference: string): Json | undefined {
  const value = place[reference];
  return isObject(value) ? value : undefined;
}

function packagesOf(place: Json, item: ConanCacheItem): Json | undefined {
  const revisions = recipe(place, item.reference)?.revisions;
  const revision = isObject(revisions) && item.recipeRevision !== undefined ? revisions[item.recipeRevision] : undefined;
  const packages = isObject(revision) ? revision.packages : undefined;
  return isObject(packages) ? packages : undefined;
}

function revisions(value: unknown): ConanRevision[] {
  if (!isObject(value)) {
    return [];
  }

  return Object.entries(value)
    .map(([id, revision]) => {
      const time = isObject(revision) ? revision.timestamp : undefined;
      return typeof time === 'number' ? { id, timestamp: Math.round(time * 1000) } : { id };
    })
    // Stable: revisions with the same time keep Conan's order.
    .sort((a, b) => (b.timestamp ?? -Infinity) - (a.timestamp ?? -Infinity));
}

function pairs(value: unknown): Array<readonly [string, string]> {
  return isObject(value)
    ? Object.entries(value).map(([key, entry]) => [key, typeof entry === 'string' ? entry : JSON.stringify(entry)] as const)
    : [];
}

/** The references in a `conan list "*"`, in Conan's order (by name, then version). */
export function parseReferences(json: string): string[] {
  return Object.keys(origin(json));
}

/** The recipe revisions of `reference`, the latest first. */
export function parseRecipeRevisions(json: string, reference: string): ConanRevision[] {
  return revisions(recipe(origin(json), reference)?.revisions);
}

/** The packages of a recipe revision, in Conan's order. */
export function parsePackages(json: string, recipeRevision: ConanCacheItem): ConanPackageInfo[] {
  const packages = packagesOf(origin(json), recipeRevision);
  return Object.entries(packages ?? {}).map(([packageId, value]) => {
    const info = isObject(value) && isObject(value.info) ? value.info : {};
    return {
      packageId,
      settings: pairs(info.settings),
      options: pairs(info.options),
      requires: Array.isArray(info.requires) ? info.requires.map(entry => typeof entry === 'string' ? entry : '') : [],
    };
  });
}

/** The revisions of a package, the latest first. */
export function parsePackageRevisions(json: string, item: ConanCacheItem): ConanRevision[] {
  const packages = packagesOf(origin(json), item);
  const entry = packages && item.packageId !== undefined ? packages[item.packageId] : undefined;
  return revisions(isObject(entry) ? entry.revisions : undefined);
}

/** Groups references by recipe name, and keeps the order of the names and of the references in each name. */
export function groupByName(references: readonly string[]): Array<{ name: string; references: string[] }> {
  const groups = new Map<string, string[]>();
  for (const reference of references) {
    const name = nameOf(reference);
    const group = groups.get(name);
    if (group) {
      group.push(reference);
    } else {
      groups.set(name, [reference]);
    }
  }
  return [...groups].map(([name, list]) => ({ name, references: list }));
}

/**
 * True if `reference` matches a search: an empty search matches everything, a search with `*` or
 * `?` is a wildcard pattern for the full reference, and other text matches anywhere in the
 * reference. The comparison ignores case.
 */
export function matchesSearch(reference: string, search: string | undefined): boolean {
  const text = search?.trim() ?? '';
  if (text === '') {
    return true;
  }
  if (!/[*?]/.test(text)) {
    return reference.toLowerCase().includes(text.toLowerCase());
  }

  const pattern = text.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${pattern}$`, 'i').test(reference);
}

/** "512 bytes", "1.2 KB" or "35 MB": one decimal place below 10 of a unit, and none above. */
export function formatSize(bytes: number): string {
  const units = ['bytes', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return unit === 0 ? `${bytes} bytes` : `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}
