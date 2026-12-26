import CytoCountAudit
import Foundation
#if canImport(XCTest)
import XCTest
#endif
@testable import CytoCountCore

/// Ruling lines at the given pixel positions on both axes of a flat, bright field.
private func ruledGrid(_ positions: [Int], size: Int = 640, manualPxPerMicron: Double? = nil) -> GridCalibration {
    var luma = [Float](repeating: 1, count: size * size)
    for p in positions {
        for k in p - 1 ... p + 1 {
            for i in 0 ..< size {
                luma[k * size + i] = 0.8
                luma[i * size + k] = 0.8
            }
        }
    }
    return GridDetector.analyze(
        flatLuma: luma, fovMask: [Bool](repeating: true, count: size * size),
        width: size, height: size, gridMode: .center5x5Subsquares, manualPxPerMicron: manualPxPerMicron
    ).calibration
}

/// 1 px/µm center-square calibration with its origin at (100, 100).
private let centerCalibration = GridCalibration(
    pxPerMicron: 1, gridMode: .center5x5Subsquares, originX: 100, originY: 100, gridWidthPx: 1000, gridHeightPx: 1000
)

/// Summary of a 5×5 grid with `live` and `dead` cells placed at the center of the given squares.
private func centerSummary(
    live: [Int: Int], dead: [Int: Int] = [:], params: DetectionParams = .center5x5, viabilityAvailable: Bool = true
) -> CountSummary {
    var cells: [DetectedCell] = []
    for (counts, isLive) in [(live, true), (dead, false)] {
        for (sq, n) in counts {
            for _ in 0 ..< n {
                cells.append(DetectedCell(
                    id: cells.count, x: 200 + 200 * Double(sq % 5), y: 200 + 200 * Double(sq / 5), radiusPx: 6,
                    diameterUm: 12, areaPx: 113, circularity: 1, solidity: 1, isLive: isLive, confidence: 1
                ))
            }
        }
    }
    return CountingEngine.summarize(
        cells: &cells, calibration: centerCalibration, params: params, imageSize: (1200, 1200),
        viabilityAvailable: viabilityAvailable
    )
}

private func near(_ a: Double?, _ b: Double, _ tolerance: Double = 0.11) -> Bool {
    a.map { abs($0 - b) <= tolerance } ?? false
}

/// A result with a known summary, for export checks.
private func exportResult(_ summary: CountSummary, params: DetectionParams = .center5x5) -> AnalysisResult {
    let blank = RGBImageBuffer(
        width: 64, height: 64, r: .init(repeating: 0.8, count: 4096), g: .init(repeating: 0.8, count: 4096),
        b: .init(repeating: 0.8, count: 4096)
    )
    var result = CellDetector.analyze(image: blank, params: params)
    result.summary = summary
    // The flat image is out of focus, which would hide the viability
    result.quality = QualityMetrics(
        focusScore: 80, glareRatio: 0, illuminationUniformity: 1, eyepieceVignetteDetected: false, fovCoverageRatio: 1,
        warnings: [], status: .pass, warningCodes: []
    )
    return result
}

/// Calibration for 0.8-luma ruling lines at the given columns and rows, seen through an optional round eyepiece.
private func ruledCalibration(
    x xs: [Int], y ys: [Int], mode: GridMode = .singleSquare1mm, chamber: ChamberType = .neubauerImproved,
    manualPxPerMicron: Double? = nil, eyepieceRadius: Double? = nil, size: Int = 640
) -> GridCalibration {
    var luma = [Float](repeating: 1, count: size * size)
    for i in 0 ..< size {
        for x in xs { for k in x - 1 ... x + 1 { luma[i * size + k] = 0.8 } }
        for y in ys { for k in y - 1 ... y + 1 { luma[k * size + i] = 0.8 } }
    }
    let center = Double(size) / 2
    let mask = (0 ..< size * size).map { i in
        eyepieceRadius.map { hypot(Double(i % size) + 0.5 - center, Double(i / size) + 0.5 - center) <= $0 } ?? true
    }
    return GridDetector.analyze(
        flatLuma: luma, fovMask: mask, width: size, height: size, gridMode: mode, manualPxPerMicron: manualPxPerMicron,
        chamberType: chamber
    ).calibration
}

/// Part of a synthetic slide, as if the photo had been zoomed in, with cell positions moved to match.
private func cropped(
    _ slide: SyntheticSlide, x: Int, y: Int, width: Int, height: Int
) -> (buffer: RGBImageBuffer, cells: [(x: Double, y: Double)]) {
    func cut(_ channel: [Float]) -> [Float] {
        (y ..< y + height).flatMap { channel[($0 * slide.buffer.width + x) ..< ($0 * slide.buffer.width + x + width)] }
    }
    let buffer = RGBImageBuffer(
        width: width, height: height, r: cut(slide.buffer.r), g: cut(slide.buffer.g), b: cut(slide.buffer.b)
    )
    return (buffer, slide.groundTruth.map { ($0.x - Double(x), $0.y - Double(y)) })
}

/// `count` live cells at the center of each given square of a 3×3 grid.
private func cells3x3(_ counts: [Int: Int], _ cal: GridCalibration) -> [DetectedCell] {
    let side = 1000 * cal.pxPerMicron
    return counts.flatMap { sq, n in
        (0 ..< n).map {
            DetectedCell(
                id: $0, x: cal.originX + (Double(sq % 3) + 0.5) * side, y: cal.originY + (Double(sq / 3) + 0.5) * side,
                radiusPx: 6, diameterUm: 12, areaPx: 113, circularity: 1, solidity: 1, isLive: true, confidence: 1
            )
        }
    }
}

private func selected(_ summary: CountSummary) -> [Int] { summary.perSquare.filter(\.selected).map(\.index) }

/// Encodes a value, removes the given keys and decodes it again, like a file saved by an older version.
private func decodedWithout<T: Codable>(_ keys: [String], _ value: T) -> T? {
    guard let data = try? JSONEncoder().encode(value),
          var json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return nil }
    for key in keys { json[key] = nil }
    return try? JSONDecoder().decode(T.self, from: JSONSerialization.data(withJSONObject: json))
}

