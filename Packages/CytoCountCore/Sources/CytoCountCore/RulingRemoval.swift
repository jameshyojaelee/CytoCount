import Foundation

/// One traced ruling: a single line, or the whole band of a triple line, that may be bent by the optics.
///
/// In the straightened photo (working pixels) its center lies at `pos + slope * t + bend * (t * t - 1 / 3)`, with t
/// running from -1 to 1 over `length`. The band covers the offsets `lo ... hi` around that center.
struct RulingBand: Sendable {
    var pos: Double
    var slope: Double
    var bend: Double
    var length: Int
    var lo = 0.0
    var hi = 0.0
    /// Strongest deviation of the cross-section from plain glass.
    var peak = 0.0
    /// Three evenly spaced lines, which mark the borders of the 1 mm squares.
    var isTriple = false
    /// Fraction of the stretches along the ruling that show its cross-section.
    var share = 0.0

    func center(at along: Double) -> Double {
        let t = 2 * along / Double(max(length - 1, 1)) - 1
        return pos + slope * t + bend * (t * t - 1 / 3)
    }
}

/// The photo with its rulings divided out, and what is known about the places where they were.
struct CleanedPlanes: Sendable {
    /// Luma, followed by red, green and blue if they were given.
    var planes: [[Float]]
    var bandMask: [Bool]
    /// Unevenness a band leaves behind after the division. It must not pass for cells.
    var residual: [Float]

    var luma: [Float] { planes[0] }
}

/// Follows the rulings through the photo and takes them out. Port of `traceRulings` and `removeRulings` in the web
/// engine, with the same constants.
struct RulingRemover {
    let width: Int
    let height: Int
    let fov: [Bool]
    /// Flat-fielded planes: luma alone, or luma, red, green and blue.
    let planes: [[Float]]
    /// Counterclockwise tilt of the rulings in the photo.
    let degrees: Double

    private let c: Double
    private let s: Double
    private let cx: Double
    private let cy: Double

    /// Fraction of the stretches along a ruling that must show its cross-section.
    private static let minShare = 0.4
    /// A groove flares where it meets another one, so a crossing reaches a little beyond the two bands ...
    private static let crossingMargin = 4.0
    /// ... and changes its look over this many pixels on the way there.
    private static let flareReach = 12

    init(width: Int, height: Int, fov: [Bool], planes: [[Float]], degrees: Double) {
        self.width = width
        self.height = height
        self.fov = fov
        self.planes = planes
        self.degrees = degrees
        c = cos(degrees * .pi / 180)
        s = sin(degrees * .pi / 180)
        cx = Double(width - 1) / 2
        cy = Double(height - 1) / 2
    }

    // MARK: Sampling

    private struct Spot {
        var p: Int
        var u: Float
        var v: Float
    }

    /// Where to read the photo for a position in the straightened photo; nil outside the field of view.
    @inline(__always)
    private func spot(_ gx: Double, _ gy: Double) -> Spot? {
        let dx = gx - cx, dy = gy - cy
        let x = cx + c * dx + s * dy, y = cy - s * dx + c * dy
        guard x >= 0, y >= 0, x <= Double(width - 1), y <= Double(height - 1),
              fov[Int(y.rounded()) * width + Int(x.rounded())] else { return nil }
        let x0 = min(width - 2, Int(x)), y0 = min(height - 2, Int(y))
        return Spot(p: y0 * width + x0, u: Float(x - Double(x0)), v: Float(y - Double(y0)))
    }

    @inline(__always)
    private func read(_ plane: UnsafeBufferPointer<Float>, _ at: Spot) -> Float {
        let p = at.p, u = at.u, v = at.v
        return (plane[p] * (1 - u) + plane[p + 1] * u) * (1 - v)
            + (plane[p + width] * (1 - u) + plane[p + width + 1] * u) * v
    }

    /// Median of the first `n` entries of a scratch buffer, which is reordered.
    private static func median(_ buffer: inout [Float], _ n: Int) -> Float {
        guard n > 0 else { return .nan }
        return buffer.withUnsafeMutableBufferPointer { all in
            var part = UnsafeMutableBufferPointer(rebasing: all[0 ..< n])
            part.sort()
            return n % 2 == 1 ? part[n / 2] : 0.5 * (part[n / 2 - 1] + part[n / 2])
        }
    }

