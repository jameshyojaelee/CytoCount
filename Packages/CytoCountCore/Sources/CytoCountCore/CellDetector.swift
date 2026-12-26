import Foundation

public enum CellDetector {
    // Live-cell size and ghost rules, with the same values and meaning as in the Python engine.
    private static let trueToOuterRadius = 0.84 // cell radius / radius where the dark rim has half recovered
    private static let outerToRingMax = 1.5 // larger means the profile ran into a neighbor
    private static let ghostCenterDistance = 0.7 // outer radii: a weaker hit this close is a second hit on one cell
    private static let ghostFaintDistance = 2.0 // outer radii: a hit this close ...
    private static let ghostFaintRatio = 0.3 // ... with less than this share of the contrast is a halo artifact
    private static let rimFragmentDistance = 1.5 // outer radii: unstained dark hits this close are pieces of the rim
    private static let rulingHaloPx = 2 // working pixels beside a removed ruling where hits are checked like those on it
    static let smallCellPx = 6.5 // working pixels: below this the bright core of a live cell blurs away
    private static let minimumNoise = 0.012 // noise of the evened-out brightness is never taken as less than this
    /// A photo fails below this share of the focus limit: 10 for the default limit of 25, as in the engine contract.
    private static let failedFocusShare = 0.4
    private static let fringeLabB = -12.0 // stained hits on a live rim that are paler than this are color fringes

    public static func analyze(
        image: RGBImageBuffer,
        params: DetectionParams = DetectionParams()
    ) -> AnalysisResult {
        let tStart = Date()
        var timings: [String: Double] = [:]

        let t0 = Date()
        let params = params.sanitized().resolved(imageWidth: image.sourceWidth, imageHeight: image.sourceHeight)
        // An unruled slide has nothing to straighten or to remove.
        let isRuled = params.chamberType.rulingPitchUm != nil
        let prep = ImagePreprocessor.preprocess(image, maxDim: ImagePreprocessor.workingDimension(image, params: params))
        timings["preprocess"] = Date().timeIntervalSince(t0) * 1000.0

        let t1 = Date()
        let grid = GridDetector.analyze(
            flatLuma: prep.flatLuma,
            color: (prep.flatR, prep.flatG, prep.flatB),
            fovMask: prep.fovMask,
            width: prep.width,
            height: prep.height,
            gridMode: params.gridMode,
            manualPxPerMicron: params.manualPxPerMicron,
            enableSuppression: params.enableGridSuppression && isRuled,
            scaleFactor: prep.scaleFactor,
            chamberType: params.chamberType,
            autoDeskew: isRuled
        )
        timings["grid_detection"] = Date().timeIntervalSince(t1) * 1000.0

        let t2 = Date()
        let isLargeEnough = min(prep.width, prep.height) >= PreprocessedFrame.minimumSide
        var (cells, scene) = isLargeEnough ? detectCells(prep: prep, grid: grid, params: params) : ([], SceneSigns())
        // A cell is only called dead if it is blue, so one dead cell proves that the photo has color.
        var evidence = PhotoEvidence(
            hasColor: !(prep.isGrayscale && cells.allSatisfy(\.isLive)),
            cellWidthPx: params.expectedDiameterUm * grid.calibration.pxPerMicron * prep.scaleFactor
        )
        // Stained or not, every nucleus is what is counted. Its color stays on record.
        if params.countsStainedAsTarget { for i in cells.indices { cells[i].isLive = true } }
        timings["cell_detection"] = Date().timeIntervalSince(t2) * 1000.0

        let t3 = Date()
        func count() -> CountSummary {
            CountingEngine.summarize(
                cells: &cells, calibration: grid.calibration, params: params, imageSize: (prep.originalWidth, prep.originalHeight),
                evidence: evidence
            )
        }
        // Focus comes first. It is that of the counted cells, and blur alone also leaves much of a photo unexplained.
        var summary = count()
        let focus = CellFocus(prep: prep, grid: grid, cells: cells)
        if focus.score >= params.minFocusScore * failedFocusShare {
            evidence.unexplainedPct = scene.foreground.map { ($0.unexplainedPct * 100).rounded() / 100 }
            evidence.occupiedPct = scene.foreground.map { ($0.occupiedPct * 100).rounded() / 100 }
            evidence.largeBlobFovFraction = (scene.largeBlobFovFraction * 1e4).rounded() / 1e4
        } else {
            evidence.hasColor = false // stain cannot be seen in a blur either
        }
        summary = count()
        let quality = buildQuality(
            prep: prep, params: params, grid: grid, cells: cells, countWarnings: summary.warnings,
            countCodes: summary.warningCodes, invertedCount: scene.invertedCount, focus: focus
        )
        // Report the values that were used, so that the result can always be saved.
        var reported = params
        reported.dilutionFactor = params.effectiveDilutionFactor
        if params.customDepthMm != nil, params.effectiveDepthMm != params.customDepthMm { reported.customDepthMm = nil }
        timings["counting"] = Date().timeIntervalSince(t3) * 1000.0
        timings["total"] = Date().timeIntervalSince(tStart) * 1000.0

        return AnalysisResult(
            imageWidth: prep.originalWidth,
            imageHeight: prep.originalHeight,
            cells: cells,
            calibration: grid.calibration,
            quality: quality,
            summary: summary,
            params: reported,
            timingsMs: timings,
            evidence: evidence
        )
    }

    /// What the photo shows besides the cells that were found
    private struct SceneSigns {
        var invertedCount = 0
        /// Share of the view under dark areas far larger than a cell
        var largeBlobFovFraction = 0.0
        /// Nil when too little open glass is in view
        var foreground: CellForeground?
    }

    /// Stain thresholds that decide what is a cell. The user's own settings only decide its live or dead label.
    private static let stainDefaults = DetectionParams()

    /// The same thresholds, relaxed where the caller relaxed the color ones, as a lamp calibration does for pale stain.
    /// Stricter ones only change labels: a cell does not stop being one because it is hardly blue.
    /// Same rule as `cellStainLimits` in the web engine.
    static func stainLimits(for params: DetectionParams) -> DetectionParams {
        let isRelaxed = params.blueLabBThreshold >= stainDefaults.blueLabBThreshold
            && params.blueExcessThreshold <= stainDefaults.blueExcessThreshold && params.blueExcessThreshold > 0
        var limits = stainDefaults
        if isRelaxed {
            limits.blueLabBThreshold = params.blueLabBThreshold
            limits.blueExcessThreshold = params.blueExcessThreshold
        }
        return limits
    }

    /// Mean color of the middle of a hit.
    private struct StainColor {
        let labB: Double
        let blueExcess: Double
        let hue: Double
        let saturation: Double

        /// Two of the three blue criteria, or a pale but distinct blue.
        func isStained(_ p: DetectionParams) -> Bool {
            let hueInBlue = p.blueHueMin <= p.blueHueMax
                ? (hue >= p.blueHueMin && hue <= p.blueHueMax)
                : (hue >= p.blueHueMin || hue <= p.blueHueMax)
            let isBlueRGB = blueExcess >= p.blueExcessThreshold
            let votes = [labB <= p.blueLabBThreshold, isBlueRGB, hueInBlue && saturation >= p.minBlueSaturation]
            // The limit for pale stain is -3 by default and follows a stricter setting.
            let paleLabB = min(-3, p.blueLabBThreshold + 1.5)
            return votes.filter { $0 }.count >= 2 || (isBlueRGB && labB <= paleLabB && hueInBlue)
        }
    }

    /// A hit that passed as a cell. While hits are compared with each other, `cell` is live or dead by `stainLimits`.
    /// The label for the user's own thresholds is kept apart and goes in last, so that it cannot change what is found.
    private struct ValidatedHit {
        var cell: DetectedCell
        let label: (isLive: Bool, confidence: Double)
    }

    private struct RawCandidate {
        let x: Double
        let y: Double
        let r: Double
        let score: Double
        let isBrightChannel: Bool
        let wasSplit: Bool
        let precomputedCirc: Double?
    }