@objcMembers
final class CytoCountCoreTests: XCTestCase {
    /// Blank control yields zero false positives and accurate auto-calibration
    func testBlankControl() {
        let slide = SyntheticMicrograph.generate(width: 640, height: 640, numLive: 0, numDead: 0, clumpPairs: 0, seed: 101)
        let result = CellDetector.analyze(image: slide.buffer, params: .standard10x)
        XCTAssertTrue(result.cells.count == 0)
        XCTAssertTrue(result.calibration.autoDetected)
        let scaleErr = abs(result.calibration.pxPerMicron - slide.pxPerMicron) / slide.pxPerMicron
        XCTAssertTrue(scaleErr < 0.05)
    }

    /// Standard 10x single square achieves high count and viability accuracy
    func testStandard10xDetectionAndViability() {
        let slide = SyntheticMicrograph.generate(width: 640, height: 640, numLive: 24, numDead: 8, clumpPairs: 2, seed: 202)
        let result = CellDetector.analyze(image: slide.buffer, params: .standard10x)

        let gtCount = slide.groundTruth.count
        XCTAssertTrue(result.cells.count >= Int(Double(gtCount) * 0.85))
        XCTAssertTrue(result.cells.count <= Int(Double(gtCount) * 1.12))

        let gtLive = slide.groundTruth.filter(\.isLive).count
        let gtViab = 100.0 * Double(gtLive) / Double(gtCount)
        XCTAssertTrue(abs(result.summary.viabilityPercent - gtViab) < 6.0)
        XCTAssertTrue(result.quality.eyepieceVignetteDetected)
    }

    /// Zero-count selected squares are included in the mean
    func testZeroCountSquaresIncluded() {
        let cal = GridCalibration(
            pxPerMicron: 1.0,
            gridMode: .fullGrid3mm,
            originX: 0,
            originY: 0,
            gridWidthPx: 3000,
            gridHeightPx: 3000
        )
        var cells = (0 ..< 40).map { i in
            DetectedCell(id: i, x: 500, y: 500, radiusPx: 8, diameterUm: 16, areaPx: 200, circularity: 0.95, solidity: 0.95, isLive: true, confidence: 0.95)
        }
        var params = DetectionParams.full3x3
        params.dilutionFactor = 2.0
        params.selectedSquares = [0, 2, 6, 8]
        let summary = CountingEngine.summarize(cells: &cells, calibration: cal, params: params, imageSize: (3000, 3000))
        XCTAssertTrue(summary.squaresCounted == 4)
        XCTAssertTrue(abs(summary.meanPerLargeSquare - 10.0) < 0.01)
        XCTAssertTrue(abs(summary.concentrationPerML - 200_000.0) < 1.0)
    }

    /// Top/left border inclusion and bottom/right exclusion
    func testInclusionRuleBorders() {
        let cal = GridCalibration(pxPerMicron: 1.0, gridMode: .fullGrid3mm, originX: 50, originY: 50, gridWidthPx: 3000, gridHeightPx: 3000)
        XCTAssertTrue(CountingEngine.mapToSquare(xPx: 50, yPx: 50, calibration: cal) == 0)
        XCTAssertTrue(CountingEngine.mapToSquare(xPx: 1050, yPx: 50, calibration: cal) == 1)
        XCTAssertTrue(CountingEngine.mapToSquare(xPx: 3050, yPx: 500, calibration: cal) == nil)
        XCTAssertTrue(CountingEngine.mapToSquare(xPx: 500, yPx: 3050, calibration: cal) == nil)
    }

    /// Seeding calculator and RFC-4180 CSV export
    func testSeedingAndCSV() {
        let plan = CountingEngine.seedingPlan(
            concentrationPerML: 2_000_000,
            targetCellsPerWell: 200_000,
            numWells: 6,
            volumePerWellML: 2.0,
            overagePercent: 10,
            useLiveOnly: true,
            viabilityPercent: 90
        )
        XCTAssertTrue(plan.feasible)
        XCTAssertTrue(abs((plan.cellSuspensionML + plan.freshMediaML) - plan.totalFinalVolumeML) < 1e-3)

        let slide = SyntheticMicrograph.generate(width: 480, height: 480, numLive: 8, numDead: 2, clumpPairs: 0, seed: 9)
        let res = CellDetector.analyze(image: slide.buffer, params: .standard10x)
        let csv = ExportFormatter.summaryCSV(result: res, sampleName: "HeLa, P3")
        XCTAssertTrue(csv.contains("\"HeLa, P3\""))
        let detCsv = ExportFormatter.detectionsCSV(cells: res.cells)
        XCTAssertTrue(detCsv.contains("cell_id,x_px,y_px"))
    }

    /// Chamber depths and custom depth
    func testChambers() {
        let depths: [(String, Double, Double)] = [
            ("neubauer_improved", 0.1, 1e4), ("burker", 0.1, 1e4), ("fuchs_rosenthal", 0.2, 5e3), ("burker_turk", 0.1, 1e4),
            ("malassez", 0.2, 5e3), ("makler", 0.01, 1e5), ("kova", 0.1, 1e4), ("countess_3", 0.1, 1e4),
        ]
        let cal = GridCalibration(
            pxPerMicron: 1, gridMode: .singleSquare1mm, originX: 0, originY: 0, gridWidthPx: 1000, gridHeightPx: 1000
        )
        func concentration(_ chamber: ChamberType, customDepth: Double? = nil) -> Double {
            var cells = (0 ..< 50).map {
                DetectedCell(id: $0, x: 500, y: 500, radiusPx: 6, diameterUm: 12, areaPx: 113, circularity: 1, solidity: 1, isLive: true, confidence: 1)
            }
            let params = DetectionParams(chamberType: chamber, dilutionFactor: 2, customDepthMm: customDepth)
            return CountingEngine.summarize(cells: &cells, calibration: cal, params: params, imageSize: (1000, 1000)).concentrationPerML
        }
        XCTAssertTrue(
            ChamberType.allCases.count == depths.count,
            "Every chamber type is covered"
        )
        XCTAssertTrue(
            depths.allSatisfy { raw, depth, factor in
                guard let c = ChamberType(rawValue: raw) else { return false }
                return c.depthMm == depth && c.depthMM == depth && near(concentration(c), 50 * factor * 2)
            },
            "Each chamber has the right raw value, depth and concentration (Makler 1e5, Malassez 5e3, Kova/Countess 3 1e4)"
        )
        XCTAssertTrue(
            near(concentration(.neubauerImproved, customDepth: 0.05), 50 * 2e4 * 2),
            "customDepthMm 0.05 replaces the chamber depth"
        )
        XCTAssertTrue(
            [0, -0.1, .nan, .infinity].allSatisfy { near(concentration(.malassez, customDepth: $0), 50 * 5e3 * 2) },
            "Zero, negative and non-finite customDepthMm are ignored"
        )
    }

