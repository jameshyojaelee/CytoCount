// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "CytoCountCore",
    platforms: [
        .iOS(.v16),
        .macOS(.v13),
    ],
    products: [
        .library(
            name: "CytoCountCore",
            targets: ["CytoCountCore"]
        ),
        .executable(
            name: "CytoCountSelfTest",
            targets: ["CytoCountSelfTest"]
        ),
    ],
    targets: [
        .target(
            name: "CytoCountCore",
            path: "Sources/CytoCountCore"
        ),
        .executableTarget(
            name: "CytoCountSelfTest",
            dependencies: ["CytoCountCore", "CytoCountAudit"],
            path: "Sources/CytoCountSelfTest"
        ),
        // Checks shared by the self-test and the unit tests
        .target(
            name: "CytoCountAudit",
            dependencies: ["CytoCountCore"],
            path: "Tests/CytoCountAudit"
        ),
        // Lets `swift test` run without Xcode
        .target(
            name: "CytoCountTestHook",
            path: "Tests/CytoCountTestHook"
        ),
        .testTarget(
            name: "CytoCountCoreTests",
            dependencies: ["CytoCountCore", "CytoCountAudit", "CytoCountTestHook"],
            path: "Tests/CytoCountCoreTests"
        ),
    ]
)
