from conan import ConanFile, Workspace
from conan.tools.cmake import cmake_layout


class HelloWorkspace(ConanFile):
    """The root conanfile 'conan workspace super-install' generates for: the toolchain and presets
    CMake Tools configures the root CMakeLists.txt with, and the CMake config files of the
    packages' dependencies from outside the workspace. It has no requirements of its own."""

    settings = "os", "compiler", "build_type", "arch"
    generators = "CMakeToolchain", "CMakeDeps"

    def layout(self):
        cmake_layout(self)


class Ws(Workspace):
    def root_conanfile(self):
        return HelloWorkspace
