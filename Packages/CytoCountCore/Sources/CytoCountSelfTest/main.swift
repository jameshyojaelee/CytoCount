import CytoCountCore
import Foundation

private var failures = 0

private func check(_ condition: @autoclosure () -> Bool, _ message: String) {
    if condition() {
        print("  [PASS] \(message)")
    } else {
        print("  [FAIL] \(message)")
        failures += 1
    }
}

print("=== CytoCountCore Swift End-to-End Verification ===")

// 1. Blank Control
do {
    let slide = SyntheticMicrograph.generate(width: 640, height: 640, numLive: 0, numDead: 0, clumpPairs: 0, seed: 101)
    let res = CellDetector.analyze(image: slide.buffer, params: .standard10x)
    let scaleErr = abs(res.calibration.pxPerMicron - slide.pxPerMicron) / slide.pxPerMicron
    check(res.cells.isEmpty, "Blank control yields 0 false positives (got \(res.cells.count))")
    check(res.calibration.autoDetected && scaleErr < 0.05, String(format: "Blank control auto-scale error %.2f%% < 5%%", scaleErr * 100))
}

// 2. Standard 10x Single Square with Live + Dead + Clumps + Eyepiece Vignette
do {
    let slide = SyntheticMicrograph.generate(width: 640, height: 640, numLive: 24, numDead: 8, clumpPairs: 2, seed: 202)
    let res = CellDetector.analyze(image: slide.buffer, params: .standard10x)
    let gtCount = slide.groundTruth.count
    let gtLive = slide.groundTruth.filter(\.isLive).count
    let gtViab = 100.0 * Double(gtLive) / Double(gtCount)
    let totalMs = res.timingsMs["total"] ?? 0
    check(
        res.cells.count >= Int(Double(gtCount) * 0.85) && res.cells.count <= Int(Double(gtCount) * 1.12),
        "Standard 10x count \(res.cells.count) within target of GT \(gtCount) (runtime \(Int(totalMs)) ms)"
    )
    check(
        abs(res.summary.viabilityPercent - gtViab) < 6.0,
        String(format: "Standard 10x viability %.1f%% matches GT %.1f%%", res.summary.viabilityPercent, gtViab)
    )
    check(res.quality.eyepieceVignetteDetected, "Eyepiece vignette detected")
}

// 3. Zero-count squares regression
do {
    let cal = GridCalibration(pxPerMicron: 1.0, gridMode: .fullGrid3mm, originX: 0, originY: 0, gridWidthPx: 3000, gridHeightPx: 3000)
    var cells = (0 ..< 40).map { i in
        DetectedCell(id: i, x: 500, y: 500, radiusPx: 8, diameterUm: 16, areaPx: 200, circularity: 0.95, solidity: 0.95, isLive: true, confidence: 0.95)
    }
    var params = DetectionParams.full3x3
    params.dilutionFactor = 2.0
    params.selectedSquares = [0, 2, 6, 8]
    let summary = CountingEngine.summarize(cells: &cells, calibration: cal, params: params, imageSize: (3000, 3000))
    check(summary.squaresCounted == 4 && abs(summary.meanPerLargeSquare - 10.0) < 0.01, "Zero-count squares included in mean (mean=\(summary.meanPerLargeSquare))")
    check(abs(summary.concentrationPerML - 200_000.0) < 1.0, "Concentration math exact (\(summary.concentrationPerML) cells/mL)")
}

// 4. Inclusion Rules
do {
    let cal = GridCalibration(pxPerMicron: 1.0, gridMode: .fullGrid3mm, originX: 50, originY: 50, gridWidthPx: 3000, gridHeightPx: 3000)
    check(CountingEngine.mapToSquare(xPx: 50, yPx: 50, calibration: cal) == 0, "Top-left origin included in square 0")
    check(CountingEngine.mapToSquare(xPx: 1050, yPx: 50, calibration: cal) == 1, "Internal boundary maps to right/lower square")
    check(CountingEngine.mapToSquare(xPx: 3050, yPx: 500, calibration: cal) == nil, "Right outer border excluded")
    check(CountingEngine.mapToSquare(xPx: 500, yPx: 3050, calibration: cal) == nil, "Bottom outer border excluded")
}

// 5. Seeding & CSV Export
do {
    let plan = CountingEngine.seedingPlan(
        concentrationPerML: 2_000_000, targetCellsPerWell: 200_000, numWells: 6,
        volumePerWellML: 2.0, overagePercent: 10, useLiveOnly: true, viabilityPercent: 90
    )
    check(plan.feasible && abs((plan.cellSuspensionML + plan.freshMediaML) - plan.totalFinalVolumeML) < 1e-3, "Seeding plan volumes balance")

    let slide = SyntheticMicrograph.generate(width: 480, height: 480, numLive: 8, numDead: 2, clumpPairs: 0, seed: 9)
    let res = CellDetector.analyze(image: slide.buffer, params: .standard10x)
    let csv = ExportFormatter.summaryCSV(result: res, sampleName: "HeLa, P3")
    check(csv.contains("\"HeLa, P3\""), "RFC-4180 CSV escaping works")
}

if failures == 0 {
    print("=== ALL SWIFT CORE CHECKS PASSED ===")
    exit(0)
} else {
    print("=== \(failures) CHECK(S) FAILED ===")
    exit(1)
}
