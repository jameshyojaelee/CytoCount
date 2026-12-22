import Foundation

public enum CellDetector {
    public static func analyze(
        image: RGBImageBuffer,
        params: DetectionParams = DetectionParams()
    ) -> AnalysisResult {
        let tStart = Date()
        var timings: [String: Double] = [:]

        let t0 = Date()
        let prep = ImagePreprocessor.preprocess(image, maxDim: params.maxProcessingDim)
        timings["preprocess"] = Date().timeIntervalSince(t0) * 1000.0

        let t1 = Date()
        let grid = GridDetector.analyze(
            flatLuma: prep.flatLuma,
            fovMask: prep.fovMask,
            width: prep.width,
            height: prep.height,
            gridMode: params.gridMode,
            manualPxPerMicron: params.manualPxPerMicron,
            enableSuppression: params.enableGridSuppression,
            scaleFactor: prep.scaleFactor,
            chamberType: params.chamberType
        )
        timings["grid_detection"] = Date().timeIntervalSince(t1) * 1000.0

        let t2 = Date()
        var cells = detectCells(prep: prep, grid: grid, params: params)
        timings["cell_detection"] = Date().timeIntervalSince(t2) * 1000.0

        let t3 = Date()
        let summary = CountingEngine.summarize(
            cells: &cells,
            calibration: grid.calibration,
            params: params,
            imageSize: (prep.originalWidth, prep.originalHeight)
        )
        let quality = buildQuality(prep: prep, params: params, countWarnings: summary.warnings)
        timings["counting"] = Date().timeIntervalSince(t3) * 1000.0
        timings["total"] = Date().timeIntervalSince(tStart) * 1000.0

        return AnalysisResult(
            imageWidth: prep.originalWidth,
            imageHeight: prep.originalHeight,
            cells: cells,
            calibration: grid.calibration,
            quality: quality,
            summary: summary,
            params: params,
            timingsMs: timings
        )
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
    ) -> [DetectedCell] {
        let w = prep.width
        let h = prep.height
        let count = w * h
        let pxPerUmWork = grid.calibration.pxPerMicron * prep.scaleFactor

        let minR = max(1.5, (params.minCellDiameterUm * 0.5) * pxPerUmWork)
        let maxR = min(Double(min(w, h)) * 0.12, max(minR + 2.2, (params.maxCellDiameterUm * 0.5) * pxPerUmWork))

        let luma = grid.inpaintedLuma

        // Signal channels & noise floor
        var darkCombined = [Float](repeating: 0, count: count)
        var blueExcess = [Float](repeating: 0, count: count)
        var fovLumaSamples: [Float] = []
        fovLumaSamples.reserveCapacity(count / 4)

        for i in 0 ..< count {
            let bExc = max(Float(0), min(Float(1), prep.flatB[i] - prep.flatR[i]))
            blueExcess[i] = bExc
            let dark = max(Float(0), min(Float(1), 1.0 - luma[i]))
            let blueSig = min(Float(1), bExc * 2.5)
            darkCombined[i] = max(dark, blueSig * 0.9)
            if prep.fovMask[i] && (i & 3) == 0 {
                fovLumaSamples.append(luma[i])
            }
        }
        guard fovLumaSamples.count >= 64 else { return [] }
        let bgMed = FloatImageOps.median(fovLumaSamples)
        let bgMad = FloatImageOps.median(fovLumaSamples.map { abs($0 - bgMed) }) * 1.4826
        let noiseSigma = max(0.012, Double(bgMad))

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

        let borderMargin = max(2, Int((minR * 0.6).rounded()))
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

        let peakRadius = max(2, Int((minR * 1.0).rounded()))
        let invScale = 1.0 / max(prep.scaleFactor, 1e-6)

        // (A) Bright-core live peaks
        let liveCoreMin = Double(bgMed) + max(0.036 * sensScale, noiseSigma * 1.7)
        var validatedLive: [DetectedCell] = []
        var liveWorkCircles: [(x: Double, y: Double, r: Double)] = []
        var liveHaloExclusion = [Bool](repeating: false, count: count)

        for y in peakRadius ..< max(peakRadius, h - peakRadius) {
            for x in peakRadius ..< max(peakRadius, w - peakRadius) {
                let idx = y * w + x
                let val = Double(liveMax[idx])
                if val < liveThresh || Double(luma[idx]) < liveCoreMin { continue }
                if !isLocalMaximum(liveMax, width: w, height: h, x: x, y: y, radius: peakRadius) { continue }
                let rEst = Double(liveBestSigma[idx]) * sqrt(2.0)
                if rEst < minR * 0.68 || rEst > maxR * 1.25 { continue }

                let cand = RawCandidate(x: Double(x), y: Double(y), r: rEst, score: val, isBrightChannel: true, wasSplit: false, precomputedCirc: nil)
                if let cell = validateCandidate(
                    cand: cand, luma: luma, prep: prep, grid: grid, params: params,
                    sensScale: sensScale, noiseSigma: noiseSigma, liveThresh: liveThresh,
                    invScale: invScale, liveWorkCircles: []
                ) {
                    validatedLive.append(cell)
                    liveWorkCircles.append((Double(x), Double(y), rEst))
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
        let bluePixMin = Float(params.blueExcessThreshold * 0.8)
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
                blueExcess: blueExcess,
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
            if let cell = validateCandidate(
                cand: cand, luma: luma, prep: prep, grid: grid, params: params,
                sensScale: sensScale, noiseSigma: noiseSigma, liveThresh: liveThresh,
                invScale: invScale, liveWorkCircles: liveWorkCircles
            ) {
                validatedDark.append(cell)
            }
        }

        var kept = nmsCircles(validatedLive + validatedDark, iouThreshold: params.nmsIoUThreshold)
        kept.sort { a, b in
            let rowA = Int((a.y / 20.0).rounded())
            let rowB = Int((b.y / 20.0).rounded())
            return rowA == rowB ? a.x < b.x : rowA < rowB
        }
        for i in 0 ..< kept.count {
            kept[i].id = i + 1
        }
        return kept
    }

    private static func isLocalMaximum(_ arr: [Float], width w: Int, height h: Int, x: Int, y: Int, radius: Int) -> Bool {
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

    /// Connected components + priority-queue seeded watershed for touching cell clumps.
    private static func detectDarkWithWatershed(
        darkFg: [Bool],
        darkMax: [Float],
        darkBestSigma: [Float],
        blueExcess: [Float],
        width w: Int,
        height h: Int,
        minR: Double,
        maxR: Double,
        peakRadius: Int,
        darkThresh: Double,
        params: DetectionParams
    ) -> [RawCandidate] {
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

        let minArea = max(5, Int(Double.pi * (minR * 0.55) * (minR * 0.55)))
        var out: [RawCandidate] = []

        for ccID in 1 ..< ccCount + 1 {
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
            let meanBlue = Double(pts.reduce(Float(0)) { $0 + blueExcess[$1] }) / Double(pts.count)
            if meanBlue < params.blueExcessThreshold * 0.7 && ccAspect > 2.35 && ccCirc < 0.45 {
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
                // Multi-seed watershed split (nearest-seed in elevation-weighted distance / greedy priority flood)
                var regionOf: [Int: Int] = [:]
                regionOf.reserveCapacity(pts.count)
                let ptSet = Set(pts)
                // Priority queue via sorted bucketed array (small clump components ~50-400 px -> ultra fast)
                var frontier: [(score: Float, idx: Int, label: Int)] = []
                for (sIdx, sp) in seeds.enumerated() {
                    let lbl = sIdx + 1
                    regionOf[sp] = lbl
                    frontier.append((darkMax[sp], sp, lbl))
                }
                while !frontier.isEmpty {
                    // Pop highest elevation pixel
                    var bestPos = 0
                    for i in 1 ..< frontier.count where frontier[i].score > frontier[bestPos].score {
                        bestPos = i
                    }
                    let cur = frontier.remove(at: bestPos)
                    let cx = cur.idx % w, cy = cur.idx / w
                    let neighbors = [
                        cx > 0 ? cur.idx - 1 : -1,
                        cx + 1 < w ? cur.idx + 1 : -1,
                        cy > 0 ? cur.idx - w : -1,
                        cy + 1 < h ? cur.idx + w : -1,
                    ]
                    for nb in neighbors where nb >= 0 && ptSet.contains(nb) && regionOf[nb] == nil {
                        regionOf[nb] = cur.label
                        frontier.append((darkMax[nb], nb, cur.label))
                    }
                }

                var buckets = [[Int]](repeating: [], count: seeds.count + 1)
                for (p, lbl) in regionOf { buckets[lbl].append(p) }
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
        prep: PreprocessedFrame,
        grid: GridAnalysisResult,
        params: DetectionParams,
        sensScale: Double,
        noiseSigma: Double,
        liveThresh: Double,
        invScale: Double,
        liveWorkCircles: [(x: Double, y: Double, r: Double)]
    ) -> DetectedCell? {
        let w = prep.width, h = prep.height
        let cx = cand.x, cy = cand.y, rW = cand.r
        let patchR = max(5, Int(ceil(rW * 1.85)))
        let x0 = max(0, Int(cx.rounded()) - patchR), x1 = min(w - 1, Int(cx.rounded()) + patchR)
        let y0 = max(0, Int(cy.rounded()) - patchR), y1 = min(h - 1, Int(cy.rounded()) + patchR)
        guard x1 - x0 >= 4, y1 - y0 >= 4 else { return nil }

        let coreLim = max(1.1, rW * 0.58)
        let bodyLim = max(1.8, rW * 1.12)
        let ringLo = max(1.2, rW * 0.72), ringHi = max(2.6, rW * 1.32)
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
                if dist >= ringLo && dist <= ringHi {
                    ringCount += 1
                    ringLumaSum += lv
                    let sec = Int(floor(((atan2(dy, dx) + .pi) / (2.0 * .pi)) * 8.0)) & 7
                    if lv < ringSectorMin[sec] { ringSectorMin[sec] = lv }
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

        let bExcess = coreBlueExcessSum / Double(coreCount)
        let meanH = ColorMath.circularMeanDegrees(coreHues)
        let meanS = coreSatSum / Double(coreCount)
        let meanV = coreValSum / Double(coreCount)
        let meanLabL = coreLabLSum / Double(coreCount)
        let meanLabA = coreLabASum / Double(coreCount)
        let meanLabB = coreLabBSum / Double(coreCount)

        let hueInBlue = params.blueHueMin <= params.blueHueMax
            ? (meanH >= params.blueHueMin && meanH <= params.blueHueMax)
            : (meanH >= params.blueHueMin || meanH <= params.blueHueMax)
        let isBlueLab = meanLabB <= params.blueLabBThreshold
        let isBlueRGB = bExcess >= params.blueExcessThreshold
        let isBlueHSV = hueInBlue && meanS >= params.minBlueSaturation
        let isDarkInterior = coreContrast < -0.04
        let blueVotes = (isBlueLab ? 1 : 0) + (isBlueRGB ? 1 : 0) + (isBlueHSV ? 1 : 0)
        let isDead = isDarkInterior && (blueVotes >= 2 || (isBlueLab && isBlueRGB))

        if cand.isBrightChannel && !isDead {
            if coreContrast < max(0.032 * sensScale, noiseSigma * 1.6) { return nil }
            let secThresh = coreLuma - max(0.065 * sensScale, noiseSigma * 2.3)
            let darkSectors = ringSectorMin.filter { $0 < secThresh }.count
            if darkSectors < 6 { return nil }
        } else {
            if -coreContrast < max(0.09 * sensScale, noiseSigma * 3.2) { return nil }
            if !isDead {
                for lc in liveWorkCircles {
                    if hypot(cx - lc.x, cy - lc.y) < (lc.r * 1.65 + rW) { return nil }
                }
                if coreMaxLuma > bgLuma + 0.04 { return nil }
                if -coreContrast < max(0.16 * sensScale, noiseSigma * 4.8) { return nil }
            }
            let outerThresh = coreLuma + max(0.075 * sensScale, noiseSigma * 2.5)
            let brightSectors = bgSectorMax.filter { $0 > outerThresh }.count
            if brightSectors < (isDead ? 5 : 7) { return nil }
        }

        // Local weighted aspect ratio & solidity
        var wSum = 0.0, wmx = 0.0, wmy = 0.0
        var maxDev = 0.0
        var bodyArea = 0.0
        for py in y0 ... y1 {
            let dy = Double(py) - cy
            for px in x0 ... x1 {
                let dx = Double(px) - cx
                if hypot(dx, dy) > bodyLim { continue }
                let dev = abs(Double(luma[py * w + px]) - bgLuma)
                wSum += dev; wmx += Double(px) * dev; wmy += Double(py) * dev
                if dev > maxDev { maxDev = dev }
                bodyArea += 1.0
            }
        }
        guard wSum > 1e-6 else { return nil }
        wmx /= wSum; wmy /= wSum
        var cxx = 0.25, cyy = 0.25, cxy = 0.0
        var activePix = 0.0
        for py in y0 ... y1 {
            let dy = Double(py) - cy
            for px in x0 ... x1 {
                let dx = Double(px) - cx
                if hypot(dx, dy) > bodyLim { continue }
                let dev = abs(Double(luma[py * w + px]) - bgLuma)
                let rx = Double(px) - wmx, ry = Double(py) - wmy
                cxx += dev * rx * rx / wSum
                cyy += dev * ry * ry / wSum
                cxy += dev * rx * ry / wSum
                if dev >= maxDev * 0.22 { activePix += 1.0 }
            }
        }
        let trace = cxx + cyy
        let det = cxx * cyy - cxy * cxy
        let disc = max(0.0, trace * trace * 0.25 - det)
        let aspect = sqrt((trace * 0.5 + sqrt(disc)) / max(trace * 0.5 - sqrt(disc), 1e-4))
        let rawSolidity = min(1.0, activePix / max(bodyArea, 1.0))
        let solidity = cand.precomputedCirc != nil ? max(rawSolidity, 0.72) : rawSolidity
        let circ = cand.precomputedCirc ?? min(1.0, (1.0 / max(aspect, 1.0)) * 0.75 + 0.25 * solidity)

        if aspect > params.maxAspectRatio || circ < params.minCircularity || solidity < params.minSolidity {
            return nil
        }

        // Confidence
        let baseConf = max(0.35, min(0.96, cand.score / max(liveThresh * 2.2, 0.12)))
        let conf: Double
        if isDead {
            conf = max(0.50, min(0.99, 0.55 + 0.35 * baseConf + max(0.0, min(0.18, (-meanLabB) / 25.0))))
        } else {
            conf = max(0.50, min(0.99, 0.52 + 0.35 * baseConf + max(0.0, min(0.18, haloContrast * 0.8))))
        }

        let origX = cx * invScale
        let origY = cy * invScale
        let origR = rW * invScale
        let diamUm = (2.0 * origR) / max(grid.calibration.pxPerMicron, 1e-6)

        return DetectedCell(
            id: 0,
            x: (origX * 100).rounded() / 100,
            y: (origY * 100).rounded() / 100,
            radiusPx: (origR * 100).rounded() / 100,
            diameterUm: (diamUm * 100).rounded() / 100,
            areaPx: (.pi * origR * origR * 10).rounded() / 10,
            circularity: (circ * 1000).rounded() / 1000,
            solidity: (solidity * 1000).rounded() / 1000,
            isLive: !isDead,
            confidence: (conf * 1000).rounded() / 1000,
            hue: (meanH * 10).rounded() / 10,
            saturation: (meanS * 1000).rounded() / 1000,
            value: (meanV * 1000).rounded() / 1000,
            labL: (meanLabL * 100).rounded() / 100,
            labA: (meanLabA * 100).rounded() / 100,
            labB: (meanLabB * 100).rounded() / 100,
            coreContrast: (coreContrast * 1000).rounded() / 1000,
            wasClumpSplit: cand.wasSplit
        )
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

    private static func buildQuality(prep: PreprocessedFrame, params: DetectionParams, countWarnings: [String]) -> QualityMetrics {
        var warnings = countWarnings
        var status: QCStatus = .pass
        if prep.focusScore < params.minFocusScore {
            warnings.append(String(format: "Low focus sharpness (%.0f < %.0f).", prep.focusScore, params.minFocusScore))
            status = .warn
        }
        if prep.glareRatio > params.maxGlareRatio {
            warnings.append(String(format: "High glare/saturation (%.1f%%).", prep.glareRatio * 100.0))
            status = .warn
        }
        if prep.illuminationUniformity < 0.65 {
            warnings.append(String(format: "Uneven illumination (%.0f%%); flat-field corrected.", prep.illuminationUniformity * 100.0))
            if status == .pass { status = .warn }
        }
        if prep.focusScore < params.minFocusScore * 0.35 {
            status = .fail
        }
        return QualityMetrics(
            focusScore: prep.focusScore,
            glareRatio: prep.glareRatio,
            illuminationUniformity: (prep.illuminationUniformity * 1000).rounded() / 1000,
            eyepieceVignetteDetected: prep.vignetteDetected,
            fovCoverageRatio: (prep.fovCoverage * 1000).rounded() / 1000,
            warnings: warnings,
            status: status
        )
    }
}
