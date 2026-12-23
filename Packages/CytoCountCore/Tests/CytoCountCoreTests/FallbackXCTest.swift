#if !canImport(XCTest)
import Foundation

// The Command Line Tools ship without XCTest. This stands in for the few parts of it used here, so that a plain
// `swift test` runs the same tests with and without Xcode. CytoCountTestHook starts it when the bundle is loaded.

private var failures = 0

class XCTestCase: NSObject {
    override required init() { super.init() }
}

func XCTAssertTrue(
    _ condition: @autoclosure () -> Bool, _ message: @autoclosure () -> String = "", file: StaticString = #filePath,
    line: UInt = #line
) {
    guard !condition() else { return }
    failures += 1
    print("\(file):\(line): error: XCTAssertTrue failed - \(message())")
}

/// Runs every `test…` method of the test case, as XCTest would, and ends the process with the result.
@_cdecl("cytocount_run_fallback_tests")
public func runFallbackTests() {
    setvbuf(stdout, nil, _IOLBF, 0)
    var count: UInt32 = 0
    guard let methods = class_copyMethodList(CytoCountCoreTests.self, &count) else { exit(1) }
    let tests = (0 ..< Int(count)).map { method_getName(methods[$0]) }
        .filter { NSStringFromSelector($0).hasPrefix("test") }
        .sorted { NSStringFromSelector($0) < NSStringFromSelector($1) }
    free(methods)

    for test in tests {
        let before = failures, start = Date()
        CytoCountCoreTests().perform(test)
        let seconds = String(format: "%.1f", Date().timeIntervalSince(start))
        print("Test '\(NSStringFromSelector(test))' \(failures == before ? "passed" : "failed") (\(seconds) s)")
    }
    print("Executed \(tests.count) tests, with \(failures) failures (without XCTest)")
    exit(failures == 0 && !tests.isEmpty ? 0 : 1)
}
#endif
