/**
 * The hints in results for callers without UI (agents, other extensions): what to do next, in words
 * meant for whoever made the call. They name the extension's operations the way that caller reaches
 * them, so an agent can act on a hint without a lookup.
 */

import { AuthFailure } from './conanAuth';
import { formatSize } from './conanCache';
import { LARGE_CACHE_BYTES } from './conanCacheMaintenance';
import { ConanProjectKind } from './conanProject';

/** How the caller reached the extension, which decides how hints name the operations. */
export type Caller = 'tool' | 'command' | 'script';

export type Operation = 'getStatus' | 'listProfiles' | 'selectProfiles' | 'installDependencies' | 'buildWorkspace' | 'logIn';

/** `installDependencies` as the caller knows it: the conan_installDependencies tool, the conan.installDependencies command, or the script's operation. */
export function operationName(caller: Caller, operation: Operation): string {
  switch (caller) {
    case 'tool': return `conan_${operation}`;
    case 'command': return `the conan.${operation} command`;
    case 'script': return `the script's ${operation}`;
  }
}

/** How the caller passes buildWorkspace its configure preset. */
function presetArgument(caller: Caller): string {
  switch (caller) {
    case 'tool': return 'as preset';
    case 'command': return 'as the preset argument';
    case 'script': return 'as --preset <name>';
  }
}

/** The logIn operation for `remote`, as the caller runs it. */
function logInCall(caller: Caller, remote: string): string {
  switch (caller) {
    case 'tool': return `conan_logIn with remote "${remote}"`;
    case 'command': return `the conan.logIn command with { remote: "${remote}" }`;
    case 'script': return `the script's logIn --remote ${remote}`;
  }
}

const NO_PASSWORD = "Do not ask the user for a password or token, and do not run 'conan remote login' yourself. "
  + "The user must type the password only into VS Code's log-in prompt or into Conan's own prompt in a terminal. ";

/** What to do when a remote stopped an install. Only the user can log in. */
export function authFailedHint(failure: AuthFailure, caller: Caller): string {
  const remote = failure.remote;
  const logIn = `Run ${logInCall(caller, remote)} to open the log-in prompt in VS Code, and tell the user to type the password there. `
    + 'Or the user can select "Log In..." on the notification, or run "Conan: Log In to Remote..." from the Command Palette. ';
  const again = `Then run ${operationName(caller, 'installDependencies')} again.`;
  switch (failure.problem) {
    case 'wrongCredentials':
      return `Remote '${remote}' rejected the credentials that Conan got without a prompt `
        + '(from a CONAN_LOGIN_USERNAME or CONAN_PASSWORD environment variable, credentials.json in the Conan home, or an authentication plug-in). '
        + NO_PASSWORD + 'Ask the user to correct those credentials, or to remove them and log in again. ' + logIn + again;
    case 'permissionDenied':
      return `Remote '${remote}' denied permission to ${failure.user ? `user '${failure.user}'` : 'the user'}. `
        + NO_PASSWORD + 'Ask the user to get permission, or to log in as another user. ' + logIn + again;
    default:
      return `Remote '${remote}' needs a log-in, and this extension runs Conan non-interactively, so Conan could not ask for one. `
        + NO_PASSWORD + 'Ask the user to log in. ' + logIn
        + `In a terminal in the project folder, 'conan remote login ${remote}' also works. ` + again;
  }
}

/** One hint for each remote and problem, in the order that they occur. */
export function authFailedHints(failures: readonly AuthFailure[], caller: Caller): string[] {
  const seen = new Set<string>();
  return failures.flatMap(failure => {
    const key = `${failure.remote}\0${failure.problem}`;
    return seen.has(key) ? [] : (seen.add(key), [authFailedHint(failure, caller)]);
  });
}

export function loggedInHint(remote: string, caller: Caller): string {
  return `Conan is logged in to remote '${remote}'. Run ${operationName(caller, 'installDependencies')} again to install the dependencies that the remote stopped.`;
}

export function logInCancelledHint(remote: string, caller: Caller): string {
  return `The user closed the log-in prompt for remote '${remote}' without a log-in. ` + NO_PASSWORD
    + `Ask the user if they want to log in, and run ${logInCall(caller, remote)} again only if they agree.`;
}

