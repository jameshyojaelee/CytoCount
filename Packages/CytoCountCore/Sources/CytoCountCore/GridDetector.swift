import Foundation

public struct GridAnalysisResult: Sendable {
    public let calibration: GridCalibration
    public let gridMask: [Bool]
    public let inpaintedLuma: [Float]
}

/// Answers "how much of this rectangle is visible?" from a summed-area table of the field-of-view mask.
private struct CoverageMap {
    let width: Int
    let height: Int
    private let sums: [Double]

    init(mask: [Bool], width: Int, height: Int) {
        self.width = width
        self.height = height
        let stride = width + 1
        var sums = [Double](repeating: 0, count: stride * (height + 1))
        for y in 0 ..< height {
            var row = 0.0
            for x in 0 ..< width {
                if mask[y * width + x] { row += 1 }
                sums[(y + 1) * stride + x + 1] = sums[y * stride + x + 1] + row
            }
        }
        self.sums = sums
    }

    var areaFraction: Double { sums[sums.count - 1] / Double(max(width * height, 1)) }

    /// Visible fraction of the full rectangle; the part outside the image counts as not visible.
    func fraction(x0: Double, y0: Double, x1: Double, y1: Double) -> Double {
        let area = (x1 - x0) * (y1 - y0)
        guard area > 0 else { return 0 }
        let visible = integral(x1, y1) - integral(x0, y1) - integral(x1, y0) + integral(x0, y0)
        return (max(0, min(1, visible / area)) * 10000).rounded() / 10000
    }

    /// Visible fraction of each square of a lattice, row-major.
    func squares(originX: Double, originY: Double, stepX: Double, stepY: Double, rows: Int, cols: Int) -> [Double] {
        (0 ..< rows * cols).map { i in
            let x0 = originX + Double(i % cols) * stepX
            let y0 = originY + Double(i / cols) * stepY
            return fraction(x0: x0, y0: y0, x1: x0 + stepX, y1: y0 + stepY)
        }
    }

    /// Visible pixels above and left of (x, y). Interpolating the table is exact for pixel-wide steps.
    private func integral(_ x: Double, _ y: Double) -> Double {
        let cx = max(0, min(Double(width), x)), cy = max(0, min(Double(height), y))
        let ix = min(width - 1, Int(cx)), iy = min(height - 1, Int(cy))
        let fx = cx - Double(ix), fy = cy - Double(iy)
        let stride = width + 1
        let i = iy * stride + ix
        return (sums[i] * (1 - fx) + sums[i + 1] * fx) * (1 - fy)
            + (sums[i + stride] * (1 - fx) + sums[i + stride + 1] * fx) * fy
    }
}

/// What to count when the 1×1 mm square first looks cut off, in working pixels.
private struct ClippedSquarePlan {
    let pxPerUm: Double
    /// Top-left of the 1×1 mm square.
    let boxX: Double
    let boxY: Double
    /// Visible fraction of the 1×1 mm square or, with a lattice, of each small square.
    let coverages: [Double]
    /// Nil when a fully visible 1×1 mm square was found after all.
    let lattice: SubSquareLattice?
}

/// Small ruled squares covering the whole image, in working pixels.
private struct SubSquareLattice {
    let originX: Double
    let originY: Double
    let stepX: Double
    let stepY: Double
    let rows: Int
    let cols: Int
    let areaMm2: Double
}

public enum GridDetector {
    /// Widest line spacing, as a fraction of the shorter image side, still read as small squares.
    private static let maxSubSquareRatio = 0.48