    /// Center 5x5 counting math
    func testCenterMath() {
        // Selected squares hold 6, 8, 4, 6 and 0 cells: mean 4.8. MAD is 2, so the empty square (score 2.0) is kept.
        let kept = centerSummary(live: [0: 6, 4: 8, 12: 4, 20: 6, 1: 99])
        let outlier = centerSummary(live: [0: 10, 4: 11, 12: 9, 20: 10, 24: 60])
        var appParams = DetectionParams(gridMode: .center5x5Subsquares, selectedSquares: [0, 2, 6, 8])
        let fromApp = centerSummary(live: [0: 6, 4: 8, 12: 4, 20: 6, 1: 99], params: appParams)
        appParams.selectedSquares = [1, 2]
        let custom = centerSummary(live: [1: 6, 2: 8], params: appParams)
        func square(_ x: Double, _ y: Double) -> Int? { CountingEngine.mapToSquare(xPx: x, yPx: y, calibration: centerCalibration) }
        var fine = centerCalibration
        fine.pxPerMicron = 0.46
        XCTAssertTrue(
            GridMode(rawValue: "center_5x5_1mm") == .center5x5Subsquares && DetectionParams.center5x5.selectedSquares == [0, 4, 12, 20, 24],
            "5x5 raw value and default squares"
        )
        XCTAssertTrue(
            kept.squaresCounted == 5 && near(kept.meanPerLargeSquare, 4.8, 1e-9) && near(kept.concentrationPerML, 4.8 * 2.5e5 * 2),
            "Mean x 2.5e5 x dilution, with the empty square counted"
        )
        XCTAssertTrue(
            kept.perSquare.count == 25 && kept.perSquare[24].selected && kept.perSquare[24].total == 0 && !kept.perSquare[1].selected,
            "25 squares reported; unselected cells stay out"
        )
        XCTAssertTrue(
            outlier.perSquare.filter(\.isOutlier).map(\.index) == [24] && near(outlier.meanPerLargeSquare, 20, 1e-9),
            "MAD outlier flagged and kept in the 5x5 mean (parity with Python/Web)"
        )
        XCTAssertTrue(
            fromApp == kept,
            "The 3x3 corner default falls back to the 5x5 default"
        )
        XCTAssertTrue(
            custom.squaresCounted == 2 && near(custom.meanPerLargeSquare, 7, 1e-9),
            "Other explicit 5x5 selections are respected"
        )
        XCTAssertTrue(
            square(100, 100) == 0 && square(300, 100) == 1 && square(100, 300) == 5 && square(1099.9, 1099.9) == 24,
            "Top/left borders included, internal borders go right/down"
        )
        XCTAssertTrue(
            square(1100, 500) == nil && square(500, 1100) == nil && square(99.9, 500) == nil,
            "Bottom/right outer borders excluded"
        )
        XCTAssertTrue(
            (1 ..< 5).allSatisfy { CountingEngine.mapToSquare(xPx: 100 + Double($0) * 92, yPx: 100, calibration: fine) == $0 },
            "Exact internal borders survive float rounding"
        )
    }

    /// Center 5x5 grid calibration
    func testCenterCalibration5x5() {
        let clean = ruledGrid([90, 182, 274, 366, 458, 550])
        let extraLine = ruledGrid([112, 204, 296, 388, 480, 572, 20])
        let manual = ruledGrid([30, 122, 214, 306, 398, 490], manualPxPerMicron: 0.46)
        let outerOnly = ruledGrid([90, 550])
        let small = ruledGrid(Array(stride(from: 90, through: 550, by: 23)))
        XCTAssertTrue(
            clean.autoDetected && near(clean.pxPerMicron, 0.46, 0.005) && near(clean.gridWidthPx, 460, 5),
            "Five 200 um divisions span 1000 um"
        )
        XCTAssertTrue(
            near(clean.originX, 90, 1.5) && near(clean.originY, 90, 1.5),
            "Origin sits on the first ruling line"
        )
        XCTAssertTrue(
            near(extraLine.pxPerMicron, 0.46, 0.005) && near(extraLine.originX, 112, 1.5) && near(extraLine.originY, 112, 1.5),
            "An extra outer line does not shift the grid by a square"
        )
        XCTAssertTrue(
            !manual.autoDetected && near(manual.originX, 30, 1.5) && near(manual.originY, 30, 1.5),
            "A manual scale still finds an off-center grid"
        )
        XCTAssertTrue(
            near(outerOnly.pxPerMicron, 0.46, 0.005) && near(outerOnly.originX, 90, 1.5),
            "Outer 1 mm borders alone calibrate correctly"
        )
        XCTAssertTrue(
            near(small.pxPerMicron, 0.46, 0.005) && near(small.originX, 90, 1.5),
            "50 um rulings calibrate correctly"
        )
    }

