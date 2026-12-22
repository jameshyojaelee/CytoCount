import Foundation

public struct SyntheticCellGT: Sendable {
    public let x: Double
    public let y: Double
    public let radiusPx: Double
    public let isLive: Bool
}

public struct SyntheticSlide: Sendable {
    public let buffer: RGBImageBuffer
    public let groundTruth: [SyntheticCellGT]
    public let pxPerMicron: Double
    public let gridMode: GridMode
}

/// Deterministic synthetic hemocytometer generator for tests & built-in iOS demo slides.
public enum SyntheticMicrograph {
    private struct SplitMix64 {
        var state: UInt64
        mutating func nextDouble() -> Double {
            state &+= 0x9E37_79B9_7F4A_7C15
            var z = state
            z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
            z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
            z = z ^ (z >> 31)
            return Double(z >> 11) / Double(1 << 53)
        }
        mutating func uniform(_ lo: Double, _ hi: Double) -> Double {
            lo + (hi - lo) * nextDouble()
        }
    }

    public static func generate(
        width: Int = 640,
        height: Int = 640,
        numLive: Int = 24,
        numDead: Int = 8,
        clumpPairs: Int = 2,
        eyepieceVignette: Bool = true,
        seed: UInt64 = 42
    ) -> SyntheticSlide {
        var rng = SplitMix64(state: seed)
        let count = width * height
        var r = [Float](repeating: 0, count: count)
        var g = [Float](repeating: 0, count: count)
        var b = [Float](repeating: 0, count: count)

        let gridSpan = Double(min(width, height)) * 0.72
        let pxPerUm = gridSpan / 1000.0
        let ox = (Double(width) - gridSpan) * 0.5
        let oy = (Double(height) - gridSpan) * 0.5

        for y in 0 ..< height {
            let ny = Double(y) / Double(height) - 0.5
            for x in 0 ..< width {
                let nx = Double(x) / Double(width) - 0.5
                let illum = Float(max(0.6, min(1.12, 1.0 + 0.14 * nx - 0.16 * (nx * nx + ny * ny))))
                let idx = y * width + x
                r[idx] = 0.83 * illum
                g[idx] = 0.84 * illum
                b[idx] = 0.82 * illum
            }
        }

        // Draw 4x4 Neubauer 1mm square ruling lines
        let sub = gridSpan / 4.0
        for k in 0 ... 4 {
            let posX = ox + Double(k) * sub
            let posY = oy + Double(k) * sub
            let strength: Float = (k == 0 || k == 4) ? 0.24 : 0.16
            let ly = Int(posY.rounded())
            for ky in max(0, ly - 1) ... min(height - 1, ly + 1) {
                for x in max(0, Int(ox - 6)) ... min(width - 1, Int(ox + gridSpan + 6)) {
                    let i = ky * width + x
                    r[i] *= (1 - strength); g[i] *= (1 - strength); b[i] *= (1 - strength)
                }
            }
            let lx = Int(posX.rounded())
            for kx in max(0, lx - 1) ... min(width - 1, lx + 1) {
                for y in max(0, Int(oy - 6)) ... min(height - 1, Int(oy + gridSpan + 6)) {
                    let i = y * width + kx
                    r[i] *= (1 - strength); g[i] *= (1 - strength); b[i] *= (1 - strength)
                }
            }
        }

        var gt: [SyntheticCellGT] = []
        let minR = 6.5 * pxPerUm
        let maxR = 9.5 * pxPerUm
        let loX = ox + 16, hiX = ox + gridSpan - 16
        let loY = oy + 16, hiY = oy + gridSpan - 16

        func canPlace(_ x: Double, _ y: Double, _ rad: Double) -> Bool {
            for c in gt {
                if hypot(x - c.x, y - c.y) < (rad + c.radiusPx) * 1.25 { return false }
            }
            return true
        }

        var liveRem = numLive, deadRem = numDead
        for _ in 0 ..< clumpPairs where liveRem + deadRem >= 2 {
            for _ in 0 ..< 60 {
                let r1 = rng.uniform(minR, maxR), r2 = rng.uniform(minR, maxR)
                let x1 = rng.uniform(loX + r1, hiX - r1), y1 = rng.uniform(loY + r1, hiY - r1)
                let ang = rng.uniform(0, 2 * .pi)
                let dist = (r1 + r2) * rng.uniform(0.95, 1.05)
                let x2 = x1 + dist * cos(ang), y2 = y1 + dist * sin(ang)
                guard x2 >= loX && x2 <= hiX && y2 >= loY && y2 <= hiY else { continue }
                if canPlace(x1, y1, r1) && canPlace(x2, y2, r2) {
                    let l1 = liveRem > 0 && (deadRem == 0 || rng.nextDouble() < 0.7)
                    if l1 { liveRem -= 1 } else { deadRem -= 1 }
                    let l2 = liveRem > 0 && (deadRem == 0 || rng.nextDouble() < 0.7)
                    if l2 { liveRem -= 1 } else { deadRem -= 1 }
                    gt.append(SyntheticCellGT(x: x1, y: y1, radiusPx: r1, isLive: l1))
                    gt.append(SyntheticCellGT(x: x2, y: y2, radiusPx: r2, isLive: l2))
                    break
                }
            }
        }

        for isLive in Array(repeating: true, count: liveRem) + Array(repeating: false, count: deadRem) {
            let rad = rng.uniform(minR, maxR)
            for _ in 0 ..< 80 {
                let cx = rng.uniform(loX, hiX), cy = rng.uniform(loY, hiY)
                if canPlace(cx, cy, rad) {
                    gt.append(SyntheticCellGT(x: cx, y: cy, radiusPx: rad, isLive: isLive))
                    break
                }
            }
        }

        // Render cell optics
        for c in gt {
            let pad = Int(ceil(c.radiusPx * 1.8))
            let x0 = max(0, Int(c.x) - pad), x1 = min(width - 1, Int(c.x) + pad)
            let y0 = max(0, Int(c.y) - pad), y1 = min(height - 1, Int(c.y) + pad)
            for py in y0 ... y1 {
                for px in x0 ... x1 {
                    let d = hypot(Double(px) - c.x, Double(py) - c.y) / max(c.radiusPx, 1.0)
                    let idx = py * width + px
                    if c.isLive {
                        let bright = exp(-pow(d / 0.56, 2)) * 0.24
                        let dark = exp(-pow((d - 0.88) / 0.20, 2)) * 0.38
                        let f = Float(max(0.35, min(1.28, 1.0 + bright - dark)))
                        r[idx] = min(1, r[idx] * f)
                        g[idx] = min(1, g[idx] * f)
                        b[idx] = min(1, b[idx] * f)
                    } else {
                        let interior = max(0.0, min(1.0, 1.0 - pow(min(1.5, d / 1.02), 3.0)))
                        let rim = exp(-pow((d - 0.90) / 0.18, 2)) * 0.25
                        let st = 0.62
                        r[idx] = max(0.04, r[idx] * Float(1.0 - st * (0.86 * interior + 0.35 * rim)))
                        g[idx] = max(0.05, g[idx] * Float(1.0 - st * (0.68 * interior + 0.30 * rim)))
                        b[idx] = max(0.08, b[idx] * Float(1.0 - st * (0.28 * interior + 0.20 * rim)))
                    }
                }
            }
        }

        // Subtle optical blur + optional eyepiece vignette
        r = FloatImageOps.gaussianBlur(r, width: width, height: height, sigma: 0.6)
        g = FloatImageOps.gaussianBlur(g, width: width, height: height, sigma: 0.6)
        b = FloatImageOps.gaussianBlur(b, width: width, height: height, sigma: 0.6)

        if eyepieceVignette {
            for y in 0 ..< height {
                let ny = Double(y) / Double(height) - 0.5
                for x in 0 ..< width {
                    let nx = Double(x) / Double(width) - 0.5
                    let vr = hypot(nx, ny)
                    let vig = Float(1.0 / (1.0 + exp((vr - 0.475) * 55.0)))
                    let idx = y * width + x
                    r[idx] = r[idx] * vig + 0.02 * (1 - vig)
                    g[idx] = g[idx] * vig + 0.02 * (1 - vig)
                    b[idx] = b[idx] * vig + 0.02 * (1 - vig)
                }
            }
            gt = gt.filter { hypot($0.x / Double(width) - 0.5, $0.y / Double(height) - 0.5) < 0.445 }
        }

        let buf = RGBImageBuffer(width: width, height: height, r: r, g: g, b: b)
        return SyntheticSlide(buffer: buf, groundTruth: gt, pxPerMicron: pxPerUm, gridMode: .singleSquare1mm)
    }
}
