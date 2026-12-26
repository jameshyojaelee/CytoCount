import Foundation

/// How much of the glass shows anything at all, and how much of that no detected cell accounts for, in percent of the view.
///
/// Neither depends on the count being right: where cells merge into a carpet and the detector gives up, their texture is
/// still there. Rulings and the rim of the view are left out of both. Same measure and limits as `_foreground_pct` in the
/// Python engine and `findForeground` in the web engine.
struct CellForeground {
    let occupiedPct: Double
    let unexplainedPct: Double

    private static let tileUm = 5.0
    /// A tile shows something if its mean is this far from the glass around it, or its texture is this strong ...
    private static let contrast = 0.07
    /// ... and at least this many times the sensor noise.
    private static let noiseRatio = 5.0
    /// Reach in tiles over which the brightness of plain glass is averaged.
    private static let backgroundReach: Float = 6
    /// A cell accounts for everything within this many of its radii, that is, for tiles it covers by at least this share.
    private static let cellReach = 1.25
    private static let coveredShare = 0.25
    /// Fewest open tiles that say something about the view.
    private static let minimumTiles = 16
    /// The edge of an eyepiece view shades the glass next to it, over about this share of the radius of the view.
    private static let rimShare = 0.08

    /// The view without what lies in the shade of the edge of an eyepiece, or otherwise without its outermost `margin` pixels.
    static func openView(_ prep: PreprocessedFrame, margin: Int) -> [Bool] {
        let radius = (Double(prep.fovMask.filter { $0 }.count) / .pi).squareRoot()
        let rim = prep.vignetteDetected ? max(margin, Int((rimShare * radius).rounded(.up))) : margin
        return rim > 0
            ? FloatImageOps.erodeMask(prep.fovMask, width: prep.width, height: prep.height, iterations: rim) : prep.fovMask
    }

    /// `luma` is the evened-out brightness without rulings and `noise` that of the sensor.
    init?(
        luma: [Float], background: Double, noise: Double, cells: [DetectedCell], prep: PreprocessedFrame, grid: GridAnalysisResult
    ) {
        let w = prep.width, h = prep.height, scale = prep.scaleFactor
        let pxPerUm = grid.calibration.pxPerMicron * scale
        let side = max(2, Int((Self.tileUm * pxPerUm).rounded()))
        let cols = w / side, rows = h / side
        guard min(rows, cols) >= 4 else { return nil }

        let inner = Self.openView(prep, margin: side)
        let lines = grid.gridMask.contains(true)
            ? FloatImageOps.dilateMask(grid.gridMask, width: w, height: h, iterations: 2) : grid.gridMask
        var covered = [Bool](repeating: false, count: w * h)
        for cell in cells {
            let cx = cell.x * scale, cy = cell.y * scale
            let reach = Self.cellReach * max(cell.outerRadiusPx ?? 0, cell.radiusPx) * scale
            // Both ends stay inside the photo, because a range that ends before it starts would trap.
            for y in min(h, max(0, Int(cy - reach))) ..< max(0, min(h, Int(cy + reach) + 2)) {
                for x in min(w, max(0, Int(cx - reach))) ..< max(0, min(w, Int(cx + reach) + 2)) {
                    let dx = Double(x) - cx, dy = Double(y) - cy
                    if dx * dx + dy * dy <= reach * reach { covered[y * w + x] = true }
                }
            }
        }

        let count = rows * cols, area = Double(side * side)
        var isOpen = [Bool](repeating: true, count: count), isRough = isOpen
        var level = [Float](repeating: 0, count: count), share = [Double](repeating: 0, count: count)
        let roughFrom = max(Self.contrast, Self.noiseRatio * noise)
        for row in 0 ..< rows {
            for col in 0 ..< cols {
                var sum = 0.0, squares = 0.0, known = 0
                var open = true
                for y in row * side ..< (row + 1) * side {
                    for i in y * w + col * side ..< y * w + (col + 1) * side {
                        let v = Double(luma[i])
                        sum += v
                        squares += v * v
                        if covered[i] { known += 1 }
                        if !inner[i] || lines[i] { open = false }
                    }
                }
                let t = row * cols + col, mean = sum / area
                isOpen[t] = open
                level[t] = Float(mean)
                share[t] = Double(known) / area
                isRough[t] = max(0, squares / area - mean * mean).squareRoot() > roughFrom
            }
        }
        let open = isOpen.filter { $0 }.count
        guard open >= Self.minimumTiles else { return nil }

        // Brightness drifts across the view, so every tile is compared with the smooth glass near it.
        let smooth = (0 ..< count).map { isOpen[$0] && !isRough[$0] ? Float(1) : 0 }
        func nearby(_ v: [Float]) -> [Float] {
            FloatImageOps.gaussianBlur(v, width: cols, height: rows, sigma: Self.backgroundReach)
        }
        let sums = nearby((0 ..< count).map { smooth[$0] * level[$0] }), weights = nearby(smooth)
        var shown = 0, unknown = 0
        for t in 0 ..< count where isOpen[t] {
            let glass = (Double(sums[t]) + 0.05 * background) / (Double(weights[t]) + 0.05)
            guard isRough[t] || abs(Double(level[t]) - glass) > Self.contrast else { continue }
            shown += 1
            if share[t] < Self.coveredShare { unknown += 1 }
        }
        occupiedPct = 100 * Double(shown) / Double(open)
        unexplainedPct = 100 * Double(unknown) / Double(open)
    }
}