    public static func analyze(
        flatLuma: [Float],
        fovMask: [Bool],
        width w: Int,
        height h: Int,
        gridMode: GridMode,
        manualPxPerMicron: Double? = nil,
        enableSuppression: Bool = true,
        scaleFactor: Double = 1.0,
        chamberType: ChamberType = .neubauerImproved
    ) -> GridAnalysisResult {
        let count = w * h
        var darkDev = [Float](repeating: 0, count: count)
        for i in 0 ..< count {
            darkDev[i] = fovMask[i] ? max(0, min(1, 1.0 - flatLuma[i])) : 0
        }

        let (hLines, hStrength) = findAxisLines(darkDev: darkDev, fovMask: fovMask, width: w, height: h, horizontal: true)
        let (vLines, vStrength) = findAxisLines(darkDev: darkDev, fovMask: fovMask, width: w, height: h, horizontal: false)

        // Build thin line mask expanding across triple-ruling companion lines
        var gridMask = [Bool](repeating: false, count: count)
        let lineHW = max(1, Int((Double(min(w, h)) / 420.0).rounded()))
        let tripleSearch = max(4, Int((Double(min(w, h)) / 140.0).rounded()))

        for y in hLines {
            let yLo = max(0, y - tripleSearch)
            let yHi = min(h - 1, y + tripleSearch)
            var rowProf = [Float](repeating: 0, count: yHi - yLo + 1)
            for yy in yLo ... yHi {
                var s: Float = 0
                let base = yy * w
                for x in 0 ..< w { s += darkDev[base + x] }
                rowProf[yy - yLo] = s / Float(w)
            }
            let peakVal = rowProf[y - yLo]
            for yy in yLo ... yHi {
                if abs(yy - y) <= lineHW || rowProf[yy - yLo] >= peakVal * 0.42 {
                    for ky in max(0, yy - 1) ... min(h - 1, yy + 1) {
                        for x in 0 ..< w where fovMask[ky * w + x] {
                            gridMask[ky * w + x] = true
                        }
                    }
                }
            }
        }
        for x in vLines {
            let xLo = max(0, x - tripleSearch)
            let xHi = min(w - 1, x + tripleSearch)
            var colProf = [Float](repeating: 0, count: xHi - xLo + 1)
            for xx in xLo ... xHi {
                var s: Float = 0
                for y in 0 ..< h { s += darkDev[y * w + xx] }
                colProf[xx - xLo] = s / Float(h)
            }
            let peakVal = colProf[x - xLo]
            for xx in xLo ... xHi {
                if abs(xx - x) <= lineHW || colProf[xx - xLo] >= peakVal * 0.42 {
                    for kx in max(0, xx - 1) ... min(w - 1, xx + 1) {
                        for y in 0 ..< h where fovMask[y * w + kx] {
                            gridMask[y * w + kx] = true
                        }
                    }
                }
            }
        }

        let spacingH = estimateSpacing(lines: hLines, dim: h)
        let spacingV = estimateSpacing(lines: vLines, dim: w)
        let spacings = [spacingH, spacingV].compactMap { $0 }
        let subSpacingWork: Double? = spacings.isEmpty ? nil : spacings.reduce(0, +) / Double(spacings.count)

        let invScale = 1.0 / max(scaleFactor, 1e-6)
        var autoDetected = false
        var confidence = 0.0
        var pxPerUmOrig: Double
        var lineSpacing = subSpacingWork ?? 0

        if let manual = manualPxPerMicron, manual > 0 {
            pxPerUmOrig = manual
        } else if let sub = subSpacingWork, hLines.count >= 2, vLines.count >= 2 {
            let minDim = Double(min(w, h))
            let ratio = sub / minDim
            let largeSqWork: Double
            switch gridMode {
            case .singleSquare1mm:
                if ratio >= 0.08 && ratio <= 0.32 { largeSqWork = sub * 4.0 }
                else if ratio > 0.32 && ratio <= maxSubSquareRatio {
                    // Zoomed in on two or three 250 µm squares. With so few lines, one missed line doubles the
                    // typical gap, so a clearly finer gap wins.
                    let gaps = [hLines, vLines].flatMap { zip($0.dropFirst(), $0).map { Double($0 - $1) } }
                    let finest = gaps.filter { $0 >= minDim * 0.08 }.min() ?? sub
                    if finest < sub * 0.75 { lineSpacing = finest }
                    largeSqWork = lineSpacing * 4.0
                }
                else if ratio >= 0.04 && ratio < 0.08 { largeSqWork = sub * 5.0 }
                else { largeSqWork = sub }
            case .fullGrid3mm:
                largeSqWork = (ratio >= 0.05 && ratio <= 0.14) ? sub * 4.0 : sub
            case .freeFOV:
                largeSqWork = ratio < 0.3 ? sub * 4.0 : sub
            case .center5x5Subsquares:
                if ratio < 0.08 { largeSqWork = sub * 20.0 } // 50 µm smallest squares
                else if ratio <= 0.32 { largeSqWork = sub * 5.0 } // 200 µm squares
                else { largeSqWork = sub } // only the outer 1 mm borders
            }
            pxPerUmOrig = (largeSqWork * invScale) / 1000.0
            autoDetected = true
            confidence = max(0, min(1, 0.5 * (hStrength + vStrength)))
        } else {
            let fovSpan = Double(min(w, h))
            let largeSqWork = gridMode == .fullGrid3mm ? (fovSpan * 0.90) / 3.0 : fovSpan * 0.82
            pxPerUmOrig = (largeSqWork * invScale) / 1000.0
        }

        var largeSqOrig = 1000.0 * pxPerUmOrig
        let spanSquares = gridMode.gridSpanUm / 1000.0
        var gridWOrig = largeSqOrig * spanSquares
        var gridHOrig = largeSqOrig * spanSquares
        let origW = Double(w) * invScale
        let origH = Double(h) * invScale

        var originX = max(0.0, (origW - gridWOrig) * 0.5)
        var originY = max(0.0, (origH - gridHOrig) * 0.5)
        if gridMode == .center5x5Subsquares {
            // Being one 200 µm line off would shift every cell by a whole square, so require two lines that
            // are 1 mm apart instead of trusting the outermost lines.
            let spanWork = largeSqOrig / invScale
            if let x = centeredGridStart(lines: vLines, span: spanWork, dim: w) { originX = x * invScale }
            if let y = centeredGridStart(lines: hLines, span: spanWork, dim: h) { originY = y * invScale }
        } else if autoDetected, let firstV = vLines.first, let lastV = vLines.last,
           let firstH = hLines.first, let lastH = hLines.last {
            let spanV = Double(lastV - firstV) * invScale
            let spanH = Double(lastH - firstH) * invScale
            if abs(spanV - gridWOrig) <= gridWOrig * 0.35 { originX = Double(firstV) * invScale }
            if abs(spanH - gridHOrig) <= gridHOrig * 0.35 { originY = Double(firstH) * invScale }
        }

        // Visible fraction of each counting square; 1×1 mm squares that are cut off fall back to small squares.
        let coverage = CoverageMap(mask: fovMask, width: w, height: h)
        var squareCoverages: [Double] = []
        var lattice: SubSquareLattice?
        if gridMode != .freeFOV {
            let side = gridMode.squaresPerSide
            let step = largeSqOrig * scaleFactor * gridMode.squareSideUm / 1000.0
            squareCoverages = coverage.squares(
                originX: originX * scaleFactor, originY: originY * scaleFactor, stepX: step, stepY: step,
                rows: side, cols: side
            )
        }
        if gridMode == .singleSquare1mm, autoDetected || pxPerUmOrig == manualPxPerMicron {
            let plan = planForClippedSquare(
                hLines: hLines, vLines: vLines, spacingH: spacingH, spacingV: spacingV,
                quarterMmLine: (pxPerUmOrig * scaleFactor, lineSpacing / (pxPerUmOrig * scaleFactor)),
                squareCoverage: squareCoverages[0], isManualScale: !autoDetected,
                chamberType: chamberType, coverage: coverage
            )
            if let plan {
                pxPerUmOrig = plan.pxPerUm * invScale
                largeSqOrig = 1000.0 * pxPerUmOrig
                gridWOrig = largeSqOrig
                gridHOrig = largeSqOrig
                originX = plan.boxX * invScale
                originY = plan.boxY * invScale
                squareCoverages = plan.coverages
                lattice = plan.lattice
            }
        }

        let inpainted = (enableSuppression && gridMask.contains(true))
            ? inpaintGridLines(flatLuma: flatLuma, gridMask: gridMask, width: w, height: h)
            : flatLuma

        let cal = GridCalibration(
            pxPerMicron: (pxPerUmOrig * 100_000).rounded() / 100_000,
            gridMode: gridMode,
            originX: (originX * 100).rounded() / 100,
            originY: (originY * 100).rounded() / 100,
            gridWidthPx: (gridWOrig * 100).rounded() / 100,
            gridHeightPx: (gridHOrig * 100).rounded() / 100,
            rotationDeg: 0,
            autoDetected: autoDetected,
            confidence: (confidence * 1000).rounded() / 1000,
            hLinePositions: hLines.map { Double($0) * invScale },
            vLinePositions: vLines.map { Double($0) * invScale },
            subSpacingPx: subSpacingWork.map { $0 * invScale },
            largeSquarePx: largeSqOrig,
            fovAreaFraction: coverage.areaFraction,
            isPartialGrid: lattice != nil,
            subGridRows: lattice?.rows ?? 0,
            subGridCols: lattice?.cols ?? 0,
            subSquareAreaMm2: lattice?.areaMm2 ?? 0,
            subSquareOriginX: (lattice?.originX ?? 0) * invScale,
            subSquareOriginY: (lattice?.originY ?? 0) * invScale,
            subSquareStepX: (lattice?.stepX ?? 0) * invScale,
            subSquareStepY: (lattice?.stepY ?? 0) * invScale,
            squareCoverages: squareCoverages
        )

        return GridAnalysisResult(calibration: cal, gridMask: gridMask, inpaintedLuma: inpainted)
    }

