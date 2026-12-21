import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import {
  cacheItem,
  cacheItemText,
  ConanListError,
  containsItem,
  formatSize,
  groupByName,
  matchesSearch,
  nameOf,
  packageSummary,
  parsePackageRevisions,
  parsePackages,
  parseRecipeRevisions,
  parseReferences,
  withoutContained,
} from '../core/conanCache';
import { parseStoragePath } from '../core/conanCli';
import { hasCredentials, isSecretName, NOT_SHOWN, parseProfileInfo } from '../core/conanProfileInfo';
import { ConanRemote } from '../core/conanRemote';
import {
  cacheNodeDetails,
  count,
  dependencyDescription,
  dependencyDetails,
  detailsMarkdown,
  installedDescription,
  profileDetails,
  remoteDescription,
  remoteDetails,
  revisionDescription,
  tooltipMarkdown,
} from '../core/explorerText';
import { folderSize } from '../core/files';
import { graphPackages, InstallGraph, nodeCacheItem, nodeState, parseInstallGraph, rememberGraphs } from '../core/installGraph';
import { TempDirectory } from './helpers';

const RREV = 'a1b2c3';
const PKG = 'p9f8e7';
const PREV = 'r5d4';

function list(recipes: Record<string, unknown>): string {
  return JSON.stringify({ 'Local Cache': recipes });
}

describe('ConanCacheItem', () => {
  it('gives the text that Conan takes', () => {
    assert.equal(cacheItemText(cacheItem('zlib/1.3.1')), 'zlib/1.3.1');
    assert.equal(cacheItemText(cacheItem('zlib/1.3.1', RREV)), `zlib/1.3.1#${RREV}`);
    assert.equal(cacheItemText(cacheItem('zlib/1.3.1', RREV, PKG)), `zlib/1.3.1#${RREV}:${PKG}`);
    assert.equal(cacheItemText(cacheItem('lib/1.0@me/stable', RREV, PKG, PREV)), `lib/1.0@me/stable#${RREV}:${PKG}#${PREV}`);
  });

  it('rejects an item with a missing level', () => {
    assert.throws(() => cacheItem(''));
    assert.throws(() => cacheItem('zlib/1.3.1', undefined, PKG));
    assert.throws(() => cacheItem('zlib/1.3.1', RREV, undefined, PREV));
  });

  it('gives the recipe name', () => {
    assert.equal(nameOf('zlib/1.3.1'), 'zlib');
    assert.equal(nameOf('lib/1.0@me/stable'), 'lib');
    assert.equal(nameOf('noslash'), 'noslash');
  });

  it('knows which items contain others', () => {
    const reference = cacheItem('zlib/1.3.1');
    const revision = cacheItem('zlib/1.3.1', RREV);
    const binary = cacheItem('zlib/1.3.1', RREV, PKG);
    assert.ok(containsItem(reference, binary));
    assert.ok(containsItem(revision, binary));
    assert.ok(!containsItem(binary, revision));
    assert.ok(!containsItem(cacheItem('zlib/1.3.1', 'other'), binary));
    assert.ok(!containsItem(cacheItem('zlib/1.3'), revision));
  });

  it('removes duplicates and contained items, and keeps the order', () => {
    const items = withoutContained([
      cacheItem('fmt/10.2.1', RREV, PKG),
      cacheItem('zlib/1.3.1', RREV),
      cacheItem('zlib/1.3.1', RREV, PKG),
      cacheItem('fmt/10.2.1'),
      cacheItem('zlib/1.3.1', RREV),
    ]);
    assert.deepEqual(items.map(cacheItemText), [`zlib/1.3.1#${RREV}`, 'fmt/10.2.1']);
  });
});

