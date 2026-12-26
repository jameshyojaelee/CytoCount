import Foundation

/// Sharpness of what matters in a photo, on the scale shared by all engines: below 25 is soft, below 10 fails.
///
/// Rulings stay sharp when the cells above them are not. So with enough cells in view, sharp or blurred, the score is that
/// of a typical one of them, whatever their number. Otherwise it is that of the rulings. Port of `cellFocusScore` in the
/// web engine; the constants belong to its smoothing, so change them there first.
struct CellFocus {
    let score: Double
    /// False when there were too few cells to judge, so that the score is that of the rulings or of the whole view.
    let isOfCells: Bool

    /// Fewest cells whose sharpness says more than that of the whole view.
    private static let minimumCells = 8
    /// Blank glass with dust and rests of the rulings stays below this, and without rulings in view below the second.
    private static let blurredCellsPerMm2 = 30.0
    private static let blurredCellsPerMm2Unruled = 5.0
    /// Smoothing in working pixels that takes out sensor noise before sharpness is measured, up to this many px per µm.
    private static let smoothing = 1.2
    private static let smoothingPxPerUm = 0.75
    /// Share of the noise variance that is left in the Laplacian after that smoothing (20 without it).
    private static let noiseLeft = 0.043
    /// Bring the sharpness of cells and of rulings to one scale.
    private static let cellGain = 0.85
    private static let rulingGain = 2.5
    /// Reach of the smoothing kernels in sigmas, as in the web engine
    private static let kernelReach: Float = 2.3

    init(prep: PreprocessedFrame, grid: GridAnalysisResult, cells: [DetectedCell]) {
        let w = prep.width, h = prep.height
        let hasLines = grid.gridMask.contains(true)
        let perUm = grid.calibration.pxPerMicron * prep.scaleFactor
        let lines = FloatImageOps.dilateMask(grid.gridMask, width: w, height: h, iterations: 2)
        let open = prep.fovMask.indices.map { prep.fovMask[$0] && !lines[$0] }
        var spots = cells.filter(\.isIncluded).map { (x: $0.x * prep.scaleFactor, y: $0.y * prep.scaleFactor) }
        if spots.count < Self.minimumCells { spots = Self.blurredCells(prep: prep, grid: grid) }
        isOfCells = !spots.isEmpty
        guard isOfCells || hasLines else {
            score = prep.focusScore
            return
        }

        // The more pixels a cell has, the softer each step from one to the next, which must not count as blur.
        let zoom = max(1, min(perUm / Self.smoothingPxPerUm, Double(min(w, h)) / 40))
        let noise = 200 * Self.noiseLevel(prep.flatLuma, mask: open, width: w, height: h)
        let floor = Self.noiseLeft * noise * noise / (zoom * zoom)
        let smooth = FloatImageOps.gaussianBlur(
            prep.flatLuma, width: w, height: h, sigma: Float(Self.smoothing * zoom), reach: Self.kernelReach
        )
        func rounded(_ v: Double) -> Double { (max(0, v) * 100).rounded() / 100 }
        guard isOfCells else {
            let ruled = prep.fovMask.indices.map { prep.fovMask[$0] && lines[$0] }
            let energy = ImagePreprocessor.computeFocusScore(flatLuma: smooth, fovMask: ruled, width: w, height: h, margin: 1)
            score = rounded(Self.rulingGain * (energy * pow(zoom, 4) - floor))
            return
        }

        let reach = max(4, min(12 * perUm, Double(min(w, h)) / 8))
        var energies: [Double] = []
        for (cx, cy) in spots {
            var n = 0.0, sum = 0.0, sumSq = 0.0
            let y0 = max(1, Int((cy - reach).rounded(.up))), y1 = min(h - 2, Int((cy + reach).rounded(.down)))
            let x0 = max(1, Int((cx - reach).rounded(.up))), x1 = min(w - 2, Int((cx + reach).rounded(.down)))
            guard y0 <= y1, x0 <= x1 else { continue }
            for y in y0 ... y1 {
                for x in x0 ... x1 {
                    let i = y * w + x, dx = Double(x) - cx, dy = Double(y) - cy
                    if !open[i] || dx * dx + dy * dy > reach * reach { continue }
                    let lap = 200 * Self.laplacian(smooth, at: i, width: w)
                    n += 1
                    sum += lap
                    sumSq += lap * lap
                }
            }
            if n >= 12 { energies.append(sumSq / n - (sum / n) * (sum / n)) }
        }
        energies.sort()
        let middle = energies.count / 2
        let typical = energies.isEmpty ? 0 : energies.count % 2 == 1 ? energies[middle] : 0.5 * (energies[middle - 1] + energies[middle])
        score = rounded(Self.cellGain * (typical * pow(zoom, 4) - floor))
    }

