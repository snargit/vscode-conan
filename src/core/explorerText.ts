import { cacheItemText, ConanCacheItem, ConanPackageInfo, ConanRevision, formatSize } from './conanCache';
import { CACHE_CATEGORIES, CacheSizes, CATEGORY_LABELS, totalBytes } from './conanCacheMaintenance';
import { ConanProfileInfo, Pair } from './conanProfileInfo';
import { ConanRemote, isUnencrypted } from './conanRemote';
import { ConanProjectKind } from './conanProject';
import { graphPackages, InstalledGraph, InstallGraphNode, InstallGraphRequirement, isEditable, nodeState } from './installGraph';

/**
 * The text that the Conan Explorer shows: the description after each label, and the details that
 * "Show Details" opens. Ported from VsConan's Conan Explorer. Agents can read this text, so it never
 * has a password, a token, an environment value or a configuration value that can be a secret.
 */

export interface DetailSection {
  readonly header: string;
  readonly rows: readonly Pair[];
}

export interface Details {
  readonly title: string;
  readonly subtitle: string;
  readonly sections: readonly DetailSection[];
}

export type CacheNodeKind = 'name' | 'reference' | 'recipeRevision' | 'package' | 'packageRevision';

export const KIND_TEXT = {
  group: 'Group',
  installedProfile: 'Install of the folder for a host profile',
  dependency: 'Package in the dependency graph',
  profile: 'Profile',
  remote: 'Remote',
  name: 'Recipe name',
  reference: 'Recipe',
  recipeRevision: 'Recipe revision',
  package: 'Package (binary)',
  packageRevision: 'Package revision',
} as const;

