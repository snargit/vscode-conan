#include <banner/banner.h>

#include <iostream>

int main()
{
    std::cout << banner::framed("Conan workspace") << '\n';
    return 0;
}