    /// Replicate pooling
    func testPooling() {
        // 1:1 dilution, all five squares equal, so concentration = cells per square x 2.5e5.
        let undiluted = DetectionParams(gridMode: .center5x5Subsquares, dilutionFactor: 1)
        func photo(_ live: Int, _ dead: Int, gray: Bool = false) -> CountSummary {
            let squares = GridMode.center5x5Subsquares.defaultSelectedSquares
            return centerSummary(
                live: Dictionary(uniqueKeysWithValues: squares.map { ($0, live) }),
                dead: Dictionary(uniqueKeysWithValues: squares.map { ($0, dead) }),
                params: undiluted, viabilityAvailable: !gray
            )
        }
        let three = CountingEngine.poolReplicates([photo(8, 2), photo(12, 0), photo(10, 4)])
        let mixed = CountingEngine.poolReplicates([photo(5, 5), photo(20, 0, gray: true)])
        let gray = CountingEngine.poolReplicates([photo(20, 0, gray: true)])
        let flagged = CountingEngine.poolReplicates([photo(10, 0), photo(11, 0), photo(9, 0), photo(10, 0), photo(40, 0)])
        let empty = CountingEngine.poolReplicates([])
        XCTAssertTrue(
            three.replicateCount == 3 && near(three.meanConcentrationPerML, 3e6) && near(three.sdConcentrationPerML, 5e5) && near(three.cvPercent, 16.67, 0.01),
            "Mean, between-photo SD and CV"
        )
        // Three photos with SD 5e5: mean +/- 4.303 x 5e5 / sqrt(3), wider than the counting error of 180 cells
        XCTAssertTrue(
            near(three.concentrationCI95Low, 3e6 - 4.30265272974946 * 5e5 / 3.0.squareRoot()) && near(three.concentrationCI95High, 3e6 + 4.30265272974946 * 5e5 / 3.0.squareRoot()),
            "The 95% interval follows the spread between photos"
        )
        XCTAssertTrue(
            three.pooledLive == 150 && three.pooledDead == 30 && three.pooledTotal == 180 && near(three.viabilityPercent, 83.33, 0.01) && three.outlierIndices.isEmpty,
            "Live, dead and viability pooled from counts"
        )
        XCTAssertTrue(
            mixed.pooledTotal == 150 && mixed.viabilityAvailable && near(mixed.viabilityPercent, 50, 1e-9),
            "Grayscale photos add to the count but not to viability"
        )
        XCTAssertTrue(
            !gray.viabilityAvailable && gray.viabilityPercent == nil && gray.sdConcentrationPerML == nil && gray.cvPercent == nil,
            "Single grayscale photo has no viability, SD or CV"
        )
        XCTAssertTrue(
            flagged.outlierIndices == [4] && near(flagged.meanConcentrationPerML, 16 * 2.5e5),
            "MAD outlier photo flagged but kept in the mean"
        )
        XCTAssertTrue(
            empty.replicateCount == 0 && empty.meanConcentrationPerML == 0 && empty.outlierIndices.isEmpty,
            "Empty input is safe"
        )
    }

    /// Bulk CSV and saved-summary compatibility
    func testBulkExport() {
        // The export fixture is a featureless image, which used to crash the detector.
        XCTAssertTrue(exportResult(centerSummary(live: [:])).cells.isEmpty, "Featureless image yields no cells")
        let deep = DetectionParams(gridMode: .center5x5Subsquares, customDepthMm: 0.05)
        let color = centerSummary(live: [0: 9], dead: [0: 1])
        let gray = centerSummary(live: [0: 10], params: deep, viabilityAvailable: false)
        let csv = ExportFormatter.bulkSummaryCSV(records: [
            BulkExportRecord(result: exportResult(color), sampleName: "HeLa, \"P3\"", timestamp: Date(timeIntervalSince1970: 0)),
            BulkExportRecord(result: exportResult(gray, params: deep), sampleName: "A\r\nB", timestamp: Date(timeIntervalSince1970: 0)),
        ])
        let single = ExportFormatter.summaryCSV(result: exportResult(gray, params: deep), sampleName: "S")
        var json = (try? JSONSerialization.jsonObject(with: JSONEncoder().encode(gray))) as? [String: Any] ?? [:]
        let current = try? JSONDecoder().decode(CountSummary.self, from: JSONSerialization.data(withJSONObject: json))
        json["viabilityAvailable"] = nil
        let legacy = try? JSONDecoder().decode(CountSummary.self, from: JSONSerialization.data(withJSONObject: json))
        XCTAssertTrue(
            csv.hasPrefix("timestamp_utc,sample_name,") && csv.components(separatedBy: "timestamp_utc").count == 2 && csv.hasSuffix("\r\n"),
            "One header, CRLF row endings"
        )
        XCTAssertTrue(
            csv.contains("\r\n1970-01-01T00:00:00Z,\"HeLa, \"\"P3\"\"\",") && csv.contains("Z,\"A\r\nB\","),
            "Commas, quotes and line breaks are escaped"
        )
        XCTAssertTrue(
            csv.contains(",9,1,10,90.00,") && csv.contains(",0.1000,,low_severe,") && csv.contains(",swift,\(CytoCountEngine.version),true\r\n"),
            "Color record has viability and nominal depth"
        )
        XCTAssertTrue(
            csv.contains(",false,,,10,,") && csv.contains(",0.0500,,low_severe,") && csv.hasSuffix(",swift,\(CytoCountEngine.version),false\r\n"),
            "Grayscale record has blank live, dead and viability, and custom depth"
        )
        XCTAssertTrue(
            single.contains(",false,,,10,,"),
            "Single export also leaves viability blank"
        )
        XCTAssertTrue(
            current == gray && legacy?.viabilityAvailable == true,
            "Summaries saved without viabilityAvailable decode as true"
        )
    }

