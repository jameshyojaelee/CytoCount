import CoreGraphics
import Foundation

/// Cross-platform RGBA8 image buffer with float helpers (zero UIKit dependency).
public struct RGBImageBuffer: Sendable {
    public let width: Int
    public let height: Int
    /// Normalized sRGB channels in [0, 1], row-major (count = width * height).
    public var r: [Float]
    public var g: [Float]
    public var b: [Float]

    public init(width: Int, height: Int, r: [Float], g: [Float], b: [Float]) {
        self.width = width
        self.height = height
        self.r = r
        self.g = g
        self.b = b
    }

    public init?(cgImage: CGImage) {
        let w = cgImage.width
        let h = cgImage.height
        guard w > 0, h > 0 else { return nil }
        var rgba = [UInt8](repeating: 0, count: w * h * 4)
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        let bitmapInfo = CGBitmapInfo.byteOrder32Big.rawValue | CGImageAlphaInfo.premultipliedLast.rawValue
        guard let ctx = CGContext(
            data: &rgba,
            width: w,
            height: h,
            bitsPerComponent: 8,
            bytesPerRow: w * 4,
            space: colorSpace,
            bitmapInfo: bitmapInfo
        ) else {
            return nil
        }
        ctx.draw(cgImage, in: CGRect(x: 0, y: 0, width: w, height: h))

        let count = w * h
        var rArr = [Float](repeating: 0, count: count)
        var gArr = [Float](repeating: 0, count: count)
        var bArr = [Float](repeating: 0, count: count)
        let inv255: Float = 1.0 / 255.0
        for i in 0 ..< count {
            let base = i * 4
            rArr[i] = Float(rgba[base]) * inv255
            gArr[i] = Float(rgba[base + 1]) * inv255
            bArr[i] = Float(rgba[base + 2]) * inv255
        }
        self.width = w
        self.height = h
        self.r = rArr
        self.g = gArr
        self.b = bArr
    }

    public func resized(toWidth newW: Int, height newH: Int) -> RGBImageBuffer {
        if newW == width && newH == height { return self }
        return RGBImageBuffer(
            width: newW,
            height: newH,
            r: FloatImageOps.resizeBilinear(r, width: width, height: height, newWidth: newW, newHeight: newH),
            g: FloatImageOps.resizeBilinear(g, width: width, height: height, newWidth: newW, newHeight: newH),
            b: FloatImageOps.resizeBilinear(b, width: width, height: height, newWidth: newW, newHeight: newH)
        )
    }

    public func makeCGImage() -> CGImage? {
        let count = width * height
        var rgba = [UInt8](repeating: 255, count: count * 4)
        for i in 0 ..< count {
            rgba[i * 4] = UInt8(max(0, min(255, Int((r[i] * 255.0).rounded()))))
            rgba[i * 4 + 1] = UInt8(max(0, min(255, Int((g[i] * 255.0).rounded()))))
            rgba[i * 4 + 2] = UInt8(max(0, min(255, Int((b[i] * 255.0).rounded()))))
        }
        let provider = CGDataProvider(data: Data(rgba) as CFData)
        return provider.flatMap {
            CGImage(
                width: width,
                height: height,
                bitsPerComponent: 8,
                bitsPerPixel: 32,
                bytesPerRow: width * 4,
                space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.premultipliedLast.rawValue),
                provider: $0,
                decode: nil,
                shouldInterpolate: true,
                intent: .defaultIntent
            )
        }
    }
}

/// Fast separable float image filtering & morphology primitives.
public enum FloatImageOps {
    public static func gaussianBlur(_ src: [Float], width w: Int, height h: Int, sigma: Float) -> [Float] {
        guard sigma > 0.1, w > 1, h > 1 else { return src }
        let radius = max(1, Int(ceil(sigma * 2.8)))
        var kernel = [Float](repeating: 0, count: radius * 2 + 1)
        let denom = 2.0 * sigma * sigma
        var sum: Float = 0
        for i in -radius ... radius {
            let v = exp(-Float(i * i) / denom)
            kernel[i + radius] = v
            sum += v
        }
        for i in 0 ..< kernel.count { kernel[i] /= sum }

        var tmp = [Float](repeating: 0, count: w * h)
        // Horizontal pass
        for y in 0 ..< h {
            let row = y * w
            for x in 0 ..< w {
                var acc: Float = 0
                for k in -radius ... radius {
                    let sx = min(w - 1, max(0, x + k))
                    acc += src[row + sx] * kernel[k + radius]
                }
                tmp[row + x] = acc
            }
        }
        // Vertical pass
        var out = [Float](repeating: 0, count: w * h)
        for y in 0 ..< h {
            for x in 0 ..< w {
                var acc: Float = 0
                for k in -radius ... radius {
                    let sy = min(h - 1, max(0, y + k))
                    acc += tmp[sy * w + x] * kernel[k + radius]
                }
                out[y * w + x] = acc
            }
        }
        return out
    }

