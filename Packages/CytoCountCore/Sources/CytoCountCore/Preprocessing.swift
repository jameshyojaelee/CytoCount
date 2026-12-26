import Foundation

public struct PreprocessedFrame: Sendable {
    public let width: Int
    public let height: Int
    public let originalWidth: Int
    public let originalHeight: Int
    public let scaleFactor: Double
    public let luma: [Float]
    let clippedColor: [Bool]
    public internal(set) var flatR: [Float]
    public internal(set) var flatG: [Float]
    public internal(set) var flatB: [Float]
    public let flatLuma: [Float]
    public let illumination: [Float]
    public let fovMask: [Bool]
    /// Detail in the whole view, sensor noise included. The score of a result comes from its cells: see `CellFocus`.
    public let focusScore: Double
    public let glareRatio: Double
    public let illuminationUniformity: Double
    public let vignetteDetected: Bool
    public let fovCoverage: Double
    /// True when the photo carries no color information: black and white, or seen through one color filter.
    public let isGrayscale: Bool

    /// Smallest side in working pixels that can be analyzed.
    static let minimumSide = 16
}

public enum ImagePreprocessor {
    private static let detailBlur: Float = 1.5
    private static let detailGain = 100.0

    /// Probe at thumbnail size before choosing the working resolution. Never enlarge the input buffer.
    static func workingDimension(_ image: RGBImageBuffer, params: DetectionParams) -> Int {
        let limit = params.effectiveMaxProcessingDim
        let side = max(image.width, image.height)
        guard params.gridMode == .singleSquare1mm, limit >= 1280, limit < 1800, side > limit else { return limit }
        let w = image.width * 320 / side, h = image.height * 320 / side
        guard min(w, h) >= PreprocessedFrame.minimumSide else { return limit }
        let probe = image.resized(toWidth: w, height: h)
        var luma = [Float](repeating: 0, count: w * h)
        for i in luma.indices { luma[i] = 0.2126 * probe.r[i] + 0.7152 * probe.g[i] + 0.0722 * probe.b[i] }
        let (mask, circular) = detectEyepieceFOV(luma: luma, width: w, height: h)
        let coverage = Double(mask.filter { $0 }.count) / Double(w * h)
        return circular && coverage < 0.72 ? min(side, 1800) : limit
    }

    public static func preprocess(_ image: RGBImageBuffer, maxDim: Int = 1280) -> PreprocessedFrame {
        let origW = image.sourceWidth
        let origH = image.sourceHeight
        let longSide = max(image.width, image.height)
        let scale: Double
        let work: RGBImageBuffer
        if longSide > maxDim {
            let shrink = Double(maxDim) / Double(longSide)
            let nw = max(1, Int((Double(image.width) * shrink).rounded()))
            let nh = max(1, Int((Double(image.height) * shrink).rounded()))
            work = image.resized(toWidth: nw, height: nh)
            scale = shrink * Double(longSide) / Double(max(origW, origH, 1))
        } else {
            scale = Double(longSide) / Double(max(origW, origH, 1))
            work = image
        }

        let w = work.width
        let h = work.height
        let count = w * h
        var clipped = [Bool](repeating: false, count: count)
        var luma = [Float](repeating: 0, count: count)
        for i in 0 ..< count {
            clipped[i] = max(work.r[i], work.g[i], work.b[i]) >= 0.985
            luma[i] = 0.2126 * work.r[i] + 0.7152 * work.g[i] + 0.0722 * work.b[i]
        }

        // Too small for corner sampling or background estimation. The detector reports such photos as failed.
        guard min(w, h) >= PreprocessedFrame.minimumSide else {
            let flat = [Float](repeating: 1, count: count)
            return PreprocessedFrame(
                width: w, height: h, originalWidth: origW, originalHeight: origH, scaleFactor: scale, luma: luma,
                clippedColor: clipped, flatR: flat, flatG: flat, flatB: flat, flatLuma: flat, illumination: luma,
                fovMask: [Bool](repeating: true, count: count), focusScore: 0, glareRatio: 0, illuminationUniformity: 1,
                vignetteDetected: false, fovCoverage: 1, isGrayscale: false
            )
        }

        let (fovMask, vignetteDetected) = detectEyepieceFOV(luma: luma, width: w, height: h)
        let fovCount = fovMask.reduce(0) { $0 + ($1 ? 1 : 0) }
        let fovCoverage = Double(fovCount) / Double(max(count, 1))

        let (illum, flatR, flatG, flatB, flatLuma, uniformity) = flatField(
            r: work.r, g: work.g, b: work.b, luma: luma, fovMask: fovMask, width: w, height: h
        )

        let focus = computeFocusScore(flatLuma: flatLuma, fovMask: fovMask, width: w, height: h)
        let glare = computeGlareRatio(luma: luma, fovMask: fovMask)

        return PreprocessedFrame(
            width: w,
            height: h,
            originalWidth: origW,
            originalHeight: origH,
            scaleFactor: scale,
            luma: luma,
            clippedColor: clipped,
            flatR: flatR,
            flatG: flatG,
            flatB: flatB,
            flatLuma: flatLuma,
            illumination: illum,
            fovMask: fovMask,
            focusScore: focus,
            glareRatio: glare,
            illuminationUniformity: uniformity,
            vignetteDetected: vignetteDetected,
            fovCoverage: fovCoverage,
            isGrayscale: _isGrayscale(work, flat: (flatR, flatG, flatB), fovMask: fovMask)
        )
    }

