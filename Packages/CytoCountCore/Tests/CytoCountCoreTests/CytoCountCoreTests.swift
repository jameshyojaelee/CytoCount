import Foundation
import Testing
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
    return result
}

@Suite("CytoCountCore Engine")
struct CytoCountCoreTests {
    @Test("Blank control yields zero false positives and accurate auto-calibration")
    func blankControl() {
        let slide = SyntheticMicrograph.generate(width: 640, height: 640, numLive: 0, numDead: 0, clumpPairs: 0, seed: 101)
        let result = CellDetector.analyze(image: slide.buffer, params: .standard10x)
        #expect(result.cells.count == 0)
        #expect(result.calibration.autoDetected)
        let scaleErr = abs(result.calibration.pxPerMicron - slide.pxPerMicron) / slide.pxPerMicron
        #expect(scaleErr < 0.05)
    }

    @Test("Standard 10x single square achieves high count and viability accuracy")
    func standard10xDetectionAndViability() {
        let slide = SyntheticMicrograph.generate(width: 640, height: 640, numLive: 24, numDead: 8, clumpPairs: 2, seed: 202)
        let result = CellDetector.analyze(image: slide.buffer, params: .standard10x)

        let gtCount = slide.groundTruth.count
        #expect(result.cells.count >= Int(Double(gtCount) * 0.85))
        #expect(result.cells.count <= Int(Double(gtCount) * 1.12))

        let gtLive = slide.groundTruth.filter(\.isLive).count
        let gtViab = 100.0 * Double(gtLive) / Double(gtCount)
        #expect(abs(result.summary.viabilityPercent - gtViab) < 6.0)
        #expect(result.quality.eyepieceVignetteDetected)
    }

    @Test("Zero-count selected squares are included in the mean")
    func zeroCountSquaresIncluded() {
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
        #expect(summary.squaresCounted == 4)
        #expect(abs(summary.meanPerLargeSquare - 10.0) < 0.01)
        #expect(abs(summary.concentrationPerML - 200_000.0) < 1.0)
    }

    @Test("Top/left border inclusion and bottom/right exclusion")
    func inclusionRuleBorders() {
        let cal = GridCalibration(pxPerMicron: 1.0, gridMode: .fullGrid3mm, originX: 50, originY: 50, gridWidthPx: 3000, gridHeightPx: 3000)
        #expect(CountingEngine.mapToSquare(xPx: 50, yPx: 50, calibration: cal) == 0)
        #expect(CountingEngine.mapToSquare(xPx: 1050, yPx: 50, calibration: cal) == 1)
        #expect(CountingEngine.mapToSquare(xPx: 3050, yPx: 500, calibration: cal) == nil)
        #expect(CountingEngine.mapToSquare(xPx: 500, yPx: 3050, calibration: cal) == nil)
    }

    @Test("Seeding calculator and RFC-4180 CSV export")
    func seedingAndCSV() {
        let plan = CountingEngine.seedingPlan(
            concentrationPerML: 2_000_000,
            targetCellsPerWell: 200_000,
            numWells: 6,
            volumePerWellML: 2.0,
            overagePercent: 10,
            useLiveOnly: true,
            viabilityPercent: 90
        )
        #expect(plan.feasible)
        #expect(abs((plan.cellSuspensionML + plan.freshMediaML) - plan.totalFinalVolumeML) < 1e-3)

        let slide = SyntheticMicrograph.generate(width: 480, height: 480, numLive: 8, numDead: 2, clumpPairs: 0, seed: 9)
        let res = CellDetector.analyze(image: slide.buffer, params: .standard10x)
        let csv = ExportFormatter.summaryCSV(result: res, sampleName: "HeLa, P3")
        #expect(csv.contains("\"HeLa, P3\""))
        let detCsv = ExportFormatter.detectionsCSV(cells: res.cells)
        #expect(detCsv.contains("cell_id,x_px,y_px"))
    }

