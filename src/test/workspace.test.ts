import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import {
  asSpelledFrom,
  buildInstallArguments,
  compareVersions,
  formatVersion,
  installOrder,
  parseGeneratedFileLine,
  parseVersion,
  parseWorkspacePackageFolders,
} from '../core/conanCli';
import { anchorToolchainFile, anchorToolchainFiles } from '../core/conanPresetsFile';
import { findConanProject, isConanCMakeProject } from '../core/conanProject';
import { currentConfigurePresetNames, presetFolders, supportsWorkspaces } from '../core/dependencySync';
import { preparePresetsLists, presetsListConfValue, presetsListPath, readPresetsList } from '../core/packagePresetsList';
import { computeInstallFingerprint } from '../core/fingerprint';
import { MemoryFolderStateStore } from '../core/settings';
import { writeUserPresets } from '../core/userPresetsFile';
import {
  buildSucceeded,
  buildWorkspace,
  chooseConfigurePreset,
  findConfiguration,
  isConfigured,
  isOurSourceDirectory,
  PackageBuilder,
  PackageConfiguration,
  sourceDirectorySetting,
  StepResult,
  unconfiguredPackages,
  workspacePackages,
} from '../core/workspaceBuild';
import { TempDirectory, withTempDirectory } from './helpers';

describe('workspace install arguments', () => {
  const request = { projectDirectory: '/src/ws', hostProfile: 'default', buildProfile: 'default' };

  it('super-installs a workspace built as one CMake project', () => {
    const args = buildInstallArguments({ ...request, kind: 'workspace' });
    assert.deepEqual(args.slice(0, 2), ['workspace', 'super-install']);
    assert.ok(!args.includes('/src/ws'));
    assert.ok(args.includes('--format=json'));
    assert.ok(args.includes('--build=missing'));
  });

  it("installs the packages of a workspace that builds them separately, without --format (it has none)", () => {
    const args = buildInstallArguments({ ...request, kind: 'workspacePerPackage' });
    assert.deepEqual(args.slice(0, 2), ['workspace', 'install']);
    assert.ok(!args.some(arg => arg.startsWith('--format')));
    assert.ok(args.includes("tools.cmake.cmake_layout:build_folder_vars=['const.default']"));
    // Each package's presets list gives the presets.
    assert.ok(args.includes('tools.cmake.cmaketoolchain:user_presets=.vscode-conan/presets-default.json'));
    assert.ok(buildInstallArguments({ ...request, kind: 'workspace' }).includes('tools.cmake.cmaketoolchain:user_presets='));
  });
});

describe('Conan version', () => {
  it('reads the version Conan prints', () => {
    assert.deepEqual(parseVersion('Conan version 2.35.1\n'), { major: 2, minor: 35, patch: 1 });
    assert.deepEqual(parseVersion('2.4'), { major: 2, minor: 4, patch: 0 });
    assert.equal(parseVersion('no version here'), undefined);
    assert.equal(formatVersion({ major: 2, minor: 35, patch: 0 }), '2.35.0');
  });

  it('compares versions and gates workspaces at 2.35', () => {
    assert.ok(compareVersions({ major: 2, minor: 9, patch: 9 }, { major: 2, minor: 10, patch: 0 }) < 0);
    assert.equal(compareVersions({ major: 2, minor: 35, patch: 0 }, { major: 2, minor: 35, patch: 0 }), 0);
    assert.ok(supportsWorkspaces({ major: 2, minor: 35, patch: 0 }));
    assert.ok(supportsWorkspaces({ major: 3, minor: 0, patch: 0 }));
    assert.ok(!supportsWorkspaces({ major: 2, minor: 34, patch: 9 }));
    assert.ok(!supportsWorkspaces(undefined));
  });
});

