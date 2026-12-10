cmake_minimum_required(VERSION 3.24)
project(app LANGUAGES CXX)

# In the workspace, banner is an editable package: CMakeDeps points find_package at the banner
# folder's headers and its build folder's library, so build banner first. On its own: the Conan
# package.
find_package(banner REQUIRED CONFIG)

add_executable(app src/main.cpp)
target_compile_features(app PRIVATE cxx_std_17)
target_link_libraries(app PRIVATE banner::banner)

install(TARGETS app)
