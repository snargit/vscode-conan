cmake_minimum_required(VERSION 3.24)
project(hello-workspace LANGUAGES CXX)

# The workspace's packages as one CMake project. Each package also builds on its own
# ('conan create banner'). FetchContent adds each package's folder, and OVERRIDE_FIND_PACKAGE
# makes find_package(<package>) in the packages added after it use that folder's targets
# instead of an installed package. So a package comes after the packages it uses.
include(FetchContent)
foreach(package IN ITEMS banner app)
    FetchContent_Declare(${package}
        SOURCE_DIR ${CMAKE_CURRENT_LIST_DIR}/${package}
        BINARY_DIR ${CMAKE_BINARY_DIR}/${package}
        OVERRIDE_FIND_PACKAGE)
    FetchContent_MakeAvailable(${package})
endforeach()
