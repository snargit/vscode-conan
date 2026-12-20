import * as assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { ConanCli } from '../core/conanCli';
import { findConanProject } from '../core/conanProject';
import { currentConfigurePresetNames, isUpToDate, presetFolders, supportsWorkspaces, syncDependencies } from '../core/dependencySync';
import { MemoryFolderStateStore } from '../core/settings';
import { readUserPresetsIncludes, userPresetsPath } from '../core/userPresetsFile';
import { findConfiguration, workspacePackages } from '../core/workspaceBuild';
import { TempDirectory } from './helpers';

// Runs real Conan workspace installs: needs Conan 2.35 or later on PATH with a 'default' profile.
// Uses no remote packages.
const version = spawnSync('conan', ['--version'], { shell: false, encoding: 'utf8' });
const conanVersion = version.status === 0 ? /(\d+)\.(\d+)(?:\.(\d+))?/.exec(version.stdout) : null;
const hasWorkspaces = conanVersion !== null
  && supportsWorkspaces({ major: Number(conanVersion[1]), minor: Number(conanVersion[2]), patch: Number(conanVersion[3] ?? 0) });
const skip = hasWorkspaces ? false : 'Conan 2.35 or later is not on PATH';

const CONANWS_YML = 'packages:\n  - path: liba\n    ref: liba/0.1\n  - path: app\n    ref: app/0.1\n';

const CONANWS_PY = [
  'from conan import ConanFile, Workspace',
  'from conan.tools.cmake import cmake_layout',
  '',
  '',
  'class Root(ConanFile):',
  '    settings = "os", "compiler", "build_type", "arch"',
  '    generators = "CMakeToolchain", "CMakeDeps"',
  '',
  '    def layout(self):',
  '        cmake_layout(self)',
  '',
  '',
  'class Ws(Workspace):',
  '    def root_conanfile(self):',
  '        return Root',
  '',
].join('\n');

/** A workspace package; with `layout`, a CMake project of its own, as when the packages build separately. */
function packageConanfile(name: string, require: string | undefined, layout: boolean): string {
  return [
    'from conan import ConanFile',
    ...(layout ? ['from conan.tools.cmake import cmake_layout'] : []),
    '',
    '',
    'class Package(ConanFile):',
    `    name = "${name}"`,
    '    version = "0.1"',
    '    settings = "os", "compiler", "build_type", "arch"',
    ...(layout ? ['    generators = "CMakeToolchain", "CMakeDeps"'] : []),
    ...(require ? [`    requires = "${require}"`] : []),
    ...(layout ? ['', '    def layout(self):', '        cmake_layout(self)'] : []),
    '',
  ].join('\n');
}

/** liba requires `externalRequire`, if any, and app requires liba. */
function createWorkspace(dir: TempDirectory, perPackage: boolean, externalRequire?: string) {
  dir.write('conanws.yml', CONANWS_YML);
  if (!perPackage) {
    dir.write('CMakeLists.txt', 'cmake_minimum_required(VERSION 3.25)\nproject(monorepo CXX)\n');
    dir.write('conanws.py', CONANWS_PY);
  }

  for (const [name, require] of [['liba', externalRequire], ['app', 'liba/0.1']] as const) {
    dir.write(`${name}/conanfile.py`, packageConanfile(name, require, perPackage));
    if (perPackage) {
      dir.write(`${name}/CMakeLists.txt`, `cmake_minimum_required(VERSION 3.25)\nproject(${name} CXX)\n`);
    }
  }

  return findConanProject(dir.path)!;
}

async function selectDefault(store: MemoryFolderStateStore, directory: string): Promise<void> {
  await store.save(directory, { ...store.load(directory), hostProfiles: ['default'] });
}