export function noSuchRemoteMessage(remote: string, remotes: readonly string[]): string {
  return `Conan has no remote '${remote}'. `
    + (remotes.length > 0 ? `The remotes are: ${remotes.join(', ')}.` : 'The Conan home has no remotes.');
}

/** What decides the layout hint: the project's kind and what its conanfile or conanws.py appears to have. */
export interface LayoutFacts {
  readonly kind: ConanProjectKind;
  readonly usesCmakeLayout: boolean;
  readonly hasRootConanfile: boolean;
}

/** What's missing from how the project lays out its build, or undefined if nothing is. */
export function layoutHint(facts: LayoutFacts): string | undefined {
  return !facts.hasRootConanfile ? NO_ROOT_CONANFILE
    : facts.usesCmakeLayout ? undefined
      : facts.kind === 'conanfile' ? NO_CMAKE_LAYOUT
        : WORKSPACE_NO_CMAKE_LAYOUT;
}

export interface StatusFacts extends LayoutFacts {
  readonly hostProfiles: readonly string[];
  readonly upToDate: boolean;
  readonly installing: boolean;
  readonly building: boolean;
  /** Why `conan profile list` failed, if it did. */
  readonly profilesError?: string;
  /**
   * For a workspace when the Conan on PATH is too old for it: the version it reported, or
   * undefined if it reported none that was understood.
   */
  readonly conanTooOld?: { readonly found?: string };
  /** The minimum Conan version for a workspace, e.g. "2.35.0". */
  readonly minimumWorkspaceConanVersion: string;
  /** For a workspace whose packages build separately, those with no build files for the selected preset. */
  readonly unconfiguredPackages?: readonly string[];
  /** The configure preset selected in CMake Tools, if any. */
  readonly configurePreset?: string;
  /** The bytes in the source, build and temporary folders of the Conan cache, from the last measurement. */
  readonly cleanableCacheBytes?: number;
}

/**
 * A hint that the cache is large. Only the user can clean the cache or remove packages, from the
 * Conan Explorer, so the hint tells the caller to tell the user.
 */
export function largeCacheHint(cleanableBytes: number): string {
  return `The Conan cache has ${formatSize(cleanableBytes)} in source, build and temporary folders. `
    + 'If the user wants to free disk space, tell them that Clean Cache and Remove Unused Packages in the Conan Explorer can remove files. '
    + 'Do not clean the cache or remove packages yourself.';
}

export function statusHints(facts: StatusFacts, caller: Caller): string[] | undefined {
  const name = (operation: Operation) => operationName(caller, operation);
  const hints: string[] = [];
  if (facts.profilesError) {
    hints.push(`Conan's profiles couldn't be listed: ${facts.profilesError}`);
  }

  if (facts.conanTooOld) {
    hints.push(`This folder is a Conan workspace, which needs Conan ${facts.minimumWorkspaceConanVersion} or later, `
      + (facts.conanTooOld.found ? `and the Conan on PATH is ${facts.conanTooOld.found}` : "and the Conan on PATH didn't report a version it understands")
      + `, so ${name('installDependencies')} installs nothing. Ask the user to upgrade Conan (e.g. pip install -U conan).`);
  } else if (facts.hostProfiles.length === 0) {
    hints.push('No host profiles are selected, so no dependencies are installed and this extension leaves CMake Tools alone. '
      + `Choose from availableProfiles, run ${name('selectProfiles')} with them, then ${name('installDependencies')}.`);
  } else if (facts.installing) {
    hints.push(`An install is running for this folder, and ${name('installDependencies')} waits for it to finish.`);
  } else if (!facts.upToDate) {
    hints.push("The installed dependencies don't match the conanfile, conan.lock, conandata.yml or the selected profiles, "
      + `or haven't been installed yet. Run ${name('installDependencies')}.`);
  }

  if (facts.building) {
    hints.push(`A workspace build is running for this folder; ${name('installDependencies')} waits for it to finish.`);
  } else if (facts.unconfiguredPackages && facts.unconfiguredPackages.length > 0 && facts.configurePreset) {
    hints.push(packagesNotConfigured(facts.unconfiguredPackages, facts.configurePreset, name('buildWorkspace')));
  }

  const layout = layoutHint(facts);
  if (layout) {
    hints.push(layout);
  }

  if (facts.cleanableCacheBytes !== undefined && facts.cleanableCacheBytes >= LARGE_CACHE_BYTES) {
    hints.push(largeCacheHint(facts.cleanableCacheBytes));
  }

  return hints.length > 0 ? hints : undefined;
}

