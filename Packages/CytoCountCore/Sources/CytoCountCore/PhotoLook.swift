import Foundation

/// What the cells of one photo look like, measured on all bright hits, and which hits are whole cells by that measure.
///
/// Specks and folds of a plastic slide are smaller and fainter than the cells around them, which shows only once there
/// are enough cells. Port of the `crowd` rules in the web engine.
struct PhotoLook {
    private struct Body {
        var x: Double
        var y: Double
        var r: Double
    }

    /// Fewest hits from which the look of a cell can be told.
    private static let minimumHits = 20
    /// Largest contrast that can be asked of a cell. A phone that sharpens its photos triples the contrast of the
    /// strongest cells, but hardly that of the others.
    private static let maxFaintest = 0.14
    /// Diameter of a cell as a fraction of that of its outline, as in the web engine (`OUTER_TO_CELL`).
    static let outlineToCell = 0.683
    /// A hit farther than this many radii from the middle of its outline is on the halo or the rim of the cell.
    private static let offCenter = 0.45
    /// Radius of the largest outline that is still that of one cell, relative to the typical one.
    private static let largestCell = 1.35
    /// Widest stretch of plain glass inside an outline, as a fraction of the radius of the hit. Between the bright middle
    /// and the dark rim of a live cell the light passes through that of the glass, and the closer the photo, the more
    /// pixels that takes. The web engine always stops after 1.5 px, and so loses whole cells in zoomed-in photos.
    private static let rimGap = 0.6
    /// Blue excess of a stained disc over its surroundings.
    private static let stainExcess = 0.045
    /// Blue excess far above that of a shaded rim. A dead cell this blue may be hidden in part by the live one it touches.
    private static let clearStainExcess = 0.12
    private static let clearStainSectors = 5
    /// Fewest cells that stand alone from which the size of the cells in a photo is read.
    private static let minimumAlone = 12
    /// Two kinds of cells, as in blood, are told apart when the 90th percentile of the radii is this many times the 10th ...
    private static let mixedSpread = 1.8
    /// ... and at least this share of the cells is of the smaller kind and this one of the larger. Fewer are specks or pairs.
    private static let mixedSmallShare = 0.25
    private static let mixedLargeShare = 0.1

    private let width: Int
    private let height: Int
    private let scale: Double
    private let luma: [Float]
    private let fov: [Bool]
    private let tint: [Float]
    private let maxR: Double
    /// By the number of the hit
    private var bodies: [Int: Body] = [:]

    /// Typical radius of a whole cell, or of the smaller kind in a mixed sample.
    var typical: Double { kinds[0] }
    /// Typical radius of each kind of cell, smaller first; one or two.
    private(set) var kinds: [Double]
    /// False when too few cells stand alone, so that `kinds` is the radius of a cell of the expected size, without its halo.
    private var isMeasured = false
    /// Smallest radius and faintest contrast still taken for a cell.
    private(set) var smallest = 0.0
    private(set) var faintest = 0.0

    /// `hits` in photo pixels; `maxR`, `minDiameter` and `expectedDiameter` in working pixels.
    init(
        hits: [DetectedCell], luma: [Float], prep: PreprocessedFrame, maxR: Double, minDiameter: Double, expectedDiameter: Double
    ) {
        width = prep.width
        height = prep.height
        scale = prep.scaleFactor
        self.luma = luma
        fov = prep.fovMask
        self.maxR = maxR
        kinds = [0.5 * expectedDiameter]
        smallest = 0.85 * minDiameter / (2 * Self.outlineToCell)

        var tint = [Float](repeating: 0, count: luma.count)
        for i in luma.indices where prep.fovMask[i] && !prep.clippedColor[i] { tint[i] = prep.flatB[i] - prep.flatR[i] }
        self.tint = tint
        let neutral = FloatImageOps.median(stride(from: 0, to: luma.count, by: 5).compactMap { prep.fovMask[$0] ? tint[$0] : nil })
        // How far every pixel is from plain glass, in brightness or in color.
        var uneven = [Float](repeating: 0, count: luma.count)
        for i in luma.indices where prep.fovMask[i] { uneven[i] = max(abs(luma[i] - 1), abs(tint[i] - neutral)) }
        uneven = FloatImageOps.gaussianBlur(uneven, width: width, height: height, sigma: 0.8)
        for hit in hits {
            bodies[hit.id] = body(
                in: uneven, x: hit.x * scale, y: hit.y * scale, level: Float(max(0.07, 0.2 * hit.coreContrast)),
                maxGap: max(3, Int((Self.rimGap * hit.radiusPx * scale / 0.5).rounded()))
            )
        }

        guard hits.count >= Self.minimumHits else { return }
        let contrasts = hits.map(\.coreContrast).sorted()
        let strong = contrasts[Int((0.75 * Double(contrasts.count - 1)).rounded())]
        let floor = smallest
        // The outline of a cell in a clump takes in its neighbors, so sizes are read from cells that stand alone.
        let alone = Self.standingAlone(
            hits.filter { $0.coreContrast >= 0.6 * strong }.compactMap { bodies[$0.id] }.filter { $0.r >= floor }
        )
        if alone.count >= Self.minimumAlone {
            kinds = Self.sizes(of: alone.map(\.r).sorted())
            isMeasured = true
        }
        smallest = max(floor, 0.62 * typical)
        faintest = min(0.4 * strong, Self.maxFaintest)
    }