    private static func detectCells(
        prep: PreprocessedFrame,
        grid: GridAnalysisResult,
        params: DetectionParams
    ) -> (cells: [DetectedCell], scene: SceneSigns) {
        var prep = prep
        if let planes = grid.cleaned?.planes, planes.count == 4 {
            // Rulings are colored too: molded lines have blue edges that look like stain.
            (prep.flatR, prep.flatG, prep.flatB) = (planes[1], planes[2], planes[3])
        }
        let w = prep.width
        let h = prep.height
        let count = w * h
        let pxPerUmWork = grid.calibration.pxPerMicron * prep.scaleFactor

        // A cell far larger than the photo would otherwise turn the size range upside down.
        let smallest = max(1.5, (params.minCellDiameterUm * 0.5) * pxPerUmWork)
        let maxR = min(Double(min(w, h)) * 0.12, max(smallest + 2.2, (params.maxCellDiameterUm * 0.5) * pxPerUmWork))
        let minR = min(smallest, maxR)

        let luma = grid.inpaintedLuma

        // Signal channels
        var darkCombined = [Float](repeating: 0, count: count)
        var blueExcess = [Float](repeating: 0, count: count)
        var fovLumaSamples: [Float] = []
        fovLumaSamples.reserveCapacity(count / 4)

        for i in 0 ..< count {
            // Clipped channels and bright optical fringes cannot establish blue absorption.
            let bExc = prep.clippedColor[i] || prep.flatLuma[i] > 1.02 ? 0 : max(0, min(1, prep.flatB[i] - prep.flatR[i]))
            blueExcess[i] = bExc
            let dark = max(Float(0), min(Float(1), 1.0 - luma[i]))
            let blueSig = min(Float(1), bExc * 2.5)
            // Preserve connected foreground for weakly stained disks even when their
            // luma alone would leave gaps in the watershed mask.
            let pale = bExc > 0.035 && dark > 0.035 && prep.flatB[i] > prep.flatG[i] + 0.025
            darkCombined[i] = max(dark, blueSig * 0.9, pale ? 0.13 : 0)
            if prep.fovMask[i] && !grid.gridMask[i] && (i & 3) == 0 {
                fovLumaSamples.append(luma[i])
            }
        }
        guard fovLumaSamples.count >= 64 else { return ([], SceneSigns()) }
        let bgMed = glassLevel(fovLumaSamples)
        // Noise is read off the finest structure. The spread of all values would grow with the number of cells and with
        // shading, and raise the thresholds of a crowded slide until hardly any cell is left.
        let noiseSigma = max(minimumNoise, CellFocus.noiseLevel(
            prep.flatLuma, mask: (0 ..< count).map { prep.fovMask[$0] && !grid.gridMask[$0] }, width: w, height: h
        ))

        // Multi-scale LoG sigmas
        let minSigma = max(0.85, (minR * 0.65) / sqrt(2.0))
        let maxSigma = min(14.0, max(minSigma + 0.6, (maxR * 0.80) / sqrt(2.0)))
        let numScales = max(4, min(6, Int(round(log2(maxSigma / minSigma) * 2.4)) + 2))
        var sigmas: [Float] = []
        for k in 0 ..< numScales {
            let t = numScales > 1 ? Double(k) / Double(numScales - 1) : 0
            sigmas.append(Float(minSigma * pow(maxSigma / minSigma, t)))
        }

        var liveMax = [Float](repeating: 0, count: count)
        var liveBestSigma = [Float](repeating: sigmas[0], count: count)
        var darkMax = [Float](repeating: 0, count: count)
        var darkBestSigma = [Float](repeating: sigmas[0], count: count)

        for sf in sigmas {
            let logLive = FloatImageOps.negativeScaleNormalizedLoG(luma, width: w, height: h, sigma: sf)
            let logDark = FloatImageOps.negativeScaleNormalizedLoG(darkCombined, width: w, height: h, sigma: sf)
            for i in 0 ..< count {
                if logLive[i] > liveMax[i] {
                    liveMax[i] = logLive[i]
                    liveBestSigma[i] = sf
                }
                if logDark[i] > darkMax[i] {
                    darkMax[i] = logDark[i]
                    darkBestSigma[i] = sf
                }
            }
        }

        let borderMargin = min(max(2, Int((minR * 0.6).rounded())), max(2, min(w, h) / 20))
        let innerFOV = FloatImageOps.erodeMask(prep.fovMask, width: w, height: h, iterations: borderMargin)
        let useFOV = innerFOV.contains(true) ? innerFOV : prep.fovMask
        for i in 0 ..< count where !useFOV[i] {
            liveMax[i] = 0
            darkMax[i] = 0
        }

        let sensScale = max(0.45, min(1.85, 1.65 - 1.18 * params.sensitivity))
        let liveThresh = max(0.055 * sensScale, noiseSigma * 2.6 * sensScale)
        let darkThresh = max(0.072 * sensScale, noiseSigma * 3.1 * sensScale)
        let darkFgThresh = Float(max(0.11 * sensScale, noiseSigma * 3.6 * sensScale))

        var darkFg = [Bool](repeating: false, count: count)
        for i in 0 ..< count {
            darkFg[i] = prep.fovMask[i] && darkCombined[i] > darkFgThresh
        }
        if minR >= 3.2 {
            darkFg = FloatImageOps.dilateMask(FloatImageOps.erodeMask(darkFg, width: w, height: h, iterations: 1), width: w, height: h, iterations: 1)
        }
        darkFg = FloatImageOps.erodeMask(FloatImageOps.dilateMask(darkFg, width: w, height: h, iterations: 1), width: w, height: h, iterations: 1)

        let large = removeLargeBlobs(
            mask: &darkFg, luma: luma, width: w, height: h, maxArea: 10 * .pi * maxR * maxR
        )
        let brightThresh = bgMed + Float(max(0.050 * sensScale, noiseSigma * 2.4))
        let foreground = (0 ..< count).map { darkFg[$0] || (prep.fovMask[$0] && luma[$0] > brightThresh) }

        let peakRadius = max(2, Int((minR * 1.0).rounded()))
        let invScale = 1.0 / max(prep.scaleFactor, 1e-6)

        let limits = stainLimits(for: params)
        var labels: [(isLive: Bool, confidence: Double)] = []
        /// The cell of a hit, numbered so that its label can be found again.
        func numbered(_ hit: ValidatedHit) -> DetectedCell {
            var cell = hit.cell
            cell.id = labels.count
            labels.append(hit.label)
            return cell
        }

        // (A) Bright-core live peaks
        let liveCoreMin = Double(bgMed) + max(0.036 * sensScale, noiseSigma * 1.7)
        var validatedLive: [DetectedCell] = []
        var liveWorkCircles: [(x: Double, y: Double, r: Double)] = []
        var liveHaloExclusion = [Bool](repeating: false, count: count)

        for y in peakRadius ..< max(peakRadius, h - peakRadius) {
            for x in peakRadius ..< max(peakRadius, w - peakRadius) {
                let idx = y * w + x
                let val = Double(liveMax[idx])
                if large[idx] || val < liveThresh || Double(luma[idx]) < liveCoreMin { continue }
                if !isLocalMaximum(liveMax, width: w, height: h, x: x, y: y, radius: peakRadius) { continue }
                let rEst = Double(liveBestSigma[idx]) * sqrt(2.0)
                if rEst < minR * 0.60 || rEst > maxR * 1.25 { continue }

                let cand = RawCandidate(x: Double(x), y: Double(y), r: rEst, score: val, isBrightChannel: true, wasSplit: false, precomputedCirc: nil)
                if let hit = validateCandidate(
                    cand: cand, luma: luma, foreground: foreground, prep: prep, grid: grid, params: params, limits: limits,
                    sensScale: sensScale, noiseSigma: noiseSigma, liveThresh: liveThresh,
                    invScale: invScale, liveWorkCircles: [], maxR: maxR, bgMed: Double(bgMed)
                ) {
                    validatedLive.append(numbered(hit))
                    liveWorkCircles.append((Double(x), Double(y), rEst))
                    // The whole dark rim, as in the web engine. Stained pixels inside it stay in, see below.
                    let exclR = max(rEst * 1.9, minR * 1.6)
                    let rr = Int(ceil(exclR))
                    let rSq = exclR * exclR
                    for ey in max(0, y - rr) ... min(h - 1, y + rr) {
                        for ex in max(0, x - rr) ... min(w - 1, x + rr) {
                            let dx = Double(ex - x), dy = Double(ey - y)
                            if dx * dx + dy * dy <= rSq {
                                liveHaloExclusion[ey * w + ex] = true
                            }
                        }
                    }
                }
            }
        }

        // (B) Dark / Trypan Blue peaks + watershed clump splitting
        var darkFgClean = [Bool](repeating: false, count: count)
        let bluePixMin = Float(stainDefaults.blueExcessThreshold * 0.8)
        for i in 0 ..< count {
            darkFgClean[i] = darkFg[i] && (!liveHaloExclusion[i] || blueExcess[i] >= bluePixMin)
        }

        var validatedDark: [DetectedCell] = []
        let darkCandidates: [RawCandidate]
        if params.splitClumps {
            darkCandidates = detectDarkWithWatershed(
                darkFg: darkFgClean,
                darkMax: darkMax,
                darkBestSigma: darkBestSigma,
                width: w,
                height: h,
                minR: minR,
                maxR: maxR,
                peakRadius: peakRadius,
                darkThresh: darkThresh,
                params: params
            )
        } else {
            var list: [RawCandidate] = []
            for y in peakRadius ..< max(peakRadius, h - peakRadius) {
                for x in peakRadius ..< max(peakRadius, w - peakRadius) {
                    let idx = y * w + x
                    guard darkFgClean[idx], Double(darkMax[idx]) >= darkThresh else { continue }
                    guard isLocalMaximum(darkMax, width: w, height: h, x: x, y: y, radius: peakRadius) else { continue }
                    let rEst = Double(darkBestSigma[idx]) * sqrt(2.0)
                    list.append(RawCandidate(x: Double(x), y: Double(y), r: rEst, score: Double(darkMax[idx]), isBrightChannel: false, wasSplit: false, precomputedCirc: nil))
                }
            }
            darkCandidates = list
        }

        for cand in darkCandidates {
            if cand.r < minR * 0.65 || cand.r > maxR * 1.25 { continue }
            if let hit = validateCandidate(
                cand: cand, luma: luma, foreground: foreground, prep: prep, grid: grid, params: params, limits: limits,
                sensScale: sensScale, noiseSigma: noiseSigma, liveThresh: liveThresh,
                invScale: invScale, liveWorkCircles: liveWorkCircles, maxR: maxR, bgMed: Double(bgMed)
            ) {
                validatedDark.append(numbered(hit))
            }
        }

        // Through an eyepiece, cells are textured and lit from one side, so one cell gives several hits. On a ruled
        // slide, and in a color photo of any field, the cells themselves show how large and how bright a whole one is.
        // The monochrome captures of a Countess 3 have neither texture nor side light.
        let isColorField = params.gridMode == .freeFOV && !prep.isGrayscale && params.chamberType != .countess3
        let look = grid.cleaned != nil || isColorField
            ? PhotoLook(
                hits: validatedLive, luma: luma, prep: prep, maxR: maxR, minDiameter: params.minCellDiameterUm * pxPerUmWork,
                expectedDiameter: params.expectedDiameterUm * pxPerUmWork
            ) : nil
        validatedLive = refineLiveCells(
            validatedLive, luma: luma, background: Double(bgMed), prep: prep, pxPerUm: pxPerUmWork, params: params, look: look,
            // Beside rulings, light from one side puts the bright spot of a cell off its center too.
            centersHits: grid.cleaned == nil
        )
        if let look { validatedDark = look.wholeDarkCells(validatedDark, live: validatedLive, skipsSpecks: grid.cleaned == nil) }
        // A bright ring can yield several small LoG peaks around a single dark cell.
        validatedLive.removeAll { peak in
            let onHalo = validatedDark.contains { body in
                let d = hypot(peak.x - body.x, peak.y - body.y) / body.radiusPx
                return d >= 0.8 && d <= 1.7 && peak.radiusPx <= body.radiusPx
                    && peak.coreContrast < -body.coreContrast
            }
            guard onHalo, let outer = peak.outerRadiusPx else { return false }
            // A touching live cell has its own dark rim on both sides of the peak.
            var rim = 0
            for k in 0 ..< 12 {
                let a = Double(k) * .pi / 6
                let x = Int(((peak.x + 0.8 * outer * cos(a)) * prep.scaleFactor).rounded())
                let y = Int(((peak.y + 0.8 * outer * sin(a)) * prep.scaleFactor).rounded())
                if x >= 0, x < w, y >= 0, y < h, luma[y * w + x] < bgMed - 0.06 { rim += 1 }
            }
            return rim < 7
        }
        validatedDark = droppingRimFragments(validatedDark, live: validatedLive)

        var kept = nmsCircles(validatedLive + validatedDark, iouThreshold: params.nmsIoUThreshold)
        kept.sort { a, b in
            let rowA = Int((a.y / 20.0).rounded())
            let rowB = Int((b.y / 20.0).rounded())
            return rowA == rowB ? a.x < b.x : rowA < rowB
        }
        for i in 0 ..< kept.count {
            (kept[i].isLive, kept[i].confidence) = labels[kept[i].id]
            kept[i].id = i + 1
        }
        var scene = SceneSigns()
        scene.invertedCount = countInvertedCells(
            darkMax: darkMax, sigma: darkBestSigma, luma: luma, visible: useFOV, width: w, height: h,
            background: Double(bgMed), minR: minR, maxR: maxR, floor: 0.06 * sensScale
        )
        let open = CellForeground.openView(prep, margin: 0)
        scene.largeBlobFovFraction = Double(zip(large, open).filter { $0 && $1 }.count) / Double(max(open.filter { $0 }.count, 1))
        scene.foreground = CellForeground(luma: luma, background: Double(bgMed), noise: noiseSigma, cells: kept, prep: prep, grid: grid)
        return (kept, scene)
    }

