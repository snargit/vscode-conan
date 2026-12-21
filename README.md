# Conan for CMake Tools

A VS Code extension that installs [Conan 2](https://conan.io) dependencies for a C++ CMake project,
one time for each Conan profile. Then it gives the result to the
[CMake Tools](https://marketplace.visualstudio.com/items?itemName=ms-vscode.cmake-tools)
extension from Microsoft, which configures and builds the project. This extension is the VS Code
equivalent of [VsConan](https://github.com/snargit/vsconan) for Visual Studio.

## Which folders it manages

The extension manages only a workspace folder whose root has one of these:

- a `conanfile.py` or `conanfile.txt` file (the only files that `conan install` accepts), and a
  `CMakeLists.txt` file
- the `conanws.py` or `conanws.yml` file of a Conan workspace, with or without a root
  `CMakeLists.txt` (see [Conan workspaces](#conan-workspaces))

The extension does nothing in other folders. The Command Palette shows **Conan: Install
Dependencies** and **Conan: Select Profiles...** only when a managed folder is open. It shows
**Conan: Build Workspace** only when a workspace without a root `CMakeLists.txt` is open.

## How it works

1. The first time that a managed folder opens, a notification asks if the extension must install
   the Conan dependencies.
   - **Choose Profiles...** opens a list of the host profiles from `conan profile list`. You can
     select more than one profile. Then a second list opens for the build profile (`-pr:b`).
   - **Not now** leaves the folder to CMake Tools.

   With both choices, the notification does not show again for that folder. To change the
   profiles later, run **Conan: Select Profiles...** from the Command Palette. Then the command
   installs, if the install is out of date. The extension keeps the selection for each user in the
   workspace storage of VS Code, not in the project.
2. For each selected profile, the extension runs:

   ```
   conan install <folder> -pr:h <profile> -pr:b <build profile> --build=missing --format=json
         -c tools.cmake.cmake_layout:build_folder_vars=['const.<profile>']
         -c tools.cmake.cmaketoolchain:generator=Ninja
         -c tools.cmake.cmaketoolchain:user_presets=
   ```

   The output goes to the **Conan** output channel. **Conan: Install Dependencies** runs the
   installs again when you want.
3. Each install writes the `CMakePresets.json` file of its profile. After all profiles are
   complete, the extension writes one `CMakeUserPresets.json` file that includes these files. Thus
   each profile shows in CMake Tools as a `conan-<profile>-<build type>` configure preset.
4. If no Conan preset is selected, the extension selects one in CMake Tools. Then it runs
   **CMake: Configure**. The extension does no more.

### Build, run and debug

CMake Tools does these tasks, as in all CMake Tools projects:

- **Build:** press **F7**, run **CMake: Build**, or click **Build** in the status bar or the
  sidebar of CMake Tools.
- **Run or debug:** use **CMake: Run Without Debugging** (Ctrl+Shift+F5) or **CMake: Debug**
  (Shift+F5). Both commands build first.
- **F5:** in VS Code, F5 always runs a `launch.json` configuration. Thus F5 does nothing for a
  project without a `launch.json` file. To make F5 build and debug, set `"program"` to
  `"${command:cmake.launchTargetPath}"`. CMake Tools builds the target when it resolves that path
  (`cmake.buildBeforeRun`, which is on by default). `samples/hello-app/.vscode/launch.json` is an
  example.

### Ordering: Conan runs before CMake configures

CMake Tools configures a folder immediately when the folder opens. Before Conan runs, that
configure has no toolchain and no dependencies. Thus, the first time that you select profiles for
a folder, the extension sets two CMake Tools settings in the `.vscode/settings.json` file of the
folder:

| Setting | Value | Why |
| --- | --- | --- |
| `cmake.configureOnOpen` | `false` | CMake Tools does not configure when the folder opens. The extension configures after Conan runs. |
| `cmake.useCMakePresets` | `"always"` | With the default `"auto"`, CMake Tools decides when the folder opens, before `CMakeUserPresets.json` exists, and uses kits instead. |

These settings are usual workspace settings, so they apply from the start of each later open. The
Conan output channel tells you when the extension writes them. If your repository contains
`.vscode/settings.json`, decide if you will commit these settings too.

When the folder opens again, the extension compares a fingerprint of the Conan inputs (see below)
with the last successful install. It runs Conan only if they are different. Then it configures.

### How the extension keeps dependencies up to date

The install is out of date when one of these items changes:

- `conanfile.py` or `conanfile.txt`, `conan.lock`, or `conandata.yml` in the project folder (for a
  workspace, see [Conan workspaces](#conan-workspaces))
- the Conan home that Conan uses, from `CONAN_HOME` or a `.conanrc` file
- a selected profile, **as Conan resolves it**. The fingerprint uses the output of
  `conan profile show`. Thus an edit to a profile, or to a profile that it includes with
  `include()`, makes the install out of date. An edit to a different profile does not, and a save
  without changes does not.

The install is also out of date if a presets file that `CMakeUserPresets.json` includes is
missing.

The extension examines these items each time the folder opens. While the folder is open, the
extension also monitors them: the project files, the `.conanrc` file of the project, and the
`profiles` folder of the Conan home. The extension treats many changes in a short time as one
change, about two seconds after the last change. Only a real difference counts.

When the install is out of date, a notification shows **Install Now** and **Always Install
Automatically**. **Always Install Automatically** sets `conan.autoInstallOnChange` in your user
settings. With that setting, the extension installs again immediately, and does not ask. If files
change during an install, the extension examines them again after the install.

Conan gets its home from a `.conanrc` file (`conan_home=…`) in the working directory or a parent
folder, before `CONAN_HOME` and `~/.conan2`. Thus the extension runs each `conan` command in the
project folder, and uses the Conan home of the project in all commands: profile list, profile show
and install. The extension monitors only a `.conanrc` file in the project folder. If a `.conanrc`
file in a parent folder changes, the next examination finds the change. This occurs when the
folder opens again, or at the next monitored change.

### Remotes that need a log-in

The extension runs every `conan` command with `-cc core:non_interactive=True`, and gives Conan no
input. Thus Conan cannot ask for a user name or a password. If a remote needs a log-in, the
install fails immediately, and Conan does not wait at a prompt that nobody can see.

When a remote stops an install, an error notification shows the remote and the problem. The
problem is one of these:

- the remote needs a log-in
- the remote did not accept the credentials that Conan got without a prompt: from a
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
different Conan homes, the command asks for the project first. If no Conan CMake project is open,
Conan runs in your home folder.

The password prompt shows a warning if one of these conditions is true:

- The URL of the remote uses `http`. The password goes to the server without encryption.
- The Conan home has `credentials.json` or the `auth_remote.py` plug-in. Conan reads them before
  the password, so the log-in can use other credentials.

The extension keeps the password safe in these ways:

- It gives the password only to the one `conan remote login` process, in the
  `CONAN_PASSWORD_<REMOTE>` environment variable of that process. The password is not on the
  command line.
- It does not write the password to a file, a setting or the Conan output channel.
- If the output of Conan contains the password, the output channel and the error message show
  `******` in its place.
- Conan keeps a token in the Conan home, not the password.
- Agents and other extensions can open the log-in prompt (see
  [Agents and automation](#agents-and-automation)). They cannot give a password, and they do not
  get the password that the user types. Only the user can log out.

### Requirements for the consuming project

- The conanfile must use `cmake_layout` (in `[layout]` or `layout()`). The extension adds the
  profile name to the names of the build folder and the presets through `build_folder_vars`.
  Without `cmake_layout`, the presets of different profiles have the same name.
- The conanfile must use the `CMakeToolchain` and `CMakeDeps` generators.
- The extension never writes over a `CMakeUserPresets.json` file that a person wrote (a file
  without a `vendor.conan` key).

### Conan workspaces

A [Conan workspace](https://docs.conan.io/2/incubating.html#workspaces) has many packages in one
folder, and each package has its own conanfile. The extension manages a workspace in one of two
ways:

- **With a root `CMakeLists.txt`**, which builds all the packages as one CMake project.
  `conan new workspace` makes this layout. [`samples/workspace`](samples/workspace) is an example.
  This section describes this type of workspace.
- **Without a root `CMakeLists.txt`**, each package is a separate CMake project. See
  [A workspace without a root CMakeLists.txt](#a-workspace-without-a-root-cmakeliststxt).

For a workspace with a root `CMakeLists.txt`:

- **Install.** For each selected profile, the extension runs `conan workspace super-install` in
  the folder. It uses the same `-pr:h`, `-pr:b`, `-c`, `--build=missing` and `--format=json`
  arguments as for `conan install`. The presets come from the root conanfile of the workspace.
- **Conan 2.35 or later.** This release is the first release whose workspaces do not need
  `CONAN_WORKSPACE_ENABLE`. With an older Conan, the extension installs nothing and does not
  configure, and the outcome of the install is `conanTooOld`. Conan still calls workspaces
  experimental, and shows a warning in the output.
- **The root conanfile.** `conanws.py` must define `root_conanfile()`. This function returns a
  `ConanFile` that has settings, the `CMakeToolchain` and `CMakeDeps` generators, and
  `cmake_layout(self)` in `layout()`. Without it (for example, with only a `conanws.yml` file),
  the super-install writes no toolchain and no presets, and the extension shows a warning.
- **The file that defines the folder.** A workspace file has priority over a conanfile in the
  root. If you open a package folder alone, and it has its own `CMakeLists.txt`, the extension
  manages it as a usual conanfile project.
- **Up-to-date installs.** The install is also out of date when `conanws.py` or `conanws.yml`
  changes, or when the `conanfile.py`, `conanfile.txt`, `conan.lock` or `conandata.yml` of a
  package changes. The extension gets the packages from `conan workspace info`, so a list that
  `conanws.py` calculates also counts. While the folder is open, the extension also monitors these
  files. When `conanws.py` or `conanws.yml` changes, the extension reads the list of packages
  again.

#### A workspace without a root CMakeLists.txt

Without a root `CMakeLists.txt`, each package is a separate CMake project, with its own build
folders and presets. [`samples/workspace-packages`](samples/workspace-packages) is an example. The
necessary Conan version, the package list and the up-to-date installs are the same as above. If
you add or remove the root `CMakeLists.txt`, the extension changes between the two ways, and the
install becomes out of date.

- **Install.** For each selected profile, the extension runs `conan workspace install`, with the
  same `-pr:h`, `-pr:b`, `-c` and `--build=missing` arguments as for `conan install`. This command
  installs each package in dependency order, and installs the packages of the workspace as
  editables.
- **The presets of each install.** `conan workspace install` has no `--format=json`. Thus the
  extension sets `tools.cmake.cmaketoolchain:user_presets=.vscode-conan/presets-<profile>.json`.
  Conan then writes this file in each package folder, with an include of the `CMakePresets.json`
  that the install generated for the package. CMake Tools does not read the file. The extension
  deletes the file before each install and reads it after the install. If the file is not there
  after the install, the package has no presets for the profile. The extension gets the
  dependency order from the lines `CMakeToolchain generated: <file>` in the output of Conan. The
  extension also writes a `.gitignore` file in each `.vscode-conan` folder, so Git ignores the
  files in the folder.
- **The conanfile of each package** needs settings, the `CMakeToolchain` and `CMakeDeps`
  generators, and `cmake_layout(self)` in `layout()`. There is no root conanfile, so `conanws.py`
  needs no `root_conanfile()`.
- **Presets.** The extension writes a `CMakeUserPresets.json` file in each package folder. This
  file lists the presets of that package for all selected profiles, with the toolchain file
  relative to `${sourceDir}`. If the build folder is outside the package folder, the path uses
  `..`, for example `${sourceDir}/../out/app/...`. The configure presets have the same
  `conan-<profile>-<build type>` names in all packages. If a package has a `CMakeUserPresets.json`
  file that a person wrote, the extension installs nothing, and the outcome is
  `userPresetsNotOwned`.
- **The projects that CMake Tools loads.** The extension sets `cmake.sourceDirectory` in the
  `.vscode/settings.json` file of the folder. The value lists the packages that have a
  `CMakeLists.txt`, dependencies first, and CMake Tools loads each package as a CMake project. The
  extension replaces only a list that it wrote. If you set `cmake.sourceDirectory` yourself, the
  extension keeps your value and shows a warning. The extension removes its own list when the
  workspace gets a root `CMakeLists.txt`.
- **Selection, not configuration.** After the install, the extension selects a Conan preset in
  CMake Tools, but CMake Tools does not configure. The extension offers **Build Workspace**.
  - The workspace dependencies of a package must be built before the package.
  - The package uses its dependencies as editables. Its `find_package` calls find their headers in
    their folders, and their libraries in their build folders.
  - Thus, until the dependencies are built, the package cannot configure
    (`Library '...' not found in package`).
  - CMake Tools builds each project separately, so it cannot build the projects in the correct
    order. See [Build Workspace](#build-workspace).
- **Results.** The `kind` of the status is `workspacePerPackage`. `configurePresets` lists the
  configure presets of all the packages, each name one time. There is no `cmakeUsage`, because
  each package has its own.

#### Build Workspace

**Conan: Build Workspace** (`conan.buildWorkspace`) builds all packages through CMake Tools,
dependencies first:

1. If the dependencies are out of date, the command installs them first, as **Install
   Dependencies** does.
2. It builds the configure preset that is selected in CMake Tools. If there is only one preset, it
   builds that preset. If not, the command asks you for a preset. A tool, command or script call
   needs a `preset`.
3. It builds the packages in the order of the install. This order is the dependency order from
   Conan, and the order of `cmake.sourceDirectory`. If a package has no build files for that
   preset, CMake Tools configures the package first. Then CMake Tools builds the package.
4. The build stops at the first package that fails, because the packages after it can need it. A
   package that has no such configure preset also stops the build.

The builds use the kit, the environment and the build folders of CMake Tools. Thus later builds in
CMake Tools are incremental. The **Conan** output has this line for each package, then the result
of the package:

```
========== Building <package> (<preset>) ==========
```

If CMake Tools must configure the package first, the line has `(<preset>, configuring first)`. The
output of CMake Tools has the build output.

After all packages are built, you can build the package that you edit in CMake Tools. After you
change a package that other packages use, run Build Workspace again. Then the other packages are
built again with the change. While a package has no build files for the selected preset, the status
has a hint to run Build Workspace.

CMake Tools selects one configure preset for all its projects, so all packages use the same
selection. If more than one VS Code workspace folder is open, a preset that you select for one
folder is also selected in the other folders.

The extension offers Build Workspace only for a workspace without a root `CMakeLists.txt`. A
workspace with a root `CMakeLists.txt`, or a single conanfile, is one CMake project, and
**CMake: Build** builds it in the correct order. If a tool, a command or the script runs Build
Workspace on such a folder, Build Workspace fails with a hint that tells you this.

## Conan Explorer

The **Conan** view in the activity bar contains the **Conan Explorer**. The explorer shows these
groups:

- **This Folder**: the managed folder. If more than one managed folder is open, each folder has a
  group with the name of the folder. Under the folder, each selected host profile shows the
  dependency graph of its last successful install. Each package shows what the install did, for
  example downloaded, built or editable. A workspace without a root `CMakeLists.txt` has no
  graph, because Conan does not report one for it.
- **Profiles**: the profiles in the Conan home. Click a profile to open its file.
- **Remotes**: the remotes, with the log-in state of each remote. Each remote has a **Log In...**
  button.
- **Local Cache**: the recipes in the Conan cache, by name. Expand a reference to see its recipe
  revisions, their packages and the package revisions. After a measurement of the cache, the
  group also shows the total size of the cache.

The explorer uses the Conan home of the first managed folder. If no managed folder is open, the
explorer uses the Conan home of the first workspace folder. If no folder is open, Conan runs in
your home folder, as in a new VS Code terminal. In each case, a `.conanrc` in the folder can
select the Conan home. Without an open folder, the explorer has no **This Folder** group.

The context menu of an item has the commands that apply to the item:

| Command | Result |
| --- | --- |
| **Show Details** | Opens a read-only document with the details of the item. For an item in the cache, the details include its folders. For a package, they also include the size of the package folder. |
| **Open Profile** | Opens the profile file in the editor. |
| **Open Folder** | Opens the cache folder of the item in the file manager. |
| **Copy Path** | Copies the path of the cache folder. |
| **Copy Reference**, **Copy Name** (Ctrl+C) | Copies the full reference of each selected item, for example `zlib/1.3.1#<recipe revision>:<package ID>`, or the name of a profile or a remote. Each item is on a different line. |
| **Log In...**, **Log Out...** | Logs in to the remote or out of it, as **Conan: Log In to Remote...** and **Conan: Log Out of Remote...** do. |
| **Remove from Cache...** | Removes the selected items from the Conan cache. See [Removing items from the cache](#removing-items-from-the-cache). |
| **Clean Cache...**, **Remove Unused Packages...** | On **Local Cache** only. See [Freeing disk space](#freeing-disk-space). |

The title bar of the view has **Filter Local Cache...**, **Refresh** and **Collapse All**. When a
filter is set, **Clear Filter** replaces **Filter Local Cache...**. The **More Actions** menu
(`...`) of the title bar has **Clean Cache...** and **Remove Unused Packages...**.

A filter shows only the references that contain its text. A filter with `*` or `?` is a pattern
for the full reference. The filter does not change the other groups. The explorer refreshes after
each install, workspace build, log-in and log-out.

The extension keeps the install graphs in the workspace storage of VS Code, with the selected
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
progress, and you can cancel the removal between two items. The output of Conan goes to the
**Conan** output channel.

### Freeing disk space

**Show Details** on **Local Cache** shows the disk use of the cache: the total, and the size of
each type of folder. The explorer measures the cache in the background, which can take a minute
for a large cache.

A measurement starts when you open these details, when you start **Clean Cache...** and when an
agent reads the status. At these times, the explorer measures again only if the last measurement
is more than one hour old, or if the cache changed after it. After a clean or a removal of unused
packages, the explorer measures the cache again immediately.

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
2. Select a time: **Not used for 2 weeks**, **4 weeks**, **3 months** or **6 months**. The list
   selects 4 weeks first.
3. Clear the items to keep. All items are selected first. Each item shows its size.
4. Press Enter.
5. Read the list of items and the total size in the confirmation.
6. Select **Remove**.

Conan removes an unused recipe revision with all its binaries. Conan downloads or builds the
packages again when a project needs them.

CAUTION: Make sure that no other Conan command runs during a clean or a removal, for example in a
terminal. You cannot stop or undo a clean or a removal of unused packages after it starts.

A clean or a removal of unused packages does not start while an install, a workspace build or
**Remove from Cache...** runs. The output of Conan goes to the **Conan** output channel.

### What the explorer shows, and what it keeps hidden

Agents and other extensions can read the text that VS Code shows. Thus the explorer does not show
these values:

- passwords and tokens, which Conan does not report
- the values of the environment variables in a profile (the details show only their names)
- a configuration value whose name looks like a secret, for example a name that contains
  `token` or `password`
- a configuration value that contains a user name and a password
- the user information in a remote URL (the text before `@`), for example a user name and a
  password, or a token

The commands of the explorer act only on items that the explorer shows. Another extension or an
agent cannot give them an item to remove. **Remove from Cache...**, **Clean Cache...**, **Remove
Unused Packages...** and **Log Out...** always ask the user first. The explorer has no agent tool.
An agent can read the sizes of the cache in the status, but it cannot clean the cache or remove
packages.

## Agents and automation

Agents and other extensions can also do everything that the commands do, without a user
interface. The commands of the [Conan Explorer](#conan-explorer) are an exception, because they
are for the user only. There are six operations, and three methods to use them:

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
that teaches a coding agent to use the extension. It tells the agent how to add a dependency,
which rules a conanfile must obey, how to use profiles, which files not to edit, and how to read
results and hints. It tells the agent to install through the extension, not with `conan install`
in a terminal.

- **Copilot in VS Code** gets the skill with the extension (through `chatSkills`, VS Code 1.109 or
  later). No setup is necessary.
- **Claude Code** (its VS Code extension or CLI) gets the skill as a plugin from this repository:

  ```
  claude plugin marketplace add snargit/vscode-conan
  claude plugin install vscode-conan@vscode-conan
  ```

  Or, in a session, `/plugin install vscode-conan --marketplace snargit/vscode-conan`.
- **Other agents**: copy `skills/vscode-conan` into the folder where the agent looks for skills.
  For Codex, this folder is `~/.agents/skills` or the `.agents/skills` folder of a project. For
  Claude Code without the plugin, it is `~/.claude/skills` or `.claude/skills`.

### Agent tools

The extension contributes these language model tools. Thus agents in the chat of VS Code, for
example Copilot agent mode, can use the extension. Each tool returns JSON. When the call fails, the
JSON is `{ "error": "<message>" }`. The message tells the agent how to correct the call.

| Tool | Reference | Input | Effect |
| --- | --- | --- | --- |
| `conan_getStatus` | `#conanStatus` | `folder?` | Read-only. Returns the [status](#results). |
| `conan_listProfiles` | `#conanProfiles` | none | Read-only. Returns the output of `conan profile list` as `{ "profiles": [...] }`. |
| `conan_selectProfiles` | `#conanSelectProfiles` | `folder?`, `hostProfiles`, `buildProfile?` | Saves the profiles to install, and compares them with `conan profile list`. The first time, it also sets the CMake Tools settings that are described above. It does not install. Returns the status. **Asks the user to confirm.** |
| `conan_installDependencies` | `#conanInstall` | `folder?`, `force?` | Waits for an install that is running for the folder, then runs the installs and writes `CMakeUserPresets.json`. Then it selects a `conan-*` preset in CMake Tools and configures. Returns the [install report](#results). **Asks the user to confirm.** |
| `conan_buildWorkspace` | `#conanBuildWorkspace` | `folder?`, `preset?` | For a `workspacePerPackage` folder only. Installs if the install is out of date, then configures (where necessary) and builds all packages, dependencies first (see [Build Workspace](#build-workspace)). Without `preset`, it builds the preset that is selected in CMake Tools, or the only preset. Returns the [build report](#results). **Asks the user to confirm.** |
| `conan_logIn` | `#conanLogIn` | `remote`, `folder?` | Opens the log-in prompt for the remote in VS Code (see [Remotes that need a log-in](#remotes-that-need-a-log-in)). The user types the user name and the password there. The tool has no password input, and its result has no password or token. It does not install again. Returns the [log-in report](#results). **Asks the user to confirm.** |

`folder` is the path or the name of a workspace folder. You can omit it when only one Conan CMake
project is open. For `conan_logIn`, you can also omit it when all the open projects use the same
Conan home.

A typical agent sequence is `conan_getStatus`, then `conan_selectProfiles`, then
`conan_installDependencies`. CMake Tools does the builds, except for a workspace whose packages
build separately. `conan_buildWorkspace` builds that type of workspace.

If a remote stops an install, a hint tells the agent to run `conan_logIn`, then
`conan_installDependencies` again. The hint also tells the agent not to ask the user for a
password, and not to run `conan remote login` itself.

### Agents outside VS Code's chat

Agents that run in a terminal, for example Claude Code or Codex, cannot use the tools or the
commands of VS Code. They use the script of the skill,
[`scripts/vscode-conan.mjs`](skills/vscode-conan/scripts/vscode-conan.mjs), which needs Node.js 18
or later:

```sh
node vscode-conan.mjs getStatus [--folder <path>]
node vscode-conan.mjs listProfiles [--folder <path>]
node vscode-conan.mjs selectProfiles --host <profile>[,<profile>...] [--host <profile>...] [--build <profile>] [--folder <path>]
node vscode-conan.mjs installDependencies [--force] [--folder <path>] [--timeout <seconds>]
node vscode-conan.mjs buildWorkspace [--preset <name>] [--folder <path>] [--timeout <seconds>]
node vscode-conan.mjs logIn --remote <name> [--folder <path>] [--timeout <seconds>]
```

The script finds the VS Code window whose workspace folder contains `--folder` (by default, the
current directory). It runs the operation in that window, waits for the result, and writes the
result as JSON. These are the exit codes:

- 0: the operation succeeded.
- 1: the operation failed. For example, the result is an `error`, an install `outcome` of
  `partiallyFailed`, `userPresetsNotOwned` or `conanTooOld`, a workspace build that did not
  succeed, or a cancelled log-in.
- 2: the script cannot connect to a VS Code window for the folder.

`--timeout <seconds>` is 1800 by default for `installDependencies`, `buildWorkspace` and `logIn`,
and 120 for the other operations. After a timeout, the script exits with 1, but the operation can
continue in VS Code.

The script does not ask the user to confirm, because the permission of the agent to run the script
already covers this. The Conan output channel records each request.

`logIn` opens the log-in prompt in the VS Code window, and waits until the user closes it. The
script has no password option, and its result has no password or token.

How the script connects to VS Code: while `conan.allowExternalCallers` is on (the default), each
window that has a Conan CMake project listens on a named pipe (Windows) or a Unix socket. The
window describes the endpoint in a file, in a folder that belongs to the user:

| Platform | Folder |
| --- | --- |
| Windows | `%LOCALAPPDATA%\vscode-conan\endpoints` |
| macOS | `~/Library/Caches/vscode-conan/endpoints` |
| Linux | `$XDG_CACHE_HOME/vscode-conan/endpoints` (by default `~/.cache/...`) |

The file lists the Conan folders of the window and a random token. Each request must contain the
token. Thus only processes that can read the files of the user can use the endpoint. These
processes can already run `conan install` themselves. The window removes the file when it closes.
The next window that starts removes each file whose process has stopped.

### Results

The status (`getStatus`, `selectProfiles`) has these fields:

| Field | Meaning |
| --- | --- |
| `folder`, `folderName`, `conanfile`, `usesCmakeLayout` | The project. For a workspace, `conanfile` is `conanws.py`, or else `conanws.yml`. |
| `kind` | `conanfile`, `workspace` (a Conan workspace built as one CMake project) or `workspacePerPackage` (a workspace without a root `CMakeLists.txt`). |
| `workspacePackages` | The package folders of a workspace, relative to `folder`, when Conan can list them. |
| `hostProfiles`, `buildProfile` | The selected profiles. `hostProfiles` is empty until you select profiles. |
| `upToDate` | The last install still agrees with the conanfile, `conan.lock`, `conandata.yml`, Conan home and selected profiles. |
| `installing` | An install is running for the folder. |
| `building` | Build Workspace is running for the folder. |
| `configurePresets` | The `conan-*` configure presets that CMake Tools can use. |
| `availableProfiles` | The output of `conan profile list`. Missing if Conan could not run. A hint gives the reason. |
| `cache` | The disk use of the Conan cache. See below. |
| `cmakeUsage` | See below. |
| `hints` | See below. |

`cache` has these fields:

- `measuring`: true while the extension measures the cache
- `measuredAt`: the time when the last measurement started
- `bytes`: `total`, and the bytes of each type of folder (`packages`, `recipes`, `source`,
  `build`, `download`, `temporary`, `other`)

`measuredAt` and `bytes` are missing until the first measurement is complete. `cache` is missing
if Conan cannot give the profiles or the storage folder of the cache. The status does not wait for
a measurement.

The install report (`installDependencies`) has these fields:

- `folder`
- `outcome`: `installed`, `upToDate`, `partiallyFailed`, `userPresetsNotOwned`, or `conanTooOld`
  (a workspace and a Conan older than 2.35)
- `profiles`: the profiles that Conan ran for. Each profile has `profile`, `succeeded` and
  `exitCode`. A failed profile also has `errorOutput`, which is the end of the output of Conan,
  where Conan reports the error (20 lines and 4,000 characters at most). A failed profile can also
  have `authentication`.
- `configurePresets`
- `configuredPreset`: the preset that CMake Tools configured
- `cmakeUsage` and `hints`

`authentication` is in the report only when a remote stopped the install. It has `remote`,
`problem` (`logInNeeded`, `wrongCredentials` or `permissionDenied`) and, for `permissionDenied`,
the `user` that Conan reported.

The log-in report (`logIn`) has these fields. It never has a password or a token.

- `remote`
- `outcome`: `loggedIn` or `cancelled`. The outcome is `cancelled` when the user closes the prompt
  or stops the progress notification. It is also `cancelled` when the log-in fails and the user
  does not try again.
- `user`: the user that Conan is logged in as, only when `outcome` is `loggedIn`
- `hints`

The build report (`buildWorkspace`) has these fields:

- `folder` and `succeeded`
- `configurePreset`
- `install`: the install report of the install that ran first (usually `upToDate`)
- `packages`, in build order. Each package has these fields:
  - `path`, relative to the folder
  - `outcome`: `built`, `failed`, `notBuilt` (an earlier package failed) or `noConfiguration`
    (the package has no such configure preset)
  - `configured`: true if the package had no build files, so the configure step of CMake ran first
  - for a failed package, `exitCode` and `errorOutput`, which is the end of its output
- `hints`

The status and the reports can also have these fields:

- **`cmakeUsage`**: for each selected host profile, the `findPackages` names and the link
  `targets` of its direct dependencies. A `CMakeLists.txt` needs these names to use the
  dependencies. They come from the summary that CMakeDeps writes during the install, so they are
  the names that the recipes define. The extension keeps the values of each profile from its last
  successful install. Thus an up-to-date install and the status also have them.

  ```json
  "cmakeUsage": { "default": { "findPackages": ["greeting"], "targets": ["greeting::greeting"] } }
  ```

- **`hints`**: what to do next, in words for the caller. This field is missing when there is
  nothing to do. The hints name the operations in the form that the caller used:
  `conan_installDependencies` for a tool, the `conan.installDependencies` command, or
  `installDependencies` for the script. A hint about the files of the user tells the caller to ask
  the user first. When the source, build and temporary folders of the cache have 2 GiB or more, a
  hint tells the caller about **Clean Cache...** and **Remove Unused Packages...**.

### Commands with arguments

Without an argument, the commands are the interactive versions for the Command Palette. These
commands also have an argument form, which has no user interface and returns a result:

- `conan.getStatus`, `conan.listProfiles`, `conan.installDependencies` and `conan.buildWorkspace`,
  with an argument object
- `conan.selectProfiles`, when the argument object has `hostProfiles`
- `conan.logIn`, when the argument object has `remote`. The command does not show the list of
  remotes, but the user still types the credentials into the log-in prompt.

When the argument form fails, it rejects with an `Error`. The message tells you what to correct.

```ts
await vscode.commands.executeCommand('conan.listProfiles');                            // string[]
await vscode.commands.executeCommand('conan.getStatus', { folder: 'hello-app' });       // status
await vscode.commands.executeCommand('conan.selectProfiles', { hostProfiles: ['default', 'debug'], buildProfile: 'default' });
await vscode.commands.executeCommand('conan.installDependencies', { force: false });    // install report
await vscode.commands.executeCommand('conan.buildWorkspace', { preset: 'conan-default-release' }); // build report
await vscode.commands.executeCommand('conan.logIn', { remote: 'my-remote' });         // log-in report
```

`conan.getStatus` and `conan.listProfiles` are only for callers that give arguments, so the Command
Palette does not show them. `conan.logOut` has no argument form, so a caller cannot log out
without the user.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `conan.executable` | `conan` | The Conan 2 executable. Use a full path if Conan is not on PATH. |
| `conan.autoInstallOnChange` | `false` | Install again automatically when the Conan inputs change, and do not ask first. |
| `conan.allowExternalCallers` | `true` | Let agents outside the chat of VS Code run the operations of the extension, including the log-in prompt, through the script of the skill (see [Agents outside VS Code's chat](#agents-outside-vs-codes-chat)). |

## Development

```sh
npm install
npm test           # compile, then run all tests (the integration tests need conan on PATH)
npm run test:unit  # compile, then run only the unit tests, which do not need Conan
npm run package    # build the .vsix
```

- **Lockfile:** `package-lock.json` must get packages from `https://registry.npmjs.org/`, because
  CI cannot connect to private npm mirrors. CI examines this before it installs. If your npm uses
  a mirror, `npm install` records the URLs of the mirror. If the mirror uses the same package paths
  as npm (Artifactory npm remotes do), change the prefix back to `https://registry.npmjs.org/`
  before you commit. npm still installs from your mirror locally, because it changes
  `registry.npmjs.org` URLs in the lockfile to your configured registry.
- **Layout:**
  - `src/core` is plain Node code with no `vscode` dependency. It contains project detection, the
    Conan command line, `CMakeUserPresets.json` handling, the fingerprint, the hints, the cache
    and log-in code, the explorer text and the endpoint for agents outside VS Code. It has unit
    tests for the built-in test runner of Node.
  - `src/extension.ts`, `src/controller.ts`, `src/tools.ts`, `src/externalCallers.ts`,
    `src/cmakeTools.ts`, `src/profilePicker.ts`, `src/changeWatcher.ts`, `src/conanExplorer.ts`
    and `src/cacheMaintenance.ts` are the VS Code layer.
  - `skills/vscode-conan` is the agent skill, which is in the `.vsix`. `.claude-plugin` makes the
    repository a Claude Code plugin marketplace for the skill.
  - The script of the skill is plain JavaScript with no dependencies. It must agree with
    `src/core/externalEndpoint.ts`, and the unit tests run it against the endpoint.
- **Integration tests:** the Conan workspace tests need Conan 2.35 or later. With an older Conan,
  the tests do not run.
- **Extension-host test:** `npm run test:host` runs `src/hostTest` in your installed VS Code. It
  uses a throwaway VS Code user data folder and a scratch copy of `samples/hello-app`. It tests
  the tools, the argument forms of the commands and the script of the skill from start to end. It
  needs CMake Tools, a `default` Conan profile, and `greeting/0.1` exported to the Conan cache. It
  opens a VS Code window while it runs, so CI does not run it.
- **Debugging:** open the repository in VS Code and press F5. The `compile` task runs the
  TypeScript compiler with `node` directly, not through a shell, so terminal and PowerShell
  policies do not affect it. VS Code then starts an Extension Development Host. Open
  `samples/hello-app` in it (see `samples/README.md`).

## Continuous integration and releases

- **`ci.yml`** builds and tests on Windows, Linux and macOS. It runs for each push to `main`, for
  pull requests, and when you start it manually. CI installs Conan, so the integration tests run.
  The Linux job uploads the packaged `.vsix` as a build artifact.
- **`release.yml`** runs when you push a `vMAJOR.MINOR.PATCH` tag. It sets that version in
  `package.json`, tests, makes the package, and makes a GitHub release with the `.vsix` attached.

```sh
git tag v0.1.0
git push origin v0.1.0
```
