import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { cacheItemText } from '../core/conanCache';
import {
  CacheMeter,
  CacheSizes,
  cacheStatus,
  categoryOf,
  cleanableBytes,
  cleanableWithoutDownload,
  cleanArguments,
  DEFAULT_LRU_AGE,
  findUnused,
  itemFolderOf,
  LARGE_CACHE_BYTES,
  measureCache,
  sizeOf,
  toPackageList,
  totalBytes,
} from '../core/conanCacheMaintenance';
import { pathKey } from '../core/conanCli';
import { diskUseSection } from '../core/explorerText';
import { largeCacheHint, StatusFacts, statusHints } from '../core/hints';
import { InstallGraph, InstallGraphNode } from '../core/installGraph';
import { withTempDirectory } from './helpers';

function sizes(storageFolder: string, bytes: Partial<CacheSizes['bytes']> = {}, measuredAt = 0): CacheSizes {
  return {
    storageFolder,
    measuredAt,
    bytes: { packages: 0, recipes: 0, source: 0, build: 0, download: 0, temporary: 0, other: 0, ...bytes },
    itemFolders: new Map(),
  };
}

/** A measurement that the test finishes. */
class FakeMeasure {
  readonly calls: { folder: string; signal: AbortSignal; resolve: (sizes: CacheSizes) => void; reject: (error: Error) => void }[] = [];

  readonly measure = (folder: string, signal: AbortSignal) => new Promise<CacheSizes>((resolve, reject) => {
    this.calls.push({ folder, signal, resolve, reject });
  });
}

describe('measureCache', () => {
  it('gives the bytes of each type of folder', async () => {
    await withTempDirectory(async dir => {
      const storage = dir.path;
      dir.write('cache2.0.sqlite3', '1234567890');
      // A recipe revision with its export, export sources, source and download folders.
      dir.write('fmt7a1b/e/conanfile.py', 'x'.repeat(100));
      dir.write('fmt7a1b/es/src.cpp', 'x'.repeat(20));
      dir.write('fmt7a1b/s/src/a.cpp', 'x'.repeat(300));
      dir.write('fmt7a1b/d/conan_sources.tgz', 'x'.repeat(40));
      dir.write('fmt7a1b/d/metadata/log.txt', 'x'.repeat(2));
      dir.write('fmt7a1b/.timestamp', 'x');
      // A downloaded package.
      dir.write('fmtpkg1/p/lib/fmt.lib', 'x'.repeat(1000));
      dir.write('fmtpkg1/d/conan_package.tgz', 'x'.repeat(500));
      // A package built from source, and a build that did not finish.
      dir.write('b/fmtbld1/p/conanmanifest.txt', 'x'.repeat(5));
      dir.write('b/fmtbld1/p/conaninfo.txt', 'x'.repeat(5));
      dir.write('b/fmtbld1/b/obj/a.obj', 'x'.repeat(7000));
      dir.write('b/fmtbld2/b/obj/a.obj', 'x'.repeat(800));
      dir.write('b/fmtbld2/p/conaninfo.txt', 'x'.repeat(3));
      // Temporary folders.
      dir.write('t/tmp1/x.txt', 'x'.repeat(60));
      dir.write('git_clones/repo/HEAD', 'x'.repeat(9));

      const measured = await measureCache(storage, undefined, 1234);
      assert.equal(measured.measuredAt, 1234);
      assert.deepEqual(measured.bytes, {
        packages: 1000 + 10,
        recipes: 120,
        source: 300,
        build: 7000,
        download: 542,
        temporary: 803 + 69,
        other: 11,
      });
      assert.equal(totalBytes(measured), 1010 + 120 + 300 + 7000 + 542 + 872 + 11);
      assert.equal(measured.itemFolders.get(pathKey(path.join(storage, 'fmt7a1b'))), 463);
      assert.equal(measured.itemFolders.get(pathKey(path.join(storage, 'fmtpkg1'))), 1500);
      assert.equal(measured.itemFolders.get(pathKey(path.join(storage, 'b', 'fmtbld1'))), 7010);
      assert.equal(measured.itemFolders.has(pathKey(path.join(storage, 'b', 'fmtbld2'))), false);
      assert.equal(await sizeOf(path.join(storage, 'fmtpkg1')), 1500);
    });
  });

  it('gives no bytes for a storage folder that does not exist', async () => {
    await withTempDirectory(async dir => assert.equal(totalBytes(await measureCache(path.join(dir.path, 'missing'))), 0));
  });

  it('stops when the signal aborts', async () => {
    await withTempDirectory(async dir => {
      dir.write('a/s/x.txt', 'x');
      await assert.rejects(measureCache(dir.path, AbortSignal.abort()), { name: 'AbortError' });
    });
  });

  it('knows the folders of an item', () => {
    assert.equal(categoryOf('P'), 'packages');
    assert.equal(categoryOf('es'), 'recipes');
    assert.equal(categoryOf('x'), 'other');
    assert.equal(itemFolderOf(path.join('C:', 'cache', 'p', 'abc', 'p') + path.sep), path.join('C:', 'cache', 'p', 'abc'));
  });
});