    // MARK: Tracing

    private struct Trace {
        var band: RulingBand
        /// Typical deviation from plain glass, and blue minus red, at each offset from `-reach` to `reach`.
        var section: [Float]
        var tint: [Float]
        var reach: Int
    }

    /// Traces every detected ruling. Hits on the same band are merged, and gaps in the lattice are looked at again.
    func trace(lines: [Int], spacing: Double?, fillsGaps: Bool, horizontal: Bool) -> [RulingBand] {
        let length = horizontal ? width : height, dim = horizontal ? height : width
        let step = spacing ?? Double(min(width, height)) * 0.12
        let reach = max(8, min(0.46 * step, Double(dim) * 0.09))
        let drift = max(2, min(Double(length) * 0.022, 0.4 * step))
        let stretch = max(24, step * 0.45)
        var bands: [RulingBand] = []

        func add(_ guess: Double, isRetry: Bool) {
            if bands.contains(where: { guess >= $0.pos + $0.lo - 1 && guess <= $0.pos + $0.hi + 1 }) { return }
            guard let traced = follow(guess, horizontal, reach: reach, maxDrift: drift, stretch: stretch, start: nil),
                  var band = Self.measure(traced, spacing: step) else { return }
            if isRetry, band.share < 0.6 {
                let peaks = bands.map(\.peak).sorted()
                if !peaks.isEmpty, band.peak < 0.5 * peaks[peaks.count / 2] { return }
            }
            if abs(band.pos - guess) > 2 { // centered, both sides of the band are measured equally far
                let again = follow(band.pos, horizontal, reach: reach, maxDrift: drift, stretch: stretch, start: band)
                band = again.flatMap { Self.measure($0, spacing: step) } ?? band
            }
            if !bands.contains(where: { abs($0.pos - band.pos) < 0.25 * step }) { bands.append(band) }
        }

        for line in lines { add(Double(line), isRetry: false) }
        if fillsGaps, let spacing, bands.count >= 2,
           let lattice = RulingLattice(lines: bands.map(\.pos).sorted(), spacing: spacing) {
            var p = lattice.phase - (lattice.phase / lattice.step).rounded(.up) * lattice.step
            while p < Double(dim) {
                if p > 2, p < Double(dim - 3), !bands.contains(where: { abs($0.pos - p) < 0.4 * lattice.step }) {
                    add(p.rounded(), isRetry: true)
                }
                p += lattice.step
            }
        }
        return bands.sorted { $0.pos < $1.pos }
    }

