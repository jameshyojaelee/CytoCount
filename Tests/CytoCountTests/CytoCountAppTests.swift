import CytoCountCore
import XCTest
@testable import CytoCount

final class CytoCountAppTests: XCTestCase {
    func testAspectFitRectMaintainsAspectRatio() {
        let fit = ImageBridge.aspectFitRect(imageSize: CGSize(width: 1000, height: 500), in: CGSize(width: 400, height: 400))
        XCTAssertEqual(fit.width, 400, accuracy: 0.01)
        XCTAssertEqual(fit.height, 200, accuracy: 0.01)
        XCTAssertEqual(fit.minX, 0, accuracy: 0.01)
        XCTAssertEqual(fit.minY, 100, accuracy: 0.01)
    }

    func testScientificFormatter() {
        XCTAssertEqual(ScientificFormatter.concentration(1_250_000), "1.25 × 10⁶")
        XCTAssertEqual(ScientificFormatter.concentration(0), "0")
    }

    func testEndToEndBridge() {
        let slide = SyntheticMicrograph.generate(width: 512, height: 512, numLive: 10, numDead: 3, clumpPairs: 1, seed: 77)
        let ui = ImageBridge.toUIImage(slide.buffer)
        XCTAssertNotNil(ui)
        let roundtrip = ui.flatMap { ImageBridge.toRGBBuffer($0) }
        XCTAssertNotNil(roundtrip)
        let res = CellDetector.analyze(image: roundtrip!, params: .standard10x)
        XCTAssertGreaterThanOrEqual(res.cells.count, 10)
    }
}
