import Foundation
import Testing
@testable import CytoCountCore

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
}