    /// Brightness of plain glass. That is the median as long as most of the view is glass. The dark rims of a crowded slide
    /// pull the median down, so that the gaps between cells would pass for bright cells. Then it is the most common level.
    static func glassLevel(_ luma: [Float]) -> Float {
        let median = FloatImageOps.median(luma)
        let binsPerUnit: Float = 200, reach = 2
        var bins = [Int](repeating: 0, count: 2 * Int(binsPerUnit) + 1)
        for v in luma { bins[max(0, min(bins.count - 1, Int((v * binsPerUnit).rounded())))] += 1 }
        let sums = (reach ..< bins.count - reach).map { i in bins[i - reach ... i + reach].reduce(0, +) }
        guard let top = sums.indices.max(by: { sums[$0] < sums[$1] }) else { return median }
        let peak = Float(top + reach) / binsPerUnit
        return peak > median + 0.01 ? FloatImageOps.median(luma.filter { abs($0 - peak) <= 0.02 }) : median
    }

    /// Number of round dark bodies with a bright halo on nearly all sides: live cells in phase contrast, or ones far out
    /// of focus. The body has to be dark all over, which the dark ring of an ordinary live cell is not.
    private static func countInvertedCells(
        darkMax: [Float], sigma: [Float], luma: [Float], visible: [Bool], width w: Int, height h: Int, background: Double,
        minR: Double, maxR: Double, floor: Double
    ) -> Int {
        let radius = max(2, Int((minR * 1.2).rounded()))
        guard min(w, h) > 2 * radius else { return 0 }
        var found = 0
        for y in radius ..< (h - radius) {
            for x in radius ..< (w - radius) {
                let i = y * w + x
                let depth = background - Double(luma[i])
                guard visible[i], Double(darkMax[i]) >= 0.6 * floor, depth >= floor else { continue }
                let r = Double(sigma[i]) * sqrt(2.0)
                guard r >= minR, r <= maxR, isLocalMaximum(darkMax, width: w, height: h, x: x, y: y, radius: radius) else { continue }
                var body = 0.0, brightest = -Double.infinity, halos = 0
                for ray in rays {
                    func at(_ d: Double) -> Double {
                        let px = max(0, min(w - 1, Int((Double(x) + d * ray.x).rounded())))
                        let py = max(0, min(h - 1, Int((Double(y) + d * ray.y).rounded())))
                        return Double(luma[py * w + px])
                    }
                    let v = (at(0) + at(0.35 * r) + at(0.6 * r)) / 3
                    body += v / Double(rays.count)
                    brightest = max(brightest, v)
                    let halo = stride(from: 0.9 * r, through: 1.8 * r + 1, by: 0.5).map(at).max() ?? 0
                    if halo > background + max(0.03, 0.25 * depth) { halos += 1 }
                }
                if background - body >= floor, brightest <= background - 0.4 * (background - body), halos >= 12 { found += 1 }
            }
        }
        return found
    }

