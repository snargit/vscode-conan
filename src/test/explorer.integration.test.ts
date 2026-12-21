import * as assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { cacheItem } from '../core/conanCache';
import { ConanCli } from '../core/conanCli';
import { parseProfileInfo } from '../core/conanProfileInfo';
import { folderSize } from '../core/files';
import { TempDirectory } from './helpers';

// Runs real Conan commands: needs Conan 2 on PATH. The test uses a throwaway Conan home (through a
// .conanrc) with no remotes, and makes its own package in it. No real cache or remote is used.
const hasConan = spawnSync('conan', ['--version'], { shell: false }).status === 0;

const RECIPE = `from conan import ConanFile
from conan.tools.files import save
import os

class ExplorerTest(ConanFile):
    name = "explorertest"
    version = "1.0"
    settings = "os"

    def package(self):
        save(self, os.path.join(self.package_folder, "data.txt"), "0123456789")
`;

describe('Conan Explorer commands with a real Conan', { skip: !hasConan && 'Conan 2 is not on PATH' }, () => {
  it('lists, finds and removes a package in the cache', async () => {
    const dir = new TempDirectory();
    try {
      const home = path.join(dir.path, 'home');
      dir.write('.conanrc', `conan_home=${home}\n`);
      dir.write(path.join('home', 'remotes.json'), JSON.stringify({ remotes: [] }));
      dir.write(path.join('home', 'profiles', 'default'), '[settings]\nos=Linux\n[conf]\nuser.test:token=abc123\n');
      dir.write(path.join('recipe', 'conanfile.py'), RECIPE);
      const cli = new ConanCli('conan', dir.path);

      const created = spawnSync('conan', ['create', 'recipe', '-pr:a', 'default'], { cwd: dir.path, encoding: 'utf8' });
      assert.equal(created.status, 0, created.stderr);

      assert.deepEqual(await cli.listReferences(), ['explorertest/1.0']);
      const [revision] = await cli.listRecipeRevisions('explorertest/1.0');
      assert.ok(revision?.timestamp !== undefined);
      const [binary] = await cli.listPackages(cacheItem('explorertest/1.0', revision.id));
      assert.deepEqual(binary?.settings, [['os', 'Linux']]);
      const packageItem = cacheItem('explorertest/1.0', revision.id, binary!.packageId);
      const [packageRevision] = await cli.listPackageRevisions(packageItem);
      assert.ok(packageRevision);

      const packageFolder = await cli.cachePath(cacheItem('explorertest/1.0', revision.id, binary!.packageId, packageRevision.id));
      assert.ok((await folderSize(packageFolder) ?? 0) >= 10);
      assert.ok(fs.existsSync(path.join(packageFolder, 'data.txt')));
      const storage = await cli.cacheStorageFolder();
      assert.ok(path.resolve(packageFolder).startsWith(path.resolve(storage)), `${packageFolder} is not in ${storage}`);
      assert.equal(path.resolve(await cli.profilePath('default')), path.resolve(home, 'profiles', 'default'));

      const info = parseProfileInfo(await cli.showProfiles('default', 'default'));
      assert.ok(!JSON.stringify(info).includes('abc123'));

      assert.deepEqual(await cli.listRecipeRevisions('missing/1.0'), []);

      const lines: string[] = [];
      await cli.remove(cacheItem('explorertest/1.0'), line => lines.push(line));
      assert.deepEqual(await cli.listReferences(), []);
      assert.ok(!fs.existsSync(packageFolder));
    } finally {
      dir.dispose();
    }
  });
});