export interface InstallFacts extends LayoutFacts {
  readonly outcome: 'upToDate' | 'installed' | 'partiallyFailed' | 'userPresetsNotOwned' | 'conanTooOld';
  readonly profiles: ReadonlyArray<{ readonly profile: string; readonly succeeded: boolean; readonly hasPresets: boolean; readonly authFailure?: AuthFailure }>;
  readonly configurePresets: readonly string[];
  /** The preset CMake Tools was configured with (for a per-package workspace, selected in it), if any. */
  readonly configuredPreset?: string;
  /** The minimum Conan version for a workspace, e.g. "2.35.0". */
  readonly minimumWorkspaceConanVersion: string;
}

export function installHints(facts: InstallFacts, caller: Caller): string[] | undefined {
  const install = operationName(caller, 'installDependencies');
  const perPackage = facts.kind === 'workspacePerPackage';
  const hints: string[] = [];
  if (facts.outcome === 'userPresetsNotOwned') {
    hints.push("Nothing was installed: the folder's CMakeUserPresets.json wasn't written by Conan or this extension, so it won't be overwritten. "
      + "It may be someone's own file: ask the user before deleting or renaming it. "
      + `After that, ${install} installs and writes its own.`);
  }

  if (facts.outcome === 'conanTooOld') {
    hints.push(`Nothing was installed: this folder is a Conan workspace, which needs Conan ${facts.minimumWorkspaceConanVersion} `
      + `or later, and an older Conan is on PATH. Ask the user to upgrade Conan (e.g. pip install -U conan), then run ${install} again.`);
  }

  const failed = facts.profiles.filter(p => !p.succeeded).map(p => p.profile);
  if (failed.length > 0) {
    hints.push(`Conan failed for ${profileList(failed)}: errorOutput has the end of its output, and VS Code's Conan output channel has the full log. `
      + 'Profiles that succeeded have current presets, and a failed one keeps those of its last successful install. '
      + `Fix the cause, then run ${install} again.`);
  }

  hints.push(...authFailedHints(facts.profiles.flatMap(p => p.authFailure ? [p.authFailure] : []), caller));

  // Without a root conanfile there are no presets to expect; the layout hint explains why.
  const withoutPresets = facts.profiles.filter(p => p.succeeded && !p.hasPresets).map(p => p.profile);
  if (withoutPresets.length > 0 && facts.hasRootConanfile) {
    hints.push(perPackage
      ? `Conan wrote no CMakePresets.json in any of the workspace's packages for ${profileList(withoutPresets)}, so CMake Tools has no configure preset for it. `
        + "Each package's conanfile needs the CMakeToolchain generator, CMakeDeps for find_package, and cmake_layout(self) in layout()."
      : `Conan wrote no CMakePresets.json for ${profileList(withoutPresets)}, so CMake Tools has no configure preset for it. `
        + 'The conanfile needs the CMakeToolchain generator, and CMakeDeps for find_package: '
        + 'under [generators] in a conanfile.txt, or in generators of a conanfile.py.');
  }

  const published = facts.outcome === 'installed' || facts.outcome === 'partiallyFailed' || facts.outcome === 'upToDate';
  if (published && perPackage && facts.configurePresets.length > 0) {
    // Not configured on purpose: a package fails to configure until its workspace dependencies are built.
    hints.push('The packages build as separate CMake projects, and a package fails to configure until its workspace dependencies are built, '
      + `so this extension doesn't configure them. Run ${operationName(caller, 'buildWorkspace')} to configure and build them in dependency order.`);
  } else if (published && facts.configurePresets.length > 0 && !facts.configuredPreset) {
    hints.push("CMake Tools wasn't configured: a conan-* configure preset couldn't be selected in it. "
      + 'Ask the user to choose one with "CMake: Select Configure Preset", then run "CMake: Configure".');
  }

  // Only worth saying when Conan ran: an up-to-date install got its presets some other way.
  const layout = layoutHint(facts);
  if (facts.profiles.length > 0 && layout) {
    hints.push(layout);
  }

  return hints.length > 0 ? hints : undefined;
}

