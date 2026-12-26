import CytoCountCore
import CoreImage
import CoreImage.CIFilterBuiltins
import UIKit

public enum ImageBridge {
    private static let ciContext = CIContext(options: [.useSoftwareRenderer: false])

    /// Normalizes EXIF orientation to `.up` so pixel coordinates always match displayed UIImage coordinates.
    public static func normalizedUp(_ image: UIImage) -> UIImage {
        guard image.imageOrientation != .up else { return image }
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1.0
        let renderer = UIGraphicsImageRenderer(size: image.size, format: format)
        return renderer.image { _ in
            image.draw(in: CGRect(origin: .zero, size: image.size))
        }
    }

    public static func toRGBBuffer(_ image: UIImage) -> RGBImageBuffer? {
        let up = normalizedUp(image)
        guard let cg = up.cgImage else { return nil }
        return RGBImageBuffer(cgImage: cg)
    }

    public static func toUIImage(_ buffer: RGBImageBuffer) -> UIImage? {
        guard let cg = buffer.makeCGImage() else { return nil }
        return UIImage(cgImage: cg, scale: 1.0, orientation: .up)
    }

    /// Corrects perspective from 4 corners in **top-left** image pixel coordinates [TL, TR, BR, BL].
    /// Properly converts top-left UIImage Y -> bottom-left CoreImage Y before applying CIFilter!
    public static func perspectiveCorrect(_ image: UIImage, corners: [CGPoint]) -> UIImage {
        let up = normalizedUp(image)
        guard corners.count == 4, let cg = up.cgImage else { return up }
        let h = CGFloat(cg.height)
        let ciImage = CIImage(cgImage: cg)

        func toCI(_ p: CGPoint) -> CGPoint {
            CGPoint(x: p.x, y: h - p.y)
        }

        let filter = CIFilter.perspectiveCorrection()
        filter.inputImage = ciImage
        filter.topLeft = toCI(corners[0])
        filter.topRight = toCI(corners[1])
        filter.bottomRight = toCI(corners[2])
        filter.bottomLeft = toCI(corners[3])

        guard let output = filter.outputImage,
              let outCG = ciContext.createCGImage(output, from: output.extent)
        else {
            return up
        }
        return UIImage(cgImage: outCG, scale: 1.0, orientation: .up)
    }

    /// Computes exact fitted rectangle of an image inside a SwiftUI view box (`.scaledToFit()`).
    public static func aspectFitRect(imageSize: CGSize, in containerSize: CGSize) -> CGRect {
        guard imageSize.width > 0, imageSize.height > 0,
              containerSize.width > 0, containerSize.height > 0 else {
            return .zero
        }
        let scale = min(containerSize.width / imageSize.width, containerSize.height / imageSize.height)
        let w = imageSize.width * scale
        let h = imageSize.height * scale
        let x = (containerSize.width - w) * 0.5
        let y = (containerSize.height - h) * 0.5
        return CGRect(x: x, y: y, width: w, height: h)
    }

    /// Converts a point in the unzoomed view to image pixels; nil outside the image (e.g. on the black bars).
    public static func imagePoint(fromView point: CGPoint, fit: CGRect, imageSize: CGSize) -> CGPoint? {
        guard fit.width > 0, fit.height > 0 else { return nil }
        let x = (point.x - fit.minX) * imageSize.width / fit.width
        let y = (point.y - fit.minY) * imageSize.height / fit.height
        guard x >= 0, y >= 0, x < imageSize.width, y < imageSize.height else { return nil }
        return CGPoint(x: x, y: y)
    }

    /// Nearest cell within `minRadiusPx` image pixels of its center, or within its own outline if larger.
    public static func nearestCell(to point: CGPoint, in cells: [DetectedCell], minRadiusPx: Double) -> DetectedCell? {
        cells
            .map { (cell: $0, distance: hypot(Double(point.x) - $0.x, Double(point.y) - $0.y)) }
            .filter { $0.distance <= max(minRadiusPx, $0.cell.radiusPx * 1.45) }
            .min { $0.distance < $1.distance }?
            .cell
    }

    /// Renders clean annotated micrograph with live (emerald), dead (rose), and grid inclusion overlay.
    public static func renderAnnotated(base: UIImage, analysis: AnalysisResult) -> UIImage {
        let up = normalizedUp(base)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1.0
        let renderer = UIGraphicsImageRenderer(size: up.size, format: format)
        return renderer.image { ctx in
            up.draw(in: CGRect(origin: .zero, size: up.size))
            let cg = ctx.cgContext

            let lw = max(2.0, up.size.width / 420.0)
            let overlay = CountingOverlay(analysis: analysis)
            cg.saveGState()
            cg.setFillColor(UIColor.black.withAlphaComponent(0.35).cgColor)
            cg.addPath(overlay.clipped)
            cg.fillPath()
            cg.setLineWidth(lw * 0.5)
            cg.setStrokeColor(UIColor.systemGray.withAlphaComponent(0.7).cgColor)
            cg.addPath(overlay.clipped)
            cg.addPath(overlay.uncounted)
            cg.strokePath()
            cg.setLineWidth(lw)
            cg.setStrokeColor(UIColor.systemRed.cgColor)
            cg.setLineDash(phase: 0, lengths: [lw * 4, lw * 3])
            cg.addPath(overlay.excluded)
            cg.strokePath()
            cg.setLineDash(phase: 0, lengths: [])
            cg.setStrokeColor(UIColor.systemGreen.cgColor)
            cg.addPath(overlay.included)
            cg.strokePath()
            cg.restoreGState()

            let showsViability = analysis.showsViability
            for cell in analysis.cells {
                let r = max(4.5, cell.radiusPx)
                let rect = CGRect(x: cell.x - r, y: cell.y - r, width: r * 2, height: r * 2)
                let color: UIColor = !cell.isIncluded
                    ? .systemGray
                    : !showsViability ? .systemTeal
                    : (cell.isLive ? UIColor(red: 0.06, green: 0.72, blue: 0.50, alpha: 1) : UIColor(red: 0.95, green: 0.25, blue: 0.37, alpha: 1))
                cg.setStrokeColor(color.cgColor)
                cg.setLineWidth(lw)
                cg.strokeEllipse(in: rect)
            }
        }
    }

    public static func makeThumbnail(from image: UIImage, maxSide: CGFloat = 160) -> UIImage {
        let up = normalizedUp(image)
        let scale = min(1.0, maxSide / max(up.size.width, up.size.height))
        let target = CGSize(width: max(1, up.size.width * scale), height: max(1, up.size.height * scale))
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1.0
        return UIGraphicsImageRenderer(size: target, format: format).image { _ in
            up.draw(in: CGRect(origin: .zero, size: target))
        }
    }
}
