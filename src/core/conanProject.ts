import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * The files that define a Conan workspace, in the order Conan reads them. conanws.py can define
 * root_conanfile(), the conanfile whose generators and layout `conan workspace super-install` uses.
 */
export const WORKSPACE_FILE_NAMES = ['conanws.py', 'conanws.yml'] as const;

// The only files 'conan install <folder>' accepts. Other Conan artifacts (conan.lock,
// conandata.yml) can't be installed on their own, so they don't make a folder a Conan project.
const CONANFILE_NAMES = ['conanfile.py', 'conanfile.txt'];

const CMAKELISTS_NAME = 'CMakeLists.txt';

/** What a managed folder needs at its root, for messages. */
export const PROJECT_REQUIREMENT = 'a conanws.py or conanws.yml, or a conanfile.py or conanfile.txt and a CMakeLists.txt, at its root';

export type ConanProjectKind =
  /** A conanfile at the root, installed with `conan install`. */
  | 'conanfile'
  /**
   * A Conan workspace (conanws.py or conanws.yml) whose root CMakeLists.txt builds all its packages
   * as one CMake project, installed with `conan workspace super-install`.
   */
  | 'workspace'
  /**
   * A Conan workspace with no root CMakeLists.txt: each package is its own CMake project, installed
   * as an editable with `conan workspace install` and listed in cmake.sourceDirectory.
   */
  | 'workspacePerPackage';

/**
 * A folder this extension manages: a CMake project whose dependencies come from Conan, either
 * through a conanfile or as a Conan workspace.
 */
export interface ConanProject {
  readonly rootDirectory: string;
  readonly kind: ConanProjectKind;
  /** The file that defines the install: the conanfile, or a workspace's conanws.py (else its conanws.yml). */
  readonly conanfilePath: string;
  /**
   * True when the conanfile (for a workspace, conanws.py's root conanfile) appears to use
   * cmake_layout. Without it, Conan names presets by build type only, so installing several
   * profiles produces colliding preset names. Always true for a workspace whose packages build
   * separately, as that would mean reading every package's conanfile.
   */
  readonly usesCmakeLayout: boolean;
  /**
   * False for a workspace whose conanws.py doesn't appear to define root_conanfile(), or that has
   * only a conanws.yml: its super-install then generates no toolchain or presets. Always true for a
   * conanfile, and for a workspace whose packages build separately.
   */
  readonly hasRootConanfile: boolean;
}

/** True for either kind of Conan workspace. */
export function isWorkspace(project: ConanProject): boolean {
  return project.kind !== 'conanfile';
}

/**
 * Cheap check (file existence only) that `directory` has a workspace file, or a conanfile and a
 * CMakeLists.txt, at its root.
 */
export function isConanCMakeProject(directory: string | undefined): boolean {
  return findDefinition(directory) !== undefined;
}

/**
 * Returns the Conan project rooted at `directory`, or undefined unless it has a workspace file, or a
 * conanfile and a CMakeLists.txt. A workspace file takes precedence over a conanfile (a root
 * CMakeLists.txt is then the workspace's), and conanfile.py over conanfile.txt, as in Conan. A
 * workspace with a root CMakeLists.txt builds as one CMake project; without one, each package
 * builds on its own.
 */
export function findConanProject(directory: string | undefined): ConanProject | undefined {
  const definition = findDefinition(directory);
  if (!definition) {
    return undefined;
  }

  const { kind, conanfilePath } = definition;
  const rootDirectory = directory!;
  switch (kind) {
    case 'conanfile':
      return { rootDirectory, kind, conanfilePath, usesCmakeLayout: readText(conanfilePath).includes('cmake_layout'), hasRootConanfile: true };
    case 'workspacePerPackage':
      return { rootDirectory, kind, conanfilePath, usesCmakeLayout: true, hasRootConanfile: true };
    case 'workspace': {
      // Only conanws.py can hold the root conanfile; a conanws.yml on its own just lists packages.
      const script = readText(path.join(rootDirectory, WORKSPACE_FILE_NAMES[0]));
      return {
        rootDirectory, kind, conanfilePath,
        usesCmakeLayout: script.includes('cmake_layout'),
        hasRootConanfile: script.includes('root_conanfile'),
      };
    }
  }
}

function findDefinition(directory: string | undefined): { kind: ConanProjectKind; conanfilePath: string } | undefined {
  if (!directory) {
    return undefined;
  }

  const hasCMakeLists = isFile(path.join(directory, CMAKELISTS_NAME));
  const workspace = WORKSPACE_FILE_NAMES.map(name => path.join(directory, name)).find(isFile);
  if (workspace) {
    return { kind: hasCMakeLists ? 'workspace' : 'workspacePerPackage', conanfilePath: workspace };
  }

  if (!hasCMakeLists) {
    return undefined;
  }

  const conanfile = CONANFILE_NAMES.map(name => path.join(directory, name)).find(isFile);
  return conanfile ? { kind: 'conanfile', conanfilePath: conanfile } : undefined;
}

function readText(filePath: string): string {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return '';
  }
}

/** True if `filePath` is an existing file. */
export function isFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}
