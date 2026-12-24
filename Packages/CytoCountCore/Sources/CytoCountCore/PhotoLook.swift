import Foundation

/// What the cells of one photo look like, measured on all bright hits, and which hits are whole cells by that measure.
///
/// Specks and folds of a plastic slide are smaller and fainter than the cells around them, which shows only once there
/// are enough cells. Port of the `crowd` rules in the web engine, for photos whose rulings were removed.
struct PhotoLook {
    private struct Body {
        var x: Double
        var y: Double
        var r: Double
    }

    /// Fewest hits from which the look of a cell can be told.
    private static let minimumHits = 20
    /// Blue excess of a stained disc over its surroundings.
    private static let stainExcess = 0.045
    /// Blue excess far above that of a shaded rim. A dead cell this blue may be hidden in part by the live one it touches.
    private static let clearStainExcess = 0.12
    private static let clearStainSectors = 5

    private let width: Int
    private let height: Int
    private let scale: Double
    private let luma: [Float]
    private let fov: [Bool]
    private let tint: [Float]
    private let maxR: Double
    private var bodies: [Int: Body] = [:]

    /// Typical radius of a whole cell, and the smallest radius and faintest contrast still taken for one.
    private(set) var typical: Double
    private(set) var smallest = 0.0
    private(set) var faintest = 0.0

    /// `hits` in photo pixels; `maxR` and `minDiameter` in working pixels.
    init(
        hits: [DetectedCell], luma: [Float], prep: PreprocessedFrame, cleaned: CleanedPlanes, maxR: Double, minDiameter: Double
    ) {
        width = prep.width
        height = prep.height
        scale = prep.scaleFactor
        self.luma = luma
        fov = prep.fovMask
        self.maxR = maxR
        typical = 0.9 * minDiameter

        var tint = [Float](repeating: 0, count: luma.count)
        for i in luma.indices where prep.fovMask[i] && !prep.clippedColor[i] { tint[i] = prep.flatB[i] - prep.flatR[i] }
        self.tint = tint
        let neutral = FloatImageOps.median(stride(from: 0, to: luma.count, by: 5).compactMap { prep.fovMask[$0] ? tint[$0] : nil })
        // How far every pixel is from plain glass, in brightness or in color.
        var uneven = [Float](repeating: 0, count: luma.count)
        for i in luma.indices where prep.fovMask[i] { uneven[i] = max(abs(luma[i] - 1), abs(tint[i] - neutral)) }
        uneven = FloatImageOps.gaussianBlur(uneven, width: width, height: height, sigma: 0.8)
        for hit in hits {
            bodies[key(hit)] = body(in: uneven, x: hit.x * scale, y: hit.y * scale, level: Float(max(0.07, 0.2 * hit.coreContrast)))
        }

        guard hits.count >= Self.minimumHits else { return }
        let contrasts = hits.map(\.coreContrast).sorted()
        let strong = contrasts[Int((0.75 * Double(contrasts.count - 1)).rounded())]
        let radii = hits.filter { $0.coreContrast >= 0.6 * strong }.compactMap { bodies[key($0)]?.r }.sorted()
        if !radii.isEmpty { typical = radii[radii.count / 2] }
        smallest = 0.62 * typical
        faintest = 0.4 * strong
    }

    /// Hits have no number yet, but no two share a working pixel.
    private func key(_ hit: DetectedCell) -> Int { Int((hit.y * scale).rounded()) * width + Int((hit.x * scale).rounded()) }

    /// Outline of whatever a hit lies on, from how far it stays different from plain glass along 16 rays. Light from
    /// one side makes one bright spot off the center of a cell, so the search moves to the middle of the outline and
    /// looks again. The median ray is not misled by a cell that touches.
    private func body(in uneven: [Float], x: Double, y: Double, level: Float) -> Body {
        var cx = x, cy = y, r = 0.0
        for pass in 0 ..< 3 {
            let reach = CellDetector.rays.map { ray -> Double in
                var d = 0.0, t = 0.5, gap = 0
                while t <= maxR, gap < 3 {
                    let px = Int((cx + t * ray.x).rounded()), py = Int((cy + t * ray.y).rounded())
                    guard px >= 0, py >= 0, px < width, py < height else { break }
                    if uneven[py * width + px] > level { d = t; gap = 0 } else { gap += 1 }
                    t += 0.5
                }
                return d
            }
            let sorted = reach.sorted()
            r = 0.5 * (sorted[7] + sorted[8])
            if pass == 2 { break }
            var dx = 0.0, dy = 0.0
            for (d, ray) in zip(reach, CellDetector.rays) {
                let t = min(d, 1.4 * r)
                dx += t * ray.x
                dy += t * ray.y
            }
            // Opposite rays of a circle seen from off its center differ by twice the shift along them.
            let nx = cx + dx / 8, ny = cy + dy / 8
            if hypot(nx - x, ny - y) > maxR * 0.7 { break }
            cx = nx
            cy = ny
        }
        return Body(x: cx, y: cy, r: r)
    }

