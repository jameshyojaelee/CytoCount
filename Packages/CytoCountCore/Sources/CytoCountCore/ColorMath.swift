import Foundation

public enum ColorMath {
    public static func rgbToHSV(r: Double, g: Double, b: Double) -> (h: Double, s: Double, v: Double) {
        let maxC = max(r, max(g, b))
        let minC = min(r, min(g, b))
        let delta = maxC - minC
        var h = 0.0
        if delta > 1e-6 {
            if maxC == r {
                h = 60.0 * (((g - b) / delta).truncatingRemainder(dividingBy: 6.0))
            } else if maxC == g {
                h = 60.0 * (((b - r) / delta) + 2.0)
            } else {
                h = 60.0 * (((r - g) / delta) + 4.0)
            }
            if h < 0 { h += 360.0 }
        }
        let s = maxC > 1e-6 ? delta / maxC : 0.0
        return (h, s, maxC)
    }

    public static func rgbToLAB(r: Double, g: Double, b: Double) -> (l: Double, a: Double, b: Double) {
        func pivot(_ c: Double) -> Double {
            let clamped = max(0.0, min(1.0, c))
            return clamped > 0.04045 ? pow((clamped + 0.055) / 1.055, 2.4) : clamped / 12.92
        }
        let lr = pivot(r)
        let lg = pivot(g)
        let lb = pivot(b)

        let x = (0.4124564 * lr + 0.3575761 * lg + 0.1804375 * lb) / 0.95047
        let y = (0.2126729 * lr + 0.7151522 * lg + 0.0721750 * lb) / 1.00000
        let z = (0.0193339 * lr + 0.1191920 * lg + 0.9503041 * lb) / 1.08883

        func f(_ t: Double) -> Double {
            t > 0.008856 ? cbrt(max(0.0, t)) : (903.3 * t + 16.0) / 116.0
        }
        let fx = f(x), fy = f(y), fz = f(z)
        return (116.0 * fy - 16.0, 500.0 * (fx - fy), 200.0 * (fy - fz))
    }

    public static func circularMeanDegrees(_ hues: [Double]) -> Double {
        guard !hues.isEmpty else { return 0 }
        var sinSum = 0.0
        var cosSum = 0.0
        for h in hues {
            let rad = h * .pi / 180.0
            sinSum += sin(rad)
            cosSum += cos(rad)
        }
        var deg = atan2(sinSum, cosSum) * 180.0 / .pi
        if deg < 0 { deg += 360.0 }
        return deg
    }
}