describe('Conan workspace output parsing', () => {
  it("resolves the packages' paths against the workspace folder", () => {
    const root = path.resolve('/src/ws');
    const json = JSON.stringify({ name: 'ws', folder: root, packages: [{ path: 'liba', ref: 'liba/0.1' }, { path: 'apps/app' }, {}] });
    assert.deepEqual(parseWorkspacePackageFolders(json), [path.join(root, 'liba'), path.join(root, 'apps', 'app')]);
    assert.deepEqual(parseWorkspacePackageFolders(JSON.stringify({ folder: root })), []);
    assert.equal(parseWorkspacePackageFolders('not json'), undefined);
    assert.equal(parseWorkspacePackageFolders('{}'), undefined);
  });

  it('reads the file that CMakeToolchain logs as generated', () => {
    assert.equal(parseGeneratedFileLine('CMakeToolchain generated: /src/ws/liba/.vscode-conan/presets-default.json'),
      '/src/ws/liba/.vscode-conan/presets-default.json');
    assert.equal(parseGeneratedFileLine('  \x1B[32mCMakeToolchain generated: C:\\ws\\app\\x.json\x1B[0m  '), 'C:\\ws\\app\\x.json');
    assert.equal(parseGeneratedFileLine('conanfile.py (liba/0.1): CMakeToolchain generated: /ws/liba/x.json'), '/ws/liba/x.json');
    assert.equal(parseGeneratedFileLine('CMakeToolchain generated:'), undefined);
    assert.equal(parseGeneratedFileLine('Generators folder: /ws/liba/gen'), undefined);
  });

  it('orders the packages as their presets lists were generated, then the others', () => {
    const root = path.resolve('/ws');
    const [liba, app, libb] = ['liba', 'app', 'libb'].map(name => path.join(root, name));
    const generated = [
      path.join(app, 'build', 'generators', 'conan_toolchain.cmake'),
      // Conan joins the conf value to the package folder with '/'.
      liba + path.sep + '.vscode-conan/presets-p.json',
      presetsListPath(app, 'other'),
      presetsListPath(app, 'p'),
    ];
    assert.deepEqual(installOrder([app, libb, liba], 'p', generated), [liba, app, libb]);
  });

  it("spells Conan's paths through the folder as opened, not its real path", () => withTempDirectory(dir => {
    // Conan resolves symlinks in its working directory, as with macOS's /var -> /private/var.
    const real = path.join(dir.path, 'real');
    fs.mkdirSync(path.join(real, 'liba'), { recursive: true });
    const link = path.join(dir.path, 'link');
    fs.symlinkSync(real, link, process.platform === 'win32' ? 'junction' : 'dir');
    const realRoot = fs.realpathSync.native(link);

    assert.equal(asSpelledFrom(link, path.join(realRoot, 'liba', 'build')), path.join(link, 'liba', 'build'));
    assert.equal(asSpelledFrom(link, realRoot), link);
    const outside = path.join(dir.path, 'other', 'x');
    assert.equal(asSpelledFrom(link, outside), outside);
    // The temporary folder may itself be reached through a link (macOS's /var, or a Windows 8.3 name).
    assert.equal(asSpelledFrom(realRoot, path.join(realRoot, 'liba')), path.join(realRoot, 'liba'));
    assert.equal(asSpelledFrom(undefined, '/x/y'), '/x/y');
    assert.equal(asSpelledFrom(path.join(dir.path, 'missing'), '/x/y'), '/x/y');
  }));
});

describe('findConanProject for workspaces', () => {
  it('builds a workspace with a root CMakeLists.txt as one CMake project', () => withTempDirectory(dir => {
    dir.write('CMakeLists.txt');
    dir.write('conanws.py', 'class Ws(Workspace):\n    def root_conanfile(self):\n        return Root\n# cmake_layout(self)\n');
    const project = findConanProject(dir.path)!;
    assert.equal(project.kind, 'workspace');
    assert.equal(path.basename(project.conanfilePath), 'conanws.py');
    assert.ok(project.usesCmakeLayout);
    assert.ok(project.hasRootConanfile);
  }));

  it('builds the packages of a workspace without one separately', () => withTempDirectory(dir => {
    dir.write('conanws.yml', 'packages:\n  - path: liba\n');
    const project = findConanProject(dir.path)!;
    assert.ok(isConanCMakeProject(dir.path));
    assert.equal(project.kind, 'workspacePerPackage');
    assert.equal(path.basename(project.conanfilePath), 'conanws.yml');
  }));

  it('prefers the workspace file to a conanfile, and notices a missing root conanfile', () => withTempDirectory(dir => {
    dir.write('CMakeLists.txt');
    dir.write('conanfile.txt', '[layout]\ncmake_layout\n');
    dir.write('conanws.yml', 'packages: []\n');
    const project = findConanProject(dir.path)!;
    assert.equal(project.kind, 'workspace');
    assert.equal(project.hasRootConanfile, false);
    assert.equal(project.usesCmakeLayout, false);
  }));
});