describe('Conan package lists', () => {
  it('reads the references', () => {
    assert.deepEqual(parseReferences(list({ 'fmt/10.2.1': {}, 'zlib/1.3.1': {} })), ['fmt/10.2.1', 'zlib/1.3.1']);
    assert.deepEqual(parseReferences(list({})), []);
  });

  it('reads the recipe revisions, the latest first', () => {
    const json = list({ 'zlib/1.3.1': { revisions: { old: { timestamp: 1_700_000_000 }, [RREV]: { timestamp: 1_700_000_100.5 }, none: {} } } });
    assert.deepEqual(parseRecipeRevisions(json, 'zlib/1.3.1'), [
      { id: RREV, timestamp: 1_700_000_100_500 },
      { id: 'old', timestamp: 1_700_000_000_000 },
      { id: 'none' },
    ]);
    assert.deepEqual(parseRecipeRevisions(json, 'fmt/10.2.1'), []);
  });

  it('reads the packages and their revisions', () => {
    const json = list({
      'zlib/1.3.1': {
        revisions: {
          [RREV]: {
            packages: {
              [PKG]: {
                info: {
                  settings: { os: 'Windows', arch: 'x86_64', compiler: 'msvc', 'compiler.version': '194', build_type: 'Release' },
                  options: { shared: 'True' },
                  requires: ['other/1.Y.Z'],
                },
                revisions: { [PREV]: { timestamp: 1_700_000_200 } },
              },
            },
          },
        },
      },
    });
    const [info] = parsePackages(json, cacheItem('zlib/1.3.1', RREV));
    assert.equal(info?.packageId, PKG);
    assert.deepEqual(info?.requires, ['other/1.Y.Z']);
    assert.equal(packageSummary(info!), 'Windows x86_64 msvc 194 Release shared');
    assert.deepEqual(parsePackageRevisions(json, cacheItem('zlib/1.3.1', RREV, PKG)), [{ id: PREV, timestamp: 1_700_000_200_000 }]);
    assert.equal(packageSummary({ packageId: PKG, settings: [], options: [], requires: [] }), 'no settings');
  });

  it('reports an error that Conan put in the list', () => {
    assert.throws(() => parseReferences(JSON.stringify({ 'Local Cache': { error: 'Recipe not found' } })), ConanListError);
    assert.throws(() => parseReferences('not json'), ConanListError);
  });

  it('groups references by name', () => {
    assert.deepEqual(groupByName(['fmt/9.0', 'fmt/10.2.1', 'zlib/1.3.1']), [
      { name: 'fmt', references: ['fmt/9.0', 'fmt/10.2.1'] },
      { name: 'zlib', references: ['zlib/1.3.1'] },
    ]);
  });

  it('matches a search as text or as a wildcard pattern', () => {
    assert.ok(matchesSearch('zlib/1.3.1', ''));
    assert.ok(matchesSearch('zlib/1.3.1', 'LIB'));
    assert.ok(!matchesSearch('zlib/1.3.1', 'fmt'));
    assert.ok(matchesSearch('zlib/1.3.1', 'z*'));
    assert.ok(!matchesSearch('zlib/1.3.1', 'lib*'));
    assert.ok(matchesSearch('zlib/1.3.1', 'zlib/1.?.1'));
    assert.ok(matchesSearch('a+b/1.0', 'a+b*'));
  });

  it('formats sizes', () => {
    assert.equal(formatSize(512), '512 bytes');
    assert.equal(formatSize(1536), '1.5 KB');
    assert.equal(formatSize(35 * 1024 * 1024), '35 MB');
    assert.equal(formatSize(3 * 1024 ** 4), '3.0 TB');
  });
});

describe('parseStoragePath', () => {
  it('reads the storage path, if one is set', () => {
    assert.equal(parseStoragePath(JSON.stringify({ 'core.cache:storage_path': ' D:/cache ' })), 'D:/cache');
    assert.equal(parseStoragePath(JSON.stringify({})), undefined);
    assert.equal(parseStoragePath(JSON.stringify({ 'core.cache:storage_path': '' })), undefined);
    assert.equal(parseStoragePath('not json'), undefined);
  });
});

const GRAPH_JSON = JSON.stringify({
  graph: {
    nodes: {
      '0': { ref: 'conanfile', label: 'conanfile.txt', recipe: 'Consumer', dependencies: { '1': { direct: true }, '2': { direct: true, build: true }, '3': { direct: false } } },
      '1': {
        ref: `fmt/10.2.1#${RREV}`, name: 'fmt', version: '10.2.1', rrev: RREV, package_id: PKG, prev: PREV,
        recipe: 'Cache', binary: 'Download', context: 'host', remote: 'conancenter', package_type: 'static-library',
        license: ['MIT'], settings: { os: 'Windows', build_type: 'Release' }, options: { shared: false },
        dependencies: { '3': { direct: true } },
        // Values that the graph has and the explorer does not keep.
        package_folder: 'C:/secret/place', conf_info: { token: 'x' },
      },
      '2': { name: 'cmake', version: '3.30.0', rrev: 'c1', package_id: 'p1', recipe: 'Cache', binary: 'Skip', context: 'build', package_type: 'application' },
      '3': { name: 'lib', version: '1.0', user: 'me', channel: 'stable', recipe: 'Editable', binary: 'EditableBuild', package_type: 'unknown' },
    },
  },
});

