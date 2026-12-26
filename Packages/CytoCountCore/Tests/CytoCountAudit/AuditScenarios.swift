import CoreGraphics
import CytoCountCore
import Foundation

public typealias AuditCheck = (passed: Bool, message: String)

/// Regression checks for the engine audit. The self-test and the unit tests both run them.
public enum AuditScenario: String, CaseIterable {
    case eyepiece, chamberScales, countessDefaults, partialCenterGrid, grayscale, tiltedGrid, tiltedBlank, wideGridRecall
    case estimatedScale, squareStatistics, pooledInterval, colorFringe, tinyImages, imageLoading, csv, savedFiles
    case eyepieceRuling, chamberMixup, focusNoise, smallCells, invalidInput
    case exactIntervals, volumePooling, countRange, stainThresholds, focusScale, zoomedPhoto
    case denseSlide

    /// `size` scales the photos. Unoptimized builds are slow, so the unit tests use smaller ones than the self-test.
    public func run(size: Double = 1) -> [AuditCheck] {
        switch self {
        case .eyepiece: return Self.checkEyepiece()
        case .chamberScales: return Self.checkChamberScales(size)
        case .countessDefaults: return Self.checkCountess()
        case .partialCenterGrid: return Self.checkPartialCenterGrid()
        case .grayscale: return Self.checkGrayscale(size)
        case .tiltedGrid: return Self.checkTiltedGrid(size)
        case .tiltedBlank: return Self.checkTiltedBlank(size)
        case .wideGridRecall: return Self.checkWideGridRecall(size)
        case .estimatedScale: return Self.checkEstimatedScale(size)
        case .squareStatistics: return Self.checkSquareStatistics()
        case .pooledInterval: return Self.checkPooledInterval()
        case .colorFringe: return Self.checkColorFringe(size)
        case .tinyImages: return Self.checkTinyImages()
        case .imageLoading: return Self.checkImageLoading()
        case .csv: return Self.checkCSV()
        case .savedFiles: return Self.checkSavedFiles()
        case .eyepieceRuling: return Self.checkEyepieceRuling()
        case .chamberMixup: return Self.checkChamberMixup()
        case .focusNoise: return Self.checkFocusNoise()
        case .smallCells: return Self.checkSmallCells()
        case .invalidInput: return Self.checkInvalidInput()
        case .exactIntervals: return Self.checkExactIntervals()
        case .volumePooling: return Self.checkVolumePooling()
        case .countRange: return Self.checkCountRange()
        case .stainThresholds: return Self.checkStainThresholds(size)
        case .focusScale: return Self.checkFocusScale(size)
        case .zoomedPhoto: return Self.checkZoomedPhoto()
        case .denseSlide: return Self.checkDenseSlide()
        }
    }

    /// Independent fixtures for optical failure modes. No microscope photos are stored in the package.
    private static func checkEyepiece() -> [AuditCheck] {
        let n = 640
        let mask = [Bool](repeating: true, count: n * n)
        func ruled(_ lines: [Int], triple: [Int] = []) -> [Float] {
            var field = [Float](repeating: 1, count: n * n)
            for p in lines {
                let half = triple.contains(p) ? 7 : 1
                for k in -half ... half {
                    let value: Float = half == 1 || (abs(k) > 1 && abs(k) < 6) ? 1.18 : 0.72
                    for j in 0 ..< n {
                        // The last groove crosses the first without multiplying their brightnesses.
                        field[(p + k) * n + j] = value
                        field[j * n + p + k] = value
                    }
                }
            }
            return field
        }
        func grid(_ field: [Float], mode: GridMode = .singleSquare1mm) -> GridAnalysisResult {
            GridDetector.analyze(
                flatLuma: field, fovMask: mask, width: n, height: n, gridMode: mode, chamberType: .fuchsRosenthal
            )
        }
        func gray(_ field: [Float]) -> RGBImageBuffer {
            let channel = field.map { $0 * 0.75 }
            return RGBImageBuffer(width: n, height: n, r: channel, g: channel, b: channel)
        }
        let bright = grid(ruled((0 ... 16).map { 160 + 20 * $0 }), mode: .fullGrid3mm)
        let bands = grid(ruled([30, 130, 230, 330, 430, 530], triple: [130, 530]))
        let crop = CellDetector.analyze(image: gray(ruled([60, 310, 560])))
        let sharp = CellDetector.analyze(image: gray(ruled([80, 200, 320, 440, 560])))
        var warm = RGBImageBuffer(
            width: n, height: n, r: .init(repeating: 0.9, count: mask.count),
            g: .init(repeating: 0.72, count: mask.count), b: .init(repeating: 0.5, count: mask.count)
        )
        let color = ImagePreprocessor.preprocess(warm)
        for y in 0 ..< n {
            for x in 0 ..< n {
                let i = y * n + x
                let soft = hypot(Double(x - 200), Double(y - 300)) <= 8
                let fiber = abs(x - 350) <= 3 && abs(y - 300) < 60
                let clipped = hypot(Double(x - 450), Double(y - 300)) <= 8
                if soft || fiber || clipped {
                    warm.r[i] *= 0.9
                    warm.g[i] *= 0.94
                    warm.b[i] *= 1.01
                    if clipped { warm.b[i] = 1 }
                }
            }
        }
        let stain = CellDetector.analyze(image: warm, params: DetectionParams(gridMode: .freeFOV, manualPxPerMicron: 1))
        return [
            (bright.calibration.autoDetected && near(bright.calibration.pxPerMicron, 0.08, 0.01),
             "Bright 250 µm lines at 3.125% of the field give the 4x scale"),
            (bands.calibration.originX == 130 && bands.calibration.originY == 130,
             "Triple borders anchor the square despite an earlier fine line"),
            (bands.inpaintedLuma.allSatisfy { abs($0 - 1) < 0.04 },
             "Dark edges, bright channels and nonmultiplicative crossings return to background"),
            (crop.quality.status == .warn && crop.quality.warnings.contains { $0.contains("Ambiguous") },
             "Three lines warn about pitch"),
            (sharp.quality.status == .warn && sharp.quality.warnings.contains { $0.contains("away from rulings") },
             "Sharp lines cannot hide a featureless background"),
            (!color.isGrayscale, "A uniform warm lamp retains color information"),
            (stain.cells.count == 1 && stain.cells.first?.isLive == false && abs((stain.cells.first?.x ?? 0) - 200) < 2,
             "Only the pale blue disk survives the clipped-color and fiber controls"),
        ]
    }

    /// A Fuchs-Rosenthal slide as seen through an eyepiece: thin rulings, slightly bent and tilted, with triple lines
    /// every 1 mm that have dark edges and bright grooves.
    private static func checkEyepieceRuling() -> [AuditCheck] {
        [0.0, 1.8].flatMap { tilt -> [AuditCheck] in
            let blank = CellDetector.analyze(image: bentRuling(tilt: tilt, cells: []), params: fuchs)
            // On the lines and off them: a cell on a ruling is still a cell.
            let planted: [(x: Double, y: Double)] = (0 ..< 36).map { (i: Int) -> (x: Double, y: Double) in
                let col = Double(i % 6)
                let row = Double(i / 6)
                return (x: 330.0 + col * 62.0, y: 340.0 + row * 62.0)
            }
            let cells = CellDetector.analyze(image: bentRuling(tilt: tilt, cells: planted), params: fuchs).cells
            let found = planted.filter { p in cells.contains { hypot($0.x - p.x, $0.y - p.y) < 6 } }.count
            return [
                (
                    abs(blank.calibration.rotationDeg - tilt) < 0.35 && near(blank.calibration.pxPerMicron, 0.5, 0.02),
                    String(format: "Bent rulings at %.1f°: found %.2f°, %.4f px/µm for 0.5", tilt, blank.calibration.rotationDeg, blank.calibration.pxPerMicron)
                ),
                (blank.cells.count <= 1, String(format: "Bent rulings at %.1f°: %d cells on a blank slide", tilt, blank.cells.count)),
                (found >= 34 && cells.count <= 38, String(format: "Bent rulings at %.1f°: %d of 36 cells found, %d in all", tilt, found, cells.count)),
            ]
        }
    }

    private static let fuchs = DetectionParams(chamberType: .fuchsRosenthal)

