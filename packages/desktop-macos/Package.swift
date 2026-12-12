// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "JarvisRoam",
    platforms: [
        .macOS(.v14)
    ],
    products: [
        .executable(name: "JarvisRoam", targets: ["JarvisRoam"])
    ],
    targets: [
        .executableTarget(
            name: "JarvisRoam",
            path: "Sources/JarvisRoam",
            linkerSettings: [
                .linkedFramework("AppKit"),
                .linkedFramework("ScreenCaptureKit"),
                .linkedFramework("ApplicationServices"),
                .linkedFramework("CoreGraphics")
            ]
        )
    ]
)
