from conan import ConanFile
from conan.tools.cmake import CMake, cmake_layout


class AppConan(ConanFile):
    name = "app"
    version = "0.1"
    description = "Prints a banner from banner/0.1, in the same workspace."
    license = "MIT"
    package_type = "application"

    settings = "os", "compiler", "build_type", "arch"
    generators = "CMakeToolchain", "CMakeDeps"
    exports_sources = "CMakeLists.txt", "src/*"

    def requirements(self):
        self.requires("banner/0.1")

    def layout(self):
        cmake_layout(self)

    def build(self):
        cmake = CMake(self)
        cmake.configure()
        cmake.build()

    def package(self):
        CMake(self).install()
