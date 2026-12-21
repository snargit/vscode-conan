---
name: vscode-conan
description: >-
  Use when working on a C++ CMake project open in VS Code with the "Conan for CMake Tools"
  extension, in a workspace folder whose root has a conanfile.py or conanfile.txt and a
  CMakeLists.txt, or a Conan workspace (conanws.py, conanws.yml): adding, removing or upgrading
  Conan dependencies, changing conanfile options, conan.lock or conandata.yml, editing a
  workspace's packages, choosing Conan profiles, installing dependencies, building a workspace
  whose packages build separately, or when CMake Tools has no conan-* configure presets or
  configures without the Conan toolchain, or when an install fails because a Conan remote needs a
  log-in. Installs and workspace builds go through the extension
  (its conan_* tools, or this skill's script) instead of running conan install in a terminal.
license: MIT
---

# Conan for CMake Tools: Conan dependencies for a CMake project in VS Code

The extension installs a folder's Conan 2 dependencies once per selected Conan profile, then hands
the result to Microsoft's CMake Tools extension. It writes the `CMakeUserPresets.json` that CMake
Tools configures from, so each host profile gives `conan-<profile>-<build type>` configure presets,
such as `conan-default-release`. After an install it selects one of those presets in CMake Tools
and configures (for a workspace whose packages build separately, it only selects the preset; see
[below](#a-workspace-whose-packages-build-separately)).

A `conan install` run in a terminal skips all of that. It has none of the extension's settings,
so it installs into a different build folder and adds presets CMake Tools shouldn't use, and the
extension doesn't know it happened. So **install through the extension, never with
`conan install`.**

The extension only manages a workspace folder whose root has both a conanfile and a
`CMakeLists.txt`, or a Conan workspace's `conanws.py` or `conanws.yml` (see
[Conan workspaces](#conan-workspaces)). For anything else (a conanfile in a subfolder, say) it
does nothing, and this skill doesn't apply.

## How to run the extension's operations

| Operation | Arguments | Does |
| --- | --- | --- |
| `getStatus` | | Reports the folder's `kind`, the selected profiles, the available ones, whether the install is up to date or running, the `conan-*` presets, `cmakeUsage` and `hints`. Read-only. |
| `listProfiles` | | The output of `conan profile list`. Read-only. |
| `selectProfiles` | host profiles, build profile (optional) | Saves the profiles to install for, checked against `conan profile list`. Doesn't install. |
| `installDependencies` | `force` (optional) | Installs for the selected profiles, waiting for any install already running, then has CMake Tools configure. Skips the install when nothing has changed, unless forced. |
| `buildWorkspace` | `preset` (optional) | Only when `kind` is `workspacePerPackage`: installs if out of date, then configures (where needed) and builds every package through CMake Tools, dependencies first. Without `preset`, builds the configure preset selected in CMake Tools, or the only one. |
| `logIn` | `remote` | Opens VS Code's log-in prompt for a Conan remote. The user types the user name and the password there, and you never get the password. Does not install again. See [Remotes that need a log-in](#remotes-that-need-a-log-in). |

Pick the first of these ways to run them that you have:

1. **The extension's tools**, `conan_getStatus`, `conan_listProfiles`, `conan_selectProfiles`,
   `conan_installDependencies`, `conan_buildWorkspace` and `conan_logIn`. Agents in VS Code's chat, such as
   Copilot agent mode, have them. VS Code may ask the user to confirm the ones that change
   anything.
2. **This skill's script**, from a terminal on the machine VS Code's extensions run on (for a
   remote window, that's the remote machine). It needs Node.js 18 or later. Run
   `scripts/vscode-conan.mjs` in this skill's folder:

   ```sh
   node scripts/vscode-conan.mjs getStatus --folder <project folder>
   node scripts/vscode-conan.mjs selectProfiles --host default --host debug --build default --folder <project folder>
   node scripts/vscode-conan.mjs installDependencies [--force] --folder <project folder>
   node scripts/vscode-conan.mjs buildWorkspace [--preset <configure preset>] --folder <project folder>
   node scripts/vscode-conan.mjs logIn --remote <remote> --folder <project folder>
   ```

   `--folder` defaults to the current directory, and can be anywhere inside the workspace folder.
   The script finds the VS Code window that has the folder open, runs the operation there and
   prints the result as JSON. It exits with 0 if the operation succeeded, 1 if it failed (see
   `error`, an install `outcome` of `partiallyFailed`, `userPresetsNotOwned` or `conanTooOld`, or
   a workspace build that didn't succeed, or a log-in that the user cancelled), and 2 if it couldn't reach VS Code: the folder isn't
   open in VS Code, the extension isn't installed, or the user turned off its
   `conan.allowExternalCallers` setting.
3. **Neither.** Ask the user to run **Conan: Install Dependencies** (or **Conan: Select
   Profiles...**, **Conan: Build Workspace**, or **Conan: Log In to Remote...**) from VS Code's Command Palette. The outcome is in
   the **Conan** output channel.

## Reading results

A failed call returns `{ "error": "<message>" }`, worded so you can correct the call. Otherwise:

- **Status** (`getStatus`, `selectProfiles`): `kind` (`conanfile`, `workspace` or
  `workspacePerPackage`), `conanfile`, `workspacePackages` (a workspace's package folders),
  `hostProfiles`, `buildProfile`, `availableProfiles`, `upToDate`, `installing`, `building`,
  `usesCmakeLayout`, `configurePresets` and `cache`. `cache` gives the disk use of the Conan
  cache: `measuring`, `measuredAt` and `bytes` (`total`, and the bytes of each type of folder).
  `bytes` is missing until the first measurement finishes.
- **Install report** (`installDependencies`): `outcome` is `installed`, `upToDate`,
  `partiallyFailed`, `userPresetsNotOwned` or `conanTooOld`. It also has `profiles` (the ones
  Conan ran for), `configurePresets`, and `configuredPreset` (the preset CMake Tools configured).
  Each profile has `succeeded`, plus `errorOutput` (the end of Conan's output) when it failed.
  If a remote stopped the install, the profile also has `authentication`, with `remote`,
  `problem` (`logInNeeded`, `wrongCredentials` or `permissionDenied`) and sometimes `user`.
- **Log-in report** (`logIn`): `remote`, `outcome` (`loggedIn`, or `cancelled` when the user
  closed the prompt) and `user`. It never has a password or a token.
- **Build report** (`buildWorkspace`): `succeeded`, `configurePreset`, `install` (the install
  report of the install that ran first) and `packages` in build order. Each package has `path`,
  `outcome` (`built`, `failed`, `notBuilt` after an earlier failure, or `noConfiguration`) and
  `configured`; a failed one has `exitCode` and `errorOutput`, the end of its configure or build
  output.
- **`cmakeUsage`**, in the status and the install report: for each selected host profile, the
  `findPackages` names and link `targets` of its direct dependencies, from its last successful
  install.
- **`hints`**, in any of them: what to do next. They name the operations the way you reach them.
  Follow them. When a hint says to ask the user, ask before doing it, because it's about the
  user's own files or settings.

## Adding or changing a dependency

1. **Find the reference.** For example, `conan search "fmt/*" -r conancenter` lists the versions.
   Searching like this, and other Conan commands that don't install into this folder, are fine to
   run in a terminal.
2. **Edit the conanfile.**
   - In `conanfile.txt`, add a line under `[requires]` (`fmt/11.0.2`), or under
     `[tool_requires]` for build tools. Set package options under `[options]`
     (`fmt/*:header_only=True`).
   - In `conanfile.py`, call `self.requires("fmt/11.0.2")` in `requirements()`, or set
     `requires`.
   - If there's a `conan.lock`, update it too: run `conan lock add --requires=fmt/11.0.2`, or
     recreate it with `conan lock create .`, both in the project folder. Otherwise the install
     fails with *Requirement ... not in lockfile*, and version ranges keep resolving to the locked
     versions.
3. **Install with `installDependencies`.** The extension notices the edit by itself. If the user
   turned on `conan.autoInstallOnChange`, it may already be installing; otherwise it asks the user
   whether to install. `installDependencies` waits for a running install, then reports.
4. **Use the dependency in `CMakeLists.txt`.** Call `find_package(<name> REQUIRED CONFIG)` and
   `target_link_libraries(<your target> PRIVATE <target>)`. Take the names from `cmakeUsage` in
   the install report or the status (`findPackages` and `targets`, per profile), not from the
   package name, because recipes often define different ones (for example, `ZLIB` and
   `ZLIB::ZLIB` for the `zlib` package). If a profile has no `cmakeUsage` entry (for example, it
   was last installed by an older version of the extension), look in its generators folder,
   `build/<profile>/<build type>/generators`:
   - every `<name>-config.cmake` or `<Name>Config.cmake` file there is a `find_package` name;
   - `conandeps_legacy.cmake` lists the targets of all direct dependencies.
5. **Build.** The install has CMake Tools configure. For a workspace whose packages build
   separately, run `buildWorkspace` instead (see
   [below](#a-workspace-whose-packages-build-separately)). Otherwise, build with CMake Tools (its
   tools, if you have them, or **CMake: Build**), or from a terminal with
   `cmake --build --preset <configure preset>`: Conan writes a build preset with the same name as
   each configure preset. A terminal may lack the compiler's environment (on Windows with MSVC, it
   does unless it's a developer prompt). Load the environment Conan generated first:
   `build\<profile>\<build type>\generators\conanbuild.bat` in `cmd`, or
   `source build/<profile>/<build type>/generators/conanbuild.sh` elsewhere.

To remove a dependency, delete it from both the conanfile and `CMakeLists.txt`, then install.

## Rules for the conanfile

The extension needs these. If any are missing, the hints say so. Keep them when you edit the
conanfile:

- **`cmake_layout`**: `cmake_layout(self)` in `layout()`, or `cmake_layout` under `[layout]`.
  The extension names each profile's build folder and presets through it.
- **The `CMakeToolchain` and `CMakeDeps` generators**, under `[generators]` or in `generators`
  (or `generate()`). Without CMakeToolchain there are no presets for CMake Tools.
- The presets use the Ninja generator, so Ninja must be on the PATH CMake Tools uses.

## Conan workspaces

When the status's `kind` is `workspace`, the folder is a Conan workspace: several packages, each
with its own conanfile, listed in `conanws.yml` or computed by `conanws.py`. The root
`CMakeLists.txt` builds them all as one CMake project. The extension installs with
`conan workspace super-install`, which needs Conan 2.35 or later.

- **The packages** are in `workspacePackages`. A dependency belongs in the conanfile of the
  package that uses it, and `find_package` and `target_link_libraries` go in that package's
  `CMakeLists.txt`. The rest of "Adding or changing a dependency" applies unchanged.
- **The root conanfile**, which `root_conanfile()` in `conanws.py` returns, generates the
  toolchain and presets. It has no requirements of its own; don't add dependencies there. It needs
  settings, the `CMakeToolchain` and `CMakeDeps` generators, and `cmake_layout(self)` in
  `layout()`. Without it, there are no presets, and the hints say so.
- **A package that uses another package of the workspace** requires it by its reference in
  `conanws.yml` (`self.requires("liba/0.1")`) and uses it with `find_package`, as it would an
  outside package. The root `CMakeLists.txt` must add the package used before the one that uses
  it. Follow the way it already adds packages.
- **Adding a package**: list it in `conanws.yml` (or as `conanws.py` computes the list), and add
  it to the root `CMakeLists.txt`. Then install.
- **`conanTooOld`**, or a hint that the workspace needs a newer Conan: nothing was installed. Ask
  the user to upgrade Conan, for example with `pip install -U conan`. Don't install the workspace
  with Conan in a terminal instead.

### A workspace whose packages build separately

When `kind` is `workspacePerPackage`, the workspace has no root `CMakeLists.txt`: each package
is its own CMake project. The extension installs with `conan workspace install`, which installs
each package in dependency order and the workspace's packages as editables. What's above
applies, except:

- **Each package's conanfile** follows the [rules for the conanfile](#rules-for-the-conanfile).
  There is no root conanfile, so `conanws.py` needs no `root_conanfile()`.
- **Each package** gets its own `CMakeUserPresets.json`, and CMake Tools loads each package with
  a `CMakeLists.txt` as a separate CMake project, from `cmake.sourceDirectory` in the folder's
  `.vscode/settings.json`, which the extension writes in dependency order. After an install, the
  extension selects a `conan-*` preset but doesn't configure.
- **Build with `buildWorkspace`**, not by building the packages one by one in CMake Tools. A
  package's `find_package` finds its workspace dependencies' libraries in their build folders, so
  they must be built first, and until they are, the package fails to configure with
  `Library '...' not found in package`. `buildWorkspace` builds every package in dependency
  order, configuring any that need it. Run it again after changing a package that others use. To
  fix a failed package, read its `errorOutput`; CMake Tools' output channel has the full log.
  Once every package has been built, building the package you're working on in CMake Tools works.
- **One preset for all packages.** The packages share the configure preset selected in CMake
  Tools. `buildWorkspace` with `preset` selects that preset for every package, and leaves it
  selected.
- **Don't add a root `CMakeLists.txt`** unless the user asks for one: it turns the workspace into
  one CMake project.
- **There's no `cmakeUsage`.** Read each package's `CMakeLists.txt` for how it uses its
  dependencies.

## Profiles

- Profiles live in the Conan home's `profiles` folder. To find the home, run `conan config home`
  **in the project folder**, because a `.conanrc` there can point to a project-specific home.
  `conan profile list` and `conan profile show -pr <name>` are safe to run.
- To add a profile, create a file in that folder, or run `conan profile detect --name <name>`.
  Then select it with `selectProfiles`, and install.
- Editing a selected profile (or a profile it includes) makes the install out of date, so install
  again afterwards.
- Changing which profiles are selected changes which `conan-*` presets CMake Tools offers. Ask the
  user before dropping a profile they selected.
- The selection is kept per user in VS Code's workspace storage, not in the project.

## Files that belong to the extension and Conan

Don't edit these by hand. The extension rewrites them or relies on them:

- `CMakeUserPresets.json`, when it has a `vendor.conan` key (for a workspace whose packages
  build separately, the one in each package). A hand-written one is never overwritten, and the
  hints say so. It may be the user's: ask before removing it.
- The `build/<profile>/...` folders Conan generates.
- For a `workspacePerPackage` folder, the `.vscode-conan/` folder in each package. Conan writes
  the list of the package's presets there at each install, and the folder's `.gitignore` keeps
  the files out of Git.
- `cmake.configureOnOpen: false` and `cmake.useCMakePresets: "always"` in the folder's
  `.vscode/settings.json`. The extension sets them the first time profiles are selected, so CMake
  Tools waits for Conan instead of configuring on open. Don't revert them.
- For a `workspacePerPackage` folder, `cmake.sourceDirectory` in the same file, which lists the
  packages for CMake Tools.

## Remotes that need a log-in

The extension runs Conan non-interactively, so Conan cannot ask for a user name or a password. If
a remote needs a log-in, the install fails immediately. The failed profile has `authentication`,
and a hint tells you what to do.

**Never ask the user for a password or a token.** Do not put a password on a command line, in an
environment variable, in a file or in a message. Do not run `conan remote login` yourself, and do
not read or edit `credentials.json` in the Conan home, because it can contain passwords.

When `problem` is `logInNeeded`, do these steps:

1. Tell the user that the remote needs a log-in, and that VS Code will show a log-in prompt.
2. Run `logIn` with the `remote` from `authentication`.
3. The user types the user name and the password into the prompt. You do not get the password.
4. If `outcome` is `loggedIn`, run `installDependencies` again.
5. If `outcome` is `cancelled`, ask the user before you run `logIn` again.

When `problem` is `wrongCredentials`, Conan got credentials without a prompt and the remote
rejected them. The credentials came from a `CONAN_LOGIN_USERNAME` or `CONAN_PASSWORD` environment
variable, from `credentials.json`, or from an authentication plug-in. Ask the user to correct or
remove them. Then do the steps for `logInNeeded`.

When `problem` is `permissionDenied`, the remote accepted the user, but the user has no permission
for the package. Ask the user to get permission, or to log in as a different user.

The user can also log in without you: with **Log In...** on the notification (which installs
again), with **Conan: Log In to Remote...**, or with `conan remote login <remote>` in their own
terminal. Only the user can log out, with **Conan: Log Out of Remote...**.

## The Conan Explorer

The extension also has a **Conan Explorer** view for the user. It shows the dependency graph of
each install, the profiles, the remotes and the Conan cache. It has no tool and no script
operation, and its commands act only on items that the user selects in the view.

Do not remove packages from the Conan cache with `conan remove`, and do not run
`conan cache clean`, unless the user asks you to. If the user wants to free disk space, tell them
to use **Clean Cache...** or **Remove Unused Packages...** in the Conan Explorer. To remove
specific items, they can use **Remove from Cache...**. A hint in the status tells you when the
cache has a large quantity of files that Clean Cache can remove.

## When something's wrong

| Symptom | What to do |
| --- | --- |
| No `conan_*` tools, and the script exits with 2 | The folder isn't open in VS Code, the extension isn't installed, or `conan.allowExternalCallers` is off. Ask the user. Don't fall back to `conan install` while the extension manages the folder. |
| No profiles selected | Select profiles from `availableProfiles`, then install. |
| A profile failed with `authentication` | A remote needs a log-in, or rejected the credentials. See [Remotes that need a log-in](#remotes-that-need-a-log-in). Never ask for a password. |
| A profile failed (`partiallyFailed`) | Read its `errorOutput`, fix the cause in the conanfile or profile, and install again. |
| `Invalid setting` / `compiler.version` errors | The profile doesn't match an installed compiler or a valid setting. Fix the profile (ask the user if it's theirs), then install. |
| `Couldn't run Conan` | Conan 2 isn't on the PATH VS Code started with, and `conan.executable` doesn't point to it. Tell the user. |
| `conanTooOld` | The folder is a Conan workspace, and the Conan on PATH is older than 2.35. Ask the user to upgrade Conan, then install again. |
| A workspace package fails to configure with `Library '...' not found in package` | Its workspace dependencies aren't built yet. Run `buildWorkspace`, which builds them first. |
| No `conan-*` presets after a successful install | Check the hints: usually the conanfile is missing `cmake_layout` or `CMakeToolchain`. For a workspace, `conanws.py` may define no `root_conanfile()`; for `workspacePerPackage`, a package's conanfile may lack them. |

For more, see the extension's README: https://github.com/snargit/vscode-conan#agents-and-automation
