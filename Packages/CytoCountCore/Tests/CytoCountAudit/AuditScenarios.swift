import CoreGraphics
import CytoCountCore
import Foundation

public typealias AuditCheck = (passed: Bool, message: String)

/// Regression checks for the engine audit. The self-test and the unit tests both run them.
public enum AuditScenario: String, CaseIterable {
    case eyepiece, chamberScales, countessDefaults, partialCenterGrid, grayscale, tiltedGrid, tiltedBlank, wideGridRecall
    case estimatedScale, squareStatistics, pooledInterval, colorFringe, tinyImages, imageLoading, csv, savedFiles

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
        return [
            (
                auto.params.gridMode == .freeFOV && near(auto.calibration.pxPerMicron, 1.1481 * 648 / 2592, 1e-4),
                "Countess 3 uses the whole photo at the instrument scale, adjusted for the photo size"
            ),
            (near(auto.summary.countedAreaMm2, 3.823, 0.001) && !auto.scaleEstimated, "Countess 3 counts 3.823 mm²"),
            (manual.calibration.pxPerMicron == 0.5 && manual.params.gridMode == .singleSquare1mm, "An entered scale wins"),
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
                    && near(wild.concentrationCI95High, wild.concentrationPerML * (1 + 1.96 / 650.0.squareRoot()), 1e-6),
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
        // 50, 100 and 150 cells per mm²: SD 5e5, so ± 4.303 × 5e5 / √3 around 1e6.
        let uneven = CountingEngine.poolReplicates([photo(50), photo(100), photo(150)])
        let same = CountingEngine.poolReplicates([photo(100), photo(100), photo(100)])
        let zero = CountingEngine.poolReplicates([photo(0), photo(0)])
        let mixed = CountingEngine.poolReplicates([photo(100), photo(100), photo(100), photo(300)])
        let half = 4.303 * 5e5 / 3.0.squareRoot()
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
            "squares_counted", "counted_area_mm2", "is_partial_grid", "included_live", "included_dead", "included_total",
            "viability_percent", "mean_per_large_square", "concentration_cells_per_ml", "ci95_low_cells_per_ml",
            "ci95_high_cells_per_ml", "poisson_cv_percent", "px_per_micron", "focus_score", "glare_ratio", "qc_status",
            "chamber_depth_mm", "notes",
        ]
        let flat = [Float](repeating: 0.8, count: 4096)
        var result = CellDetector.analyze(image: RGBImageBuffer(width: 64, height: 64, r: flat, g: flat, b: flat))
        result.summary = wideSummary([0: (3, 1)])
        let csv = ExportFormatter.summaryCSV(
            result: result, sampleName: "=SUM(A1:A9)", project: "+x", operatorName: "@me", notes: "-5"
        )
        let rows = csv.split(separator: "\n").map { $0.split(separator: ",", omittingEmptySubsequences: false).map(String.init) }
        let bulk = ExportFormatter.bulkSummaryCSV(records: [BulkExportRecord(result: result, sampleName: "\tA", notes: "ok")])
        let bulkRows = bulk.components(separatedBy: "\r\n").map { $0.components(separatedBy: ",") }
        guard rows.count == 2, rows[1].count == expected.count else { return [(false, "Summary CSV: \(rows.map(\.count)) columns")] }
        func value(_ name: String) -> String { rows[1][expected.firstIndex(of: name)!] }
        return [
            (rows[0] == expected, "Summary CSV has the \(expected.count) shared columns in order"),
            (
                value("sample_name") == "'=SUM(A1:A9)" && value("project") == "'+x" && value("operator") == "'@me" && value("notes") == "-5",
                "Text that looks like a formula is quoted, numbers are not"
            ),
            (
                value("is_partial_grid") == "false" && value("chamber_depth_mm") == "0.1000" && value("included_live") == "3",
                "New columns hold the right values"
            ),
            (
                bulkRows[0] == expected + ["viability_available"] && bulkRows[1].count == expected.count + 1 && bulkRows[1][1] == "'\tA",
                "Bulk CSV has the same columns without repeats"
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
        return [
            (reload(cal, without: []) == cal && reload(cell, without: []) == cell, "New fields survive a save"),
            (reload(cal, without: ["scaleEstimated"])?.scaleEstimated == false, "Older calibrations load"),
            (reload(cell, without: ["outerRadiusPx"]).map { $0.outerRadiusPx == nil } == true, "Older cells load"),
        ]
    }
}