    /// Follows a ruling found near `guess` along its bend and measures its cross-section. Nil when nothing there runs
    /// on like a line.
    private func follow(
        _ guess: Double, _ horizontal: Bool, reach: Double, maxDrift: Double, stretch: Double, start: RulingBand?
    ) -> Trace? {
        let length = horizontal ? width : height
        let half = Int(reach.rounded(.up)), n = 2 * half + 1
        let parts = max(4, Int((Double(length) / stretch).rounded())), size = Double(length) / Double(parts)
        let stride = max(1, Int(size / 24))
        var buffer = [Float](repeating: 0, count: max(Int(size) / stride + 3, 64))

        // Median cross-section of each stretch: cells and specks on the line drop out.
        var ts: [Double] = []
        var sections: [[Float]] = []
        planes[0].withUnsafeBufferPointer { luma in
            for k in 0 ..< parts {
                var dev = [Float](repeating: 0, count: n)
                var seen = 0
                for u in 0 ..< n {
                    let across = guess + Double(u - half)
                    var m = 0
                    var a = Double(k) * size
                    while a < Double(k + 1) * size, m < buffer.count {
                        if let at = horizontal ? spot(a, across) : spot(across, a) {
                            buffer[m] = read(luma, at)
                            m += 1
                        }
                        a += Double(stride)
                    }
                    if m >= 6 {
                        dev[u] = Self.median(&buffer, m) - 1
                        seen += 1
                    }
                }
                guard Double(seen) >= 0.6 * Double(n) else { continue }
                ts.append(2 * (Double(k) + 0.5) / Double(parts) - 1)
                sections.append(dev)
            }
        }
        guard sections.count >= 3 else { return nil }

        // Shifting every stretch along the right curve piles the cross-sections up into the sharpest one.
        var pile = [Float](repeating: 0, count: n)
        func energy(_ slope: Double, _ bend: Double) -> Float {
            for u in 0 ..< n { pile[u] = 0 }
            for (t, dev) in zip(ts, sections) {
                let shift = Int((slope * t + bend * (t * t - 1 / 3)).rounded())
                let from = max(0, -shift), to = min(n, n - shift)
                guard from < to else { continue }
                for u in from ..< to { pile[u] += dev[u + shift] }
            }
            let mean = pile.reduce(0, +) / Float(n)
            return pile.reduce(0) { $0 + ($1 - mean) * ($1 - mean) }
        }
        var best = start.map { (slope: $0.slope, bend: $0.bend, energy: energy($0.slope, $0.bend)) }
            ?? (slope: 0, bend: 0, energy: energy(0, 0) * 1.02)
        func search(_ range: Double, _ bendRange: Double, _ step: Double) {
            let origin = best
            for i in 0 ... Int(2 * range / step + 1e-6) {
                for j in 0 ... Int(2 * bendRange / step + 1e-6) {
                    let slope = origin.slope - range + Double(i) * step, bend = origin.bend - bendRange + Double(j) * step
                    let value = energy(slope, bend)
                    if value > best.energy { best = (slope, bend, value) }
                }
            }
        }
        let coarse = max(1, maxDrift / 8)
        if start == nil { search(maxDrift, maxDrift * 0.6, coarse) }
        search(coarse, coarse, max(0.5, maxDrift / 32))

        let shifted = zip(ts, sections).map { t, dev -> [Float] in
            let shift = best.slope * t + best.bend * (t * t - 1 / 3), s0 = Int(shift.rounded(.down))
            let f = Float(shift - Double(s0))
            return (0 ..< n).map { u -> Float in
                let a = dev[max(0, min(n - 1, u + s0))], b = dev[max(0, min(n - 1, u + s0 + 1))]
                return a * (1 - f) + b * f
            }
        }
        // A line that ends inside the view is still seen on the stretches that have it: use those that agree.
        var section = [Float](repeating: 0, count: n)
        for dev in shifted { for u in 0 ..< n { section[u] += dev[u] / Float(shifted.count) } }
        let matching = shifted.filter { dev in
            var ab: Float = 0, aa: Float = 0, bb: Float = 0
            for u in 0 ..< n { ab += dev[u] * section[u]; aa += dev[u] * dev[u]; bb += section[u] * section[u] }
            return ab / max(aa * bb, 1e-12).squareRoot() > 0.45
        }
        guard Double(matching.count) >= max(3, Self.minShare * Double(sections.count)) else { return nil }
        for u in 0 ..< n { section[u] = FloatImageOps.median(matching.map { $0[u] }) }

        let band = RulingBand(
            pos: guess, slope: best.slope, bend: best.bend, length: length,
            share: Double(matching.count) / Double(sections.count)
        )
        // The optics can spread the colors of a line further than its brightness.
        var tint = [Float](repeating: 0, count: n)
        if planes.count == 4 {
            planes[1].withUnsafeBufferPointer { red in
                planes[3].withUnsafeBufferPointer { blue in
                    for u in 0 ..< n {
                        var m = 0
                        for k in 0 ..< 64 {
                            let a = (Double(k) + 0.5) * Double(length) / 64, across = band.center(at: a) + Double(u - half)
                            if let at = horizontal ? spot(a, across) : spot(across, a) {
                                buffer[m] = read(blue, at) - read(red, at)
                                m += 1
                            }
                        }
                        if m >= 8 { tint[u] = Self.median(&buffer, m) }
                    }
                }
            }
        }
        return Trace(band: band, section: section, tint: tint, reach: half)
    }