    /// True if the pixels inside the field of view carry no color, so Trypan Blue cannot be seen. A few stained
    /// cells cover too little area to change this, so the caller must also check that no cell was called dead.
    static func _isGrayscale(_ image: RGBImageBuffer, flat: (r: [Float], g: [Float], b: [Float]), fovMask: [Bool]) -> Bool {
        let step = max(1, fovMask.count / 100_000)
        let samples = stride(from: 0, to: fovMask.count, by: step).filter { fovMask[$0] }
        guard samples.count >= 64 else { return false }
        func spread(_ a: Float, _ b: Float, _ c: Float) -> Float { max(a, max(b, c)) - min(a, min(b, c)) }

        // Black and white: the 99th percentile of the RGB spread is within 3 of 255 levels.
        let raw = samples.map { spread(image.r[$0], image.g[$0], image.b[$0]) }.sorted()
        if FloatImageOps.percentile(raw, p: 99) <= 3.5 / 255 { return true }

        // Tinted: a strong overall color that every pixel shares. Lamp colors are weaker (about 0.1) and must not
        // count, because a clean color photo without dead cells also has a single hue.
        let levels = [image.r, image.g, image.b].map { c in FloatImageOps.median(samples.map { c[$0] }) }
        guard let brightest = levels.max(), let darkest = levels.min(), brightest > 0.12 else { return false }
        guard (brightest - darkest) / brightest >= 0.25 else { return false }
        // Stain is judged from blue against red, so without signal in either one it cannot be seen.
        if min(levels[0], levels[2]) < 0.06 { return true }
        // A warm lamp can have strong red > green > blue even in an all-live field.
        if levels[0] > levels[1], levels[1] > levels[2] { return false }
        let balanced = samples.map { spread(flat.r[$0], flat.g[$0], flat.b[$0]) }.sorted()
        return FloatImageOps.percentile(balanced, p: 95) < 0.02 + 1.5 / 255 / darkest
    }