    private static func bentRuling(tilt: Double, cells: [(x: Double, y: Double)]) -> RGBImageBuffer {
        let n = 1000, scale = 0.5, a = tilt * .pi / 180
        var luma = [Float](repeating: 0.8, count: n * n)
        for y in 0 ..< n {
            for x in 0 ..< n {
                let dx = Double(x) - 499.5, dy = Double(y) - 499.5
                // Pincushion bend of about 4 px at the edge.
                let k = 1 + 1.6e-5 * (dx * dx + dy * dy) / 499.5
                let gx = (cos(a) * dx - sin(a) * dy) * k / scale, gy = (sin(a) * dx + cos(a) * dy) * k / scale
                for v in [gx, gy] where abs(v) < 1030 {
                    let steps = (v / 250).rounded()
                    // Borders at -500 and 500 µm, so that one whole square is in the middle.
                    let isBorder = Int(steps) % 4 == 2 || Int(steps) % 4 == -2
                    for line in isBorder ? [-22.0, 0, 22] : [0.0] {
                        let d = abs(v - steps * 250 - line) * scale
                        if d < 1.2 { luma[y * n + x] *= 0.74 } else if d < 2.6 { luma[y * n + x] *= 1.06 }
                    }
                }
            }
        }
        for cell in cells {
            for y in Int(cell.y) - 12 ... Int(cell.y) + 12 {
                for x in Int(cell.x) - 12 ... Int(cell.x) + 12 {
                    let d = hypot(Double(x) - cell.x, Double(y) - cell.y) / 4.5
                    luma[y * n + x] *= Float(1 + exp(-pow(d / 0.56, 2)) * 0.3 - exp(-pow((d - 1) / 0.25, 2)) * 0.38)
                }
            }
        }
        luma = FloatImageOps.gaussianBlur(luma, width: n, height: n, sigma: 0.7)
        return RGBImageBuffer(width: n, height: n, r: luma.map { min(1, $0) }, g: luma.map { min(1, $0 * 1.01) }, b: luma.map { min(1, $0 * 0.98) })
    }

    private static func checkChamberMixup() -> [AuditCheck] {
        let image = bentRuling(tilt: 1.8, cells: [])
        let wrong = CellDetector.analyze(image: image), right = CellDetector.analyze(image: image, params: fuchs)
        let corner = CellDetector.analyze(image: neubauer(centerX: 2350, centerY: 2350))
        let side = CellDetector.analyze(image: neubauer(centerX: 1500, centerY: 500))
        return [
            (
                near(wrong.calibration.pxPerMicron, right.calibration.pxPerMicron, 1e-6) && !wrong.calibration.isPartialGrid,
                String(format: "The default chamber reads a Fuchs-Rosenthal slide at the same scale (%.4f)", wrong.calibration.pxPerMicron)
            ),
            (
                wrong.quality.status != .pass && wrong.quality.warnings.contains { $0.contains("Check the chamber type") }
                    && !right.quality.warnings.contains { $0.contains("Check the chamber type") },
                "A ruling that does not belong to the selected chamber is a warning"
            ),
            (
                near(corner.calibration.pxPerMicron, 0.72, 0.01) && !corner.quality.warnings.contains { $0.contains("Check the chamber type") }
                    && !corner.quality.warnings.contains { $0.contains("Ambiguous") },
                String(format: "The corner square of a Neubauer slide raises no chamber warning (scale %.4f)", corner.calibration.pxPerMicron)
            ),
            (
                side.quality.status != .pass && side.quality.warnings.contains { $0.contains("Ambiguous") },
                "Squares of 0.20 by 0.25 mm next to it make the scale uncertain, which is a warning"
            ),
        ]
    }

    /// Photo of an improved Neubauer slide around a point in µm: corner squares ruled every 250 µm, 200 µm along one axis in
    /// the squares between them, 50 µm in the center, and triple lines at every 1 mm.
    private static func neubauer(centerX: Double, centerY: Double) -> RGBImageBuffer {
        let n = 1000, scale = 0.72, a = 2.5 * Double.pi / 180
        func isLine(_ v: Double, across: Double) -> Bool {
            func near(_ pitch: Double, _ shift: Double = 0) -> Bool {
                abs(v - shift - ((v - shift) / pitch).rounded() * pitch) < 1.7
            }
            if near(1000) || near(1000, 22) || near(1000, -22) { return true }
            guard v > 1000, v < 2000 else { return near(250) }
            return near(across > 1000 && across < 2000 ? 50 : 200)
        }
        var luma = [Float](repeating: 0.82, count: n * n)
        var state: UInt64 = 5
        for y in 0 ..< n {
            for x in 0 ..< n {
                let dx = (Double(x) - 500) / scale, dy = (Double(y) - 500) / scale
                let gx = cos(a) * dx - sin(a) * dy + centerX, gy = sin(a) * dx + cos(a) * dy + centerY
                let isOnGrid = min(gx, gy) > -25 && max(gx, gy) < 3025
                if isOnGrid, isLine(gx, across: gy) || isLine(gy, across: gx) { luma[y * n + x] *= 0.75 }
                state = state &* 6_364_136_223_846_793_005 &+ 1_442_695_040_888_963_407
                luma[y * n + x] += (Float(state >> 40) / Float(1 << 24) - 0.5) * 0.02
            }
        }
        return RGBImageBuffer(width: n, height: n, r: luma, g: luma, b: luma.map { $0 * 0.98 })
    }

    private static func checkFocusNoise() -> [AuditCheck] {
        let ruling = DrawnSlide.ruling(250, 4)
        let sharp = DrawnSlide(linesX: ruling, linesY: ruling, cells: spread(49, x0: 0, y0: 0, side: 1000), noise: 0.02).image()
        func blurred(_ plane: [Float]) -> [Float] {
            let soft = FloatImageOps.gaussianBlur(plane, width: 1000, height: 1000, sigma: 3)
            var state: UInt64 = 3
            return soft.map {
                state = state &* 6_364_136_223_846_793_005 &+ 1_442_695_040_888_963_407
                return $0 + (Float(state >> 40) / Float(1 << 24) - 0.5) * 0.1
            }
        }
        var soft = sharp
        (soft.r, soft.g, soft.b) = (blurred(soft.r), blurred(soft.g), blurred(soft.b))
        let focused = CellDetector.analyze(image: sharp).quality, defocused = CellDetector.analyze(image: soft).quality
        // Far out of focus, live cells turn into dark bodies with a bright halo.
        var inverted = RGBImageBuffer(
            width: 640, height: 640, r: .init(repeating: 0.8, count: 640 * 640), g: .init(repeating: 0.8, count: 640 * 640),
            b: .init(repeating: 0.79, count: 640 * 640)
        )
        for i in 0 ..< 25 {
            let cx = 70 + (i % 5) * 120, cy = 70 + (i / 5) * 120
            for y in cy - 24 ... cy + 24 {
                for x in cx - 24 ... cx + 24 {
                    let d = hypot(Double(x - cx), Double(y - cy)) / 8
                    let f = Float(1 - exp(-pow(d / 0.8, 4)) * 0.3 + exp(-pow((d - 1.4) / 0.3, 2)) * 0.14)
                    inverted.r[y * 640 + x] *= f
                    inverted.g[y * 640 + x] *= f
                    inverted.b[y * 640 + x] *= f
                }
            }
        }
        let halo = CellDetector.analyze(image: inverted, params: DetectionParams(gridMode: .freeFOV, manualPxPerMicron: 1)).quality
        return [
            (defocused.status != .pass && defocused.focusScore < 25 && defocused.focusScore < 0.4 * focused.focusScore,
             "Noise does not hide a blurred photo: \(defocused.focusScore) against \(focused.focusScore)"),
            (halo.status != .pass && halo.warnings.contains { $0.contains("bright halo") }, "Dark cells with a bright halo are a warning"),
        ]
    }

    private static func checkSmallCells() -> [AuditCheck] {
        func analyze(_ scale: Double) -> QualityMetrics {
            var slide = DrawnSlide(width: 1000, height: 1000, pxPerUm: scale, anchor: (60, 60))
            slide.linesX = DrawnSlide.ruling(250, scale < 0.5 ? 12 : 4)
            slide.linesY = slide.linesX
            return CellDetector.analyze(
                image: slide.image(), params: DetectionParams(gridMode: scale < 0.5 ? .fullGrid3mm : .singleSquare1mm)
            ).quality
        }
        let wide = analyze(0.28), close = analyze(0.72)
        return [
            (wide.status != .pass && wide.warnings.contains { $0.contains("very small") }, "Cells under 7 px are a warning"),
            (!close.warnings.contains { $0.contains("very small") }, "Cells of the usual size are not"),
        ]
    }