    /// Partial 10x photo counts complete sub-squares
    func testPartialPhoto() {
        // Zoomed in on part of the 1x1 mm square, off phase with the ruling. The second photo is also downscaled for analysis.
        for (width, x, y, w, h, expected) in [(1400, 346, 326, 640, 600, 2), (2800, 700, 660, 1800, 1500, 6)] {
            let whole = SyntheticMicrograph.generate(
                width: width, height: width, numLive: 150, numDead: 50, clumpPairs: 0, eyepieceVignette: false, seed: 11
            )
            let photo = cropped(whole, x: x, y: y, width: w, height: h)
            let res = CellDetector.analyze(image: photo.buffer, params: .standard10x)
            let cal = res.calibration, s = res.summary
            let counted = Set(selected(s))
            let truth = photo.cells.filter { c in
                CountingEngine.mapToSquare(xPx: c.x, yPx: c.y, calibration: cal).map(counted.contains) ?? false
            }.count
            let trueConcentration = Double(truth) / (Double(expected) * 0.0625) * 1e4 * 2
            var again = res
            again.recount()
            let recount = again.summary
            XCTAssertTrue(
                cal.isPartialGrid && s.isPartialGrid && abs(cal.pxPerMicron / whole.pxPerMicron - 1) < 0.01,
                "\(w)x\(h) crop: partial grid with the right scale"
            )
            XCTAssertTrue(
                s.squaresCounted == expected && s.countedAreaMm2 == Double(expected) * 0.0625 && cal.subSquareAreaMm2 == 0.0625,
                "\(w)x\(h) crop: \(expected) complete 0.0625 mm² squares counted (got \(s.squaresCounted))"
            )
            XCTAssertTrue(
                s.perSquare.count == cal.subGridRows * cal.subGridCols && s.perSquare.allSatisfy { $0.isClipped == ($0.fovCoverage < 0.92) && $0.selected == !$0.isClipped }
                        && s.clippedSquares == s.perSquare.count - expected,
                "\(w)x\(h) crop: cut-off squares are marked and left out"
            )
            XCTAssertTrue(
                abs(s.concentrationPerML / trueConcentration - 1) < 0.12,
                "\(w)x\(h) crop: \(s.includedTotal) cells counted of \(truth) in those squares"
            )
            XCTAssertTrue(
                recount == s && s.warnings.contains { $0.contains("cut off") },
                "\(w)x\(h) crop: warns, and a recount gives the same summary"
            )
        }
    }

    /// Partial grid rulings
    func testPartialRulings() {
        let neubauer = ruledCalibration(x: [60, 310, 560], y: [120, 370, 620])
        let missed = ruledCalibration(x: [30, 200, 370, 540], y: [100, 440])
        let manual = ruledCalibration(x: [60, 310, 560], y: [120, 370, 620], manualPxPerMicron: 1.0)
        let makler = ruledCalibration(x: [55, 185, 315, 445, 575], y: [20, 150, 280, 410, 540], chamber: .makler)
        let kova = ruledCalibration(x: [30, 310, 590], y: [50, 330, 610], chamber: .kova)
        let malassez = ruledCalibration(x: [70, 270, 470], y: [10, 170, 330, 490], chamber: .malassez)
        let turned = ruledCalibration(x: [10, 170, 330, 490], y: [70, 270, 470], chamber: .malassez)
        let whole = ruledCalibration(x: [90, 205, 320, 435, 550], y: [90, 205, 320, 435, 550])
        let unruled = ruledCalibration(x: [60, 310, 560], y: [120, 370, 620], chamber: .countess3)
        let rimSlide = SyntheticMicrograph.generate(width: 480, height: 480, numLive: 30, numDead: 10, clumpPairs: 2, seed: 1)
        let rim = CellDetector.analyze(image: rimSlide.buffer, params: .standard10x)
        func complete(_ c: GridCalibration) -> Int { c.squareCoverages.filter { $0 >= 0.92 }.count }
        func onLine(_ line: Double, _ origin: Double, _ step: Double) -> Bool {
            let k = (line - origin) / step
            return abs(k - k.rounded()) * step < 1.5
        }
        XCTAssertTrue(
            neubauer.isPartialGrid && near(neubauer.pxPerMicron, 1, 0.005) && complete(neubauer) == 4 && near(neubauer.subSquareAreaMm2, 0.0625, 1e-12),
            "Spacing at 39% of the frame is read as 0.25 mm squares"
        )
        XCTAssertTrue(
            onLine(60, neubauer.subSquareOriginX, neubauer.subSquareStepX) && onLine(120, neubauer.subSquareOriginY, neubauer.subSquareStepY)
                && neubauer.subSquareOriginX <= 0 && neubauer.subSquareOriginY <= 0,
            "Sub-squares line up with the ruling and cover the whole photo"
        )
        XCTAssertTrue(
            missed.isPartialGrid && near(missed.pxPerMicron, 0.68, 0.005),
            "A missed line does not double the scale"
        )
        XCTAssertTrue(
            manual.isPartialGrid && !manual.autoDetected && manual.pxPerMicron == 1 && complete(manual) == 4,
            "A manual scale also falls back to sub-squares"
        )
        XCTAssertTrue(
            makler.isPartialGrid && near(makler.pxPerMicron, 1.3, 0.01) && near(makler.subSquareAreaMm2, 0.01, 1e-12) && complete(makler) == 16,
            "Makler counts 0.1 mm squares"
        )
        XCTAssertTrue(
            kova.isPartialGrid && near(kova.pxPerMicron, 0.84, 0.005) && near(kova.subSquareAreaMm2, 1.0 / 9, 1e-9) && complete(kova) == 4,
            "KOVA counts 0.33 mm squares"
        )
        XCTAssertTrue(
            malassez.isPartialGrid && near(malassez.pxPerMicron, 0.8, 0.005) && near(malassez.subSquareStepX, 200, 1) && near(malassez.subSquareStepY, 160, 1)
                && near(malassez.subSquareAreaMm2, 0.05, 1e-12),
            "Malassez counts 0.25 x 0.20 mm rectangles"
        )
        XCTAssertTrue(
            near(turned.subSquareStepX, 160, 1) && near(turned.subSquareStepY, 200, 1) && near(turned.pxPerMicron, 0.8, 0.005),
            "A Malassez photo turned by 90 degrees works the same"
        )
        XCTAssertTrue(
            !whole.isPartialGrid && whole.squareCoverages == [1] && whole.subGridRows == 0 && near(whole.gridWidthPx, 460, 3),
            "A fully visible 1x1 mm square is counted as before"
        )
        XCTAssertTrue(
            rim.calibration.vLinePositions.count == 5 && !rim.calibration.isPartialGrid
                && near(rim.calibration.originX, 67.2, 2) && near(rim.calibration.originY, 67.2, 2) && rim.calibration.squareCoverages[0] >= 0.92
                && rim.summary.countedAreaMm2 == rim.calibration.squareCoverages[0] && !rim.summary.warnings.contains { $0.contains("cut off") },
            "The eyepiece rim is not taken for a line, and a visible 1x1 mm square is not cut off"
        )
        XCTAssertTrue(
            !unruled.isPartialGrid && unruled.squareCoverages[0] < 0.92,
            "Slides without a ruling never get sub-squares"
        )
        // Complete squares hold 5, 5, 6 and 40 cells, which the MAD test would flag on a 3x3 grid.
        let intact = neubauer.squareCoverages.indices.filter { neubauer.squareCoverages[$0] >= 0.92 }
        var uneven = zip(intact, [5, 5, 6, 40]).flatMap { sq, n in
            (0 ..< n).map {
                DetectedCell(
                    id: $0, x: neubauer.subSquareOriginX + (Double(sq % neubauer.subGridCols) + 0.5) * neubauer.subSquareStepX,
                    y: neubauer.subSquareOriginY + (Double(sq / neubauer.subGridCols) + 0.5) * neubauer.subSquareStepY,
                    radiusPx: 6, diameterUm: 12, areaPx: 113, circularity: 1, solidity: 1, isLive: true, confidence: 1
                )
            }
        }
        let spread = CountingEngine.summarize(cells: &uneven, calibration: neubauer, params: .standard10x, imageSize: (640, 640))
        XCTAssertTrue(
            spread.includedTotal == 56 && near(spread.concentrationPerML, 56 / 0.25 * 1e4 * 2) && !spread.perSquare.contains(where: \.isOutlier)
                && !spread.warnings.contains { $0.contains("Uneven") },
            "Sub-squares hold too few cells for the outlier test (parity with Python/Web)"
        )
    }