    /// Scale-normalized negative Laplacian of Gaussian: -sigma^2 * LoG(src) (positive on bright blobs).
    public static func negativeScaleNormalizedLoG(_ src: [Float], width w: Int, height h: Int, sigma: Float) -> [Float] {
        let blurred = gaussianBlur(src, width: w, height: h, sigma: sigma)
        var out = [Float](repeating: 0, count: w * h)
        let s2 = sigma * sigma
        guard w >= 3, h >= 3 else { return out }
        for y in 1 ..< (h - 1) {
            let row = y * w
            let up = (y - 1) * w
            let down = (y + 1) * w
            for x in 1 ..< (w - 1) {
                let c = blurred[row + x]
                let lap = blurred[up + x] + blurred[down + x] + blurred[row + x - 1] + blurred[row + x + 1] - 4.0 * c
                out[row + x] = -s2 * lap
            }
        }
        return out
    }

    public static func resizeBilinear(_ src: [Float], width w: Int, height h: Int, newWidth nw: Int, newHeight nh: Int) -> [Float] {
        var out = [Float](repeating: 0, count: nw * nh)
        let scaleX = Float(w) / Float(max(nw, 1))
        let scaleY = Float(h) / Float(max(nh, 1))
        for y in 0 ..< nh {
            let fy = (Float(y) + 0.5) * scaleY - 0.5
            let y0 = max(0, min(h - 1, Int(floor(fy))))
            let y1 = min(h - 1, y0 + 1)
            let wy = max(0, min(1, fy - Float(y0)))
            for x in 0 ..< nw {
                let fx = (Float(x) + 0.5) * scaleX - 0.5
                let x0 = max(0, min(w - 1, Int(floor(fx))))
                let x1 = min(w - 1, x0 + 1)
                let wx = max(0, min(1, fx - Float(x0)))
                let top = src[y0 * w + x0] * (1 - wx) + src[y0 * w + x1] * wx
                let bot = src[y1 * w + x0] * (1 - wx) + src[y1 * w + x1] * wx
                out[y * nw + x] = top * (1 - wy) + bot * wy
            }
        }
        return out
    }

    public static func erodeMask(_ mask: [Bool], width w: Int, height h: Int, iterations: Int = 1) -> [Bool] {
        var cur = mask
        for _ in 0 ..< max(0, iterations) {
            var next = [Bool](repeating: false, count: w * h)
            for y in 1 ..< (h - 1) {
                for x in 1 ..< (w - 1) {
                    let i = y * w + x
                    next[i] = cur[i] && cur[i - 1] && cur[i + 1] && cur[i - w] && cur[i + w]
                }
            }
            cur = next
        }
        return cur
    }

    public static func dilateMask(_ mask: [Bool], width w: Int, height h: Int, iterations: Int = 1) -> [Bool] {
        var cur = mask
        for _ in 0 ..< max(0, iterations) {
            var next = [Bool](repeating: false, count: w * h)
            for y in 0 ..< h {
                for x in 0 ..< w {
                    let i = y * w + x
                    var hit = cur[i]
                    if !hit, x > 0 { hit = hit || cur[i - 1] }
                    if !hit, x + 1 < w { hit = hit || cur[i + 1] }
                    if !hit, y > 0 { hit = hit || cur[i - w] }
                    if !hit, y + 1 < h { hit = hit || cur[i + w] }
                    next[i] = hit
                }
            }
            cur = next
        }
        return cur
    }

    public static func median(_ values: [Float]) -> Float {
        guard !values.isEmpty else { return 0 }
        let sorted = values.sorted()
        let n = sorted.count
        if n % 2 == 1 { return sorted[n / 2] }
        return 0.5 * (sorted[n / 2 - 1] + sorted[n / 2])
    }

    public static func percentile(_ sorted: [Float], p: Double) -> Float {
        guard !sorted.isEmpty else { return 0 }
        let clamped = max(0.0, min(100.0, p))
        let idx = Int(round((clamped / 100.0) * Double(sorted.count - 1)))
        return sorted[max(0, min(sorted.count - 1, idx))]
    }
}