    /// Ruled small squares to count when the 1×1 mm square is cut off, or a better place for that square.
    /// Nil when the square is visible as placed, the chamber has no ruling, no spacing was found, or no
    /// small square is complete.
    ///
    /// `quarterMmLine` is the scale found for the 1×1 mm square and the distance in µm between its lines;
    /// `squareCoverage` is the visible fraction of that square.
    private static func planForClippedSquare(
        hLines: [Int], vLines: [Int], spacingH: Double?, spacingV: Double?,
        quarterMmLine: (pxPerUm: Double, lineUm: Double), squareCoverage: Double, isManualScale: Bool,
        chamberType: ChamberType, coverage: CoverageMap
    ) -> ClippedSquarePlan? {
        let spacings = [spacingH, spacingV].compactMap { $0 }
        guard let pitch = chamberType.rulingPitchUm, !spacings.isEmpty else { return nil }

        // Malassez squares are 0.20 × 0.25 mm, so the axis with the wider spacing gets the longer side.
        let xIsLong = (spacingV ?? 0) >= (spacingH ?? 0)
        let cellX = xIsLong ? pitch.long : pitch.short
        let cellY = xIsLong ? pitch.short : pitch.long

        // The 1×1 mm square is placed assuming 0.25 mm rulings, so other chambers need their own check below.
        let hasTrueSquare = isManualScale || (pitch.short == 250 && pitch.long == 250)
        if hasTrueSquare, squareCoverage >= GridCalibration.minCompleteCoverage { return nil }

        var pxPerUm = quarterMmLine.pxPerUm
        var lineX = cellX
        var lineY = cellY
        if !isManualScale {
            if hasTrueSquare {
                lineX = quarterMmLine.lineUm
                lineY = quarterMmLine.lineUm
            } else {
                let ratio = spacings.reduce(0, +) / Double(spacings.count) / Double(min(coverage.width, coverage.height))
                if ratio > maxSubSquareRatio { lineX = 1000; lineY = 1000 } // only 1 mm borders are visible
                let scales = [spacingV.map { $0 / lineX }, spacingH.map { $0 / lineY }].compactMap { $0 }
                pxPerUm = scales.reduce(0, +) / Double(scales.count)
            }
        }
        let teethX = combTeeth(lines: vLines, pitch: lineX * pxPerUm)
        let teethY = combTeeth(lines: hLines, pitch: lineY * pxPerUm)
        if !isManualScale {
            // Fitting every line removes the whole-pixel rounding left in a single spacing.
            let fitted = [combPitch(teethX).map { $0 / lineX }, combPitch(teethY).map { $0 / lineY }].compactMap { $0 }
            if !fitted.isEmpty { pxPerUm = fitted.reduce(0, +) / Double(fitted.count) }
        }

        let largeSquare = 1000.0 * pxPerUm
        let boxX = largeSquareStart(lines: vLines, span: largeSquare, dim: coverage.width)
        let boxY = largeSquareStart(lines: hLines, span: largeSquare, dim: coverage.height)
        if !hasTrueSquare, coverage.fraction(x0: boxX, y0: boxY, x1: boxX + largeSquare, y1: boxY + largeSquare)
            >= GridCalibration.minCompleteCoverage { return nil }

        // A false line, such as the dark eyepiece rim, can push the square off the ruling. Prefer a visible
        // square with both borders detected on each axis.
        let startsX = ruledSquareStarts(teeth: teethX, linesPerSquare: Int((1000 / lineX).rounded()))
        let startsY = ruledSquareStarts(teeth: teethY, linesPerSquare: Int((1000 / lineY).rounded()))
        let placed = startsX.flatMap { x in startsY.map { y in
            (x: x, y: y, coverage: coverage.fraction(x0: x, y0: y, x1: x + largeSquare, y1: y + largeSquare))
        } }.max { $0.coverage < $1.coverage }
        if let placed, placed.coverage >= GridCalibration.minCompleteCoverage {
            return ClippedSquarePlan(
                pxPerUm: pxPerUm, boxX: placed.x, boxY: placed.y, coverages: [placed.coverage], lattice: nil
            )
        }

        let stepX = cellX * pxPerUm
        let stepY = cellY * pxPerUm
        let x = latticeAxis(teeth: teethX, linePitch: lineX * pxPerUm, step: stepX, dim: coverage.width)
        let y = latticeAxis(teeth: teethY, linePitch: lineY * pxPerUm, step: stepY, dim: coverage.height)
        let coverages = coverage.squares(
            originX: x.origin, originY: y.origin, stepX: stepX, stepY: stepY, rows: y.count, cols: x.count
        )
        guard coverages.contains(where: { $0 >= GridCalibration.minCompleteCoverage }) else { return nil }
        return ClippedSquarePlan(
            pxPerUm: pxPerUm, boxX: boxX, boxY: boxY, coverages: coverages,
            lattice: SubSquareLattice(
                originX: x.origin, originY: y.origin, stepX: stepX, stepY: stepY, rows: y.count, cols: x.count,
                areaMm2: cellX * cellY / 1e6
            )
        )
    }