    /// Extent of a traced ruling, and whether it is a triple line, whose middle line then becomes its position.
    private static func measure(_ trace: Trace, spacing: Double) -> RulingBand? {
        let n = trace.section.count, half = trace.reach
        func centered(_ values: [Float]) -> [Float] {
            let base = FloatImageOps.median(values.filter { $0 != 0 })
            return values.map { $0 != 0 ? $0 - base : 0 }
        }
        // A wide band can fill half of what is looked at, so the noise is read off the calmest part.
        func noise(_ values: [Float]) -> Float {
            3.1 * FloatImageOps.percentile(values.map(abs).filter { $0 > 0 }.sorted(), p: 25)
        }
        let dev = centered(trace.section), hue = centered(trace.tint)
        let level = noise(dev)
        var at = half
        var weighted: Float = 0
        for u in 0 ..< n {
            let v = abs(dev[u]) * (1 - 0.5 * Float(abs(u - half)) / Float(half))
            if v > weighted { weighted = v; at = u }
        }
        let peak = abs(dev[at])
        guard peak >= max(0.02, 4 * level) else { return nil }

        // Strokes: the parts with the main polarity and at least 0.35 of its strength. Parts closer together than the
        // lines of a triple are the two edges of one groove.
        struct Stroke {
            var start: Int
            var end: Int
            var sum: Double
            var moment: Double
            var center: Double { moment / sum }
        }
        let sign: Float = dev[at] < 0 ? -1 : 1
        var parts: [Stroke] = []
        for u in 0 ..< n {
            let v = sign * dev[u]
            if v < 0.35 * peak { continue }
            if let last = parts.last, u - last.end <= 1 {
                parts[parts.count - 1].end = u
                parts[parts.count - 1].sum += Double(v)
                parts[parts.count - 1].moment += Double(v) * Double(u)
            } else {
                parts.append(Stroke(start: u, end: u, sum: Double(v), moment: Double(v) * Double(u)))
            }
        }
        var strokes: [Stroke] = []
        for part in parts {
            if let last = strokes.last, part.center - last.center < 0.055 * spacing {
                strokes[strokes.count - 1].sum += part.sum
                strokes[strokes.count - 1].moment += part.moment
                strokes[strokes.count - 1].end = part.end
            } else {
                strokes.append(part)
            }
        }
        var triple: (first: Double, middle: Double, last: Double)?
        for a in strokes.indices {
            for b in strokes.indices where b > a {
                for c in strokes.indices where c > b {
                    let d1 = strokes[b].center - strokes[a].center, d2 = strokes[c].center - strokes[b].center
                    if d1 < 3 || abs(d1 - d2) > max(1.5, 0.3 * max(d1, d2)) || d1 + d2 > 0.36 * spacing { continue }
                    if at < strokes[a].start || at > strokes[c].end { continue }
                    if triple.map({ d1 + d2 < $0.last - $0.first }) ?? true {
                        triple = (strokes[a].center, strokes[b].center, strokes[c].center)
                    }
                }
            }
        }
        guard let own = strokes.first(where: { at >= $0.start && at <= $0.end })?.center else { return nil }

        // The band runs on through every disturbance not separated from it by a stretch of plain glass.
        let edge = max(0.012, 0.06 * peak, min(2.5 * level, 0.12 * peak))
        let hueEdge = max(0.02, 0.08 * peak, 3 * noise(hue))
        let calm = max(3, Int((Double(n) * 0.03).rounded()))
        func grow(from: Int, by direction: Int) -> Int {
            var end = from, quiet = 0, u = from
            while u >= 0, u < n, quiet < calm {
                if abs(dev[u]) > edge || abs(hue[u]) > hueEdge { end = u; quiet = 0 } else { quiet += 1 }
                u += direction
            }
            return end
        }
        let center = triple?.middle ?? own
        var band = trace.band
        band.pos += center - Double(half)
        band.lo = Double(grow(from: Int((triple?.first ?? center).rounded(.down)), by: -1) - 1) - center
        band.hi = Double(grow(from: Int((triple?.last ?? center).rounded(.up)), by: 1) + 1) - center
        band.peak = Double(peak)
        band.isTriple = triple != nil
        return band
    }

    // MARK: Removal

    /// What a band does to plain glass, measured between its crossings.
    private struct BandLevels {
        struct Knot {
            var at: Double
            var from: Int
            var to: Int
            var group: Int
        }

        var width: Int
        var length: Int
        var planeCount: Int
        var knots: [Knot] = []
        /// Per knot, plane and offset.
        var levels: [Float] = []
        /// Per plane, position along the band and offset.
        var strips: [[Float]]
        var blocked: [Bool]
        var noise: [Float] = []
        var flare: [[Float]] = []
        /// Distance of each position from the nearest crossing, or -1 beyond the reach of a flare.
        var crossingDistance: [Int] = []