export interface BuildFacts {
  /** The folder's kind; buildWorkspace builds only a workspace whose packages build separately. */
  readonly kind: ConanProjectKind;
  /** The configure presets the packages have. */
  readonly configurePresets: readonly string[];
  /** The preset the caller asked for, if any. */
  readonly requestedPreset?: string;
  /** The preset the build used; undefined if none could be chosen. */
  readonly configurePreset?: string;
  /** The packages, relative to the folder, in build order, with what happened to each. */
  readonly packages: ReadonlyArray<{ readonly path: string; readonly outcome: string }>;
}

export function buildHints(facts: BuildFacts, caller: Caller): string[] | undefined {
  const build = operationName(caller, 'buildWorkspace');
  const install = operationName(caller, 'installDependencies');
  const hints: string[] = [];
  if (facts.kind !== 'workspacePerPackage') {
    hints.push(`${capitalize(build)} builds a workspace whose packages are separate CMake projects (kind workspacePerPackage); this folder's kind is ${facts.kind}, `
      + 'one CMake project. Build it with "CMake: Build" in CMake Tools, or with cmake --build --preset <configure preset> in the folder.');
    return hints;
  }

  if (!facts.configurePreset) {
    hints.push(facts.configurePresets.length === 0
      ? `There are no configure presets to build: run ${install} first.`
      : facts.requestedPreset === undefined
        ? `Pass the configure preset to build, ${presetArgument(caller)}, one of: ${facts.configurePresets.join(', ')}.`
        : `The packages have no configure preset '${facts.requestedPreset}'. Pass one of: ${facts.configurePresets.join(', ')}.`);
    return hints;
  }

  const failed = facts.packages.find(p => p.outcome === 'failed');
  if (failed) {
    hints.push(`${failed.path} failed to build: errorOutput has the end of its output, and CMake Tools' "CMake/Build" output channel has the full log. `
      + `The packages after it weren't built, since they may need it. Fix the cause, then run ${build} again.`);
  }

  const missing = facts.packages.find(p => p.outcome === 'noConfiguration');
  if (missing) {
    hints.push(`${missing.path} has no '${facts.configurePreset}' configure preset, so it and the packages after it weren't built. `
      + `Check configurePresets in ${operationName(caller, 'getStatus')}, and run ${install} if the package's presets are missing.`);
  }

  if (facts.packages.length === 0) {
    hints.push(`The workspace has no packages with presets to build: run ${install} first.`);
  }

  return hints.length > 0 ? hints : undefined;
}

export function packagesNotConfigured(packages: readonly string[], configurePreset: string, buildWorkspace: string): string {
  const which = packages.length === 1 ? `Package '${packages[0]}' has` : `Packages ${packages.map(p => `'${p}'`).join(', ')} have`;
  return `${which} no build files for '${configurePreset}', the configure preset selected in CMake Tools. `
    + 'CMake Tools configures each package separately, and a package fails to configure ("Library ... not found in package") '
    + `until its workspace dependencies are built. Run ${buildWorkspace} to build the packages in dependency order.`;
}

const NO_CMAKE_LAYOUT = "The conanfile doesn't appear to use cmake_layout. Add it (cmake_layout(self) in layout() of a conanfile.py, "
  + 'or cmake_layout under [layout] in a conanfile.txt): this extension names each profile\'s build folder and presets '
  + 'through it, and without it the presets of different profiles have the same names.';

const NO_ROOT_CONANFILE = "The workspace's conanws.py doesn't appear to define root_conanfile() (or there is only a conanws.yml), "
  + 'so its super-install generates no toolchain or presets and CMake Tools has no configure preset. '
  + 'In conanws.py, have a Workspace subclass return from root_conanfile() a ConanFile with settings, '
  + "the CMakeToolchain and CMakeDeps generators and cmake_layout(self) in layout(), as 'conan new workspace' generates.";

const WORKSPACE_NO_CMAKE_LAYOUT = "The workspace's conanws.py doesn't appear to use cmake_layout. Call cmake_layout(self) in layout() of the "
  + 'ConanFile its root_conanfile() returns: this extension names each profile\'s build folder and presets through it, '
  + 'and without it the presets of different profiles have the same names.';

function profileList(profiles: readonly string[]): string {
  return (profiles.length === 1 ? 'profile ' : 'profiles ') + profiles.map(p => `'${p}'`).join(', ');
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