    /// Lines that have another detected line exactly 1 mm further on.
    private static func ruledSquareStarts(teeth: [LineTooth], linesPerSquare: Int) -> [Double] {
        teeth.filter { start in teeth.contains { $0.index == start.index + linesPerSquare } }.map(\.position)
    }

    /// First line if the lines span about one large square, else the start of a centered square.
    private static func largeSquareStart(lines: [Int], span: Double, dim: Int) -> Double {
        if let first = lines.first, let last = lines.last, abs(Double(last - first) - span) <= span * 0.35 {
            return Double(first)
        }
        return max(0, (Double(dim) - span) * 0.5)
    }

    /// A detected line and its whole-number position on an evenly spaced ruling.
    private typealias LineTooth = (index: Int, position: Double)

    /// The largest set of lines that sit on one ruling. Each line is measured from the previous match, so a
    /// small error in `pitch` does not add up across the image.
    private static func combTeeth(lines: [Int], pitch: Double) -> [LineTooth] {
        guard pitch > 0 else { return [] }
        var best: [LineTooth] = []
        for start in lines.indices {
            var teeth: [LineTooth] = [(0, Double(lines[start]))]
            for line in lines[(start + 1)...] {
                let last = teeth[teeth.count - 1]
                let steps = (Double(line) - last.position) / pitch
                if steps >= 0.5, abs(steps - steps.rounded()) <= 0.12 {
                    teeth.append((last.index + Int(steps.rounded()), Double(line)))
                }
            }
            if teeth.count > best.count { best = teeth }
        }
        return best
    }