describe('workspace fingerprint', () => {
  it("changes with the workspace files and the packages' conanfiles", () => withTempDirectory(dir => {
    dir.write('CMakeLists.txt');
    const ws = dir.write('conanws.py', 'root_conanfile cmake_layout\n');
    const liba = path.join(dir.path, 'liba');
    const conanfile = dir.write('liba/conanfile.py', 'v1');
    const fingerprint = () => computeInstallFingerprint(findConanProject(dir.path)!, ['default'], 'default',
      { home: '/h', profiles: ['{}'], workspacePackageFolders: [liba] });
    const original = fingerprint();
    assert.equal(fingerprint(), original);

    fs.writeFileSync(conanfile, 'v2');
    const afterPackage = fingerprint();
    assert.notEqual(afterPackage, original);

    fs.writeFileSync(ws, 'root_conanfile cmake_layout # edited\n');
    const afterWorkspace = fingerprint();
    assert.notEqual(afterWorkspace, afterPackage);

    // Removing the root CMakeLists.txt changes how the workspace installs.
    fs.rmSync(path.join(dir.path, 'CMakeLists.txt'));
    assert.notEqual(fingerprint(), afterWorkspace);
  }));
});

describe('presets lists', () => {
  it('deletes the old file and writes a .gitignore before an install, then reads the includes', () => withTempDirectory(dir => {
    const pkg = path.join(dir.path, 'app');
    const file = presetsListPath(pkg, 'msvc/debug');
    assert.equal(file, path.join(pkg, '.vscode-conan', 'presets-msvc_debug.json'));
    assert.equal(presetsListConfValue('msvc/debug'), '.vscode-conan/presets-msvc_debug.json');
    dir.write(path.join('app', '.vscode-conan', 'presets-msvc_debug.json'), '{}');

    preparePresetsLists([pkg], 'msvc/debug');

    assert.ok(!fs.existsSync(file));
    assert.ok(fs.readFileSync(path.join(pkg, '.vscode-conan', '.gitignore'), 'utf8').split('\n').includes('*'));
    assert.deepEqual(readPresetsList(pkg, 'msvc/debug'), []);

    fs.writeFileSync(file, JSON.stringify({ version: 4, vendor: { conan: {} }, include: ['../../out/app/generators/CMakePresets.json', 7] }));
    assert.deepEqual(readPresetsList(pkg, 'msvc/debug'), [path.join(dir.path, 'out', 'app', 'generators', 'CMakePresets.json')]);

    fs.writeFileSync(file, 'not json');
    assert.deepEqual(readPresetsList(pkg, 'msvc/debug'), []);
  }));
});

