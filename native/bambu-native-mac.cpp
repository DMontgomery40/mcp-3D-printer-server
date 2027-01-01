// macOS build of the native helper: bambu-native-print.cpp plus a check of the plug-in it is about to use.
//
// Linux setup installs one plug-in build pinned by checksum. On macOS Bambu Studio installs and updates the plug-in, so
// its version is only known once it is loaded. This lives in its own file because Linux install receipts record the
// SHA-256 of bambu-native-print.cpp: editing that file makes every Linux installation run its setup again.
#define main bambu_native_main
#include "bambu-native-print.cpp"
#undef main

namespace {

// start_local_print and start_send_gcode_to_sdcard take PrintParams by value, so the plug-in must have been built with
// the same members. These are the releases whose bambu_networking.hpp declares exactly the struct above: v02.08.02.60
// to v02.09.02.65. 02.08.01 and older have fewer members. Studio accepts a plug-in whose first eight characters match
// its own version (GUI_App::check_networking_version), and so does this. Before adding a release, compare its header
// with printParamsLayout() in scripts/setup-bambu-native.mjs.
constexpr const char *matchingReleases[] = {"02.08.02", "02.08.03", "02.08.04", "02.09.01", "02.09.02"};

using GetVersionFn = std::string (*)();

bool hasMatchingPrintParams(const std::string &version) {
    if (version.size() > 8 && version[8] != '.') return false;
    return std::any_of(std::begin(matchingReleases), std::end(matchingReleases),
                       [&](const char *release) { return version.compare(0, 8, release) == 0; });
}

void checkPluginVersion(bool report) {
    const std::string plugin = envOr("BAMBU_NATIVE_PLUGIN", defaultPluginPath());
    // Never closed: loadApi() then gets this same image, even if Studio replaces the file in the meantime.
    void *handle = dlopen(plugin.c_str(), RTLD_NOW | RTLD_LOCAL);
    if (!handle) {
        const char *error = dlerror();
        throw std::runtime_error("could not load Bambu networking plug-in: " + plugin +
                                 (error ? std::string(" (") + error + ")" : std::string()));
    }
    const std::string version = requiredSymbol<GetVersionFn>(handle, "bambu_network_get_version")();
    // The same explicit opt-in that accepts a plug-in other than the pinned build on Linux.
    if (!hasMatchingPrintParams(version) && envOr("BAMBU_NATIVE_ALLOW_UNPINNED_PLUGIN") != "1") {
        throw std::runtime_error("Bambu networking plug-in " + (version.empty() ? std::string("(no version)") : version) + " at " + plugin +
                                 " has not been checked with this helper, so nothing was sent. It works with plug-ins 02.08.02 to 02.09.02: "
                                 "update Bambu Studio and its network plug-in, or bambu-printer-mcp if Studio is newer");
    }
    if (report) outputLine("plugin_version=" + version);
}

} // namespace

int main(int argc, char **argv) {
    const std::string mode = argc == 2 ? argv[1] : "";
    // Only these pass PrintParams. Controls send plain JSON, and a stop must never wait on this check.
    if (mode == "--check-plugin" || mode == "--print-authorized" || mode == "--upload") {
        try {
            checkPluginVersion(mode == "--check-plugin");
        } catch (const std::exception &error) {
            std::cerr << "native_error=" << error.what() << std::endl;
            exitNow(1);
        }
    }
    return bambu_native_main(argc, argv);
}
