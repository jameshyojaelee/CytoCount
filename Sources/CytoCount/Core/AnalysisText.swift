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

    /// Nil when live and dead could not be told apart, or when there are no cells.
    var shownViabilityPercent: Double? { showsViability && summary.includedTotal > 0 ? summary.viabilityPercent : nil }

    /// "94.2%", or "N/A" without a viability.
    var viabilityText: String { shownViabilityPercent.map { String(format: "%.1f%%", $0) } ?? "N/A" }

    /// "95% CI: 71 to 92%". Nil without a viability, and from 100 cells on, where the interval is narrow.
    var viabilityIntervalText: String? {
        guard showsViability, summary.includedTotal < 100, let low = summary.viabilityCI95Low, let high = summary.viabilityCI95High else {
            return nil
        }
        return String(format: "95%% CI: %.0f to %.0f%%", low, high)
    }

    /// True when stained and unstained nuclei are counted together.
    var countsNuclei: Bool { params.countsStainedAsTarget }

    /// "72 (sharp)" on the scale of the engine contract: soft below 25, blurred below 10.
    var focusText: String {
        let codes = currentCodes
        let word = codes.contains(.focusFail) ? "blurred" : codes.contains(.focusSoft) ? "soft" : "sharp"
        return String(format: "%.0f (%@)", min(100, quality.focusScore), word) // very sharp photos score higher
    }

    /// "±12.3%", or "n/a" when no cells were counted.
    var cvText: String {
        summary.includedTotal > 0 ? String(format: "±%.1f%%", summary.poissonCVPercent) : "n/a"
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