    @Test("Chamber depths and custom depth")
    func chambers() {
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
        #expect(
            ChamberType.allCases.count == depths.count,
            "Every chamber type is covered"
        )
        #expect(
            depths.allSatisfy { raw, depth, factor in
                guard let c = ChamberType(rawValue: raw) else { return false }
                return c.depthMm == depth && c.depthMM == depth && near(concentration(c), 50 * factor * 2)
            },
            "Each chamber has the right raw value, depth and concentration (Makler 1e5, Malassez 5e3, Kova/Countess 3 1e4)"
        )
        #expect(
            near(concentration(.neubauerImproved, customDepth: 0.05), 50 * 2e4 * 2),
            "customDepthMm 0.05 replaces the chamber depth"
        )
        #expect(
            [0, -0.1, .nan, .infinity].allSatisfy { near(concentration(.malassez, customDepth: $0), 50 * 5e3 * 2) },
            "Zero, negative and non-finite customDepthMm are ignored"
        )
    }

    @Test("Center 5x5 counting math")
    func centerMath() {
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
        #expect(
            GridMode(rawValue: "center_5x5_1mm") == .center5x5Subsquares && DetectionParams.center5x5.selectedSquares == [0, 4, 12, 20, 24],
            "5x5 raw value and default squares"
        )
        #expect(
            kept.squaresCounted == 5 && near(kept.meanPerLargeSquare, 4.8, 1e-9) && near(kept.concentrationPerML, 4.8 * 2.5e5 * 2),
            "Mean x 2.5e5 x dilution, with the empty square counted"
        )
        #expect(
            kept.perSquare.count == 25 && kept.perSquare[24].selected && kept.perSquare[24].total == 0 && !kept.perSquare[1].selected,
            "25 squares reported; unselected cells stay out"
        )
        #expect(
            outlier.perSquare.filter(\.isOutlier).map(\.index) == [24] && near(outlier.meanPerLargeSquare, 20, 1e-9),
            "MAD outlier flagged and kept in the 5x5 mean (parity with Python/Web)"
        )
        #expect(
            fromApp == kept,
            "The 3x3 corner default falls back to the 5x5 default"
        )
        #expect(
            custom.squaresCounted == 2 && near(custom.meanPerLargeSquare, 7, 1e-9),
            "Other explicit 5x5 selections are respected"
        )
        #expect(
            square(100, 100) == 0 && square(300, 100) == 1 && square(100, 300) == 5 && square(1099.9, 1099.9) == 24,
            "Top/left borders included, internal borders go right/down"
        )
        #expect(
            square(1100, 500) == nil && square(500, 1100) == nil && square(99.9, 500) == nil,
            "Bottom/right outer borders excluded"
        )
        #expect(
            (1 ..< 5).allSatisfy { CountingEngine.mapToSquare(xPx: 100 + Double($0) * 92, yPx: 100, calibration: fine) == $0 },
            "Exact internal borders survive float rounding"
        )
    }

    @Test("Center 5x5 grid calibration")
    func centerCalibration5x5() {
        let clean = ruledGrid([90, 182, 274, 366, 458, 550])
        let extraLine = ruledGrid([112, 204, 296, 388, 480, 572, 20])
        let manual = ruledGrid([30, 122, 214, 306, 398, 490], manualPxPerMicron: 0.46)
        let outerOnly = ruledGrid([90, 550])
        let small = ruledGrid(Array(stride(from: 90, through: 550, by: 23)))
        #expect(
            clean.autoDetected && near(clean.pxPerMicron, 0.46, 0.005) && near(clean.gridWidthPx, 460, 5),
            "Five 200 um divisions span 1000 um"
        )
        #expect(
            near(clean.originX, 90, 1.5) && near(clean.originY, 90, 1.5),
            "Origin sits on the first ruling line"
        )
        #expect(
            near(extraLine.pxPerMicron, 0.46, 0.005) && near(extraLine.originX, 112, 1.5) && near(extraLine.originY, 112, 1.5),
            "An extra outer line does not shift the grid by a square"
        )
        #expect(
            !manual.autoDetected && near(manual.originX, 30, 1.5) && near(manual.originY, 30, 1.5),
            "A manual scale still finds an off-center grid"
        )
        #expect(
            near(outerOnly.pxPerMicron, 0.46, 0.005) && near(outerOnly.originX, 90, 1.5),
            "Outer 1 mm borders alone calibrate correctly"
        )
        #expect(
            near(small.pxPerMicron, 0.46, 0.005) && near(small.originX, 90, 1.5),
            "50 um rulings calibrate correctly"
        )
    }

    @Test("Replicate pooling")
    func pooling() {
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
        #expect(
            three.replicateCount == 3 && near(three.meanConcentrationPerML, 3e6) && near(three.sdConcentrationPerML, 5e5) && near(three.cvPercent, 16.67, 0.01),
            "Mean, between-photo SD and CV"
        )
        // 180 cells of equal volume: mean +/- 1.96 x mean / sqrt(180)
        #expect(
            near(three.concentrationCI95Low, 3e6 * (1 - 1.96 / 180.0.squareRoot())) && near(three.concentrationCI95High, 3e6 * (1 + 1.96 / 180.0.squareRoot())),
            "Poisson 95% interval matches the pooled count"
        )
        #expect(
            three.pooledLive == 150 && three.pooledDead == 30 && three.pooledTotal == 180 && near(three.viabilityPercent, 83.33, 0.01) && three.outlierIndices.isEmpty,
            "Live, dead and viability pooled from counts"
        )
        #expect(
            mixed.pooledTotal == 150 && mixed.viabilityAvailable && near(mixed.viabilityPercent, 50, 1e-9),
            "Grayscale photos add to the count but not to viability"
        )
        #expect(
            !gray.viabilityAvailable && gray.viabilityPercent == nil && gray.sdConcentrationPerML == nil && gray.cvPercent == nil,
            "Single grayscale photo has no viability, SD or CV"
        )
        #expect(
            flagged.outlierIndices == [4] && near(flagged.meanConcentrationPerML, 16 * 2.5e5),
            "MAD outlier photo flagged but kept in the mean"
        )
        #expect(
            empty.replicateCount == 0 && empty.meanConcentrationPerML == 0 && empty.outlierIndices.isEmpty,
            "Empty input is safe"
        )
    }

    @Test("Bulk CSV and saved-summary compatibility")
    func bulkExport() {
        // The export fixture is a featureless image, which used to crash the detector.
        #expect(exportResult(centerSummary(live: [:])).cells.isEmpty, "Featureless image yields no cells")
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
        #expect(
            csv.hasPrefix("timestamp_utc,sample_name,") && csv.components(separatedBy: "timestamp_utc").count == 2 && csv.hasSuffix("\r\n"),
            "One header, CRLF row endings"
        )
        #expect(
            csv.contains("\r\n1970-01-01T00:00:00Z,\"HeLa, \"\"P3\"\"\",") && csv.contains("Z,\"A\r\nB\","),
            "Commas, quotes and line breaks are escaped"
        )
        #expect(
            csv.contains(",9,1,10,90.00,") && csv.contains(",0.1000,true\r\n"),
            "Color record has viability and nominal depth"
        )
        #expect(
            csv.contains(",10,0,10,,") && csv.hasSuffix(",0.0500,false\r\n"),
            "Grayscale record has blank viability and custom depth"
        )
        #expect(
            single.contains(",10,0,10,,"),
            "Single export also leaves viability blank"
        )
        #expect(
            current == gray && legacy?.viabilityAvailable == true,
            "Summaries saved without viabilityAvailable decode as true"
        )
    }
}
