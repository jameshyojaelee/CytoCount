#include "CytoCountTestHook.h"
#include <dlfcn.h>

/* `swift test` loads the test bundle even without XCTest, but then finds nothing to run and reports success.
   The function exists only in that case, so with Xcode this does nothing. */
__attribute__((constructor)) static void run_fallback_tests(void) {
    void (*run)(void) = (void (*)(void))dlsym(RTLD_DEFAULT, "cytocount_run_fallback_tests");
    if (run) run();
}