    /// Least-squares distance between neighboring teeth.
    private static func combPitch(_ teeth: [LineTooth]) -> Double? {
        guard teeth.count >= 2 else { return nil }
        let n = Double(teeth.count)
        let meanIndex = teeth.reduce(0) { $0 + Double($1.index) } / n
        let meanPosition = teeth.reduce(0) { $0 + $1.position } / n
        let covariance = teeth.reduce(0) { $0 + (Double($1.index) - meanIndex) * ($1.position - meanPosition) }
        let variance = teeth.reduce(0) { $0 + pow(Double($1.index) - meanIndex, 2) }
        return covariance / variance
    }

    /// Origin (at or before pixel 0) and number of squares needed to cover one image side in phase with the lines.
    private static func latticeAxis(teeth: [LineTooth], linePitch: Double, step: Double, dim: Int) -> (origin: Double, count: Int) {
        let anchor = teeth.isEmpty
            ? 0 : teeth.reduce(0) { $0 + $1.position - Double($1.index) * linePitch } / Double(teeth.count)
        let origin = anchor - (anchor / step).rounded(.up) * step
        return (origin, max(1, Int(((Double(dim) - origin) / step).rounded(.up))))
    }

    private static func findAxisLines(
        darkDev: [Float], fovMask: [Bool], width w: Int, height h: Int, horizontal: Bool
    ) -> ([Int], Double) {
        let n = horizontal ? h : w
        let m = horizontal ? w : h
        let minSpan = max(32.0, Double(m) * 0.28)

        // Compute 1D high-pass perpendicular to line direction
        let bg = FloatImageOps.gaussianBlur(darkDev, width: w, height: h, sigma: 4.0)
        var ridge = [Float](repeating: 0, count: w * h)
        var fovRidges: [Float] = []
        fovRidges.reserveCapacity((w * h) / 8)
        for i in 0 ..< ridge.count {
            let v = fovMask[i] ? max(0, darkDev[i] - bg[i]) : 0
            ridge[i] = v
            if fovMask[i] && (i & 7) == 0 { fovRidges.append(v) }
        }
        guard fovRidges.count >= 64 else { return ([], 0) }
        let rMed = FloatImageOps.median(fovRidges)
        let rMad = FloatImageOps.median(fovRidges.map { abs($0 - rMed) }) * 1.4826
        let pixThresh = max(Float(0.025), (rMad + 0.006) * 2.5)

        var profile = [Float](repeating: 0, count: n)
        var continuity = [Float](repeating: 0, count: n)
        var validProfiles: [Float] = []

        for idx in 0 ..< n {
            var hits = 0
            var sum: Float = 0
            var cnt = 0
            if horizontal {
                let base = idx * w
                for x in 0 ..< w where fovMask[base + x] {
                    cnt += 1
                    let v = ridge[base + x]
                    sum += v
                    if v > pixThresh { hits += 1 }
                }
            } else {
                for y in 0 ..< h where fovMask[y * w + idx] {
                    cnt += 1
                    let v = ridge[y * w + idx]
                    sum += v
                    if v > pixThresh { hits += 1 }
                }
            }
            guard Double(cnt) >= minSpan else { continue }
            let cont = Float(hits) / Float(cnt)
            let meanR = sum / Float(cnt)
            continuity[idx] = cont
            let p = meanR * max(0, min(1, (cont - 0.20) / 0.25))
            profile[idx] = p
            validProfiles.append(p)
        }
        guard !validProfiles.isEmpty else { return ([], 0) }

        // Smooth 1D profile
        var smooth = profile
        for i in 1 ..< (n - 1) {
            smooth[i] = 0.25 * profile[i - 1] + 0.5 * profile[i] + 0.25 * profile[i + 1]
        }

        let med = FloatImageOps.median(validProfiles)
        let mad = FloatImageOps.median(validProfiles.map { abs($0 - med) }) * 1.4826
        let peakThresh = max(Float(0.012), med + max(5.0 * mad, 0.010))
        let minSep = max(6, n / 45)

        var lines: [Int] = []
        var contSum = 0.0
        for i in 0 ..< n {
            let v = smooth[i]
            if v < peakThresh || continuity[i] < 0.24 { continue }
            var isMax = true
            let lo = max(0, i - minSep)
            let hi = min(n - 1, i + minSep)
            for j in lo ... hi where j != i {
                if smooth[j] > v { isMax = false; break }
            }
            if isMax {
                lines.append(i)
                contSum += Double(continuity[i])
            }
        }
        let strength = lines.count >= 2 ? min(1.0, (contSum / Double(lines.count)) * 1.5) : 0.0
        return (lines, strength)
    }