    /// Bodies without another one near them. Several hits on one cell lead to the same outline and are no neighbors.
    private static func standingAlone(_ bodies: [Body]) -> [Body] {
        var kept: [Body] = []
        for (i, a) in bodies.enumerated() {
            let hasNeighbor = bodies.enumerated().contains { k, b in
                let d = hypot(a.x - b.x, a.y - b.y)
                return k != i && d < 1.5 * (a.r + b.r) && d >= 0.6 * min(a.r, b.r)
            }
            if !hasNeighbor, !kept.contains(where: { hypot(a.x - $0.x, a.y - $0.y) < 0.6 * min(a.r, $0.r) }) { kept.append(a) }
        }
        return kept
    }

    /// Median of sorted radii, or the medians of the smaller and of the larger ones when they are of two kinds.
    static func sizes(of radii: [Double]) -> [Double] {
        func middle(_ v: ArraySlice<Double>) -> Double {
            0.5 * (v[v.startIndex + (v.count - 1) / 2] + v[v.startIndex + v.count / 2])
        }
        func percentile(_ p: Double) -> Double { radii[Int((p * Double(radii.count - 1)).rounded())] }
        let n = radii.count
        guard n >= 2, percentile(0.9) >= mixedSpread * percentile(0.1) else { return [middle(radii[...])] }
        // The cut that leaves the least spread on both sides
        var sums = [0.0], squares = [0.0]
        for r in radii { sums.append(sums[sums.count - 1] + r); squares.append(squares[squares.count - 1] + r * r) }
        func spread(_ a: Int, _ b: Int) -> Double { squares[b] - squares[a] - pow(sums[b] - sums[a], 2) / Double(b - a) }
        var cut = 1, least = Double.infinity
        for k in 1 ..< n {
            let both = spread(0, k) + spread(k, n)
            if both < least { (cut, least) = (k, both) }
        }
        guard Double(cut) >= mixedSmallShare * Double(n), Double(n - cut) >= mixedLargeShare * Double(n) else {
            return [middle(radii[...])]
        }
        return [middle(radii[..<cut]), middle(radii[cut...])]
    }

    /// Typical radius of the kind of cell that a radius is closest to
    private func size(like r: Double) -> Double {
        kinds.count > 1 && r > 0.5 * (kinds[0] + kinds[1]) ? kinds[1] : kinds[0]
    }

    /// Outline of whatever a hit lies on, from how far it stays different from plain glass along 16 rays. Light from
    /// one side makes one bright spot off the center of a cell, so the search moves to the middle of the outline and
    /// looks again. The median ray is not misled by a cell that touches. `maxGap` counts steps of half a pixel.
    private func body(in uneven: [Float], x: Double, y: Double, level: Float, maxGap: Int) -> Body {
        var cx = x, cy = y, r = 0.0
        for pass in 0 ..< 3 {
            let reach = CellDetector.rays.map { ray -> Double in
                var d = 0.0, t = 0.5, gap = 0
                while t <= maxR, gap < maxGap {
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
        guard let body = bodies[hit.id], hit.coreContrast >= faintest, body.r >= smallest else { return false }
        return !isStainedDisc(x: body.x, y: body.y, radius: max(2.5, 0.85 * min(body.r, size(like: body.r))), sectors: 6)
    }

    /// Middle and outline radius, in photo pixels, of the cell that a hit on its halo or rim belongs to. Nil for a hit in the
    /// middle of its cell, and in a clump, which has one outline around all of its cells.
    func cellBehind(_ hit: DetectedCell) -> (x: Double, y: Double, outline: Double)? {
        guard let body = bodies[hit.id], hypot(hit.x * scale - body.x, hit.y * scale - body.y) > Self.offCenter * body.r,
              body.r < Self.largestCell * size(like: body.r) / (isMeasured ? 1 : Self.outlineToCell) else { return nil }
        return (body.x / scale, body.y / scale, body.r / scale)
    }

    /// Whether a bright hit is another spot on the cell of a stronger one. Two cells that touch have a dark gap between
    /// them.
    func isSameCell(_ hit: DetectedCell, _ strong: DetectedCell, background: Double) -> Bool {
        guard let a = bodies[hit.id], let b = bodies[strong.id] else { return false }
        let d = hypot(hit.x - strong.x, hit.y - strong.y) * scale, typical = size(like: b.r)
        if d < 1.5 * typical, hit.coreContrast < 0.7 * strong.coreContrast { return true }
        if hypot(a.x - b.x, a.y - b.y) < 0.6 * min(a.r, b.r), max(a.r, b.r) < Self.largestCell * typical { return true }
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
    /// cell is dark and blue, but a crescent. A dead cell beside it is a full disc. With `skipsSpecks`, hits far smaller than
    /// the cells of the photo go too: on open glass those are pieces of a rim with a color fringe, or dirt.
    func wholeDarkCells(_ dark: [DetectedCell], live: [DetectedCell], skipsSpecks: Bool = false) -> [DetectedCell] {
        var kept: [DetectedCell] = []
        for hit in dark where !skipsSpecks || hit.radiusPx * scale >= Self.outlineToCell * smallest {
            let isBesideLive = live.contains {
                hypot(hit.x - $0.x, hit.y - $0.y) * scale
                    < ($0.outerRadiusPx ?? $0.radiusPx) * scale + (bodies[$0.id].map { size(like: $0.r) } ?? typical)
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