    private static func laplacian(_ v: [Float], at i: Int, width w: Int) -> Double {
        Double(v[i - w]) + Double(v[i + w]) + Double(v[i - 1]) + Double(v[i + 1]) - 4 * Double(v[i])
    }

    /// Standard deviation of the pixel noise inside `mask`, from the typical size of its finest structure.
    static func noiseLevel(_ luma: [Float], mask: [Bool], width w: Int, height h: Int) -> Double {
        var sizes: [Float] = []
        for y in stride(from: 1, to: h - 1, by: 2) {
            for x in stride(from: 1, to: w - 1, by: 2) where mask[y * w + x] {
                sizes.append(Float(abs(laplacian(luma, at: y * w + x, width: w))))
            }
        }
        return 1.4826 * Double(FloatImageOps.median(sizes)) / 20.0.squareRoot()
    }

    /// Spots the size of a blurred cell, clearly above the unevenness of the glass, or none if there are too few of them.
    private static func blurredCells(prep: PreprocessedFrame, grid: GridAnalysisResult) -> [(x: Double, y: Double)] {
        let w = prep.width, h = prep.height, fov = prep.fovMask
        let perUm = grid.calibration.pxPerMicron * prep.scaleFactor
        let sigma = 7 * perUm // a 14 µm cell spread to about twice its size
        guard sigma >= 1.5, sigma <= Double(min(w, h)) / 20 else { return [] }
        let size = blobResponse(grid.inpaintedLuma, width: w, height: h, sigma: sigma).map(abs)
        let typical = FloatImageOps.median(stride(from: 0, to: size.count, by: 5).compactMap { fov[$0] ? size[$0] : nil })
        let floor = max(0.012, 10 * typical)
        let lines = FloatImageOps.dilateMask(grid.gridMask, width: w, height: h, iterations: Int(sigma.rounded(.up)))
        let edge = Int((3 * sigma).rounded(.up))
        let apart = Int((2.2 * sigma).rounded(.up)) // wide enough to skip the ring around each spot
        var spots: [(x: Double, y: Double)] = []
        var open = 0
        for y in stride(from: edge, to: h - edge, by: 1) {
            for x in stride(from: edge, to: w - edge, by: 1) {
                let i = y * w + x
                guard !lines[i], fov[i], fov[i - edge], fov[i + edge], fov[i - edge * w], fov[i + edge * w] else { continue }
                open += 1
                if size[i] >= floor, CellDetector.isLocalMaximum(size, width: w, height: h, x: x, y: y, radius: apart) {
                    spots.append((Double(x), Double(y)))
                }
            }
        }
        let perMm2 = grid.gridMask.contains(true) ? blurredCellsPerMm2 : blurredCellsPerMm2Unruled
        let expected = perMm2 * Double(open) / (perUm * perUm * 1e6)
        return spots.count >= minimumCells && Double(spots.count) >= expected ? spots : []
    }

    /// Laplacian of Gaussian, at half the resolution where the scale is coarse enough for that to make no difference.
    private static func blobResponse(_ luma: [Float], width w: Int, height h: Int, sigma: Double) -> [Float] {
        let hw = w / 2, hh = h / 2
        guard sigma >= 2.6, hw >= 16, hh >= 16 else {
            return FloatImageOps.negativeScaleNormalizedLoG(luma, width: w, height: h, sigma: Float(sigma))
        }
        let half = FloatImageOps.resizeBilinear(luma, width: w, height: h, newWidth: hw, newHeight: hh)
        let response = FloatImageOps.negativeScaleNormalizedLoG(half, width: hw, height: hh, sigma: Float(sigma / 2))
        return FloatImageOps.resizeBilinear(response, width: hw, height: hh, newWidth: w, newHeight: h)
    }
}