    /// Clipped 3x3 squares
    func testClipped3x3() {
        let round = ruledCalibration(x: [35, 225, 415, 605], y: [35, 225, 415, 605], mode: .fullGrid3mm, eyepieceRadius: 310)
        var params = DetectionParams.full3x3
        params.dilutionFactor = 1
        func count(_ cells: [Int: Int], _ cal: GridCalibration, _ picked: [Int] = [0, 2, 6, 8]) -> CountSummary {
            var list = cells3x3(cells, cal)
            params.selectedSquares = picked
            return CountingEngine.summarize(cells: &list, calibration: cal, params: params, imageSize: (640, 640))
        }
        var oneCorner = GridCalibration(
            pxPerMicron: 0.2, gridMode: .fullGrid3mm, originX: 0, originY: 0, gridWidthPx: 600, gridHeightPx: 600
        )
        let unmeasured = count([0: 5, 2: 10, 6: 10, 8: 10], oneCorner)
        oneCorner.squareCoverages = [0.5, 1, 1, 1, 1, 1, 1, 1, 1]
        let allCorners = count([0: 3, 1: 30, 2: 3, 3: 30, 4: 30, 5: 30, 6: 3, 7: 30, 8: 3], round)
        let skipped = count([0: 5, 2: 10, 6: 10, 8: 10], oneCorner)
        let picked = count([0: 5, 1: 10], oneCorner, [0, 1])
        oneCorner.squareCoverages = [Double](repeating: 0.5, count: 9)
        let nothingIntact = count([0: 5, 2: 5, 6: 5, 8: 5], oneCorner)
        XCTAssertTrue(
            round.squareCoverages.count == 9 && allCorners.perSquare.filter(\.isClipped).map(\.index) == [0, 2, 6, 8] && allCorners.clippedSquares == 4,
            "A round eyepiece clips the four corners"
        )
        XCTAssertTrue(
            selected(allCorners) == [1, 3, 4, 5, 7] && near(allCorners.concentrationPerML, 30 * 1e4) && allCorners.countedAreaMm2 == 5,
            "Intact squares replace four clipped corners"
        )
        XCTAssertTrue(
            selected(skipped) == [2, 6, 8] && near(skipped.concentrationPerML, 1e5) && skipped.countedAreaMm2 == 3 && skipped.warnings.contains { $0.contains("cut off") },
            "One clipped corner is dropped with a warning"
        )
        XCTAssertTrue(
            selected(picked) == [0, 1] && picked.countedAreaMm2 == 1.5 && near(picked.concentrationPerML, 1e5) && picked.warnings.contains { $0.contains("visible area") },
            "A hand-picked clipped square adds only its visible area"
        )
        XCTAssertTrue(
            selected(nothingIntact) == [0, 2, 6, 8] && nothingIntact.countedAreaMm2 == 2 && near(nothingIntact.concentrationPerML, 1e5),
            "With no intact square the default is kept and weighted"
        )
        XCTAssertTrue(
            unmeasured.clippedSquares == 0 && unmeasured.squaresCounted == 4 && !unmeasured.warnings.contains { $0.contains("cut off") },
            "Calibrations without coverage data count as fully visible"
        )
    }

