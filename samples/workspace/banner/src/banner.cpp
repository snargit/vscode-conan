#include "banner/banner.h"

#include <greeting/greeting.h>

namespace banner {

std::string framed(const std::string& name)
{
    const std::string text = greeting::greet(name);
    const std::string line(text.size(), '*');
    return line + "\n" + text + "\n" + line;
}

} // namespace banner