    private static func checkInvalidInput() -> [AuditCheck] {
        let ruling = DrawnSlide.ruling(250, 4)
        let slide = DrawnSlide(
            width: 400, height: 400, pxPerUm: 0.3, anchor: (50, 50), linesX: ruling, linesY: ruling,
            cells: spread(9, x0: 0, y0: 0, side: 1000)
        ).image()
        let values = [Double.nan, .infinity, -.infinity, 0, -2, 1e308, 1e-308]
        var cases: [(String, DetectionParams)] = []
        for v in values {
            cases += [
                ("dilution \(v)", DetectionParams(dilutionFactor: v)), ("depth \(v)", DetectionParams(customDepthMm: v)),
                ("dilution and depth \(v)", DetectionParams(dilutionFactor: v, customDepthMm: v)),
                ("smallest cell \(v)", DetectionParams(minCellDiameterUm: v)), ("largest cell \(v)", DetectionParams(maxCellDiameterUm: v)),
                ("sensitivity \(v)", DetectionParams(sensitivity: v)), ("scale \(v)", DetectionParams(manualPxPerMicron: v)),
            ]
        }
        cases += [
            ("huge cells", DetectionParams(minCellDiameterUm: 500, maxCellDiameterUm: 2000)),
            ("inverted sizes", DetectionParams(minCellDiameterUm: 40, maxCellDiameterUm: 10)),
            ("scale 1000", DetectionParams(manualPxPerMicron: 1000)), ("scale 1e-5", DetectionParams(manualPxPerMicron: 1e-5)),
            ("size 0", DetectionParams(maxProcessingDim: 0)), ("size -5", DetectionParams(maxProcessingDim: -5)),
        ]
        let failed = cases.filter { _, params in
            let r = CellDetector.analyze(image: slide, params: params)
            let encoder = JSONEncoder() // throws on NaN and infinity
            let saved: [Data?] = [
                try? encoder.encode(r.params), try? encoder.encode(r.summary), try? encoder.encode(r.calibration),
                try? encoder.encode(r.quality), try? encoder.encode(r.cells),
            ]
            return saved.contains(nil) || !r.summary.concentrationPerML.isFinite || !r.summary.concentrationCI95High.isFinite
        }.map(\.0)
        let nan = CellDetector.analyze(image: slide, params: DetectionParams(dilutionFactor: .nan))
        let one = CellDetector.analyze(image: slide, params: DetectionParams(dilutionFactor: 1))
        let plan = CountingEngine.seedingPlan(concentrationPerML: .infinity, targetCellsPerWell: .nan, volumePerWellML: .infinity)
        return [
            (failed.isEmpty, "Results of \(cases.count) invalid settings can be saved \(failed)"),
            (
                nan.summary.concentrationPerML == one.summary.concentrationPerML && nan.summary.dilutionFactor == 1
                    && nan.summary.warnings.contains { $0.contains("dilution factor") },
                "An unusable dilution counts as 1, with a warning"
            ),
            (
                [plan.totalCellsNeeded, plan.totalFinalVolumeML, plan.cellSuspensionML, plan.freshMediaML].allSatisfy(\.isFinite),
                "A seeding plan never holds NaN or infinity"
            ),
        ]
    }

    // MARK: Helpers

    private static func near(_ a: Double, _ b: Double, _ relative: Double) -> Bool { abs(a - b) <= abs(b) * relative }

    /// Evenly spread cells inside a rectangle in µm, kept clear of 250 µm lines.
    private static func spread(_ n: Int, x0: Double, y0: Double, side: Double, dead: Int = 0, radius: Double = 7.5) -> [DrawnSlide.Cell] {
        let perRow = Int(Double(n).squareRoot().rounded(.up))
        return (0 ..< n).map { i in
            func place(_ k: Int) -> Double {
                let v = (Double(k) + 0.5) / Double(perRow) * side
                let line = (v / 250).rounded() * 250
                return abs(v - line) < 25 ? line + 25 : v
            }
            return DrawnSlide.Cell(x: x0 + place(i % perRow), y: y0 + place(i / perRow), radiusUm: radius, isLive: i >= dead)
        }
    }

    private static func cells(_ count: Int, x: Double, y: Double, dead: Int = 0) -> [DetectedCell] {
        (0 ..< count).map {
            DetectedCell(
                id: $0, x: x, y: y, radiusPx: 6, diameterUm: 12, areaPx: 113, circularity: 1, solidity: 1,
                isLive: $0 >= dead, confidence: 1, saturation: 0.1, value: 0.8
            )
        }
    }

    /// Summary of a 3×3 grid at 1 px/µm with the given live and dead cells per square.
    private static func wideSummary(
        _ counts: [Int: (live: Int, dead: Int)], coverages: [Double] = [], picked: [Int] = [0, 2, 6, 8]
    ) -> CountSummary {
        let cal = GridCalibration(
            pxPerMicron: 1, gridMode: .fullGrid3mm, originX: 0, originY: 0, gridWidthPx: 3000, gridHeightPx: 3000,
            autoDetected: true, squareCoverages: coverages
        )
        var list = counts.flatMap { sq, n in
            cells(n.live + n.dead, x: Double(sq % 3) * 1000 + 500, y: Double(sq / 3) * 1000 + 500, dead: n.dead)
        }
        var params = DetectionParams.full3x3
        params.dilutionFactor = 1
        params.selectedSquares = picked
        return CountingEngine.summarize(cells: &list, calibration: cal, params: params, imageSize: (3000, 3000))
    }

    // MARK: Calibration

    private static func checkChamberScales(_ size: Double) -> [AuditCheck] {
        typealias Slide = DrawnSlide
        let malassezShort = Slide.ruling(200, 5), quarter = Slide.ruling(250, 4)
        let cases: [(String, ChamberType, GridMode, Double, [Double], [Double])] = [
            ("Neubauer 250 µm", .neubauerImproved, .singleSquare1mm, 0.72, quarter, quarter),
            ("Neubauer 200 µm", .neubauerImproved, .singleSquare1mm, 0.72, Slide.ruling(200, 5), Slide.ruling(200, 5)),
            ("Neubauer 50 µm", .neubauerImproved, .singleSquare1mm, 0.72, Slide.ruling(50, 20), Slide.ruling(50, 20)),
            ("Neubauer 200 µm, 5x5 mode", .neubauerImproved, .center5x5Subsquares, 0.72, Slide.ruling(200, 5), Slide.ruling(200, 5)),
            ("Neubauer 50 µm, 5x5 mode", .neubauerImproved, .center5x5Subsquares, 0.72, Slide.ruling(50, 20), Slide.ruling(50, 20)),
            ("Makler", .makler, .singleSquare1mm, 0.72, Slide.ruling(100, 10), Slide.ruling(100, 10)),
            ("Makler, 5x5 mode", .makler, .center5x5Subsquares, 0.72, Slide.ruling(100, 10), Slide.ruling(100, 10)),
            ("KOVA", .kova, .singleSquare1mm, 0.72, Slide.ruling(1000 / 3, 3), Slide.ruling(1000 / 3, 3)),
            ("KOVA, 3x3 mode", .kova, .fullGrid3mm, 0.28, Slide.ruling(1000 / 3, 9), Slide.ruling(1000 / 3, 9)),
            ("Malassez", .malassez, .singleSquare1mm, 0.72, quarter, malassezShort),
            ("Malassez turned", .malassez, .singleSquare1mm, 0.72, malassezShort, quarter),
            ("Malassez, 3x3 mode", .malassez, .fullGrid3mm, 0.28, Slide.ruling(250, 12), Slide.ruling(200, 15)),
            ("Bürker", .burker, .singleSquare1mm, 0.72, Slide.doubleRuling(4), Slide.doubleRuling(4)),
            ("Bürker-Türk", .burkerTurk, .singleSquare1mm, 0.62, Slide.doubleRuling(4), Slide.doubleRuling(4)),
            ("Bürker-Türk, 5x5 mode", .burkerTurk, .center5x5Subsquares, 0.72, Slide.ruling(200, 5), Slide.ruling(200, 5)),
            ("Bürker, 3x3 mode", .burker, .fullGrid3mm, 0.28, Slide.doubleRuling(12), Slide.doubleRuling(12)),
            ("Bürker, 5x5 mode", .burker, .center5x5Subsquares, 0.72, Slide.doubleRuling(4), Slide.doubleRuling(4)),
            ("Bürker with single lines", .burker, .singleSquare1mm, 0.72, quarter, quarter),
            ("Fuchs-Rosenthal", .fuchsRosenthal, .singleSquare1mm, 0.72, quarter, quarter),
        ]
        // The left border lies 10 px outside the photo, so the first visible line is the second one of the grid.
        let clipped = Slide(pxPerUm: 0.3, anchor: (-10, 60), linesX: Slide.ruling(250, 12), linesY: Slide.ruling(250, 12))
            .resized(size).calibration(.fullGrid3mm, .neubauerImproved)
        let edge: AuditCheck = (
            abs(clipped.originX + 10 * size) < 4 && abs(clipped.originY - 60 * size) < 4,
            "3x3 grid just past the photo edge starts at \(clipped.originX) px"
        )
        return [edge] + cases.map { name, chamber, mode, scale, xs, ys in
            let slide = Slide(pxPerUm: scale, anchor: (95, 60), linesX: xs, linesY: ys).resized(size)
            let cal = slide.calibration(mode, chamber)
            let isPlaced = abs(cal.originX - 95 * size) < 4 && abs(cal.originY - 60 * size) < 4
            return (
                cal.autoDetected && !cal.isPartialGrid && near(cal.pxPerMicron, scale * size, 0.01) && isPlaced,
                String(format: "%@: %.4f px/µm for %.4f, origin (%.0f, %.0f)", name, cal.pxPerMicron, scale * size, cal.originX, cal.originY)
            )
        }
    }