    /// Radius in working pixels at which the dark rim of a live cell has half faded.
    ///
    /// Uses the median over 16 directions, so a neighbor on one side does not distort the profile.
    private static func outerRadius(
        x cx: Double, y cy: Double, luma: [Float], background: Double, width w: Int, height h: Int, pxPerUm: Double,
        params: DetectionParams
    ) -> Double? {
        let step = 0.4 * pxPerUm
        let count = Int((0.75 * params.maxCellDiameterUm / 0.4).rounded(.up)) + 1
        let lo = max(1, Int((0.25 * params.minCellDiameterUm / 0.4).rounded(.up)))
        let hi = min(count - 1, max(lo + 2, Int((0.55 * params.maxCellDiameterUm / 0.4).rounded(.up))))
        guard step > 0, lo < hi else { return nil }

        let profile = (0 ..< count).map { i -> Double in
            let radius = Double(i) * step
            let ring = (0 ..< 16).map { k -> Float in
                let a = Double(k) * .pi / 8
                let x = max(0, min(Double(w - 1), cx + radius * cos(a)))
                let y = max(0, min(Double(h - 1), cy + radius * sin(a)))
                let x0 = min(w - 2, Int(x)), y0 = min(h - 2, Int(y))
                let u = Float(x - Double(x0)), v = Float(y - Double(y0))
                let p = y0 * w + x0
                return (luma[p] * (1 - u) + luma[p + 1] * u) * (1 - v) + (luma[p + w] * (1 - u) + luma[p + w + 1] * u) * v
            }
            return Double(FloatImageOps.median(ring)) - background
        }
        // The first dip that is nearly as deep as the deepest one is this cell's own rim.
        guard let deepest = (lo ..< hi).min(by: { profile[$0] < profile[$1] }) else { return nil }
        let rim = (lo ..< hi).first {
            profile[$0] <= 0.6 * profile[deepest] && profile[$0] <= profile[$0 - 1] && profile[$0] <= profile[$0 + 1]
        } ?? deepest
        let faded = (rim ..< count).first { profile[$0] >= 0.5 * profile[rim] } ?? count - 1
        return min(Double(faded) * step, outerToRingMax * Double(rim) * step)
    }

    /// Measures the true size of live cells, then drops undersized hits and ghosts next to a stronger live cell.
    ///
    /// `radiusPx` stays the radius of the bright core, which overlap removal relies on.
    private static func refineLiveCells(
        _ cells: [DetectedCell], luma: [Float], background: Double, prep: PreprocessedFrame, pxPerUm: Double,
        params: DetectionParams, look: PhotoLook?, centersHits: Bool
    ) -> [DetectedCell] {
        let scale = prep.scaleFactor
        var measured: [(cell: DetectedCell, outer: Double)] = []
        for var cell in cells where look?.isWholeCell(cell) ?? true {
            let outer: Double
            if centersHits, let whole = look?.cellBehind(cell) {
                (cell.x, cell.y) = ((whole.x * 100).rounded() / 100, (whole.y * 100).rounded() / 100)
                outer = whole.outline * scale * PhotoLook.outlineToCell / trueToOuterRadius
            } else {
                // Without a usable profile, fall back to the usual ratio between core and whole cell.
                outer = outerRadius(
                    x: cell.x * scale, y: cell.y * scale, luma: luma, background: background, width: prep.width,
                    height: prep.height, pxPerUm: pxPerUm, params: params
                ) ?? cell.radiusPx * scale * 2
            }
            cell.outerRadiusPx = (outer / scale * 100).rounded() / 100
            cell.diameterUm = (2 * trueToOuterRadius * outer / max(pxPerUm, 1e-9) * 100).rounded() / 100
            if cell.diameterUm >= params.minCellDiameterUm { measured.append((cell, outer / scale)) }
        }
        measured.sort { $0.cell.coreContrast > $1.cell.coreContrast }
        var kept: [(cell: DetectedCell, outer: Double)] = []
        for candidate in measured {
            // A weak bright gap between two touching rims is not a third center.
            var adjacentRims = 0
            let isGhost = kept.contains { strong in
                let distance = hypot(candidate.cell.x - strong.cell.x, candidate.cell.y - strong.cell.y)
                if distance < 1.4 * strong.outer, candidate.cell.radiusPx < 0.6 * strong.cell.radiusPx,
                   candidate.cell.coreContrast < 0.5 * strong.cell.coreContrast { adjacentRims += 1 }
                if let look, look.isSameCell(candidate.cell, strong.cell, background: background) { return true }
                return distance < ghostCenterDistance * strong.outer
                    || (distance <= ghostFaintDistance * strong.outer
                        && candidate.cell.coreContrast < ghostFaintRatio * strong.cell.coreContrast)
            }
            if !isGhost && adjacentRims < 2 { kept.append(candidate) }
        }
        return kept.map(\.cell)
    }

    /// Removes unstained dark hits on or between the rims of live cells, and pale blue ones on a rim: those are color
    /// fringes of the lens, not stained cells.
    private static func droppingRimFragments(_ dark: [DetectedCell], live: [DetectedCell]) -> [DetectedCell] {
        dark.filter { hit in
            if !hit.isLive {
                var neighbors = 0
                for cell in live where hypot(hit.x - cell.x, hit.y - cell.y) < 1.2 * (cell.outerRadiusPx ?? cell.radiusPx) {
                    neighbors += 1
                    if neighbors >= 2 { return false }
                }
            }
            let reach = hit.isLive ? rimFragmentDistance : (hit.labB > fringeLabB ? 1.0 : 0.0)
            return reach == 0 || live.allSatisfy {
                hypot(hit.x - $0.x, hit.y - $0.y) >= reach * ($0.outerRadiusPx ?? $0.radiusPx)
            }
        }
    }

    static func isLocalMaximum(_ arr: [Float], width w: Int, height h: Int, x: Int, y: Int, radius: Int) -> Bool {
        let v = arr[y * w + x]
        let y0 = max(0, y - radius), y1 = min(h - 1, y + radius)
        let x0 = max(0, x - radius), x1 = min(w - 1, x + radius)
        for ny in y0 ... y1 {
            let base = ny * w
            for nx in x0 ... x1 where nx != x || ny != y {
                if arr[base + nx] > v { return false }
            }
        }
        return true
    }

    /// Binary max-heap of pixels, so splitting a large clump stays fast.
    private struct PixelHeap {
        private var items: [(score: Float, index: Int)] = []

        mutating func push(_ score: Float, _ index: Int) {
            items.append((score, index))
            var i = items.count - 1
            while i > 0, items[(i - 1) / 2].score < items[i].score {
                items.swapAt(i, (i - 1) / 2)
                i = (i - 1) / 2
            }
        }

        mutating func pop() -> Int? {
            guard let top = items.first else { return nil }
            let last = items.removeLast()
            guard !items.isEmpty else { return top.index }
            items[0] = last
            var i = 0
            while true {
                var largest = i
                for child in [2 * i + 1, 2 * i + 2] where child < items.count && items[child].score > items[largest].score {
                    largest = child
                }
                if largest == i { return top.index }
                items.swapAt(i, largest)
                i = largest
            }
        }
    }

    /// Measure darkness relative to the local flat field. A dim side of a slide is not precipitate.
    private static func removeLargeBlobs(
        mask: inout [Bool], luma: [Float], width w: Int, height h: Int, maxArea: Double
    ) -> [Bool] {
        let dark = mask.indices.map { mask[$0] && luma[$0] < 0.91 }
        let (_, areas) = components(dark, width: w, height: h)
        var large = [Bool](repeating: false, count: mask.count)
        for area in areas where Double(area.count) > maxArea {
            for i in area { large[i] = true; mask[i] = false }
        }
        return large
    }

