cmake_minimum_required(VERSION 3.24)
project(banner VERSION 0.1 LANGUAGES CXX)

# Outside the workspace: from the Conan package, through CMakeDeps.
find_package(greeting REQUIRED CONFIG)

add_library(banner src/banner.cpp)
add_library(banner::banner ALIAS banner)
target_compile_features(banner PUBLIC cxx_std_17)
target_sources(banner PUBLIC FILE_SET HEADERS BASE_DIRS include FILES include/banner/banner.h)
target_link_libraries(banner PRIVATE greeting::greeting)

install(TARGETS banner FILE_SET HEADERS)