describe('CacheMeter', () => {
  it('measures once at a time and keeps the result', async () => {
    const fake = new FakeMeasure();
    const meter = new CacheMeter(fake.measure);
    const changes: string[] = [];
    meter.onDidChange(folder => changes.push(folder));

    const first = meter.measure('/cache');
    const again = meter.measure('/cache');
    assert.equal(first, again);
    assert.equal(fake.calls.length, 1);
    assert.ok(meter.isMeasuring('/cache'));
    assert.equal(meter.latest('/cache'), undefined);
    assert.ok(!meter.isCurrent('/cache'));

    fake.calls[0]!.resolve(sizes('/cache', { source: 5 }, 1000));
    await first;
    await Promise.resolve();
    assert.ok(!meter.isMeasuring('/cache'));
    assert.equal(meter.latest('/cache')?.bytes.source, 5);
    assert.ok(meter.isCurrent('/cache'));
    assert.deepEqual(changes, ['/cache', '/cache']);
  });

  it('measures again when the last measurement is old or not current', async () => {
    const fake = new FakeMeasure();
    const meter = new CacheMeter(fake.measure);
    assert.ok(meter.measureIfOld('/cache', 100, 0));
    assert.ok(meter.measureIfOld('/cache', 100, 0));
    assert.equal(fake.calls.length, 1);
    fake.calls[0]!.resolve(sizes('/cache', {}, 1000));
    await meter.measure('/cache');
    assert.ok(!meter.measureIfOld('/cache', 100, 1100));
    assert.ok(meter.measureIfOld('/cache', 100, 1101));
    assert.equal(fake.calls.length, 2);
    fake.calls[1]!.resolve(sizes('/cache', {}, 2000));
    await meter.measure('/cache');

    meter.invalidate('/cache');
    assert.ok(!meter.isCurrent('/cache'));
    assert.equal(meter.latest('/cache')?.measuredAt, 2000);
    assert.ok(meter.measureIfOld('/cache', 100, 2000));
    assert.equal(fake.calls.length, 3);
  });

  it('keeps the newer result when a restart stops a measurement', async () => {
    const fake = new FakeMeasure();
    const meter = new CacheMeter(fake.measure);
    const old = meter.measure('/cache');
    meter.invalidate('/cache');
    const restarted = meter.measure('/cache', true);
    assert.ok(fake.calls[0]!.signal.aborted);
    assert.equal(fake.calls.length, 2);

    fake.calls[1]!.resolve(sizes('/cache', { build: 2 }, 2000));
    await restarted;
    fake.calls[0]!.resolve(sizes('/cache', { build: 1 }, 1000));
    await old;
    await Promise.resolve();
    assert.equal(meter.latest('/cache')?.bytes.build, 2);
    assert.ok(meter.isCurrent('/cache'));
    assert.ok(!meter.isMeasuring('/cache'));
  });

  it('records that all caches changed, and stops the measurements when disposed', async () => {
    const fake = new FakeMeasure();
    const meter = new CacheMeter(fake.measure);
    const measuring = meter.measure('/a');
    fake.calls[0]!.resolve(sizes('/a'));
    await measuring;
    meter.invalidateAll();
    assert.ok(!meter.isCurrent('/a'));

    const running = meter.measure('/b');
    meter.dispose();
    assert.ok(fake.calls[1]!.signal.aborted);
    fake.calls[1]!.reject(new Error('stopped'));
    await assert.rejects(running);
    await assert.rejects(meter.measure('/c'), /closed/);
    assert.ok(!meter.measureIfOld('/c'));
  });

  it('gives the status of a cache with the sizes only', async () => {
    const fake = new FakeMeasure();
    const meter = new CacheMeter(fake.measure);
    assert.deepEqual(cacheStatus(meter, '/cache', 0), { measuring: true });
    fake.calls[0]!.resolve(sizes('/cache', { source: 1, build: 2, temporary: 3, download: 4 }, Date.UTC(2026, 11, 21, 10)));
    await meter.measure('/cache');
    const status = cacheStatus(meter, '/cache', Date.UTC(2026, 11, 21, 10, 30));
    assert.deepEqual(status, {
      measuring: false,
      measuredAt: '2026-12-21T10:00:00.000Z',
      bytes: { total: 10, packages: 0, recipes: 0, source: 1, build: 2, download: 4, temporary: 3, other: 0 },
    });
    assert.equal(cleanableWithoutDownload(status.bytes!), 6);
  });
});

