# Conan for CMake Tools

A VS Code extension that installs [Conan 2](https://conan.io) dependencies for a C++ CMake project,
once per Conan profile. It then hands the result to Microsoft's
[CMake Tools](https://marketplace.visualstudio.com/items?itemName=ms-vscode.cmake-tools)
extension to configure and build. It's the VS Code counterpart of
[VsConan](https://github.com/snargit/vsconan) for Visual Studio.

## Which folders it manages

The extension only acts on a workspace folder whose root contains both:

- a `conanfile.py` or `conanfile.txt` (the only files `conan install` accepts), and
- a `CMakeLists.txt`.

or a Conan workspace's `conanws.py` or `conanws.yml`, with or without a root `CMakeLists.txt`
(see [Conan workspaces](#conan-workspaces)).

Any other folder is left alone. The **Conan** commands are hidden from the Command Palette unless
a managed folder is open.

## How it works

1. The first time a managed folder opens, a notification offers to install its Conan dependencies.
   - **Choose Profiles...** opens a picker for the host profiles to install (from
     `conan profile list`; several allowed), then one for the build profile (`-pr:b`).
   - **Not now** leaves the folder to CMake Tools as usual.

   Either way, the notification isn't shown again for that folder. To change the profiles later,
   run **Conan: Select Profiles...** from the Command Palette. The choice is stored per user in
   VS Code's workspace storage, not in the project.
2. For each selected profile, the extension runs:

   ```
   conan install <folder> -pr:h <profile> -pr:b <build profile> --build=missing --format=json
         -c tools.cmake.cmake_layout:build_folder_vars=['const.<profile>']
         -c tools.cmake.cmaketoolchain:generator=Ninja
         -c tools.cmake.cmaketoolchain:user_presets=
   ```

   Output goes to the **Conan** output channel. **Conan: Install Dependencies** runs the
   installs again on demand.
3. Each install writes that profile's `CMakePresets.json`. When all profiles are done, the
   extension writes a single `CMakeUserPresets.json` that includes them, so each profile appears
   in CMake Tools as a `conan-<profile>-<build type>` configure preset.
4. If no Conan preset is selected yet, the extension selects one in CMake Tools, then runs
   **CMake: Configure**. The extension stops there.

### Building, running and debugging

These are CMake Tools' job, as in any CMake Tools project:

- **Build:** press **F7**, run **CMake: Build**, or click **Build** in the CMake Tools status bar
  or sidebar.
- **Run or debug:** use **CMake: Run Without Debugging** (Ctrl+Shift+F5) or **CMake: Debug**
  (Shift+F5). Both build first.
- **F5:** in VS Code this always runs a `launch.json` configuration, so it does nothing for a
  project without one. To make F5 build and debug, set `"program"` to
  `"${command:cmake.launchTargetPath}"`. CMake Tools builds the target when that path is resolved
  (`cmake.buildBeforeRun`, on by default). `samples/hello-app/.vscode/launch.json` is an
  example.

### Ordering: Conan runs before CMake configures

CMake Tools configures a folder as soon as it opens, and before Conan has run that configure
would have no toolchain or dependencies. So the first time you choose profiles for a folder, the
extension sets two CMake Tools settings in that folder's `.vscode/settings.json`:

| Setting | Value | Why |
| --- | --- | --- |
| `cmake.configureOnOpen` | `false` | CMake Tools doesn't configure on open; the extension configures once Conan has run. |
| `cmake.useCMakePresets` | `"always"` | With the default `"auto"`, CMake Tools decides at open time, before `CMakeUserPresets.json` exists, and falls back to kits. |

These are ordinary workspace settings, so they take effect from the very start of every later
open. The Conan output channel notes when they're written. If `.vscode/settings.json` is
committed to your repo, decide whether to commit them too.

On later opens, the extension compares a fingerprint of the Conan inputs (below) with the last
successful install. It runs Conan only if they differ, then configures.

### Keeping dependencies up to date

The install is out of date when any of these changes:

- `conanfile.py` or `conanfile.txt`, `conan.lock`, or `conandata.yml` in the project folder
  (for a workspace, see [Conan workspaces](#conan-workspaces));
- the Conan home in use, from `CONAN_HOME` or a `.conanrc`;
- a selected profile, **as Conan resolves it**. The fingerprint uses `conan profile show` output,
  so editing a profile, or a profile it `include()`s, counts. Editing an unrelated profile, or
  re-saving one unchanged, doesn't.

These are checked whenever the folder opens. While it's open, the extension also watches them:
those project files, the project's `.conanrc`, and the `profiles` folder of the folder's Conan
home. A burst of changes is treated as one, about two seconds after the last. Only a real
difference counts.

When the install is out of date, a notification offers **Install Now**, or
**Always Install Automatically**, which turns on `conan.autoInstallOnChange` in your user
settings. With that setting on, the extension reinstalls straight away without asking. If files
change during an install, they're checked again once it finishes.

Conan picks its home from a `.conanrc` (`conan_home=…`) in the working directory or any parent,
before `CONAN_HOME` and `~/.conan2`. So every `conan` command runs in the project folder, and a
project-specific Conan home is honoured throughout: profile list, profile show and install.
Only a `.conanrc` in the project folder itself is watched. If one in a parent folder changes,
the next check (on reopen, or the next watched change) picks it up.

### Remotes that need a log-in

The extension runs every `conan` command with `-cc core:non_interactive=True`, and gives Conan no
input. Thus Conan cannot ask for a user name or a password. If a remote needs a log-in, the
install fails immediately, and Conan does not wait at a prompt that nobody can see.

When a remote stops an install, an error notification shows the remote and the problem. The
problem is one of these:

- the remote needs a log-in
- the remote rejected the credentials that Conan got without a prompt: from a
  `CONAN_LOGIN_USERNAME` or `CONAN_PASSWORD` environment variable, from `credentials.json` in the
  Conan home, or from an authentication plug-in
- the remote denied permission to the user

To log in and install again:

1. On the notification, select **Log In...**.
2. Type the user name. If Conan has a user name for the remote, the prompt shows it.
3. Type the password or token. The prompt hides the text.
4. If the log-in fails, select **Try Again** to type the credentials again.

After the log-in, the extension installs again.

To log in at a different time, run **Conan: Log In to Remote...** from the Command Palette, then
select the remote. This command does not install again. To log out, run
**Conan: Log Out of Remote...**, select the remote, then select **Log Out**. Conan deletes its
token for the remote. In a terminal in the project folder, `conan remote login <remote>` also
works, because Conan can show its own prompt there.

The two commands use the Conan home of the open Conan CMake projects. If the projects use
different Conan homes, the command asks for the project first.

The password prompt shows a warning if one of these conditions is true:

- The URL of the remote uses `http`. The password goes to the server without encryption.
- The Conan home has `credentials.json` or the `auth_remote.py` plug-in. Conan reads them before
  the password, so the log-in can use other credentials.

The extension keeps the password safe in these ways:

- It gives the password only to the one `conan remote login` process, in the
  `CONAN_PASSWORD_<REMOTE>` environment variable of that process. The password is not on the
  command line.
- It does not write the password to a file, a setting or the Conan output channel.
- If Conan's output contains the password, the output channel and the error message show
  `******` in its place.
- Conan keeps a token in the Conan home, not the password.
- Agents and other extensions can open the log-in prompt (see
  [Agents and automation](#agents-and-automation)). They cannot give a password, and they do not
  get the password that the user types. Only the user can log out.

### Requirements for the consuming project

- The conanfile must use `cmake_layout` (in `[layout]` or `layout()`). The profile name is added
  to the build folder and preset names through `build_folder_vars`. Without `cmake_layout`,
  presets from different profiles would have the same name.
- The conanfile must use the `CMakeToolchain` and `CMakeDeps` generators.
- A hand-written `CMakeUserPresets.json` (one without a `vendor.conan` key) is never overwritten.

### Conan workspaces

A [Conan workspace](https://docs.conan.io/2/incubating.html#workspaces) groups several packages,
each with its own conanfile, in one folder. The extension manages it in one of two ways:

- **With a root `CMakeLists.txt`**, which builds all the packages as one CMake project, as
  `conan new workspace` lays it out. [`samples/workspace`](samples/workspace) is an example.
  This section describes it.
- **Without one**, each package is its own CMake project. See
  [A workspace without a root CMakeLists.txt](#a-workspace-without-a-root-cmakeliststxt).

- **Install.** For each selected profile, the extension runs `conan workspace super-install` in
  the folder, with the same `-pr:h`, `-pr:b`, `-c`, `--build=missing` and `--format=json`
  arguments as `conan install`. The presets come from the workspace's root conanfile.
- **Conan 2.35 or later.** It's the first release whose workspaces don't need
  `CONAN_WORKSPACE_ENABLE`. With an older Conan, the extension installs nothing and doesn't
  configure, and the install's outcome is `conanTooOld`. Conan still calls workspaces
  experimental, and warns so in the output.
- **The root conanfile.** `conanws.py` must define `root_conanfile()`, returning a `ConanFile`
  that has settings, the `CMakeToolchain` and `CMakeDeps` generators, and `cmake_layout(self)` in
  `layout()`. Without it (for example, with only a `conanws.yml`), the super-install writes no
  toolchain or presets, and the extension warns about it.
- **Which file defines the folder.** A workspace file takes precedence over a conanfile at the
  root. A package folder opened on its own, with its own `CMakeLists.txt`, is managed as an
  ordinary conanfile project.
- **Keeping up to date.** The install is also out of date when `conanws.py` or `conanws.yml`
  changes, or any package's `conanfile.py` or `conanfile.txt`, `conan.lock` or `conandata.yml`.
  The extension takes the packages from `conan workspace info`, so a list that `conanws.py`
  computes counts too. While the folder is open, these files are watched as well, and the list
  of packages is read again when `conanws.py` or `conanws.yml` changes.

#### A workspace without a root CMakeLists.txt

Without a root `CMakeLists.txt`, each package is its own CMake project, with its own build
folders and presets. [`samples/workspace-packages`](samples/workspace-packages) is an example.
The Conan version needed, the package list and keeping up to date work as above. Adding or
removing the root `CMakeLists.txt` switches between the two ways, and the install is then out of
date.

- **Install.** For each selected profile, the extension runs `conan workspace install`, with the
  same `-pr:h`, `-pr:b`, `-c` and `--build=missing` arguments as `conan install`. It installs
  each package in dependency order, the workspace's own packages as editables.
- **The presets of each install.** `conan workspace install` has no `--format=json`. Thus the
  extension sets `tools.cmake.cmaketoolchain:user_presets=.vscode-conan/presets-<profile>.json`.
  Conan then writes this file in each package folder, with an include of the `CMakePresets.json`
  that the install generated for the package. CMake Tools does not read the file. The extension
  deletes the file before each install and reads it after the install. If the file is not there
  after the install, the package has no presets for the profile. The extension gets the
  dependency order from the lines `CMakeToolchain generated: <file>` in Conan's output. The
  extension also writes a `.gitignore` file in each `.vscode-conan` folder, so Git ignores the
  files in the folder.
- **Each package's conanfile** needs settings, the `CMakeToolchain` and `CMakeDeps` generators,
  and `cmake_layout(self)` in `layout()`. There is no root conanfile, so `conanws.py` needs no
  `root_conanfile()`.
- **Presets.** The extension writes a `CMakeUserPresets.json` in each package folder, listing
  that package's presets for every selected profile, with the toolchain file anchored to
  `${sourceDir}`. If the build folder is outside the package folder, the path goes up with `..`,
  for example `${sourceDir}/../out/app/...`. The configure presets have the same
  `conan-<profile>-<build type>` names in every package. If any package has a hand-written `CMakeUserPresets.json`, the extension
  installs nothing and the outcome is `userPresetsNotOwned`.
- **The projects CMake Tools loads.** The extension sets `cmake.sourceDirectory` in the folder's
  `.vscode/settings.json` to the packages that have a `CMakeLists.txt`, dependencies first, and
  CMake Tools loads each as a CMake project. It only replaces a list it wrote: if you set
  `cmake.sourceDirectory` yourself, it leaves yours and warns. It removes its own when the
  workspace gets a root `CMakeLists.txt`.
- **Selecting, not configuring.** After the install, the extension selects a Conan preset in
  CMake Tools but doesn't configure, and offers **Build Workspace**. A package's workspace
  dependencies must be built before it: as editables, its `find_package` finds their headers in
  their folders and their libraries in their build folders, so until they're built it can't
  even configure (`Library '...' not found in package`). CMake Tools builds each project on its
  own, so it can't put them in order. See [Build Workspace](#build-workspace).
- **Results.** The status's `kind` is `workspacePerPackage`, and `configurePresets` lists the
  configure presets of all the packages, each name once. There's no `cmakeUsage`: each package
  has its own.

#### Build Workspace

**Conan: Build Workspace** (`conan.buildWorkspace`) builds every package, dependencies first,
through CMake Tools:

1. If the dependencies are out of date, it installs them first, as **Install Dependencies**
   would.
2. It builds the configure preset selected in CMake Tools. If there is only one, it builds that
   one. Otherwise, from the Command Palette it asks, and a tool, command or script call needs
   a `preset`.
3. It builds the packages in the order the extension installed them, which is Conan's
   dependency order, and the order of `cmake.sourceDirectory`. For each package, it has CMake
   Tools configure it if it has no build files yet for that preset, then build it. They build
   with CMake Tools' own kit, environment and build folders, so CMake Tools' own builds
   afterwards are incremental. The **Conan** output has a `========== Building <package> (<preset>)
   ==========` line for each package, then its result; CMake Tools' output has the build itself.
4. It stops at the first package that fails, since the packages after it may need it.

Once every package has been built, CMake Tools' own builds work for the package you're editing.
Run Build Workspace again after changing a package that others use, so that they are rebuilt
against it. While any package has no build files for the selected preset, the status has a hint
to run Build Workspace.

CMake Tools selects a configure preset for all its projects at once, so the packages share one
selection. With several VS Code workspace folders open, selecting a preset for one selects it in
the others too.

Build Workspace is only offered for a workspace without a root `CMakeLists.txt`. A workspace
with one, or a single conanfile, is one CMake project, which **CMake: Build** builds in order.
Run through a tool, command or the script on such a folder, it fails with a hint that says so.

## Conan Explorer

The **Conan** view in the activity bar contains the **Conan Explorer**. The explorer shows these
groups:

- **This Folder**: the managed folder. If more than one managed folder is open, each folder has a
  group with the name of the folder. Under the folder, each selected host profile shows the
  dependency graph of its last successful install. Each package shows what the install did, for
  example downloaded, built or editable. A workspace without a root `CMakeLists.txt` has no
  graph, because Conan does not report one for it.
- **Profiles**: the profiles in the Conan home. Click a profile to open its file.
- **Remotes**: the remotes, with the log-in state of each remote.
- **Local Cache**: the recipes in the Conan cache, by name. Expand a reference to see its recipe
  revisions, their packages and the package revisions. After a measurement of the cache, the
  group also shows the total size of the cache.

The explorer uses the Conan home of the first managed folder. If no managed folder is open, the
explorer uses the Conan home of the first workspace folder. If no folder is open, Conan runs in
your home folder, as in a new VS Code terminal. In each case, a `.conanrc` in the folder can
select the Conan home. Without an open folder, the explorer has no **This Folder** group.

The context menu of an item has the commands that apply to the item:

| Command | Does |
| --- | --- |
| **Show Details** | Opens a read-only document with the details of the item. For an item in the cache, the details include its folders. For a package, they also include the size of the package folder. |
| **Open Profile** | Opens the profile file in the editor. |
| **Open Folder** | Opens the cache folder of the item in the file manager. |
| **Copy Path** | Copies the path of the cache folder. |
| **Copy Reference**, **Copy Name** (Ctrl+C) | Copies the full reference of each selected item, for example `zlib/1.3.1#<recipe revision>:<package ID>`, or the name of a profile or a remote. Each item is on a different line. |
| **Log In...**, **Log Out...** | Logs in to the remote or out of it, as **Conan: Log In to Remote...** and **Conan: Log Out of Remote...** do. |
| **Remove from Cache...** | Removes the selected items from the Conan cache. See [Removing items from the cache](#removing-items-from-the-cache). |
| **Clean Cache...**, **Remove Unused Packages...** | On **Local Cache** only. See [Freeing disk space](#freeing-disk-space). |

The title bar of the view has **Filter Local Cache...** and **Refresh**. The **More Actions**
menu (`...`) of the title bar has **Clean Cache...** and **Remove Unused Packages...**. A filter
shows only the references that contain its text. A filter with `*` or `?` is a pattern for the full reference.
The filter does not change the other groups. The explorer refreshes after each install,
workspace build, log-in and log-out.

The extension keeps the install graphs in VS Code's workspace storage, with the selected
profiles. It does not write them into the project.

### Removing items from the cache

1. In **Local Cache**, select one or more items. A recipe name selects all the references that
   the explorer shows for that name.
2. Right-click the selection, then select **Remove from Cache...**. Alternatively, press Delete.
3. Read the list of items in the confirmation.
4. Select **Remove**.

CAUTION: Make sure that the confirmation lists only the items to remove. You cannot undo a
removal. Conan downloads or builds the packages again when a project needs them.

The removal does not start while an install or a workspace build runs. A notification shows the
progress, and you can cancel the removal between two items. Conan's output goes to the **Conan**
output channel.

### Freeing disk space

**Show Details** on **Local Cache** shows the disk use of the cache: the total, and the size of
each type of folder. The explorer measures the cache in the background, which can take a minute
for a large cache. A measurement starts when you open these details, when you start **Clean
Cache...** and when an agent reads the status. The explorer measures again after one hour, or
after a change to the cache.

**Clean Cache...** removes parts of all the recipes and packages in the cache. Conan can get
these parts again when it needs them:

| Part | Selected by default | Result |
| --- | --- | --- |
| Sources | Yes | Conan gets the sources again if it must build a package from source. |
| Temporary files and builds that did not finish | Yes | No effect on builds. |
| Build folders | No | The debug files of packages that Conan built from source are removed. |
| Downloads and metadata | No | Conan downloads the archives again if necessary. Conan removes the metadata files permanently. |

To clean the cache:

1. In the **More Actions** menu (`...`) of the view, select **Clean Cache...**.
2. Select the parts to remove. Each part shows its size from the last measurement.
3. Press Enter.
4. Read the parts and the sizes in the confirmation.
5. Select **Clean**.

CAUTION: Do not clean the build folders if you debug packages that Conan built from source. The
debugger needs the debug files in the build folders to show the source code of these packages.

CAUTION: Do not clean the downloads and metadata if a recipe or a package keeps metadata files,
for example logs. Conan removes the metadata files permanently.

**Remove Unused Packages...** removes the recipe revisions and the binaries that no install or
build used for a time. Conan records the last use of each item in the cache. The explorer keeps
the packages that the last install of an open folder uses.

To remove unused packages:

1. In the **More Actions** menu (`...`) of the view, select **Remove Unused Packages...**.
2. Select a time: 2 weeks, 4 weeks, 3 months or 6 months.
3. Clear the items to keep. All items are selected first. Each item shows its size.
4. Press Enter.
5. Read the list of items and the total size in the confirmation.
6. Select **Remove**.

Conan removes an unused recipe revision with all its binaries. Conan downloads or builds the
packages again when a project needs them.

CAUTION: Make sure that no other Conan command runs during a clean or a removal, for example in a
terminal. You cannot stop a clean or a removal, and you cannot undo it.

A clean or a removal does not start while an install, a workspace build or another removal runs.
Conan's output goes to the **Conan** output channel. Then the explorer measures the cache again.

### What the explorer shows, and what it keeps hidden

Agents and other extensions can read the text that VS Code shows. Thus the explorer does not show
these values:

- passwords and tokens, which Conan does not report
- the values of the environment variables in a profile (the details show only their names)
- a configuration value whose name looks like a secret, for example a name that contains
  `token` or `password`
- a configuration value or a remote URL that contains a user name and a password

The commands of the explorer act only on items that the explorer shows. Another extension or an
agent cannot give them an item to remove. **Remove from Cache...**, **Clean Cache...**, **Remove
Unused Packages...** and **Log Out...** always ask the user first. The explorer has no agent tool.
An agent can read the sizes of the cache in the status, but it cannot clean the cache or remove
packages.

## Agents and automation

Everything the commands do can also be done without any UI, by agents and by other extensions.
The commands of the [Conan Explorer](#conan-explorer) are an exception: they are for the user only.
There are six operations, reached three ways:

| Operation | Agent tool | Command | Skill script |
| --- | --- | --- | --- |
| Status | `conan_getStatus` | `conan.getStatus` | `getStatus` |
| List profiles | `conan_listProfiles` | `conan.listProfiles` | `listProfiles` |
| Select profiles | `conan_selectProfiles` | `conan.selectProfiles` | `selectProfiles` |
| Install | `conan_installDependencies` | `conan.installDependencies` | `installDependencies` |
| Build a workspace | `conan_buildWorkspace` | `conan.buildWorkspace` | `buildWorkspace` |
| Log in to a remote | `conan_logIn` | `conan.logIn` | `logIn` |

### Agent skill

[`skills/vscode-conan`](skills/vscode-conan/SKILL.md) is an [Agent Skill](https://agentskills.io)
that teaches a coding agent to work with the extension. It covers adding a dependency end to end,
the rules a conanfile must follow, profiles, which files not to edit, and reading results and
hints. It tells the agent to install through the extension rather than running `conan install`
in a terminal.

- **Copilot in VS Code** gets it with the extension (through `chatSkills`, VS Code 1.109 or later),
  with no setup.
- **Claude Code** (its VS Code extension or CLI), as a plugin from this repository:

  ```
  claude plugin marketplace add snargit/vscode-conan
  claude plugin install vscode-conan@vscode-conan
  ```

  Or, in a session, `/plugin install vscode-conan --marketplace snargit/vscode-conan`.
- **Other agents**: copy `skills/vscode-conan` into the folder where the agent looks for skills.
  That is `~/.agents/skills` or a project's `.agents/skills` for Codex, and `~/.claude/skills` or
  `.claude/skills` for Claude Code without the plugin.

### Agent tools

The extension contributes these language model tools, so agents in VS Code's chat, such as
Copilot agent mode, can drive it. Each returns JSON. When the call fails, the JSON is
`{ "error": "<message>" }`, worded so the agent can correct the call and retry.

| Tool | Reference | Input | Effect |
| --- | --- | --- | --- |
| `conan_getStatus` | `#conanStatus` | `folder?` | Read-only. Returns the [status](#results). |
| `conan_listProfiles` | `#conanProfiles` | none | Read-only. Returns the output of `conan profile list`. |
| `conan_selectProfiles` | `#conanSelectProfiles` | `folder?`, `hostProfiles`, `buildProfile?` | Saves the profiles to install, checked against `conan profile list`. The first time, it also sets the CMake Tools settings described above. It doesn't install anything. Returns the status. **Asks the user to confirm.** |
| `conan_installDependencies` | `#conanInstall` | `folder?`, `force?` | Runs the installs (after any install already running for the folder), writes `CMakeUserPresets.json`, then selects a `conan-*` preset in CMake Tools and configures. Returns the [install report](#results). **Asks the user to confirm.** |
| `conan_buildWorkspace` | `#conanBuildWorkspace` | `folder?`, `preset?` | For a `workspacePerPackage` folder only: installs if out of date, then configures (where needed) and builds every package, dependencies first (see [Build Workspace](#build-workspace)). Without `preset`, it builds the preset selected in CMake Tools, or the only one. Returns the [build report](#results). **Asks the user to confirm.** |
| `conan_logIn` | `#conanLogIn` | `remote`, `folder?` | Opens the log-in prompt for the remote in VS Code (see [Remotes that need a log-in](#remotes-that-need-a-log-in)). The user types the user name and the password there. The tool has no password input, and its result has no password or token. It does not install again. Returns the [log-in report](#results). **Asks the user to confirm.** |

`folder` is a workspace folder's path or name. It can be left out when only one Conan CMake
project is open. For `conan_logIn`, it can also be left out when all the open projects use the
same Conan home.

A typical agent sequence is `conan_getStatus`, then `conan_selectProfiles`, then
`conan_installDependencies`. Building is left to CMake Tools, except for a workspace whose
packages build separately, which `conan_buildWorkspace` builds.

If a remote stops an install, a hint tells the agent to run `conan_logIn`, then
`conan_installDependencies` again. The hint also tells the agent not to ask the user for a
password, and not to run `conan remote login` itself.

### Agents outside VS Code's chat

Agents that run in a terminal, such as Claude Code or Codex, can't call VS Code's tools or
commands. They use the skill's script, [`scripts/vscode-conan.mjs`](skills/vscode-conan/scripts/vscode-conan.mjs),
which needs Node.js 18 or later:

```sh
node vscode-conan.mjs getStatus [--folder <path>]
node vscode-conan.mjs listProfiles [--folder <path>]
node vscode-conan.mjs selectProfiles --host <profile> [--host <profile>...] [--build <profile>] [--folder <path>]
node vscode-conan.mjs installDependencies [--force] [--folder <path>] [--timeout <seconds>]
node vscode-conan.mjs buildWorkspace [--preset <name>] [--folder <path>] [--timeout <seconds>]
node vscode-conan.mjs logIn --remote <name> [--folder <path>] [--timeout <seconds>]
```

The script finds the VS Code window whose workspace folder holds `--folder` (by default the
current directory), runs the operation there, waits, and prints the result as JSON. It exits with
0 if the operation succeeded, 1 if it failed (an `error`, or an install `outcome` of
`partiallyFailed`, `userPresetsNotOwned` or `conanTooOld`, a workspace build that didn't
succeed, or a log-in that the user cancelled), and 2 if no VS Code window could be reached for the
folder. It doesn't ask the user to confirm, because the agent's own permission for running it
already covers that. The Conan output channel logs each request.

`logIn` opens the log-in prompt in the VS Code window, and waits until the user closes it. The
script has no password option, and its result has no password or token.

How it reaches VS Code: while `conan.allowExternalCallers` is on (the default), each window with
a Conan CMake project listens on a named pipe (Windows) or Unix socket. It describes the endpoint
in a file in a per-user folder:

| Platform | Folder |
| --- | --- |
| Windows | `%LOCALAPPDATA%\vscode-conan\endpoints` |
| macOS | `~/Library/Caches/vscode-conan/endpoints` |
| Linux | `$XDG_CACHE_HOME/vscode-conan/endpoints` (by default `~/.cache/...`) |

The file lists the window's Conan folders and a random token. A request must carry the token, so
only processes that can read the user's own files can use the endpoint. Those processes can
already run `conan install` themselves. The file is removed when the window closes. The next
window to start removes any file whose process has gone.

### Results

The status (`getStatus`, `selectProfiles`) has:

| Field | Meaning |
| --- | --- |
| `folder`, `folderName`, `conanfile`, `usesCmakeLayout` | The project. For a workspace, `conanfile` is `conanws.py`, or else `conanws.yml`. |
| `kind` | `conanfile`; `workspace`, a Conan workspace built as one CMake project; or `workspacePerPackage`, one without a root `CMakeLists.txt`. |
| `workspacePackages` | A workspace's package folders, relative to `folder`, when Conan can list them. |
| `hostProfiles`, `buildProfile` | The selected profiles; `hostProfiles` is empty until profiles are chosen. |
| `upToDate` | The last install still matches the conanfile, `conan.lock`, `conandata.yml`, Conan home and selected profiles. |
| `installing` | An install is running for the folder. |
| `building` | Build Workspace is running for the folder. |
| `configurePresets` | The `conan-*` configure presets available to CMake Tools. |
| `availableProfiles` | The output of `conan profile list`. Missing if Conan couldn't be run; a hint says why. |
| `cache` | The disk use of the Conan cache: `measuring`, true while the extension measures the cache; `measuredAt`, when the last measurement started; and `bytes`, with `total` and the bytes of each type of folder (`packages`, `recipes`, `source`, `build`, `download`, `temporary`, `other`). `measuredAt` and `bytes` are missing until the first measurement finishes. The status does not wait for a measurement. |
| `cmakeUsage` | See below. |
| `hints` | See below. |

The install report (`installDependencies`) has `folder`; `outcome` (`installed`, `upToDate`,
`partiallyFailed`, `userPresetsNotOwned`, or `conanTooOld` for a workspace and a Conan older
than 2.35); `profiles`, the ones Conan ran for, each with
`profile`, `succeeded`, `exitCode` and, when it failed, `errorOutput` (the last 20 lines of
Conan's output, where it reports the error) and `authentication`; `configurePresets`;
`configuredPreset`, the preset CMake Tools was configured with; `cmakeUsage`; and `hints`.
`authentication` is there only when a remote stopped the install. It has `remote`, `problem`
(`logInNeeded`, `wrongCredentials` or `permissionDenied`) and, for `permissionDenied`, the `user`
that Conan reported.

The log-in report (`logIn`) has `remote`; `outcome` (`loggedIn`, or `cancelled` when the user
closed the prompt); `user`, the user that Conan is logged in as; and `hints`. It never has a
password or a token.

The build report (`buildWorkspace`) has `folder`; `succeeded`; `configurePreset`; `install`, the
install report of the install it ran first (usually `upToDate`); `packages`, in build order, each
with `path` (relative to the folder), `outcome` (`built`, `failed`, `notBuilt` because an earlier
package failed, or `noConfiguration` because the package has no such configure preset) and
`configured` (it had no build files, so CMake's configure step ran first), and for a failed
package `exitCode` and `errorOutput`, the end of its output; and `hints`.

- **`cmakeUsage`**: for each selected host profile, the `findPackages` names and the link
  `targets` of its direct dependencies, which a `CMakeLists.txt` needs to use them. They come from
  the summary CMakeDeps prints during the install, so they're the names the recipes define. Each
  profile's are remembered from its last successful install, so an up-to-date install and the
  status have them too.

  ```json
  "cmakeUsage": { "default": { "findPackages": ["greeting"], "targets": ["greeting::greeting"] } }
  ```

- **`hints`**: what to do next, worded for the caller, and missing when there's nothing to do.
  They name the operations the way the caller reached them: `conan_installDependencies` for a
  tool, the `conan.installDependencies` command, or the script's `installDependencies`. A hint
  about the user's own files says to ask the user first.

### Commands with arguments

Called without an argument, the commands are the interactive Command Palette versions. When
called with an argument object, they skip all UI and return a result. On failure they reject with
an `Error` whose message explains what to fix.

```ts
await vscode.commands.executeCommand('conan.listProfiles');                            // string[]
await vscode.commands.executeCommand('conan.getStatus', { folder: 'hello-app' });       // status
await vscode.commands.executeCommand('conan.selectProfiles', { hostProfiles: ['default', 'debug'], buildProfile: 'default' });
await vscode.commands.executeCommand('conan.installDependencies', { force: false });    // install report
await vscode.commands.executeCommand('conan.buildWorkspace', { preset: 'conan-default-release' }); // build report
await vscode.commands.executeCommand('conan.logIn', { remote: 'my-remote' });         // log-in report
```

`conan.getStatus` and `conan.listProfiles` exist only for callers that pass arguments, so they're
hidden from the Command Palette.

`conan.logIn` with an argument skips the remote picker, but the user still types the credentials
into the log-in prompt. `conan.logOut` has no argument form, so a caller cannot log out without
the user.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `conan.executable` | `conan` | The Conan 2 executable. Use a full path if Conan isn't on PATH. |
| `conan.autoInstallOnChange` | `false` | Reinstall automatically when the Conan inputs change, instead of asking first. |
| `conan.allowExternalCallers` | `true` | Let agents outside VS Code's chat run the extension's operations, including the log-in prompt, through the skill's script (see [Agents outside VS Code's chat](#agents-outside-vs-codes-chat)). |

## Development

```sh
npm install
npm test          # compile, then run all tests (the integration tests need conan on PATH)
npm run package   # build the .vsix
```

- **Lockfile:** `package-lock.json` must resolve packages from `https://registry.npmjs.org/`,
  because CI can't reach private npm mirrors. CI checks this before installing. If your npm uses a
  mirror, `npm install` records the mirror's URLs. If the mirror uses the same package paths as
  npm (Artifactory npm remotes do), rewrite the prefix back to `https://registry.npmjs.org/`
  before committing. npm still installs from your mirror locally, because it maps
  `registry.npmjs.org` URLs in the lockfile to your configured registry.
- **Layout:** `src/core` is plain Node code with no `vscode` dependency: project detection, the
  Conan command line, `CMakeUserPresets.json` handling, the fingerprint, hints and the endpoint
  for agents outside VS Code. It's unit-tested with Node's built-in test runner.
  `src/extension.ts`, `src/controller.ts`, `src/tools.ts`, `src/externalCallers.ts`,
  `src/cmakeTools.ts` and `src/profilePicker.ts` are the VS Code layer. `skills/vscode-conan` is
  the agent skill, shipped in the `.vsix`, and `.claude-plugin` makes the repository a Claude Code
  plugin marketplace for it. The skill's script is plain JavaScript with no dependencies. It must
  stay in step with `src/core/externalEndpoint.ts`, and the unit tests run it against the
  endpoint.
- **Integration tests:** the Conan workspace tests need Conan 2.35 or later, and are skipped
  with an older Conan.
- **Extension-host test:** `npm run test:host` runs `src/hostTest` inside your installed VS Code.
  It uses a throwaway profile and a scratch copy of `samples/hello-app`, and exercises the tools,
  the commands' argument forms and the skill's script end to end. It needs CMake Tools installed, a `default`
  Conan profile, and `greeting/0.1` exported to the Conan cache. It opens a VS Code window while
  it runs, so CI doesn't run it.
- **Debugging:** open the repo in VS Code and press F5. The `compile` task runs the TypeScript
  compiler with `node` directly, not through a shell, so terminal and PowerShell policies don't
  affect it. VS Code then launches an Extension Development Host. Open `samples/hello-app` in it
  (see `samples/README.md`).

## Continuous integration and releases

- **`ci.yml`** builds and tests on Windows, Linux and macOS, on every push to `main` and on pull
  requests. Conan is installed so the integration tests run. The packaged `.vsix` is uploaded as
  a build artifact.
- **`release.yml`** runs when a `vMAJOR.MINOR.PATCH` tag is pushed. It sets that version in
  `package.json`, tests, packages, and creates a GitHub release with the `.vsix` attached.

```sh
git tag v0.1.0
git push origin v0.1.0
```