        /// The knots before and after a position, and how far it is between them.
        @inline(__always)
        func segment(at along: Double, hint: inout Int) -> (a: Int, b: Int, f: Float) {
            var k = hint
            while k > 0, knots[k].at > along, knots[k - 1].group == knots[k].group || Double(knots[k].from) > along { k -= 1 }
            while k + 1 < knots.count, knots[k + 1].at <= along
                || (knots[k + 1].group != knots[k].group && Double(knots[k + 1].from) <= along) { k += 1 }
            hint = k
            guard k + 1 < knots.count, knots[k + 1].group == knots[k].group, along > knots[k].at else { return (k, k, 0) }
            return (k, k + 1, Float((along - knots[k].at) / (knots[k + 1].at - knots[k].at)))
        }

        @inline(__always)
        private func value(_ k: Int, _ plane: Int, _ u: Int) -> Float { levels[(k * planeCount + plane) * width + u] }

        /// Level of the band at an offset, and of the plain glass next to it.
        @inline(__always)
        func level(_ seg: (a: Int, b: Int, f: Float), plane: Int, offset u: Double) -> (band: Float, glass: Float) {
            let u0 = max(0, min(width - 2, Int(u))), f = Float(max(0, min(1, u - Double(u0))))
            func band(_ k: Int) -> Float { value(k, plane, u0) * (1 - f) + value(k, plane, u0 + 1) * f }
            func glass(_ k: Int) -> Float {
                let first = value(k, plane, 0), last = value(k, plane, width - 1)
                return first + (last - first) * Float(u) / Float(width - 1)
            }
            func mix(_ a: Float, _ b: Float) -> Float { a.isNaN ? b : b.isNaN ? a : a + (b - a) * seg.f }
            let hasNext = seg.a != seg.b
            let l = hasNext ? mix(band(seg.a), band(seg.b)) : band(seg.a)
            let g = hasNext ? mix(glass(seg.a), glass(seg.b)) : glass(seg.a)
            return (l, g.isNaN ? 1 : max(0.9, min(1.1, g)))
        }
    }

