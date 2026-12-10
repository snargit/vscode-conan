from conan import ConanFile
from conan.tools.cmake import CMake, cmake_layout


class BannerConan(ConanFile):
    name = "banner"
    version = "0.1"
    description = "Frames a greeting from greeting/0.1, outside the workspace."
    license = "MIT"
    package_type = "static-library"

    settings = "os", "compiler", "build_type", "arch"
    generators = "CMakeToolchain", "CMakeDeps"
    exports_sources = "CMakeLists.txt", "include/*", "src/*"

    def requirements(self):
        self.requires("greeting/0.1")

    def layout(self):
        cmake_layout(self)

    def build(self):
        cmake = CMake(self)
        cmake.configure()
        cmake.build()

    def package(self):
        CMake(self).install()

    def package_info(self):
        self.cpp_info.libs = ["banner"]