describe('Clean Cache', () => {
  it('always gives a flag', () => {
    assert.deepEqual(cleanArguments(['temporary', 'source']), ['cache', 'clean', '--source', '--temp']);
    assert.deepEqual(cleanArguments(['download', 'build']), ['cache', 'clean', '--build', '--download']);
    assert.throws(() => cleanArguments([]), /at least one part/);
  });

  it('gives the bytes that a clean removes', () => {
    const measured = sizes('/cache', { source: 1, temporary: 2, build: 4, download: 8, packages: 16 });
    assert.equal(cleanableBytes(measured, ['source', 'temporary']), 3);
    assert.equal(cleanableBytes(measured, ['build', 'download']), 12);
    assert.equal(cleanableBytes(measured, []), 0);
  });
});

describe('Remove Unused Packages', () => {
  const list = (recipes: Record<string, unknown>) => JSON.stringify({ 'Local Cache': recipes });
  const revision = (timestamp: number, packages?: Record<string, unknown>) => ({ timestamp, ...(packages ? { packages } : {}) });
  const binary = (prev: string) => ({ revisions: { [prev]: { timestamp: 5 } }, info: { settings: { os: 'Windows' } } });

  const recipes = list({
    'zlib/1.3': { revisions: { z1: revision(1) } },
    'fmt/10.2.1': { revisions: { f1: revision(2) } },
  });
  const binaries = list({
    'zlib/1.3': { revisions: { z1: revision(1, { zp: binary('zr') }) } },
    'boost/1.86': { revisions: { b1: revision(3, { bp1: binary('br1'), bp2: binary('br2') }) } },
    'fmt/10.2.1': { revisions: { f1: revision(2, { fp: binary('fr') }) } },
  });
  const all = list({
    'zlib/1.3': { revisions: { z1: revision(1, { zp: binary('zr') }) } },
    'fmt/10.2.1': { revisions: { f1: revision(2, { fp: binary('fr') }) } },
    'boost/1.86': { revisions: { b1: revision(3, { bp1: binary('br1'), bp2: binary('br2') }) } },
  });
  const node = (id: string, ref: string, rrev: string, packageId?: string, prev?: string): InstallGraphNode => ({
    id, ref, rrev, packageId, prev, binary: 'Cache', settings: {}, options: {}, requires: [],
  });
  const graph: InstallGraph = {
    nodes: [
      { id: '0', ref: 'conanfile.txt', recipe: 'Consumer', settings: {}, options: {}, requires: [] },
      node('1', 'fmt/10.2.1', 'f1', 'fp', 'fr'),
      node('2', 'boost/1.86', 'b1', 'bp2', 'br2'),
    ],
  };

  it('finds the unused recipe revisions and binaries, and keeps those that an install uses', () => {
    const found = findUnused(recipes, binaries, all, [graph]);
    assert.deepEqual(found.map(item => [cacheItemText(item.item), item.isRecipe, item.kept]), [
      ['zlib/1.3#z1', true, false],
      ['fmt/10.2.1#f1', true, true],
      ['boost/1.86#b1:bp1#br1', false, false],
      ['boost/1.86#b1:bp2#br2', false, true],
      ['fmt/10.2.1#f1:fp#fr', false, true],
    ]);
    assert.deepEqual(found[0]!.packages.map(cacheItemText), ['zlib/1.3#z1:zp#zr']);
    assert.equal(found[0]!.revisionEntry.packages, undefined);
  });

  it('keeps nothing without install graphs', () => {
    const found = findUnused(recipes, binaries, undefined, []);
    assert.deepEqual(found.map(item => cacheItemText(item.item)), [
      'zlib/1.3#z1',
      'fmt/10.2.1#f1',
      'boost/1.86#b1:bp1#br1',
      'boost/1.86#b1:bp2#br2',
    ]);
    assert.ok(found.every(item => !item.kept && item.packages.length === 0));
  });

  it('reports an error in the list', () => {
    assert.throws(() => findUnused(list({ error: 'no such remote' }), binaries, undefined, []), /no such remote/);
    assert.throws(() => findUnused('not json', binaries, undefined, []), /not valid JSON/);
  });

  it('makes a package list without the kept items', () => {
    const found = findUnused(recipes, binaries, all, [graph]);
    const removed = JSON.parse(toPackageList(found));
    assert.deepEqual(removed, {
      'Local Cache': {
        'zlib/1.3': { revisions: { z1: { timestamp: 1 } } },
        'boost/1.86': {
          revisions: {
            b1: { timestamp: 3, packages: { bp1: { revisions: { br1: { timestamp: 5 } } } } },
          },
        },
      },
    });
    assert.throws(() => toPackageList(found.filter(item => item.kept)), /no items to remove/);
    assert.throws(() => toPackageList([]), /no items to remove/);
  });

  it('removes a binary with its recipe revision', () => {
    const found = findUnused(recipes, list({ 'zlib/1.3': { revisions: { z1: revision(1, { zp: binary('zr') }) } } }), undefined, []);
    assert.deepEqual(found.map(item => cacheItemText(item.item)), ['zlib/1.3#z1', 'fmt/10.2.1#f1']);
    const both = [...found, { ...found[0]!, item: { ...found[0]!.item, packageId: 'zp', packageRevision: 'zr' }, isRecipe: false, packageEntry: { timestamp: 5 } }];
    assert.deepEqual(Object.keys(JSON.parse(toPackageList(both))['Local Cache']['zlib/1.3'].revisions.z1), ['timestamp']);
  });

  it('uses 4 weeks by default', () => {
    assert.equal(DEFAULT_LRU_AGE.argument, '4w');
  });
});