    private func levels(of band: RulingBand, crossing others: [RulingBand], horizontal: Bool) -> BandLevels {
        let n = max(2, Int((band.hi - band.lo).rounded()) + 1), len = band.length
        var out = BandLevels(
            width: n, length: len, planeCount: planes.count,
            strips: planes.map { _ in [Float](repeating: .nan, count: n * len) }, blocked: [Bool](repeating: false, count: len)
        )
        var spots = [Spot?](repeating: nil, count: n * len)
        for a in 0 ..< len {
            let start = band.center(at: Double(a)) + band.lo
            for u in 0 ..< n {
                spots[a * n + u] = horizontal ? spot(Double(a), start + Double(u)) : spot(start + Double(u), Double(a))
            }
        }
        for (k, plane) in planes.enumerated() {
            plane.withUnsafeBufferPointer { source in
                for i in spots.indices { if let at = spots[i] { out.strips[k][i] = read(source, at) } }
            }
        }

        // Stretches between crossings, cut further where they are long.
        for other in others {
            let center = other.center(at: band.pos)
            let from = max(0, Int((center + other.lo - Self.crossingMargin).rounded(.down)))
            let to = min(len, Int((center + other.hi + Self.crossingMargin).rounded(.up)) + 1)
            if from < to { for a in from ..< to { out.blocked[a] = true } }
        }
        let longest = max(40, min(Double(len) * 0.12, 160))
        var a = 0
        while a < len {
            if out.blocked[a] { a += 1; continue }
            var b = a
            while b < len, !out.blocked[b] { b += 1 }
            let span = Double(b - a)
            let pieces = max(1, Int((span / (0.5 * longest)).rounded()))
            let half = max(span / Double(2 * pieces), min(0.5 * longest, span / 2) * 0.75)
            for k in 0 ..< pieces {
                let mid = Double(a) + (Double(k) + 0.5) * span / Double(pieces)
                out.knots.append(.init(
                    at: mid, from: max(a, Int((mid - half).rounded(.down))), to: min(b, Int((mid + half).rounded(.up))), group: a
                ))
            }
            a = b
        }
        guard !out.knots.isEmpty else { return out }

        var buffer = [Float](repeating: 0, count: len)
        out.levels.reserveCapacity(out.knots.count * planes.count * n)
        for knot in out.knots {
            let stride = max(1, (knot.to - knot.from) / 40)
            for strip in out.strips {
                for u in 0 ..< n {
                    var m = 0
                    for a in Swift.stride(from: knot.from, to: knot.to, by: stride) {
                        let v = strip[a * n + u]
                        if !v.isNaN { buffer[m] = v; m += 1 }
                    }
                    out.levels.append(m >= 5 ? Self.median(&buffer, m) : .nan)
                }
            }
        }

        // What is left of the band after the division, per offset.
        out.noise = (0 ..< n).map { u in
            var m = 0
            for (k, knot) in out.knots.enumerated() {
                let level = out.levels[k * planes.count * n + u]
                if level.isNaN { continue }
                for a in Swift.stride(from: knot.from, to: knot.to, by: 3) where m < len {
                    let v = out.strips[0][a * n + u]
                    if !v.isNaN { buffer[m] = abs(v - level) / max(level, 0.55); m += 1 }
                }
            }
            return m > 0 ? 1.4826 * Self.median(&buffer, m) : 0
        }

        // How the groove flares on its way into a crossing: the median over all crossings, by distance.
        var ends: [(at: Int, direction: Int)] = []
        for a in 1 ..< len {
            if out.blocked[a], !out.blocked[a - 1] { ends.append((a - 1, -1)) }
            if !out.blocked[a], out.blocked[a - 1] { ends.append((a, 1)) }
        }
        out.crossingDistance = [Int](repeating: -1, count: len)
        guard ends.count >= 5 else { return out }
        var hint = 0
        for k in planes.indices {
            var flare = [Float](repeating: 0, count: Self.flareReach * n)
            for d in 0 ..< Self.flareReach {
                for u in 0 ..< n {
                    var m = 0
                    for end in ends {
                        let along = end.at + d * end.direction
                        guard along >= 0, along < len, !out.blocked[along] else { continue }
                        let v = out.strips[k][along * n + u]
                        let level = out.level(out.segment(at: Double(along), hint: &hint), plane: k, offset: Double(u)).band
                        if !v.isNaN, !level.isNaN { buffer[m] = (v - level) / max(level, 0.55); m += 1 }
                    }
                    if m >= 5 { flare[d * n + u] = Self.median(&buffer, m) }
                }
            }
            out.flare.append(flare)
        }
        for end in ends {
            for d in 0 ..< Self.flareReach {
                let along = end.at + d * end.direction
                guard along >= 0, along < len, !out.blocked[along] else { continue }
                if out.crossingDistance[along] < 0 || d < out.crossingDistance[along] { out.crossingDistance[along] = d }
            }
        }
        return out
    }

