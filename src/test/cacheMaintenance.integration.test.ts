import * as assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { cacheItemText } from '../core/conanCache';
import { measureCache, toPackageList, totalBytes } from '../core/conanCacheMaintenance';
import { ConanCli } from '../core/conanCli';
import { InstallGraph } from '../core/installGraph';
import { TempDirectory } from './helpers';

// Runs real Conan commands: needs Conan 2 on PATH. The test uses a throwaway Conan home (through a
// .conanrc) with no remotes, and makes its own package in it. No real cache or remote is used.
const hasConan = spawnSync('conan', ['--version'], { shell: false }).status === 0;

const RECIPE = `from conan import ConanFile
from conan.tools.files import save
import os

class MaintenanceTest(ConanFile):
    name = "maintenancetest"
    version = "1.0"
    settings = "os"

    def source(self):
        save(self, os.path.join(self.source_folder, "source.txt"), "s" * 1000)

    def package(self):
        save(self, os.path.join(self.package_folder, "data.txt"), "0123456789")
`;

const SECOND = { label: '1 second', argument: '1s' };

describe('Cache maintenance with a real Conan', { skip: !hasConan && 'Conan 2 is not on PATH' }, () => {
  it('measures and cleans the cache, and finds and removes unused packages', async () => {
    const dir = new TempDirectory();
    try {
      const home = path.join(dir.path, 'home');
      dir.write('.conanrc', `conan_home=${home}\n`);
      dir.write(path.join('home', 'remotes.json'), JSON.stringify({ remotes: [] }));
      dir.write(path.join('home', 'profiles', 'default'), '[settings]\nos=Linux\n');
      dir.write(path.join('recipe', 'conanfile.py'), RECIPE);
      const cli = new ConanCli('conan', dir.path);

      const created = spawnSync('conan', ['create', 'recipe', '-pr:a', 'default'], { cwd: dir.path, encoding: 'utf8' });
      assert.equal(created.status, 0, created.stderr);

      const storage = await cli.cacheStorageFolder();
      const before = await measureCache(storage);
      assert.ok(before.bytes.source >= 1000, JSON.stringify(before.bytes));
      assert.ok(before.bytes.packages >= 10, JSON.stringify(before.bytes));
      assert.ok(before.itemFolders.size >= 2);

      await cli.cleanCache(['source', 'temporary']);
      const after = await measureCache(storage);
      assert.equal(after.bytes.source, 0);
      assert.equal(after.bytes.temporary, 0);
      assert.equal(after.bytes.packages, before.bytes.packages);
      assert.ok(totalBytes(after) < totalBytes(before));

      // The package was used now, so nothing is unused for 4 weeks.
      assert.deepEqual(await cli.findUnused({ label: '4 weeks', argument: '4w' }, []), []);

      // Wait, so that the package is not used for a second.
      await new Promise(resolve => setTimeout(resolve, 2500));
      const [revision] = await cli.listRecipeRevisions('maintenancetest/1.0');
      assert.ok(revision);
      const [binary] = await cli.listPackages({ reference: 'maintenancetest/1.0', recipeRevision: revision.id });
      assert.ok(binary);
      const [packageRevision] = await cli.listPackageRevisions({ reference: 'maintenancetest/1.0', recipeRevision: revision.id, packageId: binary.packageId });
      assert.ok(packageRevision);

      const unused = await cli.findUnused(SECOND, []);
      assert.deepEqual(unused.map(item => [cacheItemText(item.item), item.isRecipe, item.kept]), [
        [`maintenancetest/1.0#${revision.id}`, true, false],
      ]);
      assert.deepEqual(unused[0]!.packages.map(cacheItemText), [`maintenancetest/1.0#${revision.id}:${binary.packageId}#${packageRevision.id}`]);

      // An install of an open folder that uses the package keeps it.
      const graph: InstallGraph = {
        nodes: [
          { id: '0', ref: 'conanfile.txt', recipe: 'Consumer', settings: {}, options: {}, requires: [] },
          {
            id: '1', ref: 'maintenancetest/1.0', rrev: revision.id, packageId: binary.packageId, prev: packageRevision.id,
            binary: 'Cache', settings: {}, options: {}, requires: [],
          },
        ],
      };
      const kept = await cli.findUnused(SECOND, [graph]);
      assert.ok(kept.length > 0 && kept.every(item => item.kept), JSON.stringify(kept.map(item => [cacheItemText(item.item), item.kept])));
      assert.throws(() => toPackageList(kept), /no items to remove/);

      const list = dir.write('remove.json', toPackageList(unused));
      await cli.removeList(list);
      assert.deepEqual(await cli.listReferences(), []);
      const empty = await measureCache(storage);
      assert.equal(empty.bytes.packages, 0);
      assert.ok(fs.existsSync(storage));
    } finally {
      dir.dispose();
    }
  });
});