    private static func components(_ darkFg: [Bool], width w: Int, height h: Int) -> ([Int], [[Int]]) {
        let count = w * h
        // Connected components on darkFg
        var ccLabels = [Int](repeating: 0, count: count)
        var ccCount = 0
        var queue: [Int] = []
        queue.reserveCapacity(256)
        var ccPoints: [[Int]] = [[]]

        for i in 0 ..< count where darkFg[i] && ccLabels[i] == 0 {
            ccCount += 1
            ccLabels[i] = ccCount
            queue.removeAll(keepingCapacity: true)
            queue.append(i)
            var pts: [Int] = []
            while !queue.isEmpty {
                let cur = queue.removeLast()
                pts.append(cur)
                let cx = cur % w, cy = cur / w
                if cx > 0 { let n = cur - 1; if darkFg[n] && ccLabels[n] == 0 { ccLabels[n] = ccCount; queue.append(n) } }
                if cx + 1 < w { let n = cur + 1; if darkFg[n] && ccLabels[n] == 0 { ccLabels[n] = ccCount; queue.append(n) } }
                if cy > 0 { let n = cur - w; if darkFg[n] && ccLabels[n] == 0 { ccLabels[n] = ccCount; queue.append(n) } }
                if cy + 1 < h { let n = cur + w; if darkFg[n] && ccLabels[n] == 0 { ccLabels[n] = ccCount; queue.append(n) } }
            }
            ccPoints.append(pts)
        }

        return (ccLabels, ccPoints)
    }

    /// Connected components + priority-queue seeded watershed for touching cell clumps.
    private static func detectDarkWithWatershed(
        darkFg: [Bool],
        darkMax: [Float],
        darkBestSigma: [Float],
        width w: Int,
        height h: Int,
        minR: Double,
        maxR: Double,
        peakRadius: Int,
        darkThresh: Double,
        params: DetectionParams
    ) -> [RawCandidate] {
        let count = w * h
        let (ccLabels, ccPoints) = components(darkFg, width: w, height: h)

        let minArea = max(5, Int(Double.pi * (minR * 0.55) * (minR * 0.55)))
        var out: [RawCandidate] = []
        var regionOf = [Int32](repeating: 0, count: count)

        for ccID in ccPoints.indices.dropFirst() {
            let pts = ccPoints[ccID]
            if pts.count < minArea { continue }

            // Find local LoG maxima inside this component
            var seeds: [Int] = []
            for p in pts {
                if Double(darkMax[p]) < darkThresh { continue }
                let px = p % w, py = p / w
                if isLocalMaximum(darkMax, width: w, height: h, x: px, y: py, radius: peakRadius) {
                    seeds.append(p)
                }
            }
            if seeds.isEmpty { continue }

            // Check parent component shape to reject unsplit elongated dust fibers
            let (ccCirc, ccAspect) = shapeMetrics(points: pts, width: w)
            if ccAspect > 2.35 && ccCirc < 0.45 {
                continue
            }

            if seeds.count == 1 {
                let area = Double(pts.count)
                let rEq = sqrt(area / .pi)
                if rEq < minR * 0.60 || rEq > maxR * 1.45 { continue }
                if ccCirc < params.minCircularity * 0.85 || ccAspect > params.maxAspectRatio { continue }
                var sx = 0.0, sy = 0.0
                var maxScore = 0.0
                for p in pts {
                    sx += Double(p % w); sy += Double(p / w)
                    maxScore = max(maxScore, Double(darkMax[p]))
                }
                let cx = sx / area, cy = sy / area
                let rLog = Double(darkBestSigma[Int(cy.rounded()) * w + Int(cx.rounded())]) * sqrt(2.0)
                let rEst = max(minR * 0.75, min(maxR * 1.15, 0.55 * rEq + 0.45 * rLog))
                out.append(RawCandidate(x: cx, y: cy, r: rEst, score: maxScore, isBrightChannel: false, wasSplit: false, precomputedCirc: ccCirc))
            } else {
                // Multi-seed watershed split: flood from the seeds, highest response first
                var frontier = PixelHeap()
                for (sIdx, sp) in seeds.enumerated() {
                    regionOf[sp] = Int32(sIdx + 1)
                    frontier.push(darkMax[sp], sp)
                }
                var buckets = [[Int]](repeating: [], count: seeds.count + 1)
                while let idx = frontier.pop() {
                    let label = regionOf[idx]
                    buckets[Int(label)].append(idx)
                    let cx = idx % w, cy = idx / w
                    let neighbors = (
                        cx > 0 ? idx - 1 : -1, cx + 1 < w ? idx + 1 : -1, cy > 0 ? idx - w : -1, cy + 1 < h ? idx + w : -1
                    )
                    for nb in [neighbors.0, neighbors.1, neighbors.2, neighbors.3]
                        where nb >= 0 && ccLabels[nb] == ccID && regionOf[nb] == 0 {
                        regionOf[nb] = label
                        frontier.push(darkMax[nb], nb)
                    }
                }
                for lbl in 1 ... seeds.count {
                    let sub = buckets[lbl]
                    if sub.count < minArea { continue }
                    let area = Double(sub.count)
                    let rEq = sqrt(area / .pi)
                    if rEq < minR * 0.60 || rEq > maxR * 1.45 { continue }
                    let (circ, aspect) = shapeMetrics(points: sub, width: w)
                    if circ < params.minCircularity * 0.85 || aspect > params.maxAspectRatio { continue }
                    var sx = 0.0, sy = 0.0, maxScore = 0.0
                    for p in sub {
                        sx += Double(p % w); sy += Double(p / w)
                        maxScore = max(maxScore, Double(darkMax[p]))
                    }
                    let cx = sx / area, cy = sy / area
                    let rLog = Double(darkBestSigma[Int(cy.rounded()) * w + Int(cx.rounded())]) * sqrt(2.0)
                    let rEst = max(minR * 0.75, min(maxR * 1.15, 0.55 * rEq + 0.45 * rLog))
                    out.append(RawCandidate(x: cx, y: cy, r: rEst, score: maxScore, isBrightChannel: false, wasSplit: true, precomputedCirc: circ))
                }
            }
        }
        return out
    }

    private static func shapeMetrics(points: [Int], width w: Int) -> (circularity: Double, aspect: Double) {
        let n = Double(points.count)
        guard n > 3 else { return (0, 99) }
        let ptSet = Set(points)
        var perim = 0.0
        var sumX = 0.0, sumY = 0.0
        for p in points {
            let x = p % w, y = p / w
            sumX += Double(x); sumY += Double(y)
            if !ptSet.contains(p - 1) || !ptSet.contains(p + 1) || !ptSet.contains(p - w) || !ptSet.contains(p + w) {
                perim += 1.0
            }
        }
        let perimAdj = max(perim * 1.08, 1.0)
        let circ = max(0.0, min(1.0, (4.0 * .pi * n) / (perimAdj * perimAdj)))

        let mx = sumX / n, my = sumY / n
        var cxx = 0.15, cyy = 0.15, cxy = 0.0
        for p in points {
            let dx = Double(p % w) - mx
            let dy = Double(p / w) - my
            cxx += dx * dx / n
            cyy += dy * dy / n
            cxy += dx * dy / n
        }
        let trace = cxx + cyy
        let det = cxx * cyy - cxy * cxy
        let disc = max(0.0, trace * trace * 0.25 - det)
        let lam1 = trace * 0.5 + sqrt(disc)
        let lam2 = max(trace * 0.5 - sqrt(disc), 1e-4)
        return (circ, sqrt(lam1 / lam2))
    }