describe('anchorToolchainFile', () => {
  const root = path.resolve('/src/app');

  it('anchors a toolchain file under the source folder to ${sourceDir}', () => {
    assert.equal(anchorToolchainFile('generators/conan_toolchain.cmake', 'build/default/Release', root),
      '${sourceDir}/build/default/Release/generators/conan_toolchain.cmake');
    assert.equal(anchorToolchainFile(path.join(root, 'build', 'conan_toolchain.cmake'), undefined, root),
      '${sourceDir}/build/conan_toolchain.cmake');
  });

  it("anchors a toolchain file that Conan reports through the source folder's real path", () => withTempDirectory(dir => {
    const real = path.join(dir.path, 'real');
    fs.mkdirSync(real);
    const link = path.join(dir.path, 'link');
    fs.symlinkSync(real, link, process.platform === 'win32' ? 'junction' : 'dir');
    const binaryDir = path.join(fs.realpathSync.native(link), 'build', 'Release');
    assert.equal(anchorToolchainFile('generators/conan_toolchain.cmake', binaryDir, link),
      '${sourceDir}/build/Release/generators/conan_toolchain.cmake');
  }));

  it('goes up with ".." to a toolchain file outside the source folder', () => {
    assert.equal(anchorToolchainFile(path.resolve('/src/elsewhere/x.cmake'), 'build', root), '${sourceDir}/../elsewhere/x.cmake');
    assert.equal(anchorToolchainFile('generators/conan_toolchain.cmake', '../out/app', root),
      '${sourceDir}/../out/app/generators/conan_toolchain.cmake');
  });

  it('goes up with ".." to a build folder outside the source folder that Conan reports through the real path', () => withTempDirectory(dir => {
    const real = path.join(dir.path, 'real');
    fs.mkdirSync(path.join(real, 'app'), { recursive: true });
    const link = path.join(dir.path, 'link');
    fs.symlinkSync(real, link, process.platform === 'win32' ? 'junction' : 'dir');
    const binaryDir = path.join(fs.realpathSync.native(link), 'out', 'app');
    assert.equal(anchorToolchainFile('generators/conan_toolchain.cmake', binaryDir, path.join(link, 'app')),
      '${sourceDir}/../out/app/generators/conan_toolchain.cmake');
  }));

  it('leaves macros, paths on another drive and unknown build folders alone', () => {
    assert.equal(anchorToolchainFile('${sourceDir}/x.cmake', 'build', root), undefined);
    assert.equal(anchorToolchainFile('x.cmake', '${sourceDir}/build', root), undefined);
    assert.equal(anchorToolchainFile(undefined, 'build', root), undefined);
    if (process.platform === 'win32') {
      const otherDrive = root.toUpperCase().startsWith('Z:') ? 'Y:\\x.cmake' : 'Z:\\x.cmake';
      assert.equal(anchorToolchainFile(otherDrive, 'build', root), undefined);
    }
  });

  it('rewrites the presets file only when something changed', () => withTempDirectory(dir => {
    const file = dir.write('build/generators/CMakePresets.json', JSON.stringify({
      configurePresets: [{ name: 'conan-release', binaryDir: 'build', toolchainFile: 'generators/conan_toolchain.cmake' }],
    }));
    assert.ok(anchorToolchainFiles(file, dir.path));
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).configurePresets[0].toolchainFile,
      '${sourceDir}/build/generators/conan_toolchain.cmake');
    assert.equal(anchorToolchainFiles(file, dir.path), false);
  }));
});

/** Writes a package with a CMakeLists.txt and presets for `presets`, as `conan workspace install` would. */
function writePackage(dir: TempDirectory, name: string, presets: readonly string[]): string {
  const folder = path.join(dir.path, name);
  dir.write(`${name}/CMakeLists.txt`);
  const file = dir.write(`${name}/build/generators/CMakePresets.json`, JSON.stringify({
    configurePresets: presets.map(preset => ({ name: preset, binaryDir: '${sourceDir}/build/' + preset })),
    buildPresets: presets.map(preset => ({ name: preset, configurePreset: preset })),
  }));
  writeUserPresets(folder, [file]);
  return folder;
}

async function perPackageWorkspace(dir: TempDirectory, packages: Record<string, readonly string[]>) {
  dir.write('conanws.yml', 'packages: []\n');
  const project = findConanProject(dir.path)!;
  const store = new MemoryFolderStateStore();
  const folders = Object.entries(packages).map(([name, presets]) => writePackage(dir, name, presets));
  await store.save(dir.path, { ...store.load(dir.path), packagePresets: Object.keys(packages) });
  return { project, store, folders };
}

