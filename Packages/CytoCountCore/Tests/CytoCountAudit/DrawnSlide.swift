import CytoCountCore
import Foundation

/// A photo of a ruled slide drawn from its geometry, so that positions and tilt are known independently of the engine.
struct DrawnSlide {
    struct Cell {
        /// Position on the slide in µm from the grid origin.
        var x: Double
        var y: Double
        var radiusUm = 7.5
        var isLive = true
    }

    var width = 1000
    var height = 1000
    var pxPerUm = 0.72
    /// Photo pixel of the grid origin (top-left corner of the counting grid).
    var anchor = (x: 140.0, y: 140.0)
    /// Counterclockwise tilt of the slide in the photo.
    var tiltDeg = 0.0
    /// Line positions in µm: vertical lines at `linesX`, horizontal lines at `linesY`.
    var linesX: [Double] = []
    var linesY: [Double] = []
    var cells: [Cell] = []
    var background: (r: Float, g: Float, b: Float) = (0.83, 0.84, 0.82)
    var isBlackAndWhite = false
    var noise: Float = 0
    /// Sideways shift in pixels of the blue channel against red, like the color fringes of a cheap lens.
    var fringePx = 0

    /// `count` divisions of `pitch` µm starting at 0.
    static func ruling(_ pitch: Double, _ count: Int) -> [Double] { (0 ... count).map { Double($0) * pitch } }

    /// Lines 50 µm apart around every multiple of 250 µm: a Bürker chamber.
    static func doubleRuling(_ count: Int) -> [Double] { ruling(250, count).flatMap { [$0 - 25, $0 + 25] } }

    private var axes: (cos: Double, sin: Double) { (cos(tiltDeg * .pi / 180), sin(tiltDeg * .pi / 180)) }

    /// Photo pixel of a slide position. The y axis of the photo points down, so a counterclockwise tilt lifts the
    /// right end of a horizontal line.
    func photo(_ x: Double, _ y: Double) -> (x: Double, y: Double) {
        let (c, s) = axes
        return (anchor.x + pxPerUm * (x * c + y * s), anchor.y + pxPerUm * (-x * s + y * c))
    }

    /// Brightness of the ruling alone, 1 where there is no line.
    func rulingLuma() -> [Float] {
        let (c, s) = axes
        let margin = 8 / pxPerUm, half = 1.3 / pxPerUm
        let endX = (linesX.last ?? 0) + margin, endY = (linesY.last ?? 0) + margin
        let startX = (linesX.first ?? 0) - margin, startY = (linesY.first ?? 0) - margin
        /// Looking up the nearest line in a table is much faster than testing every line for every pixel.
        func table(_ lines: [Double]) -> [Bool] {
            var out = [Bool](repeating: false, count: 40001)
            for line in lines {
                for k in Int(((line - half) + 1000) * 5) ... Int(((line + half) + 1000) * 5) where out.indices.contains(k) {
                    out[k] = true
                }
            }
            return out
        }
        let onX = table(linesX), onY = table(linesY)
        var luma = [Float](repeating: 1, count: width * height)
        luma.withUnsafeMutableBufferPointer { out in
            for py in 0 ..< height {
                for px in 0 ..< width {
                    let dx = (Double(px) - anchor.x) / pxPerUm, dy = (Double(py) - anchor.y) / pxPerUm
                    let x = dx * c - dy * s, y = dx * s + dy * c
                    guard x > startX, x < endX, y > startY, y < endY else { continue }
                    if onX[max(0, min(40000, Int((x + 1000) * 5)))] || onY[max(0, min(40000, Int((y + 1000) * 5)))] {
                        out[py * width + px] = 0.78
                    }
                }
            }
        }
        return luma
    }

    /// The same scene photographed with fewer (or more) pixels.
    func resized(_ factor: Double) -> DrawnSlide {
        var out = self
        out.width = Int(Double(width) * factor)
        out.height = Int(Double(height) * factor)
        out.pxPerUm *= factor
        out.anchor = (anchor.x * factor, anchor.y * factor)
        out.fringePx = Int((Double(fringePx) * factor).rounded())
        return out
    }

    func image() -> RGBImageBuffer {
        let ruling = rulingLuma()
        var r = ruling.map { $0 * background.r }
        var g = ruling.map { $0 * background.g }
        var b = ruling.map { $0 * background.b }
        for cell in cells {
            let center = photo(cell.x, cell.y), radius = cell.radiusUm * pxPerUm, pad = Int(radius * 1.8) + 1
            guard center.x > 0, center.y > 0, center.x < Double(width), center.y < Double(height) else { continue }
            for py in max(0, Int(center.y) - pad) ... min(height - 1, Int(center.y) + pad) {
                for px in max(0, Int(center.x) - pad) ... min(width - 1, Int(center.x) + pad) {
                    let d = hypot(Double(px) - center.x, Double(py) - center.y) / radius
                    let i = py * width + px
                    if cell.isLive {
                        let f = Float(1 + exp(-pow(d / 0.56, 2)) * 0.24 - exp(-pow((d - 0.88) / 0.20, 2)) * 0.38)
                        r[i] = min(1, r[i] * f); g[i] = min(1, g[i] * f); b[i] = min(1, b[i] * f)
                    } else {
                        let stain = 0.62 * max(0, 1 - pow(min(1.5, d / 1.02), 3))
                        r[i] *= Float(1 - stain * 0.86); g[i] *= Float(1 - stain * 0.68); b[i] *= Float(1 - stain * 0.28)
                    }
                }
            }
        }
        if fringePx != 0 {
            let source = b
            for y in 0 ..< height {
                for x in 0 ..< width { b[y * width + x] = source[y * width + max(0, min(width - 1, x - fringePx))] }
            }
        }
        r = FloatImageOps.gaussianBlur(r, width: width, height: height, sigma: 0.6)
        g = FloatImageOps.gaussianBlur(g, width: width, height: height, sigma: 0.6)
        b = FloatImageOps.gaussianBlur(b, width: width, height: height, sigma: 0.6)
        if isBlackAndWhite {
            let gray = r.indices.map { 0.2126 * r[$0] + 0.7152 * g[$0] + 0.0722 * b[$0] }
            r = gray.map { $0 * background.r }; g = gray.map { $0 * background.g }; b = gray.map { $0 * background.b }
        }
        var state: UInt64 = 7
        func jitter(_ v: Float) -> Float {
            guard noise > 0 else { return (v * 255).rounded() / 255 }
            state = state &* 6_364_136_223_846_793_005 &+ 1_442_695_040_888_963_407
            let u = Float(state >> 40) / Float(1 << 24) - 0.5
            return max(0, min(1, ((v + u * 3.46 * noise) * 255).rounded() / 255))
        }
        r = r.map(jitter); g = g.map(jitter); b = b.map(jitter)
        return RGBImageBuffer(width: width, height: height, r: r, g: g, b: b)
    }

    /// Calibration of the bare ruling, without the cost of detecting cells.
    func calibration(_ mode: GridMode, _ chamber: ChamberType) -> GridCalibration {
        GridDetector.analyze(
            flatLuma: rulingLuma(), fovMask: [Bool](repeating: true, count: width * height), width: width,
            height: height, gridMode: mode, chamberType: chamber
        ).calibration
    }
}
