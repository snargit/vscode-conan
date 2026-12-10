# Samples

A minimal setup for trying the extension by hand. It's fully local and needs no Conan remote.

| Folder | Role |
| --- | --- |
| `greeting/` | Upstream dependency: a small static library packaged as a Conan recipe (`greeting/0.1`). |
| `hello-app/` | The folder to open: `conanfile.txt` (requires `greeting/0.1`, uses `cmake_layout`) and a `CMakeLists.txt`. |
| `workspace/` | A Conan workspace to open: the packages `banner` (a library that requires `greeting/0.1`) and `app` (an executable that requires `banner/0.1`), built as one CMake project. Needs Conan 2.35 or later. |
| `workspace-packages/` | The same two packages as a Conan workspace with no root `CMakeLists.txt`, so each package is its own CMake project. Needs Conan 2.35 or later. |

## Try it

1. Put the `greeting` recipe in your local Conan cache. This only exports the recipe; nothing is
   built yet:

   ```sh
   conan export samples/greeting
   ```

2. Open this repo in VS Code and press F5 to start an Extension Development Host. In that
   window, open `samples/hello-app` (**File > Open Folder...**).
3. A notification offers to install the Conan dependencies. Click **Choose Profiles...**, pick one
   or more host profiles, then the build profile.
4. The extension runs `conan install` for each profile. `--build=missing` builds `greeting` from
   source for each profile. The extension then writes `CMakeUserPresets.json`, selects a
   `conan-<profile>-<build type>` preset in CMake Tools, and configures.
5. Build and run `hello-app` with CMake Tools. The extension stops after configuring; building
   is CMake Tools' job:
   - **Build:** press **F7**, run **CMake: Build**, or click **Build** in the CMake Tools status
     bar or sidebar.
   - **Run:** use **CMake: Run Without Debugging** (Ctrl+Shift+F5). **CMake: Debug** (Shift+F5)
     runs it under the debugger. Both build first.
   - **F5:** this uses `hello-app/.vscode/launch.json`, which builds the CMake Tools launch
     target and then debugs it. Pick **Debug (MSVC)** on Windows, or **Debug (GDB/LLDB)** on
     Linux and macOS.

   It prints the build type of the `greeting` it linked against, e.g.
   `Hello, VsConan! (greeting Debug build)`.

## Things to check

- `hello-app/.vscode/settings.json` should now contain `"cmake.configureOnOpen": false` and
  `"cmake.useCMakePresets": "always"`.
- Reload the window. Nothing has changed, so the extension should skip the install and configure
  straight away.
- Edit `conanfile.txt` (e.g. add a blank line), then reload. The extension should reinstall
  before configuring.
- Open `samples` itself to check that the extension does nothing there: the folder has neither
  file at its root.

## Try the workspace

1. Export `greeting` as in step 1 above, if you haven't already.
2. In the Extension Development Host, open `samples/workspace`. Its root has a `conanws.py` and a
   `conanws.yml`, which make it a Conan workspace, and a `CMakeLists.txt`.
3. Pick profiles as before. For each one, the extension runs `conan workspace super-install`,
   which installs `greeting` (the only package from outside the workspace) and writes the presets
   of the root conanfile that `conanws.py` defines. It then selects a preset and configures.
4. Build and run `app` with CMake Tools. CMake builds `banner` and `app` from their folders, and
   `app` prints its greeting in a banner.

Things to check:

- Edit `banner/conanfile.py` (e.g. add a blank line). A notification should say that
  `banner/conanfile.py` changed and offer to install.
- Run `conan.getStatus` (e.g. ask an agent for the Conan status, or use the script in
  `skills/vscode-conan`). `kind` is `workspace` and `workspacePackages` lists `banner` and `app`.
- Open `samples/workspace/banner` on its own. The extension manages it as an ordinary conanfile
  project.

## Try the workspace without a root CMakeLists.txt

1. Export `greeting` as in step 1 above, if you haven't already.
2. Open `samples/workspace-packages`. Its root has only a `conanws.yml`, so each package builds on
   its own.
3. Pick profiles as before. For each one, the extension runs `conan workspace install`, which
   installs `greeting` and generates each package's presets, `banner` first. The extension then
   writes a `CMakeUserPresets.json` in each package and sets `cmake.sourceDirectory` in
   `.vscode/settings.json` to the two packages, so CMake Tools loads each as its own project. It
   selects a `conan-<profile>-<build type>` preset but doesn't configure: `app` would fail
   (`Library 'banner' not found in package`), because as an editable package it links the
   library in `banner`'s build folder, which isn't built yet.
4. Click **Build Workspace** in the notification, or run **Conan: Build Workspace** from the
   Command Palette. The **Conan** output shows `banner` configuring and building, then `app`;
   CMake Tools' own output has the build output. Run `app` with CMake Tools.

Things to check:

- The status reports `kind` as `workspacePerPackage`. Before the first build, its `hints` name
  the packages that aren't configured yet and say to run Build Workspace.
- Delete `app/CMakeUserPresets.json` and reload the window. The extension installs again before
  CMake Tools configures.
- Change `banner/src/banner.cpp` and run **Build Workspace** again. It rebuilds `banner`, then
  relinks `app`.

## Resetting

To start over, delete `hello-app/build/`, `hello-app/CMakeUserPresets.json` and
`hello-app/.vscode/settings.json` (keep `launch.json`), or the same files in `workspace`, or in
each package of `workspace-packages` plus its `.vscode/`. The extension's per-folder state lives in VS Code's workspace storage; to
see the first-run notification again, open the folder via a different path (e.g. a copy) or
clear the workspace storage. To remove the package from the cache, run
`conan remove "greeting/*" -c`.