describe('Disk use', () => {
  it('shows the sizes in the details of Local Cache', () => {
    assert.deepEqual(diskUseSection({ measuring: true, current: false }).rows, [['Total', 'Measuring...']]);
    assert.deepEqual(diskUseSection({ measuring: false, current: false }).rows, [['Total', '(not known)']]);
    const measured = sizes('/cache', { source: 2048 }, Date.UTC(2026, 11, 21, 10));
    const rows = diskUseSection({ sizes: measured, measuring: false, current: true }).rows;
    assert.equal(rows.length, 9);
    assert.equal(rows[0]![0], 'Total');
    assert.deepEqual(rows.map(row => row[0]).slice(1, 8), ['Packages', 'Recipes', 'Sources', 'Build folders', 'Downloads', 'Temporary files', 'Other']);
    assert.doesNotMatch(rows[8]![1], /changed|measuring/);
    assert.match(diskUseSection({ sizes: measured, measuring: true, current: true }).rows[8]![1], /measuring again/);
    assert.match(diskUseSection({ sizes: measured, measuring: false, current: false }).rows[8]![1], /the cache changed after this time/);
  });

  it('gives a hint when the cache is large', () => {
    const status: StatusFacts = {
      kind: 'conanfile',
      hasRootConanfile: true,
      hostProfiles: ['default'],
      upToDate: true,
      installing: false,
      building: false,
      usesCmakeLayout: true,
      minimumWorkspaceConanVersion: '2.35.0',
    };
    assert.equal(statusHints({ ...status, cleanableCacheBytes: LARGE_CACHE_BYTES - 1 }, 'tool'), undefined);
    const hints = statusHints({ ...status, cleanableCacheBytes: LARGE_CACHE_BYTES }, 'tool')!;
    assert.equal(hints.length, 1);
    assert.equal(hints[0], largeCacheHint(LARGE_CACHE_BYTES));
    assert.match(hints[0]!, /Do not clean the cache or remove packages yourself/);
  });
});