    private static func validateCandidate(
        cand: RawCandidate,
        luma: [Float],
        foreground: [Bool],
        prep: PreprocessedFrame,
        grid: GridAnalysisResult,
        params: DetectionParams,
        limits: DetectionParams,
        sensScale: Double,
        noiseSigma: Double,
        liveThresh: Double,
        invScale: Double,
        liveWorkCircles: [(x: Double, y: Double, r: Double)],
        maxR: Double,
        bgMed: Double
    ) -> ValidatedHit? {
        let w = prep.width, h = prep.height
        let cx = cand.x, cy = cand.y, rW = cand.r
        let patchR = max(5, Int(ceil(rW * 1.85)))
        let x0 = max(0, Int(cx.rounded()) - patchR), x1 = min(w - 1, Int(cx.rounded()) + patchR)
        let y0 = max(0, Int(cy.rounded()) - patchR), y1 = min(h - 1, Int(cy.rounded()) + patchR)
        guard x1 - x0 >= 4, y1 - y0 >= 4 else { return nil }

        // Where a whole cell is only a few pixels wide, the next pixel is its dark rim. Same middle as in the web engine.
        let isTiny = params.expectedDiameterUm * grid.calibration.pxPerMicron * prep.scaleFactor < smallCellPx
        let coreLim = isTiny && rW < 2.8 ? 0.9 : max(1.1, rW * 0.58)
        let bodyLim = max(1.8, rW * 1.12)
        let ringLo = max(1.2, rW * 0.72), ringHi = max(2.6, rW * 1.32)
        let wideRingHi = min(maxR * 1.15, max(ringHi, rW * 1.85))
        let bgLo = max(2.2, rW * 1.32), bgHi = max(4.2, rW * 1.82)

        var coreLumaSum = 0.0, coreCount = 0, coreMaxLuma = -1.0
        var coreBlueExcessSum = 0.0
        var coreHues: [Double] = []
        var coreSatSum = 0.0, coreValSum = 0.0
        var coreLabLSum = 0.0, coreLabASum = 0.0, coreLabBSum = 0.0
        var coreGridHits = 0

        var ringLumaSum = 0.0, ringCount = 0
        var bgLumas: [Float] = []
        var ringSectorMin = [Double](repeating: 99.0, count: 8)
        var wideRingSectorMin = [Double](repeating: 99.0, count: 8)
        var bgSectorMax = [Double](repeating: -99.0, count: 8)

        for py in y0 ... y1 {
            let row = py * w
            let dy = Double(py) - cy
            for px in x0 ... x1 {
                let dx = Double(px) - cx
                let dist = hypot(dx, dy)
                let idx = row + px
                let lv = Double(luma[idx])

                if dist <= coreLim {
                    coreCount += 1
                    coreLumaSum += lv
                    if lv > coreMaxLuma { coreMaxLuma = lv }
                    if grid.gridMask[idx] { coreGridHits += 1 }
                    if !prep.clippedColor[idx] {
                        let fr = Double(prep.flatR[idx]), fg = Double(prep.flatG[idx]), fb = Double(prep.flatB[idx])
                        coreBlueExcessSum += (fb - fr)
                        let nr = min(1.0, max(0.0, fr * 0.80))
                        let ng = min(1.0, max(0.0, fg * 0.80))
                        let nb = min(1.0, max(0.0, fb * 0.80))
                        let hsv = ColorMath.rgbToHSV(r: nr, g: ng, b: nb)
                        let lab = ColorMath.rgbToLAB(r: nr, g: ng, b: nb)
                        coreHues.append(hsv.h)
                        coreSatSum += hsv.s; coreValSum += hsv.v
                        coreLabLSum += lab.l; coreLabASum += lab.a; coreLabBSum += lab.b
                    }
                }
                if dist >= ringLo && dist <= wideRingHi {
                    let sec = Int(floor(((atan2(dy, dx) + .pi) / (2.0 * .pi)) * 8.0)) & 7
                    if lv < wideRingSectorMin[sec] { wideRingSectorMin[sec] = lv }
                    if dist <= ringHi {
                        ringCount += 1
                        ringLumaSum += lv
                        if lv < ringSectorMin[sec] { ringSectorMin[sec] = lv }
                    }
                }
                if dist >= bgLo && dist <= bgHi {
                    bgLumas.append(luma[idx])
                    let sec = Int(floor(((atan2(dy, dx) + .pi) / (2.0 * .pi)) * 8.0)) & 7
                    if lv > bgSectorMax[sec] { bgSectorMax[sec] = lv }
                }
            }
        }
        guard coreCount > 0, !bgLumas.isEmpty else { return nil }

        let coreLuma = coreLumaSum / Double(coreCount)
        let bgLuma = Double(FloatImageOps.median(bgLumas))
        let coreContrast = coreLuma - bgLuma
        let ringLuma = ringCount > 0 ? (ringLumaSum / Double(ringCount)) : bgLuma
        let haloContrast = coreLuma - ringLuma

        let colorCount = Double(max(1, coreHues.count))
        let bExcess = coreBlueExcessSum / colorCount
        let meanH = ColorMath.circularMeanDegrees(coreHues)
        let meanS = coreSatSum / colorCount
        let meanV = coreValSum / colorCount
        let meanLabL = coreLabLSum / colorCount
        let meanLabA = coreLabASum / colorCount
        let meanLabB = coreLabBSum / colorCount

        let color = StainColor(labB: meanLabB, blueExcess: bExcess, hue: meanH, saturation: meanS)
        let isDarkInterior = coreContrast < -0.04 && coreHues.count * 2 >= coreCount
        let isStained = isDarkInterior && color.isStained(limits)
        let isDead = isDarkInterior && color.isStained(params)
        let softStain = isStained && bExcess >= limits.blueExcessThreshold && meanLabB <= -3

        if cand.isBrightChannel && !isStained {
            if coreContrast < max(0.032 * sensScale, noiseSigma * 1.6) { return nil }
            let secThresh = coreLuma - max(0.065 * sensScale, noiseSigma * 2.3)
            let darkSectors = ringSectorMin.filter { $0 < secThresh }.count
            if darkSectors < 6 {
                let minRWork = max(1.5, params.minCellDiameterUm * 0.5 * grid.calibration.pxPerMicron * prep.scaleFactor)
                guard rW >= minRWork * 0.85, coreLuma >= bgMed + max(0.06, noiseSigma * 2.5) else { return nil }
                let wideThresh = min(secThresh, bgMed - max(0.04, noiseSigma * 1.8))
                let wideDarkSectors = wideRingSectorMin.filter { $0 < wideThresh }.count
                if wideDarkSectors < 7 { return nil }
            }
        } else {
            let minimum = softStain ? max(0.04, noiseSigma * 1.6) : max(0.09 * sensScale, noiseSigma * 3.2)
            if -coreContrast < minimum { return nil }
            if !params.splitClumps && isStained {
                var points: [Int] = []
                for y in y0 ... y1 {
                    for x in x0 ... x1 where foreground[y * w + x] { points.append(y * w + x) }
                }
                let shape = shapeMetrics(points: points, width: w)
                if shape.aspect > 2.35 && shape.circularity < 0.45 { return nil }
            }
            if !isStained {
                for lc in liveWorkCircles {
                    if hypot(cx - lc.x, cy - lc.y) < (lc.r + rW) * 0.95 { return nil }
                }
                if coreMaxLuma > bgLuma + 0.04 { return nil }
                // Part of something long and thin, such as a dust fiber or a ruling line
                let wideLim = max(3.5, rW * 1.85)
                let wide = weightedAspect(x0: x0, x1: x1, y0: y0, y1: y1) { px, py in
                    hypot(Double(px) - cx, Double(py) - cy) <= wideLim ? max(0, bgLuma - Double(luma[py * w + px])) : 0
                }
                if (wide ?? 99) > 1.75 { return nil }
                if -coreContrast < max(0.16 * sensScale, noiseSigma * 4.8) { return nil }
                // Without color, a stained cell is nothing but a soft dark spot either.
                if grid.cleaned != nil, !prep.isGrayscale, isSoftShade(luma, width: w, height: h, x: cx, y: cy, radius: rW) { return nil }
            }
            let outerThresh = coreLuma + (softStain ? minimum * 0.8 : max(0.075 * sensScale, noiseSigma * 2.5))
            let brightSectors = bgSectorMax.filter { $0 > outerThresh }.count
            if brightSectors < (isStained ? 5 : 7) { return nil }
        }

        if let cleaned = grid.cleaned, isRulingRemnant(
            cand, cleaned: cleaned, luma: luma, width: w, height: h, background: bgLuma, contrast: coreContrast,
            minR: params.minCellDiameterUm * 0.5 * grid.calibration.pxPerMicron * prep.scaleFactor
        ) { return nil }

        // Local weighted aspect ratio & solidity
        func deviation(_ px: Int, _ py: Int) -> Double {
            hypot(Double(px) - cx, Double(py) - cy) <= bodyLim ? abs(Double(luma[py * w + px]) - bgLuma) : 0
        }
        guard let aspect = weightedAspect(x0: x0, x1: x1, y0: y0, y1: y1, deviation) else { return nil }
        var maxDev = 0.0
        for py in y0 ... y1 { for px in x0 ... x1 { maxDev = max(maxDev, deviation(px, py)) } }
        var bodyArea = 0.0, activePix = 0.0
        for py in y0 ... y1 {
            for px in x0 ... x1 where hypot(Double(px) - cx, Double(py) - cy) <= bodyLim {
                let idx = py * w + px
                bodyArea += 1
                if deviation(px, py) >= maxDev * 0.22 || foreground[idx] { activePix += 1 }
            }
        }
        // A live center can be narrower than the ruling, so look for its surrounding rim too.
        // Only contrast beyond the mask supports a body, even if the groove itself is blue.
        if grid.cleaned == nil, params.enableGridSuppression, Double(coreGridHits) / Double(coreCount) > 0.45 {
            let extent = cand.isBrightChannel ? bgHi : bodyLim
            let threshold = max(0.055, noiseSigma * 2.5)
            var area = 0, offLineCount = 0, supported = 0
            for py in y0 ... y1 {
                for px in x0 ... x1 where hypot(Double(px) - cx, Double(py) - cy) <= extent {
                    area += 1
                    let idx = py * w + px
                    if grid.gridMask[idx] { continue }
                    offLineCount += 1
                    if abs(Double(prep.flatLuma[idx]) - bgLuma) > threshold {
                        supported += 1
                    }
                }
            }
            if offLineCount * 5 < area || supported * 4 < offLineCount {
                return nil
            }
        }
        let rawSolidity = min(1.0, activePix / max(bodyArea, 1.0))
        let solidity = cand.precomputedCirc != nil ? max(rawSolidity, 0.72) : rawSolidity
        let circ = cand.precomputedCirc ?? min(1.0, (1.0 / max(aspect, 1.0)) * 0.75 + 0.25 * solidity)

        if aspect > params.maxAspectRatio || circ < params.minCircularity || solidity < params.minSolidity {
            return nil
        }

        // Confidence
        let baseConf = max(0.35, min(0.96, cand.score / max(liveThresh * 2.2, 0.12)))
        func confidence(isDead: Bool) -> Double {
            let conf = isDead
                ? 0.55 + 0.35 * baseConf + max(0.0, min(0.18, (-meanLabB) / 25.0))
                : 0.52 + 0.35 * baseConf + max(0.0, min(0.18, haloContrast * 0.8))
            return (max(0.50, min(0.99, conf)) * 1000).rounded() / 1000
        }

        let origX = cx * invScale
        let origY = cy * invScale
        let origR = rW * invScale
        let diamUm = (2.0 * origR) / max(grid.calibration.pxPerMicron, 1e-6)

        let cell = DetectedCell(
            id: 0,
            x: (origX * 100).rounded() / 100,
            y: (origY * 100).rounded() / 100,
            radiusPx: (origR * 100).rounded() / 100,
            diameterUm: (diamUm * 100).rounded() / 100,
            areaPx: (.pi * origR * origR * 10).rounded() / 10,
            circularity: (circ * 1000).rounded() / 1000,
            solidity: (solidity * 1000).rounded() / 1000,
            isLive: !isStained,
            confidence: confidence(isDead: isStained),
            hue: (meanH * 10).rounded() / 10,
            saturation: (meanS * 1000).rounded() / 1000,
            value: (meanV * 1000).rounded() / 1000,
            labL: (meanLabL * 100).rounded() / 100,
            labA: (meanLabA * 100).rounded() / 100,
            labB: (meanLabB * 100).rounded() / 100,
            coreContrast: (coreContrast * 1000).rounded() / 1000,
            wasClumpSplit: cand.wasSplit
        )
        return ValidatedHit(cell: cell, label: (!isDead, confidence(isDead: isDead)))
    }

