import CoreGraphics
import CytoCountCore

/// Outlines of the counting squares, in original image pixels.
///
/// Uses the same geometry as `CountingEngine.mapToSquare`, so a cell drawn inside a counted square is a
/// counted cell. The paths may extend past the image when a square is cut off; clip when drawing.
public struct CountingOverlay {
    /// Top and left borders of counted squares: cells on them are counted.
    public let included: CGPath
    /// Bottom and right borders of counted squares, except where the next square is counted too.
    public let excluded: CGPath
    /// Squares that are fully visible but not counted.
    public let uncounted: CGPath
    /// Squares cut off by the photo edge or eyepiece.
    public let clipped: CGPath

    public init(analysis: AnalysisResult) {
        let cal = analysis.calibration
        // Square positions are given in the straightened photo; this turns them back onto a tilted grid.
        var toImage = Self.gridToImage(cal)
        let included = CGMutablePath()
        let excluded = CGMutablePath()
        let uncounted = CGMutablePath()
        let clipped = CGMutablePath()
        let layout = Self.layout(of: cal)
        let squares = layout == nil ? [] : analysis.summary.perSquare
        let origin = layout?.origin ?? .zero
        let step = layout?.step ?? .zero
        let counted = Set(squares.filter(\.selected).map { [$0.row, $0.col] })

        for sq in squares {
            let rect = CGRect(
                x: origin.x + CGFloat(sq.col) * step.width,
                y: origin.y + CGFloat(sq.row) * step.height,
                width: step.width,
                height: step.height
            )
            if sq.isClipped { clipped.addRect(rect) }
            guard sq.selected else {
                if !sq.isClipped { uncounted.addRect(rect) }
                continue
            }
            included.move(to: CGPoint(x: rect.minX, y: rect.maxY))
            included.addLine(to: CGPoint(x: rect.minX, y: rect.minY))
            included.addLine(to: CGPoint(x: rect.maxX, y: rect.minY))
            // A border shared with a counted neighbour is that neighbour's top or left border, so it counts.
            if !counted.contains([sq.row, sq.col + 1]) {
                excluded.move(to: CGPoint(x: rect.maxX, y: rect.minY))
                excluded.addLine(to: CGPoint(x: rect.maxX, y: rect.maxY))
            }
            if !counted.contains([sq.row + 1, sq.col]) {
                excluded.move(to: CGPoint(x: rect.minX, y: rect.maxY))
                excluded.addLine(to: CGPoint(x: rect.maxX, y: rect.maxY))
            }
        }

        self.included = included.copy(using: &toImage) ?? included
        self.excluded = excluded.copy(using: &toImage) ?? excluded
        self.uncounted = uncounted.copy(using: &toImage) ?? uncounted
        self.clipped = clipped.copy(using: &toImage) ?? clipped
    }

    private static func gridToImage(_ cal: GridCalibration) -> CGAffineTransform {
        guard cal.rotationDeg != 0 else { return .identity }
        let o = cal.imagePoint(gridX: 0, y: 0)
        let x = cal.imagePoint(gridX: 1, y: 0)
        let y = cal.imagePoint(gridX: 0, y: 1)
        return CGAffineTransform(a: x.x - o.x, b: x.y - o.y, c: y.x - o.x, d: y.y - o.y, tx: o.x, ty: o.y)
    }

    /// Origin and size of the counting squares in the straightened photo; nil when the whole field of view is counted.
    private static func layout(of cal: GridCalibration) -> (origin: CGPoint, step: CGSize)? {
        guard cal.gridMode != .freeFOV else { return nil }
        if cal.isPartialGrid {
            guard cal.subSquareStepX > 0, cal.subSquareStepY > 0 else { return nil }
            return (
                CGPoint(x: cal.subSquareOriginX, y: cal.subSquareOriginY),
                CGSize(width: cal.subSquareStepX, height: cal.subSquareStepY)
            )
        }
        let side = cal.gridMode.squareSideUm * cal.pxPerMicron
        guard side > 0 else { return nil }
        return (CGPoint(x: cal.originX, y: cal.originY), CGSize(width: side, height: side))
    }
}