describe('InstallGraph', () => {
  const graph = parseInstallGraph(GRAPH_JSON)!;

  it('reads the nodes and the direct requirements', () => {
    assert.deepEqual(graph.nodes.map(node => node.ref), ['conanfile.txt', 'fmt/10.2.1', 'cmake/3.30.0', 'lib/1.0@me/stable']);
    assert.deepEqual(graph.nodes[0]?.requires, [{ node: '1' }, { node: '2', build: true }]);
    assert.equal(graphPackages(graph).length, 3);
    const fmt = graph.nodes[1]!;
    assert.equal(fmt.license, 'MIT');
    assert.deepEqual(fmt.options, { shared: 'false' });
    assert.equal(graph.nodes[3]?.packageType, undefined);
    assert.ok(!JSON.stringify(graph).includes('secret'));
  });

  it('gives the cache item and the state of each node', () => {
    const [consumer, fmt, cmake, lib] = graph.nodes;
    assert.equal(nodeCacheItem(consumer!), undefined);
    assert.equal(cacheItemText(nodeCacheItem(fmt!)!), `fmt/10.2.1#${RREV}:${PKG}#${PREV}`);
    assert.equal(cacheItemText(nodeCacheItem(cmake!)!), 'cmake/3.30.0#c1');
    assert.equal(nodeCacheItem(lib!), undefined);
    assert.equal(nodeState(fmt!), 'downloaded');
    assert.equal(nodeState(cmake!), 'not needed');
    assert.equal(dependencyDescription(cmake!, { node: '2', build: true }), 'not needed, tool requirement');
  });

  it('is undefined for output without a graph', () => {
    assert.equal(parseInstallGraph(undefined), undefined);
    assert.equal(parseInstallGraph(''), undefined);
    assert.equal(parseInstallGraph('{}'), undefined);
    assert.equal(parseInstallGraph('not json'), undefined);
  });

  it('keeps the graph of the last good install for a profile that failed', () => {
    const now = new Date('2026-12-20T10:00:00Z');
    const earlier = { installed: '2026-12-01T10:00:00.000Z', buildProfile: 'default', graph };
    const other: InstallGraph = { nodes: graph.nodes.slice(0, 1) };
    const graphs = rememberGraphs({ debug: earlier, release: earlier, gone: earlier }, ['release', 'debug', 'release'], 'default', [
      { profile: 'release', exitCode: 0, graph: other },
      { profile: 'debug', exitCode: 1 },
    ], now);
    assert.deepEqual(Object.keys(graphs!), ['release', 'debug']);
    assert.deepEqual(graphs!.release, { installed: now.toISOString(), buildProfile: 'default', graph: other });
    assert.equal(graphs!.debug, earlier);
    assert.equal(rememberGraphs(undefined, ['release'], 'default', [{ profile: 'release', exitCode: 1 }], now), undefined);
  });
});

describe('ConanProfileInfo', () => {
  it('knows names and URLs that can have secrets', () => {
    assert.ok(isSecretName('tools.myconf:api_key'));
    assert.ok(isSecretName('user.ci:TOKEN'));
    assert.ok(!isSecretName('tools.cmake.cmaketoolchain:generator'));
    assert.ok(hasCredentials('https://user:pass@example.com/x'));
    assert.ok(!hasCredentials('https://example.com/x'));
  });

  it('keeps setting values, and hides environment values and secret configuration', () => {
    const json = JSON.stringify({
      host: {
        settings: { os: 'Windows', build_type: 'Release' },
        package_settings: { 'zlib/*': { build_type: 'Debug' } },
        options: { '*:shared': 'True' },
        tool_requires: { '*': ['cmake/3.30.0'] },
        conf: { 'tools.build:jobs': 8, 'user.ci:token': 'abc123', 'tools.files.download:url': 'https://u:p@host/' },
        build_env: 'PATH+=(path)C:/tools\nSECRET_VALUE=hunter2\n',
        run_env: { LD_LIBRARY_PATH: '/x' },
      },
    });
    const info = parseProfileInfo(json)!;
    assert.deepEqual(info.settings, [['os', 'Windows'], ['build_type', 'Release']]);
    assert.deepEqual(info.packageSettings, [['zlib/*', 'build_type=Debug']]);
    assert.deepEqual(info.toolRequires, [['*', 'cmake/3.30.0']]);
    assert.deepEqual(info.conf, [['tools.build:jobs', '8'], ['user.ci:token', NOT_SHOWN], ['tools.files.download:url', NOT_SHOWN]]);
    assert.deepEqual(info.environment, [
      ['Build environment', `PATH = ${NOT_SHOWN}`],
      ['Build environment', `SECRET_VALUE = ${NOT_SHOWN}`],
      ['Run environment', `LD_LIBRARY_PATH = ${NOT_SHOWN}`],
    ]);
    const text = detailsMarkdown(profileDetails('default', 'C:/home/profiles/default', info));
    for (const secret of ['abc123', 'hunter2', 'C:/tools', 'u:p@', '/x']) {
      assert.ok(!text.includes(secret), secret);
    }
    assert.equal(parseProfileInfo(json, 'build'), undefined);
    assert.equal(parseProfileInfo('not json'), undefined);
  });
});