    /// Narrowest and widest extent, over eight directions, of the spot at a point: how far it keeps at least 40% of
    /// its contrast to the background.
    private static func spotSpan(
        _ luma: [Float], width w: Int, height h: Int, x cx: Double, y cy: Double, background: Double, limit: Double
    ) -> (least: Double, most: Double) {
        func value(_ x: Double, _ y: Double) -> Double {
            Double(luma[max(0, min(h - 1, Int(y.rounded()))) * w + max(0, min(w - 1, Int(x.rounded())))]) - background
        }
        let x0 = cx.rounded(), y0 = cy.rounded()
        let core = (value(x0, y0) + value(x0 + 1, y0) + value(x0 - 1, y0) + value(x0, y0 + 1) + value(x0, y0 - 1)) / 5
        let sign = core < 0 ? -1.0 : 1.0
        let reach = rays.map { ray -> Double in
            var d = 0.5
            while d < limit, value(cx + d * ray.x, cy + d * ray.y) * sign >= 0.4 * abs(core) { d += 0.5 }
            return d
        }
        let spans = (0 ..< 8).map { reach[$0] + reach[$0 + 8] }
        return (spans.min() ?? 0, spans.max() ?? 0)
    }

    /// Whether a dark spot fades out gradually and has no bright rim: dirt on a lens or on the outside of the slide,
    /// far out of focus. A cell in the plane of the ruling has a distinct edge.
    private static func isSoftShade(
        _ luma: [Float], width w: Int, height h: Int, x cx: Double, y cy: Double, radius r: Double
    ) -> Bool {
        let steps = max(8, Int((4.4 * r).rounded(.up)))
        let profile = (0 ... steps).map { i -> Double in
            let ring = rays.map { ray -> Float in
                let x = Int((cx + 0.5 * Double(i) * ray.x).rounded()), y = Int((cy + 0.5 * Double(i) * ray.y).rounded())
                return luma[max(0, min(h - 1, y)) * w + max(0, min(w - 1, x))]
            }
            return Double(FloatImageOps.median(ring))
        }
        let outside = profile[Int(Double(steps) * 0.8)...].sorted()
        let far = outside[outside.count / 2], depth = far - (profile.min() ?? far)
        guard depth > 0 else { return true }
        let steepest = (3 ... steps).map { (profile[$0] - profile[$0 - 3]) / 1.5 }.max() ?? 0
        return (profile.max() ?? far) - far < 0.15 * depth && steepest * r / depth < 1.6
    }

    static let rays = (0 ..< 16).map { (x: cos(Double($0) * .pi / 8), y: sin(Double($0) * .pi / 8)) }

    /// Whether a hit is what is left of a ruling and not a cell.
    ///
    /// On a ruling band, a cell has to stand out from the unevenness of the band and be as wide as a cell in every
    /// direction, where remnants are narrow beads or streaks along the line. A streak beside a band is a line that was
    /// not taken out.
    private static func isRulingRemnant(
        _ cand: RawCandidate, cleaned: CleanedPlanes, luma: [Float], width w: Int, height h: Int, background: Double,
        contrast: Double, minR: Double
    ) -> Bool {
        let minR = max(1.5, minR)
        let limit = max(14, minR * 7)
        let (least, most) = spotSpan(luma, width: w, height: h, x: cand.x, y: cand.y, background: background, limit: limit)
        if most > 1.4 * limit, most > 3 * least { return true }
        // The halo of a line reaches a little beyond its band.
        let cx = Int(cand.x.rounded()), cy = Int(cand.y.rounded()), margin = rulingHaloPx
        var isOnBand = false
        var residual: Float = 0
        for y in max(0, cy - margin) ... max(0, min(h - 1, cy + margin)) {
            for x in max(0, cx - margin) ... max(0, min(w - 1, cx + margin)) where cleaned.bandMask[y * w + x] {
                isOnBand = true
                if abs(x - cx) <= 1, abs(y - cy) <= 1 { residual = max(residual, cleaned.residual[y * w + x]) }
            }
        }
        guard isOnBand else { return false }
        if abs(contrast) < 5 * Double(residual) { return true }
        if least < 1.6 * minR || most > 3 * least { return true }
        // The smallest hits are the likeliest to be remnants, so they also have to stand out more.
        if cand.isBrightChannel, cand.r < 0.75 * minR, abs(contrast) < 0.25 { return true }
        if cand.isBrightChannel, cand.r < 3, contrast < 0.16 { return true }
        return !cand.isBrightChannel && cand.r < 1.8 * minR
    }