    /// All planes with the rulings taken out.
    ///
    /// Along each stretch between two crossings, the median cross-section of a band is what the ruling does to plain
    /// glass, dark edges and bright grooves alike. Dividing by it leaves plain glass plain and keeps a cell that lies
    /// on the line. Where two bands cross neither cross-section holds, so the crossing is filled.
    func removing(rows: [RulingBand], cols: [RulingBand]) -> CleanedPlanes {
        let count = width * height
        let rowLevels = rows.map { levels(of: $0, crossing: cols, horizontal: true) }
        let colLevels = cols.map { levels(of: $0, crossing: rows, horizontal: false) }
        var out = CleanedPlanes(
            planes: planes, bandMask: [Bool](repeating: false, count: count), residual: [Float](repeating: 0, count: count)
        )

        /// The bands that can reach each row or column.
        func nearby(_ bands: [RulingBand], _ n: Int) -> [[Int]] {
            var list = [[Int]](repeating: [], count: n)
            for (i, band) in bands.enumerated() {
                let wander = abs(band.slope) + abs(band.bend) + 2 + Self.crossingMargin
                let from = max(0, Int((band.pos + band.lo - wander).rounded(.down)))
                let to = min(n - 1, Int((band.pos + band.hi + wander).rounded(.up)))
                if from <= to { for p in from ... to { list[p].append(i) } }
            }
            return list
        }
        let rowsAt = nearby(rows, height), colsAt = nearby(cols, width)
        func pick(_ list: [[Int]], _ bands: [RulingBand], _ across: Double, _ along: Double, _ margin: Double) -> (band: Int, u: Double)? {
            let p = Int(across.rounded())
            guard list.indices.contains(p) else { return nil }
            for i in list[p] {
                let u = across - bands[i].center(at: along) - bands[i].lo
                if u >= -margin, u <= bands[i].hi - bands[i].lo + margin { return (i, u) }
            }
            return nil
        }

        var rowHints = [Int](repeating: 0, count: rows.count), colHints = [Int](repeating: 0, count: cols.count)
        for y in 0 ..< height {
            for x in 0 ..< width where fov[y * width + x] {
                let i = y * width + x
                let dx = Double(x) - cx, dy = Double(y) - cy
                let gx = cx + c * dx - s * dy, gy = cy + s * dx + c * dy
                let row = pick(rowsAt, rows, gy, gx, 0)
                let col = row == nil ? pick(colsAt, cols, gx, gy, 0) : nil
                guard let hit = row ?? col else { continue }
                out.bandMask[i] = true
                let isCrossing = row != nil
                    ? pick(colsAt, cols, gx, gy, Self.crossingMargin) != nil
                    : pick(rowsAt, rows, gy, gx, Self.crossingMargin) != nil
                if isCrossing {
                    for k in planes.indices { out.planes[k][i] = 1 }
                    continue
                }
                let along = row != nil ? gx : gy
                func clean(_ m: BandLevels, _ hint: inout Int) {
                    guard !m.knots.isEmpty else { return }
                    let u = min(m.width - 1, max(0, Int(hit.u.rounded())))
                    let noise = m.noise[u]
                    let d = m.flare.isEmpty ? -1 : m.crossingDistance[max(0, min(m.length - 1, Int(along.rounded())))]
                    out.residual[i] = d < 0 ? noise : noise * 1.6
                    let segment = m.segment(at: along, hint: &hint)
                    for k in planes.indices {
                        let (level, glass) = m.level(segment, plane: k, offset: hit.u)
                        guard !level.isNaN else { out.planes[k][i] = 1; continue }
                        let flare = d < 0 ? 0 : m.flare[k][d * m.width + u]
                        let left = (planes[k][i] - level) / max(level / glass, 0.55) - flare
                        let keep = max(0, min(1, (abs(left) / max(noise, 0.004) - 1.5) / 2))
                        out.planes[k][i] = max(0, min(2, glass + left * keep))
                    }
                }
                if row != nil { clean(rowLevels[hit.band], &rowHints[hit.band]) } else { clean(colLevels[hit.band], &colHints[hit.band]) }
            }
        }
        return out
    }
}

/// Evenly spaced lattice through detected lines; nil if fewer than two of them fit.
struct RulingLattice {
    let phase: Double
    let step: Double
    let first: Double
    let last: Double
    let hits: Int

    /// `lines` in ascending order.
    init?(lines: [Double], spacing: Double) {
        guard spacing > 0 else { return nil }
        func steps(_ d: Double) -> Double { (d / spacing).rounded() }
        var best: [Double] = []
        for a in lines {
            let fit = lines.filter { abs($0 - a - steps($0 - a) * spacing) <= spacing * 0.12 }
            if fit.count > best.count { best = fit }
        }
        guard best.count >= 2, let lo = best.first, let hi = best.last else { return nil }
        func median(_ values: [Double]) -> Double {
            let v = values.sorted()
            return v.count % 2 == 1 ? v[v.count / 2] : 0.5 * (v[v.count / 2 - 1] + v[v.count / 2])
        }
        let slopes = best.flatMap { a in best.filter { steps($0 - a) > 0 }.map { ($0 - a) / steps($0 - a) } }
        var step = slopes.isEmpty ? spacing : median(slopes)
        if abs(step - spacing) > spacing * 0.05 { step = spacing }
        // The median sets the phase because a triple border line can be picked up a few pixels off.
        phase = lo + median(best.map { $0 - lo - steps($0 - lo) * step })
        self.step = step
        first = lo
        last = hi
        hits = best.count
    }
}