    private static func checkCountess() -> [AuditCheck] {
        let blank = [Float](repeating: 0.8, count: 648 * 486)
        let image = RGBImageBuffer(width: 648, height: 486, r: blank, g: blank, b: blank)
        let auto = CellDetector.analyze(image: image, params: DetectionParams(chamberType: .countess3))
        let manual = CellDetector.analyze(image: image, params: DetectionParams(chamberType: .countess3, manualPxPerMicron: 0.5))
        let square = [Float](repeating: 0.8, count: 600 * 600)
        let crop = CellDetector.analyze(
            image: RGBImageBuffer(width: 600, height: 600, r: square, g: square, b: square),
            params: DetectionParams(chamberType: .countess3)
        )
        return [
            (
                auto.params.gridMode == .freeFOV && near(auto.calibration.pxPerMicron, 1.1481 * 648 / 2592, 1e-4),
                "Countess 3 uses the whole photo at the instrument scale, adjusted for the photo size"
            ),
            (near(auto.summary.countedAreaMm2, 3.823, 0.001) && !auto.scaleEstimated, "Countess 3 counts 3.823 mm²"),
            (manual.calibration.pxPerMicron == 0.5 && manual.params.gridMode == .singleSquare1mm, "An entered scale wins"),
            (
                near(crop.calibration.pxPerMicron, 1.1481, 1e-4) && crop.calibration.rotationDeg == 0,
                "A cropped Countess photo keeps the scale of the instrument"
            ),
        ]
    }

    private static func checkEstimatedScale(_ size: Double) -> [AuditCheck] {
        var slide = DrawnSlide(width: 640, height: 640, cells: spread(16, x0: 0, y0: 0, side: 700), noise: 0.01)
        slide.anchor = (60, 60)
        let image = slide.resized(size).image()
        let guessed = CellDetector.analyze(image: image)
        let free = CellDetector.analyze(image: image, params: DetectionParams(gridMode: .freeFOV))
        let manual = CellDetector.analyze(image: image, params: DetectionParams(manualPxPerMicron: 0.72 * size))
        return [
            (
                guessed.scaleEstimated && guessed.quality.status == .fail
                    && guessed.quality.warnings.contains { $0.contains("scale is estimated") },
                "A ruled mode without a detected grid fails QC with a warning"
            ),
            (free.scaleEstimated && free.quality.status == .warn, "A guessed scale for the whole field of view is a warning"),
            (!manual.scaleEstimated && manual.quality.status == .pass, "An entered scale passes"),
        ]
    }

    private static func checkTiltedGrid(_ size: Double) -> [AuditCheck] {
        var out: [AuditCheck] = []
        // Off-center, with all cells in one corner square: a wrong direction or center of rotation moves them out.
        for tilt in [-3.0, 3.0] {
            var slide = DrawnSlide(width: 1100, height: 1000, pxPerUm: 0.26, anchor: (90, 140), tiltDeg: tilt)
            slide.linesX = DrawnSlide.ruling(250, 12)
            slide.linesY = slide.linesX
            let planted = [0: 36, 2: 16, 6: 9, 8: 25]
            var placed: [DetectedCell] = []
            for (sq, n) in planted {
                for cell in spread(n, x0: Double(sq % 3) * 1000, y0: Double(sq / 3) * 1000, side: 1000) {
                    let p = slide.photo(cell.x, cell.y)
                    placed += cells(1, x: p.x, y: p.y)
                }
            }
            let cal = slide.calibration(.fullGrid3mm, .neubauerImproved)
            let s = CountingEngine.summarize(cells: &placed, calibration: cal, params: .full3x3, imageSize: (1100, 1000))
            let found = planted.mapValues { _ in 0 }.merging(s.perSquare.filter(\.selected).map { ($0.index, $0.total) }) { $1 }
            let corner = slide.photo(0, 0), drawn = cal.imagePoint(gridX: cal.originX, y: cal.originY)
            out.append((
                abs(cal.rotationDeg - tilt) <= 0.25 && near(cal.pxPerMicron, 0.26, 0.01) && cal.autoDetected,
                String(format: "%+.0f° tilt: found %+.2f°, %.4f px/µm for 0.2600", tilt, cal.rotationDeg, cal.pxPerMicron)
            ))
            out.append((found == planted, String(format: "%+.0f° tilt: every cell is counted in its own square", tilt)))
            out.append((
                hypot(corner.x - drawn.x, corner.y - drawn.y) < 5,
                String(format: "%+.0f° tilt: grid corner within 5 px", tilt)
            ))
            let there = cal.gridPoint(imageX: 321, y: 654), back = cal.imagePoint(gridX: there.x, y: there.y)
            out.append((hypot(back.x - 321, back.y - 654) < 1e-6, "Tilt conversions undo each other"))
        }
        var slide = DrawnSlide(tiltDeg: 2, linesX: DrawnSlide.ruling(250, 4), linesY: DrawnSlide.ruling(250, 4), noise: 0.01)
        slide.anchor = (150, 170)
        slide.cells = spread(49, x0: 0, y0: 0, side: 1000, dead: 14)
        let res = CellDetector.analyze(image: slide.resized(size).image())
        out.append((
            abs(res.summary.includedTotal - 49) <= 2 && abs(res.summary.viabilityPercent - 100 * 35 / 49) < 4 && res.quality.status == .pass,
            "2° tilt: \(res.summary.includedTotal) of 49 cells counted, viability \(res.summary.viabilityPercent)%"
        ))
        return out
    }

    private static func checkTiltedBlank(_ size: Double) -> [AuditCheck] {
        [-5.0, -2, -0.5, 0, 0.5, 2, 5].map { tilt in
            var slide = DrawnSlide(anchor: (150, 150), tiltDeg: tilt, noise: 0.01)
            slide.linesX = DrawnSlide.ruling(250, 4)
            slide.linesY = slide.linesX
            let res = CellDetector.analyze(image: slide.resized(size).image())
            return (
                res.cells.isEmpty && res.calibration.autoDetected && near(res.calibration.pxPerMicron, 0.72 * size, 0.01),
                "Blank slide at \(tilt)°: \(res.cells.count) cells"
            )
        }
    }

    // MARK: Detection

    private static func checkWideGridRecall(_ size: Double) -> [AuditCheck] {
        // 4x objective: 3×3 mm across a 2400 px photo, 13 µm cells.
        var slide = DrawnSlide(width: 2400, height: 2400, pxPerUm: 0.68, anchor: (180, 180))
        slide.linesX = DrawnSlide.ruling(250, 12)
        slide.linesY = slide.linesX
        slide.cells = [0, 2, 4, 6, 8].flatMap {
            spread(49, x0: Double($0 % 3) * 1000, y0: Double($0 / 3) * 1000, side: 1000, dead: 10, radius: 6.5)
        }
        // The app sets the grid mode but not the preset, so the size limit must follow the mode.
        let params = DetectionParams(gridMode: .fullGrid3mm)
        let res = CellDetector.analyze(image: slide.resized(size).image(), params: params)
        let live = res.cells.filter(\.isLive)
        let diameter = live.map(\.diameterUm).sorted()
        return [
            (abs(res.cells.count - 245) <= 12, "4x photo: \(res.cells.count) of 245 cells found"),
            (abs(live.count - 195) <= 10, "4x photo: \(live.count) of 195 live cells"),
            (!diameter.isEmpty && near(diameter[diameter.count / 2], 13, 0.12), "4x photo: live cells measure about 13 µm"),
            (live.allSatisfy { ($0.outerRadiusPx ?? 0) > $0.radiusPx }, "Live cells have an outer radius"),
            (
                params.effectiveMaxProcessingDim == 2048 && DetectionParams().effectiveMaxProcessingDim == 1280
                    && DetectionParams(gridMode: .fullGrid3mm, maxProcessingDim: 800).effectiveMaxProcessingDim == 800,
                "Analysis size: 1280 px, 2048 px for 3x3 grids, and a lower limit is respected"
            ),
        ]
    }

