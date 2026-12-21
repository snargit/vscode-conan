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

The extension installs the Conan 2 dependencies of a folder one time for each selected Conan
profile. Then it gives the result to the CMake Tools extension from Microsoft. It writes the
`CMakeUserPresets.json` file that CMake Tools configures from. Thus each host profile gives
`conan-<profile>-<build type>` configure presets, for example `conan-default-release`.

After an install, the extension selects one of these presets in CMake Tools, and CMake Tools
configures. For a workspace whose packages build separately, the extension only selects the
preset (see [below](#a-workspace-whose-packages-build-separately)).

A `conan install` command in a terminal does none of this. It does not use the settings of the
extension, so it installs into a different build folder. It also adds presets that CMake Tools
must not use, and the extension does not know about the install. Thus, **install through the
extension, never with `conan install`.**

The extension manages a workspace folder only if the root of the folder has one of these:

- a conanfile and a `CMakeLists.txt` file
- the `conanws.py` or `conanws.yml` file of a Conan workspace (see
  [Conan workspaces](#conan-workspaces))

For all other folders, for example a folder with its conanfile in a subfolder, the extension does
nothing, and this skill does not apply.

## How to run the operations of the extension

| Operation | Arguments | Result |
| --- | --- | --- |
| `getStatus` | | Gives the status of the folder (see [Results](#results)). Read-only. |
| `listProfiles` | | Gives the output of `conan profile list` as `{ "profiles": [...] }`. Read-only. |
| `selectProfiles` | host profiles, build profile (optional) | Saves the profiles for the install, and gives the status. The extension compares the profiles with `conan profile list`. This operation does not install. |
| `installDependencies` | `force` (optional) | Waits for an install that is running, then installs for the selected profiles. Then CMake Tools configures. If nothing changed, the extension does not install, unless `force` is true. |
| `buildWorkspace` | `preset` (optional) | Only when `kind` is `workspacePerPackage`. Installs if the install is out of date. Then configures (where necessary) and builds each package through CMake Tools, dependencies first. Without `preset`, it builds the configure preset that is selected in CMake Tools, or the only preset. |
| `logIn` | `remote` | Opens the log-in prompt of VS Code for a Conan remote. The user types the user name and the password there, and you never get the password. This operation does not install again. See [Remotes that need a log-in](#remotes-that-need-a-log-in). |

Use the first of these methods that you have:

1. **The tools of the extension**: `conan_getStatus`, `conan_listProfiles`,
   `conan_selectProfiles`, `conan_installDependencies`, `conan_buildWorkspace` and `conan_logIn`.
   Agents in the chat of VS Code, for example Copilot agent mode, have these tools. VS Code can ask
   the user to confirm the tools that make changes.
   - The `folder` input of a tool is the path or the name of a workspace folder. You can omit it
     when only one Conan CMake project is open.
   - `conan_listProfiles` has no `folder` input.
2. **The script of this skill**: run it from a terminal on the computer where the VS Code
   extensions run. For a remote window, this is the remote computer. The script needs Node.js 18
   or later. Run `scripts/vscode-conan.mjs` in the folder of this skill:

   ```sh
   node scripts/vscode-conan.mjs getStatus --folder <project folder>
   node scripts/vscode-conan.mjs listProfiles --folder <project folder>
   node scripts/vscode-conan.mjs selectProfiles --host default --host debug --build default --folder <project folder>
   node scripts/vscode-conan.mjs installDependencies [--force] --folder <project folder>
   node scripts/vscode-conan.mjs buildWorkspace [--preset <configure preset>] --folder <project folder>
   node scripts/vscode-conan.mjs logIn --remote <remote> --folder <project folder>
   ```

   - `--folder` is the current directory by default. It can be any folder in the workspace folder.
   - You can use `--host` more than one time. Each value can also be a comma-separated list of
     profiles, for example `--host default,debug`.
   - `--timeout <seconds>` is 1800 by default for `installDependencies`, `buildWorkspace` and
     `logIn`, and 120 for the other operations. After a timeout, the script exits with 1, but the
     operation can continue in VS Code. While an install runs, `getStatus` gives
     `installing: true`.

   The script finds the VS Code window that has the folder open. It runs the operation in that
   window, and writes the result as JSON. These are the exit codes:

   - 0: the operation succeeded.
   - 1: the operation failed. For example, the result is an `error`, an install `outcome` of
     `partiallyFailed`, `userPresetsNotOwned` or `conanTooOld`, a workspace build that did not
     succeed, or a cancelled log-in.
   - 2: the script cannot connect to VS Code. The folder is not open in VS Code, the extension is
     not installed, or the user set `conan.allowExternalCallers` to false.
3. **Neither of these methods.** Ask the user to run **Conan: Install Dependencies** from the
   Command Palette of VS Code. The other commands are **Conan: Select Profiles...**, **Conan: Build
   Workspace** and **Conan: Log In to Remote...**. The result is in the **Conan** output channel.

## Results

A failed call gives `{ "error": "<message>" }`. The message tells you how to correct the call.
For example, these calls give an error:

- `buildWorkspace`, when a workspace build is already running for the folder
- `buildWorkspace` without `preset`, when there is more than one preset and no preset is selected
  in CMake Tools
- `logIn`, when the remote is not known, or when a log-in prompt for the remote is already open

The other results are these:

- **Status** (`getStatus`, `selectProfiles`). It has these fields:
  - `folder` and `folderName`: the path and the name of the workspace folder
  - `kind`: `conanfile`, `workspace` or `workspacePerPackage`
  - `conanfile`, and `workspacePackages` (the package folders of a workspace)
  - `hostProfiles`, `buildProfile` and `availableProfiles`
  - `upToDate`, `installing` and `building`
  - `usesCmakeLayout` and `configurePresets`
  - `cmakeUsage` and `hints` (see below)
  - `cache`: the disk use of the Conan cache, with `measuring`, `measuredAt` and `bytes`.
    `measuredAt` is the time when the last measurement started. `bytes` has `total`, `packages`,
    `recipes`, `source`, `build`, `download`, `temporary` and `other`.
    - `bytes` is missing until the first measurement is complete.
    - `cache` is missing if Conan cannot give the profiles or the storage folder of the cache.
- **Install report** (`installDependencies`). `outcome` is `installed`, `upToDate`,
  `partiallyFailed`, `userPresetsNotOwned` or `conanTooOld`. The report also has `profiles`,
  `configurePresets` and `configuredPreset`.
  - `profiles` gives the profiles that Conan ran for. It is empty when `outcome` is `upToDate`,
    `userPresetsNotOwned` or `conanTooOld`.
  - Each profile has `succeeded` and `exitCode`. A failed profile also has `errorOutput`, which is
    the end of the output from Conan.
  - If a remote stopped the install, the profile also has `authentication`. This object has
    `remote`, `problem` (`logInNeeded`, `wrongCredentials` or `permissionDenied`) and sometimes
    `user`.
  - `configuredPreset` is the preset that CMake Tools configured. For `workspacePerPackage`, the
    extension only selects this preset, and CMake Tools does not configure.
- **Log-in report** (`logIn`). It has `remote`, `outcome` and `hints`. `outcome` is `loggedIn` or
  `cancelled`. Only a `loggedIn` report has `user`. The report never has a password or a token.
  The outcome is `cancelled` in these conditions:
  - The user closed the prompt.
  - The user stopped the progress notification.
  - The log-in failed, and the user did not try again.
- **Build report** (`buildWorkspace`). It has `succeeded`, `configurePreset`, `install` and
  `packages`.
  - `install` is the install report of the install that ran first.
  - `packages` is in build order. Each package has `path`, `outcome` and `configured`.
  - `outcome` is `built`, `failed`, `notBuilt` (after an earlier failure) or `noConfiguration`.
  - A failed package also has `exitCode` and `errorOutput`, which is the end of its configure or
    build output.
- **`cmakeUsage`**, in the status and the install report. For each selected host profile, it
  gives the `findPackages` names and the link `targets` of the direct dependencies. These values
  come from the last successful install of the profile.
- **`hints`**, in all results. The hints tell you what to do next, with the names of the
  operations that you can use. Obey the hints. When a hint tells you to ask the user, ask before
  you do the action, because the hint is about the files or the settings of the user.

## How to add or change a dependency

1. **Find the reference.** For example, `conan search "fmt/*" -r conancenter` shows the versions.
   You can run this command in a terminal. You can also run other Conan commands that do not
   install into this folder.
2. **Edit the conanfile.**
   - In `conanfile.txt`, add a line below `[requires]` (`fmt/11.0.2`). For build tools, add the
     line below `[tool_requires]`. Set package options below `[options]`
     (`fmt/*:header_only=True`).
   - In `conanfile.py`, call `self.requires("fmt/11.0.2")` in `requirements()`, or set
     `requires`.
   - If there is a `conan.lock` file, update it also. In the project folder, run
     `conan lock add --requires=fmt/11.0.2`, or make the file again with `conan lock create .`.
     If you do not update the file, the install fails with *Requirement ... not in lockfile*.
     Also, version ranges continue to resolve to the locked versions.
3. **Install with `installDependencies`.** The extension finds the edit automatically. If the user
   set `conan.autoInstallOnChange`, the install can already be in progress. If not, the extension
   asks the user about an install. `installDependencies` waits for an install that is running,
   then gives the report.
4. **Use the dependency in `CMakeLists.txt`.** Call `find_package(<name> REQUIRED CONFIG)` and
   `target_link_libraries(<your target> PRIVATE <target>)`.
   - Get the names from `cmakeUsage` in the install report or the status (`findPackages` and
     `targets`, for each profile). Do not use the package name, because recipes often define
     different names. For example, the `zlib` package defines `ZLIB` and `ZLIB::ZLIB`.
   - If a profile has no `cmakeUsage` entry, look in the generators folder of the profile,
     `build/<profile>/<build type>/generators`. This can occur when an older version of the
     extension did the last install.
     - Each `<name>-config.cmake` or `<Name>Config.cmake` file in that folder gives a
       `find_package` name.
     - `conandeps_legacy.cmake` gives the targets of all direct dependencies.
5. **Build.** The install makes CMake Tools configure. For a workspace whose packages build
   separately, run `buildWorkspace` (see
   [below](#a-workspace-whose-packages-build-separately)). For other folders, use one of these:
   - CMake Tools: its tools, if you have them, or **CMake: Build**
   - a terminal: `cmake --build --preset <configure preset>`. Conan writes a build preset with
     the same name as each configure preset.

   A terminal can be without the environment of the compiler. On Windows with MSVC, only a
   developer prompt has this environment. Before you build, load the environment that Conan
   generated:
   - in `cmd`: `build\<profile>\<build type>\generators\conanbuild.bat`
   - in other shells: `source build/<profile>/<build type>/generators/conanbuild.sh`

To remove a dependency, delete it from the conanfile and from `CMakeLists.txt`. Then install.

## Rules for the conanfile

The extension needs these items. Keep them when you edit the conanfile. If `cmake_layout` is
missing, or a profile gets no presets, the hints tell you.

- **`cmake_layout`**: `cmake_layout(self)` in `layout()`, or `cmake_layout` below `[layout]`. The
  extension uses it to give each profile its own build folder and presets. Without it, the presets
  of different profiles get the same names.
- **The `CMakeToolchain` and `CMakeDeps` generators**, below `[generators]`, in `generators` or in
  `generate()`. Without `CMakeToolchain`, CMake Tools gets no presets. Without `CMakeDeps`,
  `find_package` cannot find the dependencies.
- **Ninja**: the presets use the Ninja generator. Thus Ninja must be on the PATH that CMake Tools
  uses.

## Conan workspaces

When `kind` is `workspace`, the folder is a Conan workspace. A Conan workspace has many packages,
and each package has its own conanfile. `conanws.yml` lists the packages, or `conanws.py`
calculates the list. The root `CMakeLists.txt` builds all the packages as one CMake project. The
extension installs with `conan workspace super-install`, which needs Conan 2.35 or later.

- **The packages** are in `workspacePackages`. Put a dependency in the conanfile of the package
  that uses it. Put `find_package` and `target_link_libraries` in the `CMakeLists.txt` of that
  package. The other steps of
  [How to add or change a dependency](#how-to-add-or-change-a-dependency) do not change.
- **The root conanfile** is the conanfile that `root_conanfile()` in `conanws.py` returns. It
  generates the toolchain and the presets. It has no requirements of its own, so do not add
  dependencies to it. It needs settings, the `CMakeToolchain` and `CMakeDeps` generators, and
  `cmake_layout(self)` in `layout()`. Without a root conanfile, there are no presets, and the
  hints tell you.
- **A package that uses a different package of the workspace** requires that package by its
  reference in `conanws.yml` (`self.requires("liba/0.1")`). It uses the package with
  `find_package`, as for a package from outside the workspace. The root `CMakeLists.txt` must add
  the used package before the package that uses it. Add packages in the same way as the root
  `CMakeLists.txt` adds them now.
- **To add a package**, add it to the list in `conanws.yml`, or to the list that `conanws.py`
  calculates. Then add it to the root `CMakeLists.txt`, and install.
- **`conanTooOld`**, or a hint that the workspace needs a newer Conan: the extension installed
  nothing. Ask the user to upgrade Conan, for example with `pip install -U conan`. Do not install
  the workspace with Conan in a terminal.

### A workspace whose packages build separately

When `kind` is `workspacePerPackage`, the workspace has no root `CMakeLists.txt`, and each package
is a separate CMake project. The extension installs with `conan workspace install`. This command
installs each package in dependency order, and installs the packages of the workspace as
editables. The sections above apply, with these differences:

- **The conanfile of each package** obeys the [rules for the conanfile](#rules-for-the-conanfile).
  There is no root conanfile, so `conanws.py` needs no `root_conanfile()`.
- **Each package** gets its own `CMakeUserPresets.json`.
  - CMake Tools loads each package that has a `CMakeLists.txt` as a separate CMake project.
  - The list of these packages is `cmake.sourceDirectory` in the `.vscode/settings.json` file of
    the folder. The extension writes this list in dependency order.
  - If the user wrote the `cmake.sourceDirectory` value, the extension does not change it.
  - After an install, the extension selects a `conan-*` preset, but CMake Tools does not
    configure.
- **Build with `buildWorkspace`**. Do not build the packages one at a time in CMake Tools.
  - The `find_package` calls of a package find the libraries of its workspace dependencies in
    their build folders. Thus these dependencies must be built first. If they are not built, the
    package fails to configure with `Library '...' not found in package`.
  - `buildWorkspace` builds all packages in dependency order. It configures each package that is
    not configured. Run it again after you change a package that other packages use.
  - To correct a failed package, read its `errorOutput`. The CMake Tools output channel has the
    full log.
  - After `buildWorkspace` builds all packages, you can build one package in CMake Tools.
- **One preset for all packages.** All packages use the configure preset that is selected in
  CMake Tools. `buildWorkspace` with `preset` selects that preset for all packages, and the preset
  stays selected.
- **Do not add a root `CMakeLists.txt`** unless the user asks for it. A root `CMakeLists.txt`
  changes the workspace into one CMake project.
- **There is no `cmakeUsage`.** Read the `CMakeLists.txt` of each package to find how the package
  uses its dependencies.

## Profiles

- Profiles are in the `profiles` folder of the Conan home. To find the home, run
  `conan config home` **in the project folder**. A `.conanrc` file in that folder can select a
  Conan home for the project. You can safely run `conan profile list` and
  `conan profile show -pr <name>`.
- To add a profile, make a file in that folder, or run `conan profile detect --name <name>`. Then
  select the profile with `selectProfiles`, and install.
- If you edit a selected profile, or a profile that it includes, the install becomes out of date.
  Install again after the edit.
- If you change the selected profiles, CMake Tools shows different `conan-*` presets. Ask the
  user before you remove a profile that the user selected.
- The extension keeps the selection for each user in the workspace storage of VS Code, not in the
  project.

## Files that belong to the extension and Conan

Do not edit these files manually. The extension writes them again, or uses them:

- `CMakeUserPresets.json`, when it has a `vendor.conan` key. For a workspace whose packages build
  separately, this is the file in each package. The extension never writes over a
  `CMakeUserPresets.json` file that a person wrote, and the hints tell you about such a file. The
  file can belong to the user, so ask before you remove it.
- The `build/<profile>/...` folders that Conan generates.
- For a `workspacePerPackage` folder, the `.vscode-conan/` folder in each package. At each
  install, Conan writes the list of the presets of the package there. The `.gitignore` file in
  this folder keeps the files out of Git.
- `cmake.configureOnOpen: false` and `cmake.useCMakePresets: "always"` in the
  `.vscode/settings.json` file of the folder. The extension sets these values the first time that
  the user selects profiles. Then CMake Tools waits for Conan, and does not configure when the
  folder opens. Do not change these values back.
- For a `workspacePerPackage` folder, `cmake.sourceDirectory` in the same file. This value gives
  the packages to CMake Tools.

## Remotes that need a log-in

The extension runs Conan non-interactively, so Conan cannot ask for a user name or a password. If
a remote needs a log-in, the install fails immediately. The failed profile has `authentication`,
and a hint tells you what to do.

**Never ask the user for a password or a token.** Do not put a password on a command line, in an
environment variable, in a file or in a message. Do not run `conan remote login` yourself. Do not
read or edit `credentials.json` in the Conan home, because it can contain passwords.

When `problem` is `logInNeeded`, do these steps:

1. Tell the user that the remote needs a log-in, and that VS Code will show a log-in prompt.
2. Run `logIn` with the `remote` from `authentication`.
3. Wait while the user types the user name and the password into the prompt. You do not get the
   password.
4. If `outcome` is `loggedIn`, run `installDependencies` again.
5. If `outcome` is `cancelled`, ask the user before you run `logIn` again.

When `problem` is `wrongCredentials`, Conan got credentials without a prompt, and the remote did
not accept them. The credentials came from a `CONAN_LOGIN_USERNAME` or `CONAN_PASSWORD`
environment variable, from `credentials.json`, or from an authentication plug-in. Ask the user to
correct or remove the credentials. Then do the steps for `logInNeeded`.

When `problem` is `permissionDenied`, the remote accepted the user, but the user has no permission
for the package. Ask the user to get permission, or to log in as a different user with `logIn`.
Then run `installDependencies` again.

The user can also log in without you, in one of these ways:

- with **Log In...** on the notification, which also installs again
- with **Conan: Log In to Remote...**
- with **Log In...** on a remote in the **Remotes** group of the Conan Explorer
- with `conan remote login <remote>` in a terminal in the project folder

Only the user can log out, with **Conan: Log Out of Remote...**, or with **Log Out...** in the
Conan Explorer.

## The Conan Explorer

The extension also has a **Conan Explorer** view for the user. The view shows the dependency graph
of each install, the profiles, the remotes and the Conan cache. The view has no tool and no script
operation. The user starts its commands from the view. The commands that remove files always ask
the user in a dialog first.

Do not remove packages from the Conan cache with `conan remove`, and do not run
`conan cache clean`, unless the user asks you to. If the user wants more free disk space, tell the
user to use **Clean Cache...** or **Remove Unused Packages...** in the Conan Explorer. To remove
specific items, the user can use **Remove from Cache...**. The status has a hint when the source,
build and temporary folders of the cache have 2 GiB or more. This hint names the two commands.

## Problems and solutions

| Symptom | What to do |
| --- | --- |
| No `conan_*` tools, and the script exits with 2 | The folder is not open in VS Code, the extension is not installed, or `conan.allowExternalCallers` is false. Ask the user. While the extension manages the folder, do not use `conan install` instead. |
| No profiles selected | Select profiles from `availableProfiles`, then install. |
| A profile failed with `authentication` | A remote needs a log-in, or did not accept the credentials. See [Remotes that need a log-in](#remotes-that-need-a-log-in). Never ask for a password. |
| A profile failed (`partiallyFailed`) | Read its `errorOutput`. Correct the cause in the conanfile or the profile, and install again. |
| `Invalid setting` or `compiler.version` errors | The profile does not agree with an installed compiler or a valid setting. Correct the profile, then install. If the profile belongs to the user, ask the user first. |
| `Couldn't run Conan` | Conan 2 is not on the PATH that VS Code started with, and `conan.executable` does not give its path. Tell the user. |
| `conanTooOld` | The folder is a Conan workspace, and the Conan that `conan.executable` names is older than 2.35. By default, this is the Conan on the PATH. Ask the user to upgrade Conan, then install again. |
| A workspace package fails to configure with `Library '...' not found in package` | Its workspace dependencies are not built. Run `buildWorkspace`, which builds them first. |
| No `conan-*` presets after a successful install | Read the hints. Usually the conanfile has no `CMakeToolchain` generator. For a workspace, `conanws.py` can have no `root_conanfile()`. For `workspacePerPackage`, the conanfile of a package can have no `CMakeToolchain`. |

For more information, see the README of the extension:
https://github.com/snargit/vscode-conan#agents-and-automation