describe('workspace packages', () => {
  it('come from the packages the last install published presets for, in order', () => withTempDirectory(async dir => {
    const { project, store, folders } = await perPackageWorkspace(dir, { liba: ['conan-default-release'], app: ['conan-default-release', 'conan-debug-debug'] });
    dir.write('docs/conanfile.py');
    assert.deepEqual(presetFolders(project, store), folders);
    assert.deepEqual(workspacePackages(project, store), folders);
    assert.deepEqual(currentConfigurePresetNames(project, store), ['conan-default-release', 'conan-debug-debug']);

    // A package without a CMakeLists.txt isn't built.
    fs.rmSync(path.join(folders[0], 'CMakeLists.txt'));
    assert.deepEqual(workspacePackages(project, store), [folders[1]]);
  }));

  it('find the build folder and build preset of a configure preset', () => withTempDirectory(async dir => {
    const { folders } = await perPackageWorkspace(dir, { liba: ['conan-default-release'] });
    assert.deepEqual(findConfiguration(folders[0], 'conan-default-release'), {
      folder: folders[0],
      configurePreset: 'conan-default-release',
      buildPreset: 'conan-default-release',
      binaryDirectory: path.join(folders[0], 'build', 'conan-default-release'),
    });
    assert.equal(findConfiguration(folders[0], 'conan-other'), undefined);
    assert.equal(findConfiguration(path.join(dir.path, 'missing'), 'conan-default-release'), undefined);
  }));

  it("spell the build folder through the package folder as opened, not its real path", () => withTempDirectory(dir => {
    const real = path.join(dir.path, 'real');
    fs.mkdirSync(real);
    const link = path.join(dir.path, 'link');
    fs.symlinkSync(real, link, process.platform === 'win32' ? 'junction' : 'dir');
    // Conan writes an absolute binaryDir through the real path.
    const presets = dir.write('real/build/Release/generators/CMakePresets.json', JSON.stringify({
      configurePresets: [{ name: 'conan-release', binaryDir: path.join(fs.realpathSync.native(link), 'build', 'Release') }],
    }));
    writeUserPresets(link, [path.join(link, path.relative(real, presets))]);
    assert.equal(findConfiguration(link, 'conan-release')?.binaryDirectory, path.join(link, 'build', 'Release'));
  }));

  it('report which packages have no build files', () => withTempDirectory(async dir => {
    const { project, store, folders } = await perPackageWorkspace(dir, { liba: ['p'], app: ['p'] });
    assert.deepEqual(unconfiguredPackages(project, store, 'p'), folders);

    for (const [index, file] of ['build.ninja', 'Makefile', 'App.sln'].entries()) {
      const binary = path.join(dir.path, `bin${index}`);
      assert.equal(isConfigured(binary), false);
      dir.write(`bin${index}/${file}`);
      assert.ok(isConfigured(binary), file);
    }

    dir.write('liba/build/p/build.ninja');
    assert.deepEqual(unconfiguredPackages(project, store, 'p'), [folders[1]]);
  }));
});

describe('chooseConfigurePreset', () => {
  const presets = ['conan-default-release', 'conan-debug-debug'];

  it('takes the requested preset, if the packages have it', () => {
    assert.equal(chooseConfigurePreset(presets, 'conan-debug-debug', 'conan-default-release'), 'conan-debug-debug');
    assert.equal(chooseConfigurePreset(presets, 'missing', 'conan-default-release'), undefined);
  });

  it("otherwise takes CMake Tools' selection, or the only preset", () => {
    assert.equal(chooseConfigurePreset(presets, undefined, 'conan-debug-debug'), 'conan-debug-debug');
    assert.equal(chooseConfigurePreset(presets, undefined, 'not-conan'), undefined);
    assert.equal(chooseConfigurePreset(['only'], undefined, undefined), 'only');
    assert.equal(chooseConfigurePreset([], undefined, undefined), undefined);
  });
});

/** Records the steps, and fails the ones listed. */
class FakeBuilder implements PackageBuilder {
  readonly steps: string[] = [];

  constructor(private readonly failures: Record<string, StepResult> = {}) {}

  async prepare(configuration: PackageConfiguration): Promise<StepResult | undefined> {
    return this.step('prepare', configuration);
  }

  async configure(configuration: PackageConfiguration): Promise<StepResult> {
    return this.step('configure', configuration) ?? { exitCode: 0 };
  }