    private static func checkColorFringe(_ size: Double) -> [AuditCheck] {
        let ruling = DrawnSlide.ruling(250, 4)
        var slide = DrawnSlide(linesX: ruling, linesY: ruling)
        // Touching live pairs, whose shared rim turns blue in a photo with color fringes
        slide.cells = spread(25, x0: 0, y0: 0, side: 1000).flatMap { cell in
            [cell, DrawnSlide.Cell(x: cell.x + 15.5, y: cell.y)]
        }
        slide.fringePx = 2
        let fringed = CellDetector.analyze(image: slide.resized(size).image())
        slide.fringePx = 0
        for i in stride(from: 1, to: slide.cells.count, by: 2) { slide.cells[i].isLive = false }
        let pairs = CellDetector.analyze(image: slide.resized(size).image())
        let dead = fringed.cells.filter { !$0.isLive }.count, live = fringed.cells.count - dead
        let stained = pairs.cells.filter { !$0.isLive }.count
        return [
            (dead <= 1 && live >= 46, "Color fringes between 50 live cells: \(dead) called dead, \(live) live"),
            (stained >= 23 && pairs.cells.count - stained >= 23, "Live and dead cells that touch: \(stained) of 25 dead found"),
        ]
    }

    private static func checkGrayscale(_ size: Double) -> [AuditCheck] {
        let ruling = DrawnSlide.ruling(250, 4)
        func analyze(_ background: (Float, Float, Float), dead: Int, mono: Bool, noise: Float = 0) -> AnalysisResult {
            var slide = DrawnSlide(linesX: ruling, linesY: ruling, cells: spread(25, x0: 0, y0: 0, side: 1000, dead: dead))
            slide.background = background
            slide.isBlackAndWhite = mono
            slide.noise = noise
            return CellDetector.analyze(image: slide.resized(size).image())
        }
        let gray = analyze((0.84, 0.84, 0.84), dead: 8, mono: true)
        let green = analyze((0.3, 0.95, 0.35), dead: 8, mono: true)
        let filter = analyze((0.02, 0.95, 0.02), dead: 8, mono: true, noise: 0.01)
        let warm = analyze((0.86, 0.83, 0.75), dead: 0, mono: false)
        let neutral = analyze((0.83, 0.83, 0.83), dead: 1, mono: false)
        let strongLamp = analyze((0.90, 0.74, 0.50), dead: 0, mono: false, noise: 0.012)
        let csv = ExportFormatter.detectionsCSV(cells: gray.cells, viabilityAvailable: gray.viabilityAvailable)
        let labels = csv.split(separator: "\n").dropFirst().map { $0.split(separator: ",", omittingEmptySubsequences: false)[8] }
        var again = gray.cells
        let recount = CountingEngine.summarize(
            cells: &again, calibration: gray.calibration, params: gray.params, imageSize: (gray.imageWidth, gray.imageHeight)
        )
        return [
            (
                !gray.viabilityAvailable && !gray.summary.viabilityAvailable && gray.cells.count >= 20
                    && gray.summary.warnings.contains { $0.contains("Viability unavailable") },
                "Black-and-white photo: \(gray.cells.count) cells, viability unavailable"
            ),
            (!green.viabilityAvailable, "Green-tinted black-and-white photo: viability unavailable"),
            (!filter.viabilityAvailable, "Photo through a green filter: viability unavailable"),
            (warm.viabilityAvailable && warm.summary.viabilityPercent == 100, "Warm lamp, all cells live: viability 100%"),
            (strongLamp.viabilityAvailable, "Orange lamp with color noise: viability available"),
            (
                neutral.viabilityAvailable && neutral.cells.filter { !$0.isLive }.count == 1,
                "Neutral background with a single dead cell: viability available"
            ),
            (!labels.isEmpty && labels.allSatisfy(\.isEmpty), "Black-and-white photo: blank labels in the detections CSV"),
            (!recount.viabilityAvailable, "A recount without the photo keeps viability unavailable"),
        ]
    }

    private static func checkTinyImages() -> [AuditCheck] {
        [(1, 1), (5, 5), (15, 15), (16, 16), (17, 40), (8, 200), (200, 8), (3000, 9)].map { w, h in
            let flat = [Float](repeating: 0.8, count: w * h)
            let image = RGBImageBuffer(width: w, height: h, r: flat, g: flat, b: flat)
            let all = GridMode.allCases.map { CellDetector.analyze(image: image, params: DetectionParams(gridMode: $0)) }
            return (
                all.allSatisfy { $0.cells.isEmpty && $0.quality.status == .fail && $0.summary.concentrationPerML == 0 },
                "\(w)x\(h) px photo fails QC without crashing"
            )
        }
    }

    private static func checkImageLoading() -> [AuditCheck] {
        let ruling = DrawnSlide.ruling(250, 4)
        var slide = DrawnSlide(width: 3000, height: 2700, pxPerUm: 2.0, anchor: (520, 380), linesX: ruling, linesY: ruling)
        slide.cells = spread(25, x0: 0, y0: 0, side: 1000, dead: 5)
        let photo = slide.image()
        guard let cg = photo.makeCGImage(), let small = RGBImageBuffer(cgImage: cg),
              let full = RGBImageBuffer(cgImage: cg, maxDimension: 3000)
        else { return [(false, "CGImage conversion")] }
        let res = CellDetector.analyze(image: small)
        let matched = slide.cells.filter { cell in
            let p = slide.photo(cell.x, cell.y)
            return res.cells.contains { hypot($0.x - p.x, $0.y - p.y) < 8 }
        }.count
        let i = 1234 * 3000 + 567
        return [
            (
                small.width == 2048 && small.height == 1843 && small.sourceWidth == 3000 && small.sourceHeight == 2700,
                "A large photo is loaded at no more than 2048 px"
            ),
            (
                res.imageWidth == 3000 && res.imageHeight == 2700 && near(res.calibration.pxPerMicron, 2.0, 0.01) && matched >= 24,
                "Results stay in photo pixels (\(matched) of 25 cells in place)"
            ),
            (abs(full.g[i] - photo.g[i]) < 0.02, "Channels and rows keep their order"),
        ]
    }

    // MARK: Counting

    private static func checkPartialCenterGrid() -> [AuditCheck] {
        // 4 × 5 small squares of 0.04 mm² with 40 cells: 40 / 0.8 mm² = 50 per mm², so 50 × 1e4 × 2 cells/mL.
        func summary(_ mode: GridMode) -> CountSummary {
            let cal = GridCalibration(
                pxPerMicron: 1, gridMode: mode, originX: 0, originY: 0, gridWidthPx: 1000, gridHeightPx: 1000,
                autoDetected: true, isPartialGrid: true, subGridRows: 4, subGridCols: 5, subSquareAreaMm2: 0.04,
                subSquareStepX: 200, subSquareStepY: 200
            )
            var list = (0 ..< 20).flatMap { cells(2, x: Double($0 % 5) * 200 + 100, y: Double($0 / 5) * 200 + 100) }
            return CountingEngine.summarize(
                cells: &list, calibration: cal, params: DetectionParams(gridMode: mode), imageSize: (1000, 800)
            )
        }
        let center = summary(.center5x5Subsquares), single = summary(.singleSquare1mm)
        return [
            (near(center.concentrationPerML, 1e6, 1e-9), "Partial 5x5 grid: \(center.concentrationPerML) cells/mL for 1000000"),
            (center.concentrationPerML == single.concentrationPerML, "Same result as in 1x1 mm mode"),
            (
                center.meanPerLargeSquare == 50 && center.densityStatus == "optimal" && center.squaresCounted == 20
                    && near(center.countedAreaMm2, 0.8, 1e-9),
                "Partial 5x5 grid: density is judged per mm²"
            ),
        ]
    }