    /// Whether a bright hit is as large and as bright as the cells of this photo, and not a grain in a stained one.
    func isWholeCell(_ hit: DetectedCell) -> Bool {
        guard let body = bodies[key(hit)], hit.coreContrast >= faintest, body.r >= smallest else { return false }
        return !isStainedDisc(x: body.x, y: body.y, radius: max(2.5, 0.85 * min(body.r, typical)), sectors: 6)
    }

    /// Whether a bright hit is another spot on the cell of a stronger one. Two cells that touch have a dark gap between
    /// them.
    func isSameCell(_ hit: DetectedCell, _ strong: DetectedCell, background: Double) -> Bool {
        guard let a = bodies[key(hit)], let b = bodies[key(strong)] else { return false }
        let d = hypot(hit.x - strong.x, hit.y - strong.y) * scale
        if d < 1.5 * typical, hit.coreContrast < 0.7 * strong.coreContrast { return true }
        if hypot(a.x - b.x, a.y - b.y) < 0.6 * min(a.r, b.r), max(a.r, b.r) < 1.35 * typical { return true }
        return d < 1.4 * typical
            && lowest(from: hit, to: strong) > background + 0.12 * min(hit.coreContrast, strong.coreContrast)
    }

    /// Lowest luma on the straight line between two hits.
    private func lowest(from a: DetectedCell, to b: DetectedCell) -> Double {
        let n = max(2, Int((hypot(b.x - a.x, b.y - a.y) * scale * 1.5).rounded(.up)))
        return (0 ... n).map { k -> Double in
            let t = Double(k) / Double(n)
            let x = Int(((a.x + (b.x - a.x) * t) * scale).rounded()), y = Int(((a.y + (b.y - a.y) * t) * scale).rounded())
            return Double(luma[max(0, min(height - 1, y)) * width + max(0, min(width - 1, x))])
        }.min() ?? 0
    }

    /// Dark hits without the shaded sides of live cells and without second hits on one cell. The shaded side of a live
    /// cell is dark and blue, but a crescent. A dead cell beside it is a full disc.
    func wholeDarkCells(_ dark: [DetectedCell], live: [DetectedCell]) -> [DetectedCell] {
        var kept: [DetectedCell] = []
        for hit in dark {
            let isBesideLive = live.contains {
                hypot(hit.x - $0.x, hit.y - $0.y) * scale < ($0.outerRadiusPx ?? $0.radiusPx) * scale + typical
            }
            if isBesideLive, !isStainedDisc(
                x: hit.x * scale, y: hit.y * scale, radius: max(hit.radiusPx * scale, 0.7 * typical), sectors: 7
            ) { continue }
            if kept.contains(where: { hypot($0.x - hit.x, $0.y - hit.y) < 0.9 * max($0.radiusPx, hit.radiusPx) }) { continue }
            kept.append(hit)
        }
        return kept
    }

    /// Whether a disc is bluer than the ring around it in at least `sectors` of its eight sectors.
    private func isStainedDisc(x: Double, y: Double, radius: Double, sectors: Int) -> Bool {
        let cx = Int(x.rounded()), cy = Int(y.rounded()), reach = Int((2.1 * radius).rounded(.up))
        var disc: Float = 0, discCount = 0
        var ring: [Float] = []
        var inner = [(sum: Float, n: Float)](repeating: (0, 0), count: 8)
        for py in max(0, cy - reach) ... max(0, min(height - 1, cy + reach)) {
            for px in max(0, cx - reach) ... max(0, min(width - 1, cx + reach)) {
                let dx = Double(px - cx), dy = Double(py - cy), d = hypot(dx, dy) / radius
                let i = py * width + px
                if d > 2.1 || !fov[i] { continue }
                if d <= 0.85 {
                    disc += tint[i]
                    discCount += 1
                    if d > 0.25 {
                        let sector = Int((atan2(dy, dx) + .pi) / (2 * .pi) * 8) & 7
                        inner[sector].sum += tint[i]
                        inner[sector].n += 1
                    }
                } else if d >= 1.4 {
                    ring.append(tint[i])
                }
            }
        }
        guard discCount >= 9, ring.count >= 16 else { return false }
        let around = FloatImageOps.median(ring), excess = disc / Float(discCount) - around
        guard Double(excess) > Self.stainExcess else { return false }
        let stained = inner.filter { $0.n > 0 && $0.sum / $0.n - around > 0.4 * excess }.count
        return stained >= sectors || (Double(excess) > Self.clearStainExcess && stained >= Self.clearStainSectors)
    }
}