/** "1 package", "3 packages". */
export function count(value: number, noun: string): string {
  return value === 1 ? `1 ${noun}` : `${value} ${noun}s`;
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

/** "2026-12-20 14:05", in local time. */
export function formatTime(time: Date | number | string): string {
  const date = new Date(time);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** The log-in state of a remote, and "disabled" if it is disabled. */
export function remoteDescription(remote: ConanRemote): string {
  const user = remote.user === undefined ? 'anonymous'
    : remote.authenticated ? `logged in as ${remote.user}` : `${remote.user}, not logged in`;
  return remote.enabled ? user : `disabled, ${user}`;
}

export function installedDescription(installed: InstalledGraph | undefined): string {
  return installed
    ? `${count(graphPackages(installed.graph).length, 'package')}, ${formatTime(installed.installed)}`
    : 'not installed';
}

export function dependencyDescription(node: InstallGraphNode, requirement: InstallGraphRequirement): string {
  return nodeState(node) + (requirement.build ? ', tool requirement' : requirement.test ? ', test requirement' : '');
}

/** "2026-12-20 14:05, latest". Undefined for a revision that is not the latest and has no time. */
export function revisionDescription(revision: ConanRevision, latest: boolean): string | undefined {
  const time = revision.timestamp === undefined ? undefined : formatTime(revision.timestamp);
  return latest ? (time === undefined ? 'latest' : `${time}, latest`) : time;
}

export function projectKindText(kind: ConanProjectKind): string {
  return kind === 'workspace' ? 'Conan workspace'
    : kind === 'workspacePerPackage' ? 'Conan workspace whose packages build separately'
      : 'Conan project';
}

function yesNo(value: boolean): string {
  return value ? 'Yes' : 'No';
}

/** The rows that have a value. */
function rows(...pairs: Array<readonly [string, string | undefined]>): Pair[] {
  return pairs.filter((pair): pair is Pair => pair[1] !== undefined && pair[1] !== '');
}

/**
 * The details of a remote. They never include a password or a token: Conan does not report them,
 * and the URL of a ConanRemote has its credentials hidden.
 */
export function remoteDetails(remote: ConanRemote): Details {
  const remoteRows = rows(
    ['URL', remote.url],
    ['Enabled', yesNo(remote.enabled)],
    ['Verify SSL', yesNo(remote.verifySsl)],
    ['Type', remote.remoteType],
    ['Log-in', remote.forceAuth ? 'Before the first request (force_auth)' : undefined],
    ['Recipes only', remote.recipesOnly ? 'Yes' : undefined],
    ['Allowed packages', remote.allowedPackages?.length ? remote.allowedPackages.join(', ') : undefined],
  );

  const warnings: Pair[] = [];
  if (isUnencrypted(remote)) {
    warnings.push(['http', 'The URL uses http, so a password and the token go to the server without encryption.']);
  }
  if (!remote.verifySsl) {
    warnings.push(['SSL', "Conan does not verify the server's certificate, so another server can act as this one."]);
  }

  return {
    title: remote.name,
    subtitle: KIND_TEXT.remote,
    sections: [
      { header: 'Remote', rows: remoteRows },
      {
        header: 'Log-in',
        rows: [
          ['User', remote.user ?? '(anonymous)'],
          ['State', remote.user !== undefined && remote.authenticated ? 'Logged in' : 'Not logged in'],
        ],
      },
      { header: 'Security', rows: warnings },
    ],
  };
}

export function installedProfileDetails(profile: string, installed: InstalledGraph | undefined): Details {
  if (!installed) {
    return {
      title: profile,
      subtitle: KIND_TEXT.installedProfile,
      sections: [{ header: 'Install', rows: [['Host profile', profile], ['Installed', 'No. Use "Conan: Install Dependencies".']] }],
    };
  }

  const packages = graphPackages(installed.graph);
  const states = new Map<string, number>();
  for (const node of packages) {
    const state = nodeState(node) || '(not known)';
    states.set(state, (states.get(state) ?? 0) + 1);
  }

  return {
    title: profile,
    subtitle: KIND_TEXT.installedProfile,
    sections: [
      {
        header: 'Install',
        rows: [
          ['Host profile', profile],
          ['Build profile', installed.buildProfile],
          ['Installed', new Date(installed.installed).toLocaleString()],
          ['Packages', String(packages.length)],
        ],
      },
      {
        header: 'Packages by state',
        rows: [...states].sort((a, b) => b[1] - a[1]).map(([state, number]) => [state, String(number)] as const),
      },
    ],
  };
}

/** A folder found for the details: its path, or why there is none. */
export interface FolderRow {
  readonly name: string;
  readonly text: string;
}

function folderSection(header: string, folders: readonly FolderRow[] | undefined, size: string | undefined): DetailSection {
  return { header, rows: [...(folders ?? []).map(folder => [folder.name, folder.text] as const), ...rows(['Size', size])] };
}

export function dependencyDetails(
  node: InstallGraphNode,
  requirement: InstallGraphRequirement,
  folders?: readonly FolderRow[],
  size?: string,
): Details {
  const cacheFolders = folders && folders.length > 0 ? folderSection('Folders in the cache', folders, size)
    : isEditable(node) ? { header: 'Folders in the cache', rows: [['Package', '(editable: not in the cache)'] as const] }
      : undefined;

  return {
    title: node.ref,
    subtitle: KIND_TEXT.dependency,
    sections: [
      {
        header: 'Package',
        rows: rows(
          ['Reference', node.ref],
          ['Recipe revision', node.rrev],
          ['Package ID', node.packageId],
          ['Package revision', node.prev],
          ['Package type', node.packageType],
          ['License', node.license],
          ['Description', node.description],
        ),
      },
      {
        header: 'Install',
        rows: rows(
          ['State', nodeState(node)],
          ['Recipe', node.recipe],
          ['Recipe remote', node.remote],
          ['Binary remote', node.binaryRemote],
          ['Context', node.context],
          ['Required as', requirement.build ? 'Tool requirement' : requirement.test ? 'Test requirement' : 'Requirement'],
        ),
      },
      { header: 'Settings', rows: Object.entries(node.settings) },
      { header: 'Options', rows: Object.entries(node.options) },
      ...(cacheFolders ? [cacheFolders] : []),
    ],
  };
}

export function profileDetails(name: string, file: string | undefined, info: ConanProfileInfo | undefined, problem?: string): Details {
  const sections: DetailSection[] = [{ header: 'Profile', rows: rows(['File', file ?? '(not known)'], ['Problem', problem]) }];
  if (info) {
    sections.push(
      { header: 'Settings', rows: info.settings },
      { header: 'Package settings', rows: info.packageSettings },
      { header: 'Options', rows: info.options },
      { header: 'Tool requirements', rows: info.toolRequires },
      { header: 'Configuration', rows: info.conf },
      { header: 'Environment (names only)', rows: info.environment },
    );
  }
  return { title: name, subtitle: KIND_TEXT.profile, sections };
}

/** What a node under Local Cache has, for its details. */
export interface CacheNodeFacts {
  readonly kind: CacheNodeKind;
  /** For a 'name': the name. For the others, the item. */
  readonly name?: string;
  readonly item?: ConanCacheItem;
  /** For a 'name': the references that the tree shows. */
  readonly references?: readonly string[];
  readonly revision?: ConanRevision;
  readonly latest?: boolean;
  readonly package?: ConanPackageInfo;
}

function revisionRows(revision: ConanRevision | undefined, latest: boolean | undefined): Pair[] {
  return revision ? rows(
    ['Revision', revision.id],
    ['Created', revision.timestamp === undefined ? undefined : new Date(revision.timestamp).toLocaleString()],
    ['Latest', yesNo(latest ?? false)],
  ) : [];
}

/** The folders that "Show Details" asks Conan for, for each kind of cache node. */
export function cacheFolderNames(kind: CacheNodeKind): ReadonlyArray<{ name: string; folder?: 'export_source' | 'source' | 'build' }> {
  switch (kind) {
    case 'reference':
      return [{ name: 'Recipe' }];
    case 'recipeRevision':
      return [{ name: 'Recipe' }, { name: 'Exported sources', folder: 'export_source' }, { name: 'Sources', folder: 'source' }];
    case 'package':
      return [{ name: 'Package' }];
    case 'packageRevision':
      return [{ name: 'Package' }, { name: 'Build', folder: 'build' }];
    default:
      return [];
  }
}

export function cacheNodeDetails(facts: CacheNodeFacts, folders?: readonly FolderRow[], size?: string): Details {
  const item = facts.item;
  const reference: Pair[] = item ? [['Reference', item.reference]] : [];
  const ids: Pair[] = item ? rows(['Recipe revision', item.recipeRevision], ['Package ID', item.packageId]) : [];
  const sections: DetailSection[] = [];
  switch (facts.kind) {
    case 'name':
      sections.push({ header: 'References', rows: (facts.references ?? []).map(ref => ['Reference', ref] as const) });
      break;
    case 'reference':
      sections.push({ header: 'Recipe', rows: reference });
      sections.push(folderSection('Folders of the latest revision', folders, undefined));
      break;
    case 'recipeRevision':
      sections.push({ header: 'Recipe revision', rows: [...reference, ...revisionRows(facts.revision, facts.latest)] });
      sections.push(folderSection('Folders', folders, undefined));
      break;
    case 'package':
      sections.push({ header: 'Package', rows: [...reference, ...ids] });
      sections.push({ header: 'Settings', rows: facts.package?.settings ?? [] });
      sections.push({ header: 'Options', rows: facts.package?.options ?? [] });
      sections.push({ header: 'Requirements in the package ID', rows: (facts.package?.requires ?? []).map(require => ['Requires', require] as const) });
      sections.push(folderSection('Folders of the latest revision', folders, size));
      break;
    case 'packageRevision':
      sections.push({ header: 'Package revision', rows: [...reference, ...ids, ...revisionRows(facts.revision, facts.latest)] });
      sections.push(folderSection('Folders', folders, size));
      break;
  }

  return {
    title: facts.kind === 'name' ? facts.name ?? '' : item ? cacheItemText(item) : '',
    subtitle: KIND_TEXT[facts.kind],
    sections,
  };
}

/** A size for the details, or "-" if the folder is not there. */
export function sizeText(bytes: number | undefined): string {
  return bytes === undefined ? '-' : formatSize(bytes);
}

function escapeMarkdown(text: string): string {
  return text.replace(/([\\`*_{}[\]<>|#])/g, '\\$1');
}

/** The details as Markdown, for the read-only document that "Show Details" opens. Sections without rows are left out. */
export function detailsMarkdown(details: Details): string {
  const lines = [`# ${escapeMarkdown(details.title)}`, '', `*${escapeMarkdown(details.subtitle)}*`];
  for (const section of details.sections) {
    if (section.rows.length === 0) {
      continue;
    }
    lines.push('', `## ${escapeMarkdown(section.header)}`, '');
    for (const [name, value] of section.rows) {
      lines.push(`- **${escapeMarkdown(name)}:** ${escapeMarkdown(value)}`);
    }
  }
  return lines.join('\n') + '\n';
}

/** A short tooltip: the title, the kind and the rows of the first section. */
export function tooltipMarkdown(details: Details): string {
  const first = details.sections.find(section => section.rows.length > 0);
  const lines = [`**${escapeMarkdown(details.title)}**`, '', `*${escapeMarkdown(details.subtitle)}*`];
  if (first) {
    lines.push('', ...first.rows.map(([name, value]) => `${escapeMarkdown(name)}: ${escapeMarkdown(value)}  `));
  }
  return lines.join('\n');
}

/** The state of the measurement of a cache, for the disk use in the details of Local Cache. */
export interface DiskUseFacts {
  /** The last measurement, if there is one. */
  readonly sizes?: CacheSizes;
  readonly measuring: boolean;
  /** True if nothing changed the cache after the last measurement started. */
  readonly current: boolean;
}

/** The section "Disk use" of the details of Local Cache: the total, the size of each type of folder, and when the measurement was. */
export function diskUseSection(facts: DiskUseFacts): DetailSection {
  const { sizes, measuring, current } = facts;
  if (!sizes) {
    return { header: 'Disk use', rows: [['Total', measuring ? 'Measuring...' : '(not known)']] };
  }

  const measured = formatTime(sizes.measuredAt);
  return {
    header: 'Disk use',
    rows: [
      ['Total', formatSize(totalBytes(sizes))],
      ...CACHE_CATEGORIES.map(category => [CATEGORY_LABELS[category], formatSize(sizes.bytes[category])] as const),
      ['Measured', measuring ? `${measured}, measuring again...` : current ? measured : `${measured} (the cache changed after this time)`],
    ],
  };
}
