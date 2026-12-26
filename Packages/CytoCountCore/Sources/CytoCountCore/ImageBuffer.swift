import Accelerate
import CoreGraphics
import Foundation

/// Cross-platform RGBA8 image buffer with float helpers (zero UIKit dependency).
public struct RGBImageBuffer: Sendable {
    public let width: Int
    public let height: Int
    /// Size of the photo this buffer was made from. Larger than `width` and `height` if it was scaled down on
    /// loading; analysis results are always in these pixels.
    public let sourceWidth: Int
    public let sourceHeight: Int
    /// Normalized sRGB channels in [0, 1], row-major (count = width * height).
    public var r: [Float]
    public var g: [Float]
    public var b: [Float]

    public init(
        width: Int, height: Int, r: [Float], g: [Float], b: [Float], sourceWidth: Int? = nil, sourceHeight: Int? = nil
    ) {
        self.width = width
        self.height = height
        self.sourceWidth = sourceWidth ?? width
        self.sourceHeight = sourceHeight ?? height
        self.r = r
        self.g = g
        self.b = b
    }

    /// Draws the image at no more than `maxDimension` pixels on its longer side. The default is the largest size the
    /// detector uses, so a 48 MP photo never needs a full-size copy in memory.
    public init?(cgImage: CGImage, maxDimension: Int = 2048) {
        let fullW = cgImage.width
        let fullH = cgImage.height
        guard fullW > 0, fullH > 0, maxDimension > 0 else { return nil }
        let scale = min(1.0, Double(maxDimension) / Double(max(fullW, fullH)))
        let w = max(1, Int((Double(fullW) * scale).rounded()))
        let h = max(1, Int((Double(fullH) * scale).rounded()))
        let count = w * h
        var rgba = [UInt8](repeating: 0, count: count * 4)
        let bitmapInfo = CGBitmapInfo.byteOrder32Big.rawValue | CGImageAlphaInfo.premultipliedLast.rawValue
        let drawn = rgba.withUnsafeMutableBytes { bytes -> Bool in
            guard let ctx = CGContext(
                data: bytes.baseAddress,
                width: w,
                height: h,
                bitsPerComponent: 8,
                bytesPerRow: w * 4,
                space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: bitmapInfo
            ) else { return false }
            ctx.interpolationQuality = .high
            ctx.draw(cgImage, in: CGRect(x: 0, y: 0, width: w, height: h))
            return true
        }
        guard drawn else { return nil }

        func channel(_ offset: Int) -> [Float] {
            var out = [Float](repeating: 0, count: count)
            var inv255: Float = 1.0 / 255.0
            rgba.withUnsafeBufferPointer { src in
                guard let base = src.baseAddress else { return }
                vDSP_vfltu8(base + offset, 4, &out, 1, vDSP_Length(count))
            }
            vDSP_vsmul(out, 1, &inv255, &out, 1, vDSP_Length(count))
            return out
        }
        self.init(
            width: w, height: h, r: channel(0), g: channel(1), b: channel(2), sourceWidth: fullW, sourceHeight: fullH
        )
    }