    private static func detectEyepieceFOV(luma: [Float], width w: Int, height h: Int) -> ([Bool], Bool) {
        let count = w * h
        var centerSamples: [Float] = []
        let y0 = h / 4, y1 = (h * 3) / 4
        let x0 = w / 4, x1 = (w * 3) / 4
        centerSamples.reserveCapacity((y1 - y0) * (x1 - x0) / 4)
        for y in stride(from: y0, to: y1, by: 2) {
            for x in stride(from: x0, to: x1, by: 2) {
                centerSamples.append(luma[y * w + x])
            }
        }
        let centerMed = FloatImageOps.median(centerSamples)

        let cs = max(8, min(w, h) / 12)
        var cornerSamples: [Float] = []
        for y in 0 ..< cs {
            for x in 0 ..< cs {
                cornerSamples.append(luma[y * w + x])
                cornerSamples.append(luma[y * w + (w - 1 - x)])
                cornerSamples.append(luma[(h - 1 - y) * w + x])
                cornerSamples.append(luma[(h - 1 - y) * w + (w - 1 - x)])
            }
        }
        // One or two reflective corners can be brighter than the eyepiece.
        let cornerLow = FloatImageOps.percentile(cornerSamples.sorted(), p: 15)

        guard centerMed >= 0.12, cornerLow <= centerMed * 0.52 else {
            return ([Bool](repeating: true, count: count), false)
        }

        // Downsample 4x, smooth, threshold, erode slightly, upsample
        let sw = max(16, w / 4)
        let sh = max(16, h / 4)
        let small = FloatImageOps.resizeBilinear(luma, width: w, height: h, newWidth: sw, newHeight: sh)
        let smooth = FloatImageOps.gaussianBlur(small, width: sw, height: sh, sigma: max(1.5, Float(min(sw, sh)) / 40.0))
        let thresh = max(Float(0.08), centerMed * 0.32)
        // Keep only the illuminated component through the center, excluding reflections in the corners.
        var rawSmall = [Bool](repeating: false, count: sw * sh)
        let seed = sh / 2 * sw + sw / 2
        var stack = [seed]
        rawSmall[seed] = true
        while let i = stack.popLast() {
            let x = i % sw
            for j in [i - sw, i + sw, x > 0 ? i - 1 : -1, x + 1 < sw ? i + 1 : -1]
                where smooth.indices.contains(j) && !rawSmall[j] && smooth[j] > thresh {
                rawSmall[j] = true
                stack.append(j)
            }
        }
        let erodedSmall = FloatImageOps.erodeMask(rawSmall, width: sw, height: sh, iterations: max(1, min(sw, sh) / 55))

        var mask = [Bool](repeating: false, count: count)
        var onCount = 0
        for y in 0 ..< h {
            let sy = min(sh - 1, (y * sh) / h)
            for x in 0 ..< w {
                let sx = min(sw - 1, (x * sw) / w)
                let v = erodedSmall[sy * sw + sx]
                mask[y * w + x] = v
                if v { onCount += 1 }
            }
        }
        if Double(onCount) / Double(count) < 0.15 {
            return ([Bool](repeating: true, count: count), false)
        }
        return (mask, true)
    }

    private static func flatField(
        r: [Float], g: [Float], b: [Float], luma: [Float], fovMask: [Bool], width w: Int, height h: Int
    ) -> ([Float], [Float], [Float], [Float], [Float], Double) {
        let count = w * h
        let ds = min(w, h) >= 256 ? 4 : 1
        let sw = max(16, w / ds)
        let sh = max(16, h / ds)
        let sigma = max(4.5, Float(min(sw, sh)) * 0.045)

        let fovF = fovMask.map { $0 ? Float(1.0) : Float(0.0) }
        let fovS = ds > 1 ? FloatImageOps.resizeBilinear(fovF, width: w, height: h, newWidth: sw, newHeight: sh) : fovF
        let weightS = FloatImageOps.gaussianBlur(fovS, width: sw, height: sh, sigma: sigma).map { max($0, Float(1e-4)) }

        func computeFlat(_ ch: [Float]) -> ([Float], [Float]) {
            var masked = [Float](repeating: 0, count: count)
            for i in 0 ..< count { masked[i] = ch[i] * fovF[i] }
            let chS = ds > 1 ? FloatImageOps.resizeBilinear(masked, width: w, height: h, newWidth: sw, newHeight: sh) : masked
            let blurS = FloatImageOps.gaussianBlur(chS, width: sw, height: sh, sigma: sigma)
            var bgS = [Float](repeating: 0, count: sw * sh)
            for i in 0 ..< bgS.count { bgS[i] = max(Float(0.05), blurS[i] / weightS[i]) }
            let bg = ds > 1 ? FloatImageOps.resizeBilinear(bgS, width: sw, height: sh, newWidth: w, newHeight: h) : bgS
            var flat = [Float](repeating: 0, count: count)
            for i in 0 ..< count {
                flat[i] = min(2.0, max(0.0, ch[i] / max(Float(0.05), bg[i])))
            }
            return (bg, flat)
        }

        let (_, flatR) = computeFlat(r)
        let (_, flatG) = computeFlat(g)
        let (_, flatB) = computeFlat(b)
        let (illum, flatLuma) = computeFlat(luma)

        var vals: [Float] = []
        vals.reserveCapacity(count / 4)
        for i in stride(from: 0, to: count, by: 4) where fovMask[i] {
            vals.append(illum[i])
        }
        let uniformity: Double
        if vals.count > 16 {
            vals.sort()
            let p10 = FloatImageOps.percentile(vals, p: 10)
            let p50 = FloatImageOps.percentile(vals, p: 50)
            let p90 = FloatImageOps.percentile(vals, p: 90)
            uniformity = max(0.0, min(1.0, 1.0 - Double(p90 - p10) / max(Double(p50), 1e-4)))
        } else {
            uniformity = 1.0
        }

        return (illum, flatR, flatG, flatB, flatLuma, uniformity)
    }

