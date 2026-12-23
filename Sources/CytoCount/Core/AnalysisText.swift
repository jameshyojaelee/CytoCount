import CytoCountCore
import Foundation

/// Wording shared by the results screen and the PDF report.
extension AnalysisResult {
    /// Where the px/µm scale came from. "Estimated" means no grid was found and no scale was entered or known.
    var scaleSourceText: String {
        if calibration.autoDetected { return "Auto" }
        if params.manualPxPerMicron != nil { return "Manual" }
        return calibration.scaleEstimated ? "Estimated" : "Chamber default"
    }

    /// Chamber name, plus the depth used when it is not the chamber's nominal depth.
    var chamberText: String {
        let depth = params.effectiveDepthMm
        let name = summary.chamberType.displayName
        return depth == summary.chamberType.depthMm ? name : name + String(format: ", depth set to %g mm", depth)
    }

    /// "94.2%", or "N/A" when live and dead could not be told apart.
    var viabilityText: String {
        summary.viabilityAvailable ? String(format: "%.1f%%", summary.viabilityPercent) : "N/A"
    }

    /// How the concentration was calculated, for the area that was actually counted.
    var formulaText: String {
        let factor = String(format: "chamber factor %.0f", ChamberType.volumeFactorPerML(depthMm: params.effectiveDepthMm))
        let borders = "Top & left borders included; bottom & right excluded."
        if summary.isPartialGrid {
            return "Formula: Mean cells per mm² over \(summary.squaresCounted) complete small squares × \(factor) × dilution. \(borders)"
        }
        switch summary.gridMode {
        case .center5x5Subsquares:
            return "Formula: Mean cells per 0.04 mm² square × 25 squares per mm² × \(factor) × dilution. \(borders)"
        case .freeFOV:
            return "Formula: Mean cells per mm² of the visible field × \(factor) × dilution."
        case .singleSquare1mm, .fullGrid3mm:
            return "Formula: Mean cells per 1×1 mm square × \(factor) × dilution. \(borders)"
        }
    }
}
