import CoreGraphics
import CytoCountCore
import Foundation
import ImageIO

enum ImageLoader {
    /// Reads a photo upright, no larger than `maxDimension` on its longer side (0 for full size).
    static func load(path: String, maxDimension: Int) throws -> RGBImageBuffer {
        guard let source = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil),
              let image = CGImageSourceCreateImageAtIndex(source, 0, nil)
        else { throw CLIError("cannot read an image from \(path)") }
        let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any]
        let orientation = properties?[kCGImagePropertyOrientation] as? UInt32 ?? 1
        guard let upright = upright(image, orientation: orientation),
              let buffer = RGBImageBuffer(
                  cgImage: upright, maxDimension: maxDimension > 0 ? maxDimension : max(upright.width, upright.height)
              )
        else { throw CLIError("cannot convert \(path) to RGB") }
        return buffer
    }

    /// Applies the EXIF orientation, which a phone writes instead of turning the pixels.
    private static func upright(_ image: CGImage, orientation: UInt32) -> CGImage? {
        guard (2 ... 8).contains(orientation) else { return image }
        let w = CGFloat(image.width), h = CGFloat(image.height)
        let isTurned = orientation >= 5
        guard let context = CGContext(
            data: nil, width: isTurned ? image.height : image.width, height: isTurned ? image.width : image.height,
            bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpace(name: CGColorSpace.sRGB)!,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else { return nil }
        // Where each stored pixel goes, with the origin at the bottom left as Core Graphics has it.
        let transform: CGAffineTransform
        switch orientation {
        case 2: transform = CGAffineTransform(a: -1, b: 0, c: 0, d: 1, tx: w, ty: 0)
        case 3: transform = CGAffineTransform(a: -1, b: 0, c: 0, d: -1, tx: w, ty: h)
        case 4: transform = CGAffineTransform(a: 1, b: 0, c: 0, d: -1, tx: 0, ty: h)
        case 5: transform = CGAffineTransform(a: 0, b: -1, c: -1, d: 0, tx: h, ty: w)
        case 6: transform = CGAffineTransform(a: 0, b: -1, c: 1, d: 0, tx: 0, ty: w)
        case 7: transform = CGAffineTransform(a: 0, b: 1, c: 1, d: 0, tx: 0, ty: 0)
        default: transform = CGAffineTransform(a: 0, b: 1, c: -1, d: 0, tx: h, ty: 0)
        }
        context.concatenate(transform)
        context.interpolationQuality = .none
        context.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
        return context.makeImage()
    }
}
