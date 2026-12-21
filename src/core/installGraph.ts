import { cacheItem, ConanCacheItem } from './conanCache';

/**
 * The dependency graph of one install, from the JSON that `conan install --format=json` writes.
 * Ported from VsConan's InstallGraph.cs. A node has only the values that the Conan Explorer shows:
 * no URLs, folders, environment or configuration from the graph.
 */

/** A dependency of a package in an InstallGraph. */
export interface InstallGraphRequirement {
  /** The id of the node that is required. */
  readonly node: string;
  /** True for a tool requirement: a package that runs during the build, in the build context. */
  readonly build?: boolean;
  readonly test?: boolean;
}

export interface InstallGraphNode {
  readonly id: string;
  /** `name/version`, with `@user/channel` when the recipe has them. For the consumer, its label, for example `conanfile.txt`. */
  readonly ref: string;
  readonly rrev?: string;
  readonly packageId?: string;
  readonly prev?: string;
  /** Where the recipe came from, as Conan reports it: Cache, Downloaded, Updated, Editable, Consumer and others. */
  readonly recipe?: string;
  /** What the install did for the binary, as Conan reports it: Cache, Download, Build, Skip, Editable, Missing and others. */
  readonly binary?: string;
  /** "host" or "build". */
  readonly context?: string;
  /** The remote that the recipe came from, if any. */
  readonly remote?: string;
  /** The remote that the binary came from, if any. */
  readonly binaryRemote?: string;
  readonly packageType?: string;
  readonly license?: string;
  readonly description?: string;
  readonly settings: Readonly<Record<string, string>>;
  readonly options: Readonly<Record<string, string>>;
  /** The direct requirements of the package, in the order that Conan gives them. */
  readonly requires: readonly InstallGraphRequirement[];
}

export interface InstallGraph {
  /** The packages, with the consumer (the conanfile of the folder) first. */
  readonly nodes: readonly InstallGraphNode[];
}

/** The graph of the last successful install of one host profile. */
export interface InstalledGraph {
  /** When the install finished, as an ISO 8601 time. */
  readonly installed: string;
  readonly buildProfile: string;
  readonly graph: InstallGraph;
}

/** The packages other than the consumer. */
export function graphPackages(graph: InstallGraph): readonly InstallGraphNode[] {
  return graph.nodes.slice(1);
}

export function findNode(graph: InstallGraph, id: string): InstallGraphNode | undefined {
  return graph.nodes.find(node => node.id === id);
}

/** True for an editable package, which is in a folder of the user and not in the cache. */
export function isEditable(node: InstallGraphNode): boolean {
  return node.binary === 'Editable' || node.binary === 'EditableBuild' || node.recipe === 'Editable';
}

/**
 * The package in the cache, with its revisions, if Conan knows them. Undefined for the consumer, for
 * an editable package and for a node without a recipe revision. Only the recipe revision for a
 * package that has no binary.
 */
export function nodeCacheItem(node: InstallGraphNode): ConanCacheItem | undefined {
  if (isEditable(node) || node.rrev === undefined || node.recipe === 'Consumer') {
    return undefined;
  }
  if (node.packageId === undefined || node.binary === 'Skip' || node.binary === 'Missing' || node.binary === 'Invalid') {
    return cacheItem(node.ref, node.rrev);
  }
  return cacheItem(node.ref, node.rrev, node.packageId, node.prev);
}

const STATES: Readonly<Record<string, string>> = {
  Cache: 'in the cache',
  Download: 'downloaded',
  Update: 'updated',
  Build: 'built',
  Skip: 'not needed',
  Editable: 'editable',
  EditableBuild: 'editable',
  Missing: 'missing',
  Invalid: 'invalid',
  Platform: 'from the platform',
};

/** A short description of what the install did for the binary, for example "built" or "downloaded". */
export function nodeState(node: InstallGraphNode): string {
  return node.binary === undefined ? '' : STATES[node.binary] ?? node.binary;
}

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The text of a string, number or Boolean value. Undefined for no value, an empty string, an object or an array. */
function text(value: unknown): string | undefined {
  const result = typeof value === 'string' ? value
    : typeof value === 'number' || typeof value === 'boolean' ? String(value)
      : undefined;
  return result === '' ? undefined : result;
}