    /// Ratio of the long to the short axis of a weighted patch; nil if all weights are 0.
    private static func weightedAspect(
        x0: Int, x1: Int, y0: Int, y1: Int, _ weight: (Int, Int) -> Double
    ) -> Double? {
        var sum = 0.0, sx = 0.0, sy = 0.0, sxx = 0.0, syy = 0.0, sxy = 0.0
        for py in y0 ... y1 {
            let y = Double(py - y0)
            for px in x0 ... x1 {
                let v = weight(px, py)
                if v == 0 { continue }
                let x = Double(px - x0)
                sum += v; sx += v * x; sy += v * y
                sxx += v * x * x; syy += v * y * y; sxy += v * x * y
            }
        }
        guard sum > 1e-6 else { return nil }
        let mx = sx / sum, my = sy / sum
        let cxx = sxx / sum - mx * mx + 0.25, cyy = syy / sum - my * my + 0.25, cxy = sxy / sum - mx * my
        let half = (cxx + cyy) * 0.5
        let root = max(0.0, half * half - (cxx * cyy - cxy * cxy)).squareRoot()
        return ((half + root) / max(half - root, 1e-4)).squareRoot()
    }

    private static func circleIoU(_ a: DetectedCell, _ b: DetectedCell) -> Double {
        let d = hypot(a.x - b.x, a.y - b.y)
        let r1 = a.radiusPx, r2 = b.radiusPx
        if d >= r1 + r2 { return 0 }
        let inter: Double
        if d <= abs(r1 - r2) {
            let mr = min(r1, r2)
            inter = .pi * mr * mr
        } else {
            let r1s = r1 * r1, r2s = r2 * r2
            let alpha = acos(max(-1.0, min(1.0, (d * d + r1s - r2s) / (2.0 * d * r1))))
            let beta = acos(max(-1.0, min(1.0, (d * d + r2s - r1s) / (2.0 * d * r2))))
            let term = max(0.0, (-d + r1 + r2) * (d + r1 - r2) * (d - r1 + r2) * (d + r1 + r2))
            inter = r1s * alpha + r2s * beta - 0.5 * sqrt(term)
        }
        let union = .pi * (r1 * r1 + r2 * r2) - inter
        return inter / max(union, 1e-6)
    }

    private static func nmsCircles(_ cells: [DetectedCell], iouThreshold: Double) -> [DetectedCell] {
        guard cells.count > 1 else { return cells }
        let ordered = cells.sorted { a, b in
            a.confidence == b.confidence ? abs(a.coreContrast) > abs(b.coreContrast) : a.confidence > b.confidence
        }
        var kept: [DetectedCell] = []
        for cand in ordered {
            var suppress = false
            for k in kept {
                let d = hypot(cand.x - k.x, cand.y - k.y)
                if d < min(cand.radiusPx, k.radiusPx) * 0.72 || circleIoU(cand, k) >= iouThreshold {
                    suppress = true
                    break
                }
            }
            if !suppress { kept.append(cand) }
        }
        return kept
    }

    static func buildQuality(
        prep: PreprocessedFrame, params: DetectionParams, grid: GridAnalysisResult, cells: [DetectedCell], countWarnings: [String],
        countCodes: [String] = [], invertedCount: Int = 0, focus: CellFocus? = nil
    ) -> QualityMetrics {
        let calibration = grid.calibration
        let focus = focus ?? CellFocus(prep: prep, grid: grid, cells: cells)
        var warnings = countWarnings
        var codes = Set(countCodes.compactMap(WarningCode.init))
        // A guessed scale can be off several-fold. Its warning comes with the count.
        var status: QCStatus = !calibration.scaleEstimated ? .pass : calibration.gridMode == .freeFOV ? .warn : .fail
        if codes.contains(.crowdingSaturated), status == .pass { status = .warn }
        if grid.ambiguousPitch {
            warnings.append("Ambiguous ruling pitch in this crop. Verify the scale against a known distance.")
            if status == .pass { status = .warn }
        }
        if grid.gridMask.contains(true) {
            let included = cells.filter(\.isIncluded)
            let onGrid = included.filter { cell in
                let x = Int((cell.x * prep.scaleFactor).rounded()), y = Int((cell.y * prep.scaleFactor).rounded())
                guard x >= 0, y >= 0, x < prep.width, y < prep.height else { return false }
                return grid.gridMask[y * prep.width + x]
            }.count
            // Below 12 cells chance alone reaches 35%, so most of them have to lie there.
            if included.count >= 12 ? onGrid * 100 >= 35 * included.count : included.count >= 6 && onGrid * 2 > included.count {
                warnings.append("\(onGrid) of \(included.count) included detections lie on rulings. Review the count.")
                codes.insert(.rulingArtifacts)
                if status == .pass { status = .warn }
            }
            // A blank slide is judged by its rulings, which are sharp even if there are cells far out of focus above them.
            let offGrid = prep.fovMask.indices.map { prep.fovMask[$0] && !grid.gridMask[$0] }
            if !focus.isOfCells, focus.score >= params.minFocusScore, ImagePreprocessor.detail(
                flatLuma: prep.flatLuma, mask: offGrid, width: prep.width, height: prep.height
            ) < params.minFocusScore {
                warnings.append("Nothing in focus away from rulings. Expected on a blank slide; if there should be cells, refocus.")
                if status == .pass { status = .warn }
            }
        }
        if grid.looksLikeOtherChamber {
            warnings.append(
                "The 0.25 mm ruling continues past the 1 mm borders, as on a Fuchs-Rosenthal slide and not on a Neubauer one. "
                    + "Check the chamber type; the chamber depth sets the concentration."
            )
            if status == .pass { status = .warn }
        }
        if invertedCount >= 8, Double(invertedCount) > 0.15 * Double(cells.count) {
            warnings.append(
                "Many cells are dark with a bright halo, as in phase contrast or far out of focus. Fainter ones are missed, so "
                    + "the count may read low. In brightfield, refocus until live cells have bright centers."
            )
            codes.insert(.invertedPhase)
            if status == .pass { status = .warn }
        }
        let cellPx = params.expectedDiameterUm * calibration.pxPerMicron * prep.scaleFactor
        if cellPx < smallCellPx {
            let things = params.countsStainedAsTarget ? "Nuclei" : "Cells"
            let effect = params.reportsViability ? "Live/dead viability may underestimate live cells. " : ""
            warnings.append(String(
                format: "\(things) are very small at this magnification (about %.1f px; under %.1f px many are missed). "
                    + "\(effect)Use a higher magnification.",
                cellPx, smallCellPx
            ))
            codes.insert(.smallCellResolution)
            if status == .pass { status = .warn }
        }
        let isBlurred = focus.score < params.minFocusScore * failedFocusShare
        if focus.score < params.minFocusScore {
            warnings.append(String(format: "Low focus sharpness (%.0f < %.0f).", focus.score, params.minFocusScore))
            codes.insert(isBlurred ? .focusFail : .focusSoft)
            if status == .pass { status = .warn }
        }
        if prep.glareRatio > params.maxGlareRatio {
            warnings.append(String(format: "High glare/saturation (%.1f%%).", prep.glareRatio * 100.0))
            codes.insert(.glareHigh)
            if status == .pass { status = .warn }
        }
        if prep.illuminationUniformity < 0.65 {
            warnings.append(String(format: "Uneven illumination (%.0f%%); flat-field corrected.", prep.illuminationUniformity * 100.0))
            codes.insert(.unevenLighting)
            if status == .pass { status = .warn }
        }
        if isBlurred { status = .fail }
        if min(prep.width, prep.height) < PreprocessedFrame.minimumSide {
            warnings.append("The photo is too small to analyze.")
            status = .fail
        }
        return QualityMetrics(
            focusScore: focus.score,
            glareRatio: prep.glareRatio,
            illuminationUniformity: (prep.illuminationUniformity * 1000).rounded() / 1000,
            eyepieceVignetteDetected: prep.vignetteDetected,
            fovCoverageRatio: (prep.fovCoverage * 1000).rounded() / 1000,
            warnings: warnings,
            status: status,
            warningCodes: WarningCode.list(codes)
        )
    }
}
