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
            dependencies: ["CytoCountCore"],
            path: "Sources/CytoCountSelfTest"
        ),
        .testTarget(
            name: "CytoCountCoreTests",
            dependencies: ["CytoCountCore"],
            path: "Tests/CytoCountCoreTests"
        ),
    ]
)
