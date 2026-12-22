import Foundation

public struct GridAnalysisResult: Sendable {
    public let calibration: GridCalibration
    public let gridMask: [Bool]
    public let inpaintedLuma: [Float]
}

public enum GridDetector {
    public static func analyze(
        flatLuma: [Float],
        fovMask: [Bool],
        width w: Int,
        height h: Int,
        gridMode: GridMode,
        manualPxPerMicron: Double? = nil,
        enableSuppression: Bool = true,
        scaleFactor: Double = 1.0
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
        let pxPerUmOrig: Double

        if let manual = manualPxPerMicron, manual > 0 {
            pxPerUmOrig = manual
        } else if let sub = subSpacingWork, hLines.count >= 2, vLines.count >= 2 {
            let minDim = Double(min(w, h))
            let ratio = sub / minDim
            let largeSqWork: Double
            switch gridMode {
            case .singleSquare1mm:
                if ratio >= 0.08 && ratio <= 0.32 { largeSqWork = sub * 4.0 }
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

        let largeSqOrig = 1000.0 * pxPerUmOrig
        let spanSquares = gridMode.gridSpanUm / 1000.0
        let gridWOrig = largeSqOrig * spanSquares
        let gridHOrig = largeSqOrig * spanSquares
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
            largeSquarePx: largeSqOrig
        )

        return GridAnalysisResult(calibration: cal, gridMask: gridMask, inpaintedLuma: inpainted)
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