    /// First line of the pair spanning `span` pixels (within a quarter of a 5×5 square) that is best centered.
    private static func centeredGridStart(lines: [Int], span: Double, dim: Int) -> Double? {
        let tolerance = span / 20.0
        let starts = lines.filter { start in
            lines.contains { abs(Double($0 - start) - span) <= tolerance }
        }
        let offCenter = { (start: Int) in abs(Double(start) + (span - Double(dim)) * 0.5) }
        return starts.min { offCenter($0) < offCenter($1) }.map(Double.init)
    }

    private static func estimateSpacing(lines: [Int], dim: Int) -> Double? {
        guard lines.count >= 2 else { return nil }
        let sorted = lines.sorted()
        var diffs: [Double] = []
        for i in 1 ..< sorted.count {
            let d = Double(sorted[i] - sorted[i - 1])
            if d >= Double(dim) * 0.035 && d <= Double(dim) * 0.92 {
                diffs.append(d)
            }
        }
        guard !diffs.isEmpty else { return nil }
        if diffs.count <= 2 {
            return diffs.reduce(0, +) / Double(diffs.count)
        }
        var bestVal = diffs[diffs.count / 2]
        var bestCount = 0
        for d in diffs {
            let inliers = diffs.filter { abs($0 - d) <= max(4.0, d * 0.10) }
            if inliers.count > bestCount {
                bestCount = inliers.count
                bestVal = inliers.sorted()[inliers.count / 2]
            }
        }
        return bestVal
    }

    private static func inpaintGridLines(flatLuma: [Float], gridMask: [Bool], width w: Int, height h: Int) -> [Float] {
        let count = w * h
        var valid = [Float](repeating: 0, count: count)
        var masked = [Float](repeating: 0, count: count)
        for i in 0 ..< count {
            if !gridMask[i] {
                valid[i] = 1.0
                masked[i] = flatLuma[i]
            }
        }
        let num = FloatImageOps.gaussianBlur(masked, width: w, height: h, sigma: 3.5)
        let den = FloatImageOps.gaussianBlur(valid, width: w, height: h, sigma: 3.5)
        var out = flatLuma
        for i in 0 ..< count where gridMask[i] && flatLuma[i] < 0.96 {
            let fill = num[i] / max(Float(1e-4), den[i])
            out[i] = max(flatLuma[i], fill)
        }
        return out
    }
}