    private static func checkSquareStatistics() -> [AuditCheck] {
        let wild = wideSummary([0: (50, 0), 2: (50, 0), 6: (50, 0), 8: (0, 500)])
        let calm = wideSummary([0: (50, 0), 2: (51, 0), 6: (52, 0), 8: (56, 0)])
        let edge = wideSummary([0: (47, 0), 2: (47, 0), 6: (47, 0), 8: (47, 0)], coverages: [0.94, 1, 0.94, 1, 1, 1, 0.94, 1, 0.94])
        let none = wideSummary([:])
        func center(_ perSquare: Int) -> CountSummary {
            let cal = GridCalibration(
                pxPerMicron: 1, gridMode: .center5x5Subsquares, originX: 0, originY: 0, gridWidthPx: 1000, gridHeightPx: 1000,
                autoDetected: true
            )
            var list = [0, 4, 12, 20, 24].flatMap { cells(perSquare, x: Double($0 % 5) * 200 + 100, y: Double($0 / 5) * 200 + 100) }
            return CountingEngine.summarize(cells: &list, calibration: cal, params: .center5x5, imageSize: (1000, 1000))
        }
        return [
            (
                wild.perSquare.filter(\.isOutlier).map(\.index) == [8] && wild.squaresCounted == 4 && wild.includedTotal == 650,
                "[50, 50, 50, 500]: the outlier is flagged and still counted"
            ),
            (
                near(wild.concentrationPerML, 650.0 / 4 * 1e4, 1e-9) && near(wild.viabilityPercent, 100 * 150 / 650, 1e-3)
                    && near(wild.poissonCVPercent, 100 / 650.0.squareRoot(), 1e-2)
                    && near(wild.concentrationCI95High, 701.9482069 / 4 * 1e4, 1e-6),
                "Concentration, viability, CV and interval use the same 650 cells"
            ),
            (!calm.perSquare.contains(where: \.isOutlier), "[50, 51, 52, 56]: no outlier"),
            (
                near(edge.countedAreaMm2, 3.76, 1e-9) && near(edge.concentrationPerML, 50 * 1e4, 1e-9),
                "Squares that are 94% visible count as 0.94 mm²"
            ),
            (
                none.concentrationPerML == 0 && none.concentrationCI95Low == 0 && none.poissonCVPercent == 0
                    && near(none.concentrationCI95High, 3.688879 / 4 * 1e4, 1e-5),
                "No cells: upper limit of 3.6889 cells (\(none.concentrationCI95High) cells/mL)"
            ),
            (center(149).densityStatus == "optimal" && center(151).densityStatus == "high", "5x5 squares are dense above 150 cells"),
        ]
    }

    private static func checkPooledInterval() -> [AuditCheck] {
        func photo(_ n: Int) -> CountSummary { wideSummary([0: (n, 0), 2: (n, 0), 6: (n, 0), 8: (n, 0)]) }
        // 50, 100 and 150 cells per mm²: SD 5e5, so ± 4.3027 × 5e5 / √3 around 1e6.
        let uneven = CountingEngine.poolReplicates([photo(50), photo(100), photo(150)])
        let same = CountingEngine.poolReplicates([photo(100), photo(100), photo(100)])
        let zero = CountingEngine.poolReplicates([photo(0), photo(0)])
        let mixed = CountingEngine.poolReplicates([photo(100), photo(100), photo(100), photo(300)])
        let half = 4.30265272974946 * 5e5 / 3.0.squareRoot()
        return [
            (
                uneven.concentrationCI95Low == 0 && near(uneven.concentrationCI95High, 1e6 + half, 1e-6),
                "Spread between photos widens the pooled interval"
            ),
            (
                near(same.concentrationCI95High, 1e6 * (1 + 1.96 / 1200.0.squareRoot()), 1e-6),
                "Equal photos keep the counting error as a minimum"
            ),
            (
                zero.concentrationCI95Low == 0 && near(zero.concentrationCI95High, 3.688879 / 8 * 1e4, 1e-4),
                "No cells in two photos: upper limit for the combined volume"
            ),
            (mixed.outlierIndices == [3], "An outlier among equal photos is flagged"),
        ]
    }

    // MARK: Files

    private static func checkCSV() -> [AuditCheck] {
        let expected = [
            "timestamp_utc", "sample_name", "project", "operator", "chamber_type", "grid_mode", "dilution_factor",
            "squares_counted", "counted_area_mm2", "is_partial_grid", "live_count", "dead_count", "total_count",
            "viability_percent", "mean_per_large_square", "concentration_cells_per_ml", "ci95_low_cells_per_ml",
            "ci95_high_cells_per_ml", "poisson_cv_percent", "px_per_micron", "focus_score", "glare_ratio", "qc_status",
            "chamber_depth_mm", "notes", "range_status", "range_reason", "unexplained_pct", "engine", "engine_version",
        ]
        let flat = [Float](repeating: 0.8, count: 4096)
        var result = CellDetector.analyze(image: RGBImageBuffer(width: 64, height: 64, r: flat, g: flat, b: flat))
        result.summary = wideSummary([0: (3, 1)])
        // The flat image is out of focus, which hides the viability
        let blurred = ExportFormatter.bulkSummaryCSV(records: [BulkExportRecord(result: result, sampleName: "B")])
        result.quality = QualityMetrics(
            focusScore: 80, glareRatio: 0, illuminationUniformity: 1, eyepieceVignetteDetected: false, fovCoverageRatio: 1,
            warnings: [], status: .pass, warningCodes: []
        )
        let csv = ExportFormatter.summaryCSV(
            result: result, sampleName: "=SUM(A1:A9)", project: "+x", operatorName: "@me", notes: "-5"
        )
        // Commas inside quotes belong to the text
        func fields(_ line: Substring) -> [String] {
            line.split(separator: "\"", omittingEmptySubsequences: false).enumerated()
                .map { $0.offset % 2 == 0 ? $0.element.replacingOccurrences(of: ",", with: "\u{1}") : String($0.element) }.joined()
                .components(separatedBy: "\u{1}")
        }
        let rows = csv.split(separator: "\n").map(fields)
        let bulk = ExportFormatter.bulkSummaryCSV(records: [BulkExportRecord(result: result, sampleName: "\tA", notes: "ok")])
        let bulkRows = bulk.components(separatedBy: "\r\n").map { fields(Substring($0)) }
        let blurredRow = blurred.components(separatedBy: "\r\n").dropFirst().first.map { fields(Substring($0)) } ?? []
        guard rows.count == 2, rows[1].count == expected.count else { return [(false, "Summary CSV: \(rows.map(\.count)) columns")] }
        func value(_ name: String) -> String { rows[1][expected.firstIndex(of: name)!] }
        return [
            (rows[0] == expected, "Summary CSV has the \(expected.count) shared columns in order"),
            (
                value("sample_name") == "'=SUM(A1:A9)" && value("project") == "'+x" && value("operator") == "'@me" && value("notes") == "-5",
                "Text that looks like a formula is quoted, numbers are not"
            ),
            (
                value("is_partial_grid") == "false" && value("chamber_depth_mm") == "0.1000" && value("live_count") == "3"
                    && value("range_status") == "low_severe" && value("unexplained_pct").isEmpty && value("engine") == "swift"
                    && value("engine_version") == CytoCountEngine.version,
                "New columns hold the right values"
            ),
            (
                bulkRows[0] == expected + ["viability_available"] && bulkRows[1].count == expected.count + 1 && bulkRows[1][1] == "'\tA",
                "Bulk CSV has the same columns without repeats"
            ),
            (
                blurredRow.count == expected.count + 1 && blurredRow.last == "false" && blurredRow[expected.firstIndex(of: "live_count")!].isEmpty
                    && blurredRow[expected.firstIndex(of: "viability_percent")!].isEmpty
                    && blurredRow[expected.firstIndex(of: "total_count")!] == "4",
                "A blurred photo exports its count without a viability"
            ),
        ]
    }