function values(value: unknown): Record<string, string> {
  const result: Record<string, string> = {};
  if (isObject(value)) {
    for (const [key, entry] of Object.entries(value)) {
      const item = text(entry);
      if (item !== undefined) {
        result[key] = item;
      }
    }
  }
  return result;
}

/** Numeric ids in numeric order, then the others. */
function compareIds(a: string, b: string): number {
  const order = (id: string) => /^\d+$/.test(id) ? Number(id) : Number.MAX_SAFE_INTEGER;
  return order(a) - order(b) || (a < b ? -1 : a > b ? 1 : 0);
}

function readNode(id: string, node: Json): InstallGraphNode {
  const name = text(node.name);
  const version = text(node.version);
  const user = text(node.user);
  const channel = text(node.channel);
  const ref = name !== undefined && version !== undefined
    ? `${name}/${version}${user === undefined ? '' : `@${user}/${channel ?? '_'}`}`
    // The consumer, or a node that Conan gives no name for: use the reference without the revision.
    : text(node.label) ?? (text(node.ref) ?? id).split('#')[0];

  const requires: InstallGraphRequirement[] = [];
  if (isObject(node.dependencies)) {
    for (const dependency of Object.keys(node.dependencies).sort(compareIds)) {
      const edge = node.dependencies[dependency];
      // Conan lists the transitive dependencies too. The tree shows the direct ones under each package.
      if (!isObject(edge) || edge.direct !== true) {
        continue;
      }
      requires.push({
        node: dependency,
        ...(edge.build === true ? { build: true } : {}),
        ...(edge.test === true ? { test: true } : {}),
      });
    }
  }

  const packageType = text(node.package_type);
  const license = Array.isArray(node.license)
    ? node.license.map(text).filter((item): item is string => item !== undefined).join(', ') || undefined
    : text(node.license);
  const optional = {
    rrev: text(node.rrev),
    packageId: text(node.package_id),
    prev: text(node.prev),
    recipe: text(node.recipe),
    binary: text(node.binary),
    context: text(node.context),
    remote: text(node.remote),
    binaryRemote: text(node.binary_remote),
    packageType: packageType === 'unknown' ? undefined : packageType,
    license,
    description: text(node.description),
  };
  const defined = Object.fromEntries(Object.entries(optional).filter(([, value]) => value !== undefined));
  return { id, ref, ...defined, settings: values(node.settings), options: values(node.options), requires };
}

/** Reads the graph from the output of `conan install --format=json`. Undefined if the output has no graph. */
export function parseInstallGraph(json: string | undefined): InstallGraph | undefined {
  if (!json?.trim()) {
    return undefined;
  }

  let document: unknown;
  try {
    document = JSON.parse(json);
  } catch {
    return undefined;
  }

  const nodes = isObject(document) && isObject(document.graph) ? document.graph.nodes : undefined;
  if (!isObject(nodes)) {
    return undefined;
  }

  const result = Object.keys(nodes)
    .sort(compareIds)
    .filter(id => isObject(nodes[id]))
    .map(id => readNode(id, nodes[id] as Json));
  return result.length > 0 ? { nodes: result } : undefined;
}

/** A result of one profile's install, as far as rememberGraphs needs it. */
export interface GraphInstallResult {
  readonly profile: string;
  readonly exitCode: number;
  readonly graph?: InstallGraph;
}

/**
 * The graphs to keep after an install, for the selected host profiles: a profile that installed gets
 * the graph of this install, and a profile that failed keeps the graph of its last good install,
 * because it also keeps the presets of that install.
 */
export function rememberGraphs(
  previous: Readonly<Record<string, InstalledGraph>> | undefined,
  hostProfiles: readonly string[],
  buildProfile: string,
  results: readonly GraphInstallResult[],
  now: Date,
): Record<string, InstalledGraph> | undefined {
  const graphs: Record<string, InstalledGraph> = {};
  for (const profile of hostProfiles) {
    if (Object.hasOwn(graphs, profile)) {
      continue;
    }

    const result = results.find(r => r.profile === profile);
    if (result?.exitCode === 0) {
      if (result.graph) {
        graphs[profile] = { installed: now.toISOString(), buildProfile, graph: result.graph };
      }
    } else if (previous && Object.hasOwn(previous, profile)) {
      graphs[profile] = previous[profile];
    }
  }

  return Object.keys(graphs).length > 0 ? graphs : undefined;
}