  async build(configuration: PackageConfiguration): Promise<StepResult> {
    return this.step('build', configuration) ?? { exitCode: 0 };
  }

  private step(name: string, configuration: PackageConfiguration): StepResult | undefined {
    const step = `${name} ${path.basename(configuration.folder)}`;
    this.steps.push(step);
    return this.failures[step];
  }
}

describe('buildWorkspace', () => {
  it('configures packages without build files, then builds each in order', () => withTempDirectory(async dir => {
    const { project, store } = await perPackageWorkspace(dir, { liba: ['p'], app: ['p'] });
    dir.write('liba/build/p/build.ninja');
    const builder = new FakeBuilder();
    const lines: string[] = [];
    const result = await buildWorkspace(project, store, 'p', builder, line => lines.push(line));
    assert.deepEqual(builder.steps, ['prepare liba', 'build liba', 'prepare app', 'configure app', 'build app']);
    assert.deepEqual(result.packages.map(p => [path.basename(p.folder), p.outcome, p.configured]),
      [['liba', 'built', false], ['app', 'built', true]]);
    assert.ok(buildSucceeded(result));
    assert.ok(lines.includes('app: built'));
  }));

  it('stops at the first failure', () => withTempDirectory(async dir => {
    const { project, store } = await perPackageWorkspace(dir, { liba: ['p'], libb: ['p'], app: ['p'] });
    const builder = new FakeBuilder({ 'configure libb': { exitCode: 1, errorOutput: 'Library liba not found in package' } });
    const lines: string[] = [];
    const result = await buildWorkspace(project, store, 'p', builder, line => lines.push(line));
    assert.deepEqual(builder.steps, ['prepare liba', 'configure liba', 'build liba', 'prepare libb', 'configure libb']);
    assert.deepEqual(result.packages.map(p => p.outcome), ['built', 'failed', 'notBuilt']);
    assert.equal(result.packages[1].errorOutput, 'Library liba not found in package');
    assert.ok(lines.includes('libb: FAILED (exit code 1)'));
    assert.equal(buildSucceeded(result), false);
  }));

  it("fails a package CMake Tools can't prepare, and one without the preset", () => withTempDirectory(async dir => {
    const { project, store } = await perPackageWorkspace(dir, { liba: ['p'], app: ['p'] });
    const unprepared = await buildWorkspace(project, store, 'p', new FakeBuilder({ 'prepare liba': { exitCode: -1, errorOutput: 'not loaded' } }), () => {});
    assert.deepEqual(unprepared.packages.map(p => p.outcome), ['failed', 'notBuilt']);

    const builder = new FakeBuilder();
    const missing = await buildWorkspace(project, store, 'other', builder, () => {});
    assert.deepEqual(missing.packages.map(p => p.outcome), ['noConfiguration', 'notBuilt']);
    assert.deepEqual(builder.steps, []);
  }));

  it('can be cancelled', () => withTempDirectory(async dir => {
    const { project, store } = await perPackageWorkspace(dir, { liba: ['p'] });
    const abort = new AbortController();
    abort.abort();
    await assert.rejects(buildWorkspace(project, store, 'p', new FakeBuilder(), () => {}, abort.signal), { name: 'AbortError' });
  }));
});

describe('cmake.sourceDirectory', () => {
  it('lists the packages relative to ${workspaceFolder}', () => {
    const root = path.resolve('/ws');
    assert.deepEqual(sourceDirectorySetting(root, [path.join(root, 'liba'), path.join(root, 'apps', 'app')]),
      ['${workspaceFolder}/liba', '${workspaceFolder}/apps/app']);
  });

  it("is only this extension's to change when unset or as it last wrote it", () => {
    const ours = ['${workspaceFolder}/liba'];
    assert.ok(isOurSourceDirectory(undefined, undefined));
    assert.ok(isOurSourceDirectory([...ours], ours));
    assert.ok(!isOurSourceDirectory(ours, undefined));
    assert.ok(!isOurSourceDirectory(['${workspaceFolder}/other'], ours));
    assert.ok(!isOurSourceDirectory('${workspaceFolder}/liba', ours));
  });
});