    public func resized(toWidth newW: Int, height newH: Int) -> RGBImageBuffer {
        if newW == width && newH == height { return self }
        return RGBImageBuffer(
            width: newW,
            height: newH,
            r: FloatImageOps.resizeBilinear(r, width: width, height: height, newWidth: newW, newHeight: newH),
            g: FloatImageOps.resizeBilinear(g, width: width, height: height, newWidth: newW, newHeight: newH),
            b: FloatImageOps.resizeBilinear(b, width: width, height: height, newWidth: newW, newHeight: newH),
            sourceWidth: sourceWidth,
            sourceHeight: sourceHeight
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
    /// `reach` is where the kernel ends, in sigmas.
    public static func gaussianBlur(
        _ src: [Float], width w: Int, height h: Int, sigma: Float, reach: Float = 2.8
    ) -> [Float] {
        guard sigma > 0.1, w > 1, h > 1 else { return src }
        let radius = max(1, Int(ceil(sigma * reach)))
        var kernel = [Float](repeating: 0, count: radius * 2 + 1)
        let denom = 2.0 * sigma * sigma
        var sum: Float = 0
        for i in -radius ... radius {
            let v = exp(-Float(i * i) / denom)
            kernel[i + radius] = v
            sum += v
        }
        for i in 0 ..< kernel.count { kernel[i] /= sum }

        let taps = vDSP_Length(kernel.count)
        var tmp = [Float](repeating: 0, count: w * h)
        var out = [Float](repeating: 0, count: w * h)
        // Horizontal pass on rows extended by their edge values
        var padded = [Float](repeating: 0, count: w + 2 * radius)
        src.withUnsafeBufferPointer { s in
            tmp.withUnsafeMutableBufferPointer { t in
                padded.withUnsafeMutableBufferPointer { p in
                    for y in 0 ..< h {
                        let row = s.baseAddress! + y * w
                        (p.baseAddress! + radius).update(from: row, count: w)
                        for k in 0 ..< radius {
                            p[k] = row[0]
                            p[radius + w + k] = row[w - 1]
                        }
                        vDSP_conv(p.baseAddress!, 1, kernel, 1, t.baseAddress! + y * w, 1, vDSP_Length(w), taps)
                    }
                }
            }
        }
        // Vertical pass, adding whole rows
        tmp.withUnsafeBufferPointer { t in
            out.withUnsafeMutableBufferPointer { o in
                for y in 0 ..< h {
                    let dst = o.baseAddress! + y * w
                    for k in -radius ... radius {
                        let row = t.baseAddress! + min(h - 1, max(0, y + k)) * w
                        vDSP_vsma(row, 1, &kernel[k + radius], dst, 1, dst, 1, vDSP_Length(w))
                    }
                }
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
        // -s2 * (up + down + left + right - 4 * center), one row at a time
        let n = vDSP_Length(w - 2)
        var center = 4 * s2, side = -s2
        blurred.withUnsafeBufferPointer { src in
            out.withUnsafeMutableBufferPointer { dst in
                for y in 1 ..< (h - 1) {
                    let c = src.baseAddress! + y * w + 1
                    let d = dst.baseAddress! + y * w + 1
                    vDSP_vadd(c - 1, 1, c + 1, 1, d, 1, n)
                    vDSP_vadd(c - w, 1, d, 1, d, 1, n)
                    vDSP_vadd(c + w, 1, d, 1, d, 1, n)
                    vDSP_vsmsma(d, 1, &side, c, 1, &center, d, 1, n)
                }
            }
        }
        return out
    }

    public static func resizeBilinear(_ src: [Float], width w: Int, height h: Int, newWidth nw: Int, newHeight nh: Int) -> [Float] {
        var out = [Float](repeating: 0, count: nw * nh)
        guard w > 0, h > 0 else { return out }
        let scaleX = Float(w) / Float(max(nw, 1))
        let scaleY = Float(h) / Float(max(nh, 1))
        // Every output column reads the same two input columns in each row.
        var columns = [Float](repeating: 0, count: nw)
        for x in 0 ..< nw {
            let fx = (Float(x) + 0.5) * scaleX - 0.5
            columns[x] = max(0, min(Float(w - 1), fx))
        }
        /// Row `y` of the input at the output columns. One value is appended so that reading past the end is safe.
        var padded = [Float](repeating: 0, count: w + 1)
        func stretchedRow(_ y: Int, _ row: inout [Float]) {
            padded.withUnsafeMutableBufferPointer { p in
                src.withUnsafeBufferPointer { p.baseAddress!.update(from: $0.baseAddress! + y * w, count: w) }
                p[w] = p[w - 1]
            }
            vDSP_vlint(padded, columns, 1, &row, 1, vDSP_Length(nw), vDSP_Length(w + 1))
        }
        var top = [Float](repeating: 0, count: nw), bottom = top
        for y in 0 ..< nh {
            let fy = max(0, min(Float(h - 1), (Float(y) + 0.5) * scaleY - 0.5))
            let y0 = Int(fy)
            var wy = fy - Float(y0)
            stretchedRow(y0, &top)
            stretchedRow(min(h - 1, y0 + 1), &bottom)
            out.withUnsafeMutableBufferPointer {
                vDSP_vintb(top, 1, bottom, 1, &wy, $0.baseAddress! + y * nw, 1, vDSP_Length(nw))
            }
        }
        return out
    }

    public static func erodeMask(_ mask: [Bool], width w: Int, height h: Int, iterations: Int = 1) -> [Bool] {
        guard w >= 3, h >= 3 else { return iterations > 0 ? [Bool](repeating: false, count: mask.count) : mask }
        if iterations > 4 {
            // A pixel survives if the nearest one outside of the mask or the photo is more than `iterations` steps away.
            var steps = mask.map { $0 ? Int32.max / 2 : 0 }
            for y in 0 ..< h {
                for x in 0 ..< w where steps[y * w + x] > 0 {
                    let i = y * w + x
                    steps[i] = min(x > 0 ? steps[i - 1] : 0, y > 0 ? steps[i - w] : 0) + 1
                }
            }
            for y in stride(from: h - 1, through: 0, by: -1) {
                for x in stride(from: w - 1, through: 0, by: -1) where steps[y * w + x] > 0 {
                    let i = y * w + x
                    steps[i] = min(steps[i], min(x + 1 < w ? steps[i + 1] : 0, y + 1 < h ? steps[i + w] : 0) + 1)
                }
            }
            return steps.map { $0 > Int32(iterations) }
        }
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
