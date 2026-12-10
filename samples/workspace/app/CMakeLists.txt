cmake_minimum_required(VERSION 3.24)
project(app LANGUAGES CXX)

# In the workspace: the banner folder's targets (see the root CMakeLists.txt). On its own: the
# Conan package.
find_package(banner REQUIRED CONFIG)

add_executable(app src/main.cpp)
target_compile_features(app PRIVATE cxx_std_17)
target_link_libraries(app PRIVATE banner::banner)

install(TARGETS app)