    /// Round eyepiece free FOV area
    func testFreeFOVArea() {
        let slide = SyntheticMicrograph.generate(width: 640, height: 640, numLive: 24, numDead: 8, clumpPairs: 0, seed: 202)
        let res = CellDetector.analyze(image: slide.buffer, params: DetectionParams(gridMode: .freeFOV))
        let round = ruledCalibration(x: [160, 320, 480], y: [160, 320, 480], mode: .freeFOV, eyepieceRadius: 300)
        let frame = pow(640 / (res.calibration.pxPerMicron * 1000), 2)
        let visible = frame * res.calibration.fovAreaFraction
        var full = res.calibration
        full.fovAreaFraction = 1
        var cells = res.cells
        let uncorrected = CountingEngine.summarize(cells: &cells, calibration: full, params: res.params, imageSize: (640, 640))
        full.fovAreaFraction = 0
        let floor = CountingEngine.summarize(cells: &cells, calibration: full, params: res.params, imageSize: (640, 640))
        XCTAssertTrue(
            near(round.fovAreaFraction, .pi * 300 * 300 / (640 * 640), 0.002) && !round.isPartialGrid,
            "Visible fraction matches the circle"
        )
        XCTAssertTrue(
            res.calibration.fovAreaFraction < 0.8 && near(res.summary.countedAreaMm2, visible, 1e-9),
            "Dark corners are left out of the area"
        )
        XCTAssertTrue(
            near(res.summary.concentrationPerML, Double(res.summary.includedTotal) / visible * 1e4 * 2, 1) && near(uncorrected.countedAreaMm2, frame, 1e-9),
            "Concentration uses the visible area"
        )
        XCTAssertTrue(
            near(floor.countedAreaMm2, frame * 0.1, 1e-9),
            "The visible fraction is never taken below 0.1"
        )
    }

    /// Saved results and CSV with partial-grid fields
    func testPartialCompatibility() {
        let cal = ruledCalibration(x: [60, 310, 560], y: [120, 370, 620])
        var none: [DetectedCell] = []
        let summary = CountingEngine.summarize(cells: &none, calibration: cal, params: .standard10x, imageSize: (640, 640))
        let oldCal = decodedWithout([
            "fovAreaFraction", "isPartialGrid", "subGridRows", "subGridCols", "subSquareAreaMm2", "subSquareOriginX",
            "subSquareOriginY", "subSquareStepX", "subSquareStepY", "squareCoverages",
        ], cal)
        let oldSummary = decodedWithout(["countedAreaMm2", "isPartialGrid", "clippedSquares"], summary)
        let oldSquare = decodedWithout(["isClipped", "fovCoverage"], summary.perSquare[0])
        let rows = ExportFormatter.summaryCSV(result: exportResult(summary, params: .standard10x), sampleName: "S")
            .split(separator: "\n").map { $0.split(separator: ",", omittingEmptySubsequences: false) }
        let column = rows[0].firstIndex(of: "counted_area_mm2")
        XCTAssertTrue(
            decodedWithout([], cal) == cal && decodedWithout([], summary) == summary,
            "New fields survive a save"
        )
        XCTAssertTrue(
            oldCal?.isPartialGrid == false && oldCal?.fovAreaFraction == 1 && oldCal?.squareCoverages == [] && oldCal?.originX == cal.originX && oldCal?.subGridRows == 0,
            "Older calibrations load as a full grid"
        )
        XCTAssertTrue(
            oldSummary?.countedAreaMm2 == 1 && oldSummary?.isPartialGrid == false && oldSummary?.clippedSquares == 0 && oldSquare?.isClipped == false && oldSquare?.fovCoverage == 1,
            "Older summaries and squares load as unclipped"
        )
        XCTAssertTrue(
            column.map { rows[1][$0] } == "0.2500" && rows[0].count == rows[1].count,
            "CSV has the counted area"
        )
    }

    func testRulingOverlapUsesOnlyIncludedCenters() {
        let slide = SyntheticMicrograph.generate(eyepieceVignette: false)
        let prep = ImagePreprocessor.preprocess(slide.buffer)
        let grid = GridDetector.analyze(
            flatLuma: prep.flatLuma, fovMask: prep.fovMask, width: prep.width, height: prep.height,
            gridMode: .singleSquare1mm
        )
        func status(_ hits: Int, of total: Int) -> QCStatus {
            let cells = (0 ..< 30).map { i in
                DetectedCell(
                    id: i, x: i < hits ? 320 : 260, y: 260, radiusPx: 4, diameterUm: 16, areaPx: 50,
                    circularity: 1, solidity: 1, isLive: true, confidence: 1, isIncluded: i < total
                )
            }
            var params = DetectionParams.standard10x
            params.minFocusScore = 0
            params.expectedDiameterUm = 16 // at 14 µm, the cells of this small photo would get a warning of their own
            return CellDetector.buildQuality(
                prep: prep, params: params, grid: grid, cells: cells, countWarnings: []
            ).status
        }
        XCTAssertTrue(status(7, of: 20) == .warn)
        XCTAssertTrue(status(6, of: 20) == .pass)
        // With fewer than 12 cells, most of them have to lie on rulings.
        XCTAssertTrue(status(11, of: 11) == .warn)
        XCTAssertTrue(status(4, of: 6) == .warn)
        XCTAssertTrue(status(3, of: 6) == .pass)
        XCTAssertTrue(status(5, of: 5) == .pass)
    }

    // MARK: Engine audit, shared with CytoCountSelfTest

    func testAuditEyepiece() { audit(.eyepiece) }
    func testAuditChamberScales() { audit(.chamberScales) }
    func testAuditCountessDefaults() { audit(.countessDefaults) }
    func testAuditPartialCenterGrid() { audit(.partialCenterGrid) }
    func testAuditGrayscale() { audit(.grayscale) }
    func testAuditTiltedGrid() { audit(.tiltedGrid) }
    func testAuditTiltedBlank() { audit(.tiltedBlank) }
    func testAuditWideGridRecall() { audit(.wideGridRecall) }
    func testAuditEstimatedScale() { audit(.estimatedScale) }
    func testAuditSquareStatistics() { audit(.squareStatistics) }
    func testAuditPooledInterval() { audit(.pooledInterval) }
    func testAuditColorFringe() { audit(.colorFringe) }
    func testAuditTinyImages() { audit(.tinyImages) }
    func testAuditImageLoading() { audit(.imageLoading) }
    func testAuditCsv() { audit(.csv) }
    func testAuditSavedFiles() { audit(.savedFiles) }
    func testAuditEyepieceRuling() { audit(.eyepieceRuling) }
    func testAuditChamberMixup() { audit(.chamberMixup) }
    func testAuditFocusNoise() { audit(.focusNoise) }
    func testAuditSmallCells() { audit(.smallCells) }
    func testAuditInvalidInput() { audit(.invalidInput) }
    func testAuditExactIntervals() { audit(.exactIntervals) }
    func testAuditVolumePooling() { audit(.volumePooling) }
    func testAuditCountRange() { audit(.countRange) }
    func testAuditStainThresholds() { audit(.stainThresholds) }
    func testAuditFocusScale() { audit(.focusScale) }
    func testAuditZoomedPhoto() { audit(.zoomedPhoto) }