    private static func checkSavedFiles() -> [AuditCheck] {
        func reload<T: Codable>(_ value: T, without keys: [String]) -> T? {
            guard let data = try? JSONEncoder().encode(value),
                  var json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return nil }
            keys.forEach { json[$0] = nil }
            return try? JSONDecoder().decode(T.self, from: JSONSerialization.data(withJSONObject: json))
        }
        let cal = GridCalibration(
            pxPerMicron: 1, gridMode: .singleSquare1mm, originX: 0, originY: 0, gridWidthPx: 1000, gridHeightPx: 1000,
            scaleEstimated: true
        )
        var cell = cells(1, x: 1, y: 1)[0]
        cell.outerRadiusPx = 9
        let summary = wideSummary([0: (9, 1)])
        let newKeys = [
            "chamberDepthMm", "viabilityCI95Low", "viabilityCI95High", "warningCodes", "rangeStatus", "rangeReason", "packingFraction",
        ]
        let old = reload(summary, without: newKeys)
        let params = DetectionParams(minCellDiameterUm: 7, cellProfile: "nuclei", expectedDiameterUm: 8, viabilityApplicable: false)
        let oldParams = reload(params, without: ["cellProfile", "expectedDiameterUm", "stainSemantics", "viabilityApplicable"])
        let quality = QualityMetrics(
            focusScore: 30, glareRatio: 0, illuminationUniformity: 1, eyepieceVignetteDetected: false, fovCoverageRatio: 1,
            warnings: [], status: .pass, warningCodes: ["LOW_COUNT"]
        )
        let pool = CountingEngine.poolReplicates([summary, summary])
        return [
            (
                reload(summary, without: []) == summary && reload(params, without: []) == params
                    && reload(quality, without: []) == quality && reload(pool, without: []) == pool,
                "Fields added in 2.8 survive a save"
            ),
            (
                old?.rangeStatus == "none" && old?.warningCodes == [] && old?.chamberDepthMm == nil && old?.viabilityCI95Low == nil,
                "Summaries from before 2.8 load"
            ),
            (
                oldParams?.minCellDiameterUm == 7 && oldParams?.cellProfile == "cell_line" && oldParams?.expectedDiameterUm == 14
                    && oldParams?.stainSemantics == "trypan_live_dead" && oldParams?.viabilityApplicable == true,
                "Settings from before 2.8 load"
            ),
            (
                reload(quality, without: ["warningCodes"])?.warningCodes == []
                    && reload(pool, without: ["isVolumeWeighted"])?.isVolumeWeighted == false,
                "Photo quality and pools from before 2.8 load"
            ),
            (reload(cal, without: []) == cal && reload(cell, without: []) == cell, "New fields survive a save"),
            (reload(cal, without: ["scaleEstimated"])?.scaleEstimated == false, "Older calibrations load"),
            (reload(cell, without: ["outerRadiusPx"]).map { $0.outerRadiusPx == nil } == true, "Older cells load"),
        ]
    }

    // MARK: Engine contract

    private static func checkExactIntervals() -> [AuditCheck] {
        // Limits from the chi-square distribution, computed with SciPy
        let poisson: [(Int, Double, Double)] = [
            (0, 0, 3.688879454113936), (1, 0.025317807984289876, 5.571643390938898), (15, 8.395386132783312, 24.740218871485855),
            (100, 81.36399125092314, 121.62679379242638), (1000, 938.9730184076952, 1063.952136016302),
        ]
        let off = poisson.filter { n, low, high in
            let limits = CountStatistics.poissonInterval95(count: n)
            return abs(limits.low - low) > 1e-6 * max(low, 1e-3) || abs(limits.high - high) > 1e-6 * high
        }
        let uppers = (0 ... 400).map { CountStatistics.poissonInterval95(count: $0).high }
        let wilson = CountStatistics.wilsonInterval95(successes: 13, total: 15)
        let few = wideSummary([0: (13, 2)], picked: [0]), none = wideSummary([:])
        var gray = cells(20, x: 500, y: 500)
        let cal = GridCalibration(
            pxPerMicron: 1, gridMode: .singleSquare1mm, originX: 0, originY: 0, gridWidthPx: 1000, gridHeightPx: 1000,
            autoDetected: true
        )
        let colorless = CountingEngine.summarize(
            cells: &gray, calibration: cal, params: DetectionParams(), imageSize: (1000, 1000), viabilityAvailable: false
        )
        return [
            (off.isEmpty, "Exact Poisson limits for 0 to 1000 cells"),
            (zip(uppers, uppers.dropFirst()).allSatisfy { $0 < $1 }, "The upper limit rises with every cell counted"),
            (
                abs((wilson?.low ?? 0) - 62.11801716767764) < 1e-9 && abs((wilson?.high ?? 0) - 96.26387408969347) < 1e-9
                    && CountStatistics.wilsonInterval95(successes: 0, total: 0) == nil,
                "Wilson interval of 13 live cells out of 15"
            ),
            (
                few.viabilityCI95Low == 62.12 && few.viabilityCI95High == 96.26 && near(few.concentrationCI95Low, 83953.9, 1e-5)
                    && near(few.concentrationCI95High, 247402.2, 1e-5),
                "A summary carries both intervals"
            ),
            (
                none.viabilityCI95Low == nil && none.viabilityCI95High == nil && colorless.viabilityCI95Low == nil
                    && colorless.warningCodes == ["LOW_COUNT", "VIABILITY_UNAVAILABLE"],
                "No viability interval without cells or without color"
            ),
        ]
    }

    private static func checkVolumePooling() -> [AuditCheck] {
        func photo(_ n: Int, area: Double, depth: Double = 0.1) -> CountSummary {
            let cal = GridCalibration(
                pxPerMicron: 1 / area.squareRoot(), gridMode: .freeFOV, originX: 0, originY: 0, gridWidthPx: 1000,
                gridHeightPx: 1000, autoDetected: true
            )
            var list = cells(n, x: 500, y: 500)
            return CountingEngine.summarize(
                cells: &list, calibration: cal, params: DetectionParams(gridMode: .freeFOV, dilutionFactor: 1, customDepthMm: depth),
                imageSize: (1000, 1000)
            )
        }
        // 100 cells in 0.1 µL and 90 in 0.3 µL: 190 cells in 0.4 µL. The plain mean of 1e6 and 3e5 would be 6.5e5.
        let areas = CountingEngine.poolReplicates([photo(100, area: 1), photo(90, area: 3)])
        let depths = CountingEngine.poolReplicates([photo(100, area: 1), photo(90, area: 1, depth: 0.3)])
        var unknown = photo(90, area: 3)
        unknown.chamberDepthMm = nil
        let equal = CountingEngine.poolReplicates([photo(100, area: 1), unknown])
        let three = CountingEngine.poolReplicates([photo(50, area: 1), photo(52, area: 1), photo(200, area: 1)])
        let two = CountingEngine.poolReplicates([photo(10, area: 1), photo(200, area: 1)])
        return [
            (
                near(areas.meanConcentrationPerML, 4.75e5, 1e-6) && near(depths.meanConcentrationPerML, 4.75e5, 1e-6) && areas.isVolumeWeighted,
                "Photos are weighted by area and depth (\(areas.meanConcentrationPerML))"
            ),
            (
                near(equal.meanConcentrationPerML, 6.5e5, 1e-6) && !equal.isVolumeWeighted,
                "With an unknown volume all photos weigh the same"
            ),
            (three.outlierIndices == [2] && two.outlierIndices.isEmpty, "Outliers are flagged from three photos up"),
        ]
    }

    private static func checkCountRange() -> [AuditCheck] {
        func field(
            _ n: Int, diameter: Double = 12, unexplained: Double? = nil, occupied: Double? = nil, blobs: Double? = nil
        ) -> CountSummary {
            let cal = GridCalibration(
                pxPerMicron: 1, gridMode: .singleSquare1mm, originX: 0, originY: 0, gridWidthPx: 1000, gridHeightPx: 1000,
                autoDetected: true
            )
            var list = cells(n, x: 500, y: 500)
            for i in list.indices { list[i].diameterUm = diameter }
            return CountingEngine.summarize(
                cells: &list, calibration: cal, params: DetectionParams(), imageSize: (1000, 1000), unexplainedPct: unexplained,
                occupiedPct: occupied, largeBlobFovFraction: blobs
            )
        }
        let statuses = [0, 1, 29, 30, 99, 100].map { field($0).rangeStatus }
        // 20 µm cells cover 314 µm² each: 477 of them 15% and 796 of them 25% of a square millimeter.
        let packed = [470, 480, 790, 800].map { field($0, diameter: 20) }
        let merged = field(4, unexplained: 60), blank = field(0, unexplained: 60)
        return [
            (statuses == ["none", "low_severe", "low_severe", "low_caution", "low_caution", "optimal"], "Limits at 30 and 100 cells"),
            (
                packed.map(\.rangeStatus) == ["optimal", "crowded", "crowded", "saturated"]
                    && near(packed[3].packingFraction, 800 * 314.159265e-6, 1e-5)
                    && packed.map { $0.warningCodes.contains("PACKING_HIGH") } == [false, true, true, true]
                    && packed.allSatisfy(\.viabilityAvailable),
                "Limits at 15% and 25% of the area covered"
            ),
            (
                [merged, blank].allSatisfy {
                    $0.rangeStatus == "saturated" && $0.warningCodes == ["CROWDING_SATURATED", "VIABILITY_UNAVAILABLE"]
                        && $0.viabilityCI95Low == nil && !$0.warnings.contains { $0.contains("Low cell density") || $0.contains("no color") }
                },
                "Few cells or none on a slide too dense to resolve are not called a low count or a blank, and give no viability"
            ),
            (
                [0.049, 0.05].map { field(0, blobs: $0).rangeStatus } == ["none", "saturated"]
                    && !field(150, blobs: 0.05).viabilityAvailable,
                "Large dark areas over 5% of the view hide cells"
            ),
            (
                [4.9, 5, 9.9, 10].map { field(150, unexplained: $0).rangeStatus } == ["optimal", "crowded", "crowded", "saturated"]
                    && field(150, occupied: 45).rangeStatus == "crowded" && field(150, occupied: 90).rangeStatus == "crowded",
                "Limits for unexplained and for occupied area"
            ),
        ]
    }

    private static func checkStainThresholds(_ size: Double) -> [AuditCheck] {
        let ruling = DrawnSlide.ruling(250, 4)
        // Dead cells next to live ones, where a dark hit with the wrong label would be taken for a piece of the rim
        var slide = DrawnSlide(linesX: ruling, linesY: ruling)
        slide.cells = spread(25, x0: 0, y0: 0, side: 1000).flatMap { cell in
            [cell, DrawnSlide.Cell(x: cell.x + 15.5, y: cell.y, isLive: false)]
        }
        let image = slide.resized(size).image()
        func analyze(_ labB: Double, _ excess: Double) -> [DetectedCell] {
            CellDetector.analyze(image: image, params: DetectionParams(blueLabBThreshold: labB, blueExcessThreshold: excess)).cells
        }
        func places(_ cells: [DetectedCell]) -> [[Double]] { cells.map { [$0.x, $0.y, $0.radiusPx] } }
        let usual = analyze(-4.5, 0.035), strict = [analyze(-12, 0.035), analyze(-20, 0.2), analyze(-60, 0.9)]
        let dead = ([usual] + strict).map { $0.filter { !$0.isLive }.count }
        return [
            (strict.allSatisfy { places($0) == places(usual) }, "Stricter stain settings keep all \(usual.count) cells in place"),
            (dead[0] >= 23 && dead[3] == 0 && zip(dead, dead.dropFirst()).allSatisfy { $0 >= $1 }, "They only turn dead cells into live ones: \(dead)"),
        ]
    }

    /// The middle of a slide, photographed so close that the rim of a live cell stands clear of its bright middle
    private static func checkZoomedPhoto() -> [AuditCheck] {
        let width = 2800, side = 1280, offset = (width - side) / 2
        let slide = SyntheticMicrograph.generate(
            width: width, height: width, numLive: 150, numDead: 50, clumpPairs: 0, eyepieceVignette: false, seed: 11
        )
        func cut(_ v: [Float]) -> [Float] {
            (offset ..< offset + side).flatMap { v[($0 * width + offset) ..< ($0 * width + offset + side)] }
        }
        let image = RGBImageBuffer(width: side, height: side, r: cut(slide.buffer.r), g: cut(slide.buffer.g), b: cut(slide.buffer.b))
        let inside = 0 ..< Double(side), near = 8 * slide.pxPerMicron
        let truth = slide.groundTruth.map { (x: $0.x - Double(offset), y: $0.y - Double(offset)) }
            .filter { inside.contains($0.x) && inside.contains($0.y) }
        return [(4.0, 24.0), (6.0, 34.0), (8.0, 36.0)].map { low, high in
            let found = CellDetector.analyze(
                image: image,
                params: DetectionParams(minCellDiameterUm: low, maxCellDiameterUm: high, manualPxPerMicron: slide.pxPerMicron)
            ).cells
            let missed = truth.filter { t in !found.contains { hypot($0.x - t.x, $0.y - t.y) < near } }.count
            let extra = found.filter { c in !truth.contains { hypot($0.x - c.x, $0.y - c.y) < near } }.count
            return (
                missed * 20 <= truth.count && extra * 50 <= truth.count,
                "Close up with limits of \(low) to \(high) µm: \(missed) of \(truth.count) cells missed, \(extra) false ones"
            )
        }
    }

    /// Cells of 14 µm at random places where they touch at most, `perMm2` of them, one in five stained.
    private static func denseField(_ perMm2: Int, pxPerUm: Double, isRuled: Bool) -> DrawnSlide {
        let margin = isRuled ? 80.0 : 0, side = Int((1000 + 2 * margin) * pxPerUm)
        var slide = DrawnSlide(width: side, height: side, pxPerUm: pxPerUm, anchor: (margin * pxPerUm, margin * pxPerUm))
        slide.noise = 0.004
        if isRuled { (slide.linesX, slide.linesY) = (DrawnSlide.ruling(250, 4), DrawnSlide.ruling(250, 4)) }
        var state: UInt64 = 11
        func random() -> Double {
            state = state &* 6_364_136_223_846_793_005 &+ 1_442_695_040_888_963_407
            return Double(state >> 40) / Double(1 << 24) * 1000
        }
        // Each cell is only compared with those in its own and the neighboring tiles of 20 µm.
        var tiles = [[(x: Double, y: Double)]](repeating: [], count: 52 * 52)
        while slide.cells.count < perMm2 {
            let x = random(), y = random(), column = Int(x / 20) + 1, row = Int(y / 20) + 1
            let isTaken = (row - 1 ... row + 1).contains { r in
                (column - 1 ... column + 1).contains { c in tiles[r * 52 + c].contains { hypot($0.x - x, $0.y - y) < 13.6 } }
            }
            if isTaken { continue }
            tiles[row * 52 + column].append((x, y))
            slide.cells.append(.init(x: x, y: y, radiusUm: 7, isLive: slide.cells.count % 5 != 0))
        }
        return slide
    }

    /// A slide full of cells must be called too dense, and never blank or a thin sample.
    private static func checkDenseSlide() -> [AuditCheck] {
        [(2000, 0.52, true), (3000, 0.52, true), (3000, 0.72, true), (3000, 1.0, false)].map { perMm2, scale, isRuled in
            let slide = denseField(perMm2, pxPerUm: scale, isRuled: isRuled)
            let result = CellDetector.analyze(image: slide.image(), params: DetectionParams(
                gridMode: isRuled ? .singleSquare1mm : .freeFOV, manualPxPerMicron: scale
            ))
            let s = result.summary
            return (
                s.rangeStatus == "saturated" && s.warningCodes.contains("CROWDING_SATURATED") && result.quality.status != .pass
                    && s.includedTotal * 2 > slide.cells.count,
                "\(perMm2) cells/mm² at \(scale) px/µm: \(s.includedTotal) of \(slide.cells.count) found, \(s.rangeStatus), "
                    + "packing \(s.packingFraction), unexplained \(s.unexplainedPct ?? -1)%, occupied \(s.occupiedPct ?? -1)%, "
                    + "large areas \(s.largeBlobFovFraction ?? -1)"
            )
        }
    }

    private static func checkFocusScale(_ size: Double) -> [AuditCheck] {
        let ruling = DrawnSlide.ruling(250, 4)
        func quality(blur: Float, cells: [DrawnSlide.Cell]) -> QualityMetrics {
            let slide = DrawnSlide(linesX: ruling, linesY: ruling, cells: cells, noise: 0.01).resized(size)
            var image = slide.image()
            if blur > 0 {
                func soft(_ v: [Float]) -> [Float] {
                    FloatImageOps.gaussianBlur(v, width: image.width, height: image.height, sigma: blur * Float(size))
                }
                (image.r, image.g, image.b) = (soft(image.r), soft(image.g), soft(image.b))
            }
            return CellDetector.analyze(image: image, params: DetectionParams(manualPxPerMicron: slide.pxPerUm)).quality
        }
        let many = spread(49, x0: 0, y0: 0, side: 1000), few = spread(16, x0: 0, y0: 0, side: 1000)
        let scores = [Float(0), 1.5, 3, 6].map { quality(blur: $0, cells: many) }
        let sparse = quality(blur: 0, cells: few)
        return [
            (
                scores[0].focusScore >= 25 && scores[0].focusScore < 200 && !scores[0].warningCodes.contains("FOCUS_SOFT"),
                "A sharp slide scores \(scores[0].focusScore)"
            ),
            (
                zip(scores, scores.dropFirst()).allSatisfy { $0.focusScore > $1.focusScore } && scores[3].focusScore < 10
                    && scores[3].status == .fail && scores[3].warningCodes.contains("FOCUS_FAIL"),
                "The score falls with blur and fails below 10: \(scores.map(\.focusScore))"
            ),
            (
                near(sparse.focusScore, scores[0].focusScore, 0.2),
                "The number of cells does not matter: \(sparse.focusScore) for 16, \(scores[0].focusScore) for 49"
            ),
        ]
    }
}