describe('Conan workspace installs (integration)', { skip }, () => {
  it('super-installs a workspace built as one CMake project and tracks its packages', async () => {
    // A header-only external dependency (nothing to compile).
    const depDir = new TempDirectory();
    depDir.write('dep/conanfile.py', [
      'from conan import ConanFile',
      '',
      'class Dep(ConanFile):',
      '    name = "vscode-conan-wsdep"',
      '    version = "0.1"',
      '    package_type = "header-library"',
      '',
      '    def package_info(self):',
      '        self.cpp_info.bindirs = []',
      '        self.cpp_info.libdirs = []',
      '        self.cpp_info.set_property("cmake_file_name", "VsCodeConanWsDep")',
      '        self.cpp_info.set_property("cmake_target_name", "VsCodeConanWsDep::headers")',
      '',
    ].join('\n'));
    assert.equal(spawnSync('conan', ['export', path.join(depDir.path, 'dep')], { cwd: depDir.path, shell: false }).status, 0);

    const ws = new TempDirectory();
    try {
      const project = createWorkspace(ws, false, 'vscode-conan-wsdep/0.1');
      assert.equal(project.kind, 'workspace');
      const store = new MemoryFolderStateStore();
      await selectDefault(store, ws.path);
      const cli = new ConanCli('conan', ws.path);
      const output: string[] = [];

      const result = await syncDependencies(project, store, cli, { force: false, onLine: line => output.push(line) });

      assert.equal(result.outcome, 'installed', output.join('\n'));
      assert.ok(output.some(line => line.includes("conan workspace super-install: profile 'default'")));
      const includes = readUserPresetsIncludes(ws.path);
      assert.equal(includes.length, 1);
      assert.ok(includes[0].startsWith(path.join(ws.path, 'build', 'default')), includes[0]);
      assert.ok(result.configurePresetNames.includes('conan-default-release'));

      // A package's external dependency, reported as the root project's.
      assert.deepEqual(store.load(ws.path).cmakeUsage?.default?.findPackages, ['VsCodeConanWsDep']);

      assert.deepEqual(await cli.workspacePackageFolders(), [path.join(ws.path, 'liba'), path.join(ws.path, 'app')]);
      assert.ok(await isUpToDate(project, store, cli));
      assert.equal((await syncDependencies(project, store, cli, { force: false, onLine: () => {} })).outcome, 'upToDate');

      // A package's requirements changed: the super-install resolves them, so it's out of date.
      fs.writeFileSync(path.join(ws.path, 'app', 'conanfile.py'), packageConanfile('app', 'vscode-conan-wsdep/0.1', false));
      assert.equal(await isUpToDate(project, store, cli), false);
    } finally {
      spawnSync('conan', ['remove', 'vscode-conan-wsdep/*', '-c'], { cwd: depDir.path, shell: false });
      depDir.dispose();
      ws.dispose();
    }
  });

  it('installs each package of a workspace that builds them separately', async () => {
    const ws = new TempDirectory();
    try {
      const project = createWorkspace(ws, true);
      assert.equal(project.kind, 'workspacePerPackage');
      // A package with no CMakeLists.txt still gets presets, but isn't a CMake project to build.
      fs.rmSync(path.join(ws.path, 'liba', 'CMakeLists.txt'));
      const store = new MemoryFolderStateStore();
      await selectDefault(store, ws.path);
      const cli = new ConanCli('conan', ws.path);
      const output: string[] = [];

      const result = await syncDependencies(project, store, cli, { force: false, onLine: line => output.push(line) });

      assert.equal(result.outcome, 'installed', output.join('\n'));
      assert.ok(output.some(line => line.includes("conan workspace install: profile 'default'")));
      const liba = path.join(ws.path, 'liba');
      const app = path.join(ws.path, 'app');

      // Dependencies first, each with its own presets, and none at the root.
      assert.deepEqual(store.load(ws.path).packagePresets, ['liba', 'app']);
      assert.deepEqual(presetFolders(project, store), [liba, app]);
      for (const folder of [liba, app]) {
        const includes = readUserPresetsIncludes(folder);
        assert.equal(includes.length, 1, folder);
        assert.ok(includes[0].startsWith(path.join(folder, 'build', 'default')), includes[0]);
        // Anchored to the package, the folder CMake Tools configures it from.
        const toolchain = JSON.parse(fs.readFileSync(includes[0], 'utf8')).configurePresets[0].toolchainFile;
        assert.match(toolchain, /^\$\{sourceDir\}\//);
      }
      assert.equal(fs.existsSync(userPresetsPath(ws.path)), false);
      assert.deepEqual(result.configurePresetNames, ['conan-default-release']);
      assert.deepEqual(workspacePackages(project, store), [app]);
      assert.ok(findConfiguration(app, 'conan-default-release')!.binaryDirectory.startsWith(path.join(app, 'build', 'default')));

      assert.ok(await isUpToDate(project, store, cli));
      assert.equal((await syncDependencies(project, store, cli, { force: false, onLine: () => {} })).outcome, 'upToDate');

      // A package's presets went missing: out of date until they're installed again.
      fs.rmSync(userPresetsPath(app));
      assert.equal(await isUpToDate(project, store, cli), false);
      assert.equal((await syncDependencies(project, store, cli, { force: false, onLine: () => {} })).outcome, 'installed');
      assert.ok(fs.existsSync(userPresetsPath(app)));

      // A package's conanfile changed.
      fs.appendFileSync(path.join(app, 'conanfile.py'), '# edited\n');
      assert.equal(await isUpToDate(project, store, cli), false);

      // The workspace gains a root CMakeLists.txt (and root conanfile): one CMake project again.
      ws.write('CMakeLists.txt', 'cmake_minimum_required(VERSION 3.25)\nproject(ws CXX)\n');
      ws.write('conanws.py', CONANWS_PY);
      const oneProject = findConanProject(ws.path)!;
      assert.equal(oneProject.kind, 'workspace');
      assert.equal(await isUpToDate(oneProject, store, cli), false);
      const again = await syncDependencies(oneProject, store, cli, { force: false, onLine: () => {} });
      assert.equal(again.outcome, 'installed');
      assert.equal(store.load(ws.path).packagePresets, undefined);
      assert.deepEqual(currentConfigurePresetNames(oneProject, store), again.configurePresetNames);
    } finally {
      ws.dispose();
    }
  });

  it('uses the dependency order, and a build folder outside the package', async () => {
    const ws = new TempDirectory();
    try {
      const project = createWorkspace(ws, true);
      // The application first in conanws.yml, and its build folder next to the package folders.
      ws.write('conanws.yml', 'packages:\n  - path: app\n    ref: app/0.1\n  - path: liba\n    ref: liba/0.1\n');
      ws.write('app/conanfile.py', packageConanfile('app', 'liba/0.1', true)
        .replace('cmake_layout(self)', 'cmake_layout(self, build_folder="../out/app")'));
      // A presets list from an earlier install is not used.
      ws.write('liba/.vscode-conan/presets-default.json', JSON.stringify({ vendor: { conan: {} }, include: ['old/CMakePresets.json'] }));
      const store = new MemoryFolderStateStore();
      await selectDefault(store, ws.path);
      const output: string[] = [];

      const result = await syncDependencies(project, store, new ConanCli('conan', ws.path), { force: false, onLine: line => output.push(line) });

      assert.equal(result.outcome, 'installed', output.join('\n'));
      const liba = path.join(ws.path, 'liba');
      const app = path.join(ws.path, 'app');
      assert.deepEqual(store.load(ws.path).packagePresets, ['liba', 'app']);
      const libaIncludes = readUserPresetsIncludes(liba);
      assert.equal(libaIncludes.length, 1);
      assert.ok(libaIncludes[0].startsWith(path.join(liba, 'build', 'default')), libaIncludes[0]);
      const includes = readUserPresetsIncludes(app);
      assert.equal(includes.length, 1);
      assert.ok(includes[0].startsWith(path.join(ws.path, 'out', 'app', 'default')), includes[0]);
      assert.deepEqual(result.configurePresetNames, ['conan-default-release']);

      // Anchored to the package, with ".." up to the build folder next to it.
      const toolchain: string = JSON.parse(fs.readFileSync(includes[0], 'utf8')).configurePresets[0].toolchainFile;
      assert.ok(toolchain.startsWith('${sourceDir}/../out/app/default/'), toolchain);
      assert.ok(fs.existsSync(path.join(app, '.vscode-conan', '.gitignore')));
      assert.ok(!output.some(line => line.startsWith('Warning:')), output.join('\n'));
    } finally {
      ws.dispose();
    }
  });

  it("leaves a package's own CMakeUserPresets.json alone", async () => {
    const ws = new TempDirectory();
    try {
      const project = createWorkspace(ws, true);
      const mine = ws.write('app/CMakeUserPresets.json', '{ "version": 4, "configurePresets": [] }');
      const store = new MemoryFolderStateStore();
      await selectDefault(store, ws.path);
      const output: string[] = [];

      const result = await syncDependencies(project, store, new ConanCli('conan', ws.path), { force: false, onLine: line => output.push(line) });

      assert.equal(result.outcome, 'userPresetsNotOwned');
      assert.ok(output.some(line => line.includes(mine)));
      assert.equal(fs.existsSync(userPresetsPath(path.join(ws.path, 'liba'))), false);
    } finally {
      ws.dispose();
    }
  });
});