    /// Variance of the Laplacian inside a mask, at least `margin` pixels from its edge.
    static func computeFocusScore(flatLuma: [Float], fovMask: [Bool], width w: Int, height h: Int, margin: Int = 3) -> Double {
        guard w >= 5, h >= 5 else { return 0 }
        let inner = FloatImageOps.erodeMask(fovMask, width: w, height: h, iterations: margin)
        var sum = 0.0, sumSq = 0.0, n = 0.0
        for y in 2 ..< (h - 2) {
            for x in 2 ..< (w - 2) where inner[y * w + x] {
                let i = y * w + x
                let lap = Double(flatLuma[i - w] + flatLuma[i + w] + flatLuma[i - 1] + flatLuma[i + 1] - 4 * flatLuma[i]) * 200
                sum += lap
                sumSq += lap * lap
                n += 1
            }
        }
        guard n > 1 else { return 0 }
        let mean = sum / n
        return (max(0, sumSq / n - mean * mean) * 100).rounded() / 100
    }

    /// Detail inside a mask that comes from edges and not from noise, to tell an empty view from one with something in it.
    /// Its scale is not that of the focus score.
    ///
    /// Sensor noise alone would look like detail. A light blur removes most of it. The rest is the same everywhere,
    /// unlike edges, so its variance shows in the median and is subtracted.
    static func detail(flatLuma: [Float], mask: [Bool], width w: Int, height h: Int) -> Double {
        guard w >= 5, h >= 5 else { return 0 }
        // Plain glass where the mask is off, so that nothing outside of it bleeds in.
        let flatLuma = FloatImageOps.gaussianBlur(
            zip(flatLuma, mask).map { $1 ? $0 : 1 }, width: w, height: h, sigma: detailBlur
        )
        let inner = FloatImageOps.erodeMask(mask, width: w, height: h, iterations: 3)
        var sum = 0.0
        var sumSq = 0.0
        var n = 0
        var sizes: [Float] = []
        for y in 2 ..< (h - 2) {
            let row = y * w
            for x in 2 ..< (w - 2) {
                let idx = row + x
                if !inner[idx] { continue }
                let lap = Double(
                    flatLuma[idx - w] + flatLuma[idx + w] + flatLuma[idx - 1] + flatLuma[idx + 1] - 4.0 * flatLuma[idx]
                ) * 200.0
                sum += lap
                sumSq += lap * lap
                if n % 7 == 0 { sizes.append(Float(abs(lap))) }
                n += 1
            }
        }
        guard n > 1 else { return 0 }
        let mean = sum / Double(n)
        let noise = 1.4826 * Double(FloatImageOps.median(sizes))
        let variance = max(0.0, sumSq / Double(n) - mean * mean - noise * noise) * detailGain
        return (variance * 100.0).rounded() / 100.0
    }

    private static func computeGlareRatio(luma: [Float], fovMask: [Bool]) -> Double {
        var total = 0
        var bright = 0
        for i in 0 ..< luma.count where fovMask[i] {
            total += 1
            if luma[i] >= 0.98 { bright += 1 }
        }
        guard total > 0 else { return 0 }
        return ((Double(bright) / Double(total)) * 10000.0).rounded() / 10000.0
    }
}