    // MARK: Engine contract

    /// The 5x5 preset has the size range of the web app, and settings nobody sets keep their meaning
    func testPresetsAndProfile() {
        XCTAssertTrue(DetectionParams.center5x5.minCellDiameterUm == 4 && DetectionParams.center5x5.maxCellDiameterUm == 24)
        let params = DetectionParams()
        XCTAssertTrue(params.cellProfile == "cell_line" && params.expectedDiameterUm == 14)
        XCTAssertTrue(params.stainSemantics == "trypan_live_dead" && params.viabilityApplicable)
    }

    /// Color thresholds loosen detection only when both are at least as loose as the defaults
    func testStainLimits() {
        func limits(_ labB: Double, _ excess: Double) -> [Double] {
            let l = CellDetector.stainLimits(for: DetectionParams(blueLabBThreshold: labB, blueExcessThreshold: excess))
            return [l.blueLabBThreshold, l.blueExcessThreshold]
        }
        XCTAssertTrue(limits(-12, 0.035) == [-4.5, 0.035])
        XCTAssertTrue(limits(-2, 0.02) == [-2, 0.02])
        XCTAssertTrue(limits(-2, 0.035) == [-2, 0.035])
        XCTAssertTrue(limits(-2, 0.1) == [-4.5, 0.035])
        XCTAssertTrue(limits(-2, 0) == [-4.5, 0.035])
        XCTAssertTrue(limits(.nan, 0.035) == [-4.5, 0.035])
    }

    /// The hits of a photo set how small and how faint a cell may be, within fixed bounds
    func testPhotoLookBounds() {
        let n = 400, flat = [Float](repeating: 1, count: 400 * 400)
        let image = RGBImageBuffer(width: n, height: n, r: flat, g: flat, b: flat)
        let prep = ImagePreprocessor.preprocess(image)
        func look(_ count: Int, contrast: Double) -> PhotoLook {
            let hits = (0 ..< count).map {
                DetectedCell(
                    id: $0, x: 20 + Double($0 % 18) * 20, y: 20 + Double($0 / 18) * 20, radiusPx: 5, diameterUm: 12, areaPx: 78,
                    circularity: 1, solidity: 1, isLive: true, confidence: 1, coreContrast: contrast
                )
            }
            return PhotoLook(hits: hits, luma: flat, prep: prep, maxR: 20, minDiameter: 6, expectedDiameter: 12)
        }
        let floor = 0.85 * 6 / (2 * 0.683)
        XCTAssertTrue(near(look(19, contrast: 0.9).smallest, floor, 1e-9) && look(19, contrast: 0.9).faintest == 0)
        // Without enough cells that stand alone, a cell is taken to be as wide as expected: 0.62 of 12 px across.
        XCTAssertTrue(look(30, contrast: 0.9).typical == 6 && near(look(30, contrast: 0.9).smallest, max(floor, 0.62 * 6), 1e-9))
        XCTAssertTrue(look(30, contrast: 0.9).faintest == 0.14, "0.4 of a contrast of 0.9 is capped")
        XCTAssertTrue(near(look(30, contrast: 0.2).faintest, 0.08, 1e-9))
    }

    /// Close up, plain light lies between the bright middle of a live cell and its dark rim. The cell is still whole, and
    /// a speck as bright as its middle is not a cell.
    func testPhotoLookOutline() {
        let n = 400, flat = [Float](repeating: 1, count: 400 * 400)
        let prep = ImagePreprocessor.preprocess(RGBImageBuffer(width: n, height: n, r: flat, g: flat, b: flat))
        var luma = flat
        let hits = (0 ..< 36).map { i in
            DetectedCell(
                id: i, x: 40 + Double(i % 6) * 60, y: 40 + Double(i / 6) * 60, radiusPx: i % 4 == 0 ? 3 : 7, diameterUm: 12, areaPx: 154,
                circularity: 1, solidity: 1, isLive: true, confidence: 1, coreContrast: 0.4
            )
        }
        let isSpeck = hits.map { $0.id % 4 == 0 }
        for (hit, speck) in zip(hits, isSpeck) {
            for y in Int(hit.y) - 14 ... Int(hit.y) + 14 {
                for x in Int(hit.x) - 14 ... Int(hit.x) + 14 {
                    let d = hypot(Double(x) - hit.x, Double(y) - hit.y)
                    if d <= (speck ? 2.5 : 4) { luma[y * n + x] = 1.4 } else if !speck, d >= 7, d <= 10 { luma[y * n + x] = 0.7 }
                }
            }
        }
        // Whatever the smallest diameter asked for
        for minDiameter in [5.7, 8.6, 11.5] {
            let look = PhotoLook(hits: hits, luma: luma, prep: prep, maxR: 24, minDiameter: minDiameter, expectedDiameter: 13)
            XCTAssertTrue(
                zip(hits, isSpeck).allSatisfy { look.isWholeCell($0) != $1 }, "Minimum \(minDiameter): typical outline \(look.typical)"
            )
        }
    }

    private func audit(_ scenario: AuditScenario) {
        for (passed, message) in scenario.run(size: 0.7) { XCTAssertTrue(passed, message) }
    }
}