function remote(values: Partial<ConanRemote>): ConanRemote {
  return { name: 'central', url: 'https://example.com', enabled: true, verifySsl: true, forceAuth: false, recipesOnly: false, authenticated: false, ...values };
}

describe('Explorer text', () => {
  it('describes remotes', () => {
    assert.equal(remoteDescription(remote({})), 'anonymous');
    assert.equal(remoteDescription(remote({ user: 'ann', authenticated: true })), 'logged in as ann');
    assert.equal(remoteDescription(remote({ user: 'ann', enabled: false })), 'disabled, ann, not logged in');
    const details = remoteDetails(remote({ url: 'http://example.com', verifySsl: false }));
    assert.deepEqual(details.sections.find(section => section.header === 'Security')?.rows.map(([name]) => name), ['http', 'SSL']);
  });

  it('describes installs and revisions', () => {
    assert.equal(installedDescription(undefined), 'not installed');
    const graph = parseInstallGraph(GRAPH_JSON)!;
    assert.match(installedDescription({ installed: '2026-12-20T10:00:00.000Z', buildProfile: 'default', graph }), /^3 packages, 2026-12-2\d \d\d:\d\d$/);
    assert.equal(revisionDescription({ id: RREV }, true), 'latest');
    assert.equal(revisionDescription({ id: RREV }, false), undefined);
    assert.match(revisionDescription({ id: RREV, timestamp: Date.UTC(2026, 11, 20, 10) }, true)!, /, latest$/);
    assert.equal(count(1, 'profile'), '1 profile');
    assert.equal(count(0, 'profile'), '0 profiles');
  });

  it('shows an editable dependency as outside the cache', () => {
    const lib = parseInstallGraph(GRAPH_JSON)!.nodes[3]!;
    const details = dependencyDetails(lib, { node: '3' });
    assert.deepEqual(details.sections.at(-1)?.rows, [['Package', '(editable: not in the cache)']]);
  });

  it('makes Markdown without empty sections, and escapes it', () => {
    const details = cacheNodeDetails({ kind: 'package', item: cacheItem('a_b/1.0', RREV, PKG), package: { packageId: PKG, settings: [['os', 'Linux']], options: [], requires: [] } },
      [{ name: 'Package', text: '/cache/p/b/x' }], '1.5 KB');
    const text = detailsMarkdown(details);
    assert.ok(text.startsWith(`# a\\_b/1.0\\#${RREV}:${PKG}\n`));
    assert.ok(!text.includes('## Options'));
    assert.ok(text.includes('- **Size:** 1.5 KB'));
    assert.ok(text.includes('- **os:** Linux'));
    const tooltip = tooltipMarkdown(details);
    assert.ok(tooltip.includes('Reference: a\\_b/1.0'));
    assert.ok(!tooltip.includes('os:'));
  });
});

describe('folderSize', () => {
  it('adds the sizes of the files in the folder and its subfolders', async () => {
    const dir = new TempDirectory();
    try {
      dir.write('a.txt', '12345');
      dir.write(path.join('sub', 'deeper', 'b.bin'), 'x'.repeat(100));
      assert.equal(await folderSize(dir.path), 105);
      assert.equal(await folderSize(path.join(dir.path, 'missing')), undefined);
      assert.equal(await folderSize(path.join(dir.path, 'a.txt')), undefined);
      fs.mkdirSync(path.join(dir.path, 'empty'));
      assert.equal(await folderSize(path.join(dir.path, 'empty')), 0);
      const abort = new AbortController();
      abort.abort();
      await assert.rejects(folderSize(dir.path, abort.signal));
    } finally {
      dir.dispose();
    }
  });
});
