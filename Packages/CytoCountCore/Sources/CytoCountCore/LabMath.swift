import Foundation

/// Pure Swift wet-lab calculators mirroring `web/engine/lab-math.js`:
/// - Pellet resuspension and cryovial aliquot planning
/// - 10x Genomics Chromium (3' v3.1 and GEM-X 3' v4) single-cell / single-nuclei loading
/// - Post-count non-destructive diameter gating
public enum LabMath {

    // MARK: - Resuspension & Cryopreservation Planner

    public struct ResuspensionPlan: Equatable, Sendable {
        public let feasible: Bool
        public let effectiveConcentrationPerML: Double
        public let achievableConcentrationPerML: Double
        public let totalCells: Double
        public let targetResuspensionUL: Double
        public let resuspendVolumeML: Double
        public let resuspendVolumeUL: Double
        public let bufferToAddUL: Double
        public let fullVials: Int
        public let vialCountExact: Double
        public let cellsPerVial: Double
        public let canDiluteDirectly: Bool
        public let directAddMediaML: Double
        public let warnings: [String]
        public let guidance: String
    }

    public static func computeResuspensionPlan(
        concentrationPerML: Double,
        currentVolumeML: Double,
        viabilityPercent: Double? = nil,
        useLiveOnly: Bool = true,
        targetConcentrationPerML: Double = 1_000_000,
        vialVolumeML: Double = 1.0,
        pelletDeadVolumeUL: Double = 0.0,
        isNuclei: Bool = false
    ) -> ResuspensionPlan {
        let rawConc = max(0.0, concentrationPerML.isFinite ? concentrationPerML : 0.0)
        let curVolML = max(0.0, currentVolumeML.isFinite ? currentVolumeML : 0.0)
        let targetConc = targetConcentrationPerML.isFinite ? targetConcentrationPerML : 1_000_000.0
        let vialVolML = max(0.0, vialVolumeML.isFinite ? vialVolumeML : 1.0)
        let deadVolUL = max(0.0, pelletDeadVolumeUL.isFinite ? pelletDeadVolumeUL : 0.0)
        let viab = viabilityPercent.flatMap { $0.isFinite ? min(100.0, max(0.0, $0)) : nil }
        let effectiveUseLive = useLiveOnly && !isNuclei
        let entity = isNuclei ? "nuclei" : "cells"

        let effectiveConc = rawConc * ((effectiveUseLive && viab != nil) ? (viab! / 100.0) : 1.0)
        let totalCells = effectiveConc * curVolML
        var warnings: [String] = []

        if effectiveUseLive && viab == nil {
            warnings.append("Viability unknown; volumes use total cells.")
        }
        if targetConc <= 0 { warnings.append("Target concentration must be greater than 0 \(entity)/mL.") }
        if effectiveConc <= 0 { warnings.append("Effective \(entity) concentration is 0 \(entity)/mL.") }
        if curVolML <= 0 { warnings.append("Current volume must be greater than 0 mL.") }

        guard effectiveConc > 0, curVolML > 0, targetConc > 0 else {
            return ResuspensionPlan(
                feasible: false,
                effectiveConcentrationPerML: effectiveConc,
                achievableConcentrationPerML: 0,
                totalCells: totalCells,
                targetResuspensionUL: 0,
                resuspendVolumeML: 0,
                resuspendVolumeUL: 0,
                bufferToAddUL: 0,
                fullVials: 0,
                vialCountExact: 0,
                cellsPerVial: vialVolML > 0 && targetConc > 0 ? (targetConc * vialVolML).rounded() : 0,
                canDiluteDirectly: false,
                directAddMediaML: 0,
                warnings: warnings,
                guidance: warnings.first ?? "Invalid resuspension inputs."
            )
        }

        let targetVolUL = (totalCells / targetConc) * 1000.0
        let feasible = deadVolUL <= targetVolUL * (1.0 + 1e-9)
        let resuspendUL = feasible ? targetVolUL : deadVolUL
        let resuspendML = resuspendUL / 1000.0
        let achievableConc = feasible ? targetConc : totalCells / resuspendML
        let bufferToAddUL = max(0.0, resuspendUL - deadVolUL)
        let vialCountExact = vialVolML > 0 ? resuspendML / vialVolML : 0.0
        let fullVials = vialVolML > 0 ? Int(floor(vialCountExact + 1e-12)) : 0
        let cellsPerVial = vialVolML > 0 ? achievableConc * vialVolML : 0.0
        let canDiluteDirectly = effectiveConc >= targetConc
        let directAddMediaML = canDiluteDirectly ? max(0.0, targetVolUL / 1000.0 - curVolML) : 0.0

        if targetVolUL < 50.0 {
            warnings.append(
                String(format: "Low pellet resuspension volume (%.1f µL < 50 µL). Pipetting loss may skew final concentration.", targetVolUL)
            )
        }
        if !feasible {
            warnings.append(
                String(format: "Pellet dead volume (%.1f µL) exceeds target volume (%.1f µL).", deadVolUL, targetVolUL)
            )
        }
        if effectiveUseLive, let v = viab, v < 70.0 {
            warnings.append(String(format: "Viability is below 70%% (%.1f%%). Consider dead-cell removal before freezing.", v))
        }
        if vialVolML > 0 && fullVials < 1 {
            warnings.append(String(format: "Total volume (%.3f mL) is less than one full %.2f mL vial.", resuspendML, vialVolML))
        }

        let guidance: String
        if !feasible {
            guidance = String(
                format: "Target not reachable by spin-down: %.1f µL dead volume limits stock to %@ %@/mL.",
                deadVolUL, formatConcShort(achievableConc), entity
            )
        } else if canDiluteDirectly {
            if directAddMediaML < 1e-6 {
                guidance = String(format: "Suspension is already at target (%@ %@/mL, %.3f mL total).", formatConcShort(targetConc), entity, resuspendML)
            } else {
                guidance = String(
                    format: "No spin-down required: add %.3f mL buffer directly (%.3f mL total, %d full vials), or spin down and add %.1f µL fresh buffer.",
                    directAddMediaML, resuspendML, fullVials, bufferToAddUL
                )
            }
        } else {
            guidance = String(
                format: "Spin down %.3f mL and resuspend pellet with %.1f µL buffer (final %.3f mL, %d full vials).",
                curVolML, bufferToAddUL, resuspendML, fullVials
            )
        }

        return ResuspensionPlan(
            feasible: feasible,
            effectiveConcentrationPerML: roundTo(effectiveConc, 4),
            achievableConcentrationPerML: roundTo(achievableConc, 4),
            totalCells: roundTo(totalCells, 2),
            targetResuspensionUL: roundTo(targetVolUL, 3),
            resuspendVolumeML: roundTo(resuspendML, 4),
            resuspendVolumeUL: roundTo(resuspendUL, 3),
            bufferToAddUL: roundTo(bufferToAddUL, 3),
            fullVials: fullVials,
            vialCountExact: roundTo(vialCountExact, 4),
            cellsPerVial: cellsPerVial.rounded(),
            canDiluteDirectly: canDiluteDirectly,
            directAddMediaML: roundTo(directAddMediaML, 4),
            warnings: warnings,
            guidance: guidance
        )
    }

    // MARK: - 10x Genomics Chromium Single-Cell / Single-Nuclei Loading

    public enum ChromiumPreset: String, CaseIterable, Identifiable, Sendable {
        case v3_1 = "3p_v3.1"
        case gemXV4 = "gem_x_v4"

        public var id: String { rawValue }

        public var displayName: String {
            switch self {
            case .v3_1: return "Chromium 3' v3.1"
            case .gemXV4: return "Chromium GEM-X 3' v4"
            }
        }

        public var loadMultiplier: Double {
            switch self {
            case .v3_1: return 1.65
            case .gemXV4: return 1.45
            }
        }

        public var captureEfficiency: Double { 1.0 / loadMultiplier }

        public var maxSampleVolumeUL: Double {
            switch self {
            case .v3_1: return 43.2
            case .gemXV4: return 36.6
            }
        }

        public var diluentName: String {
            switch self {
            case .v3_1: return "Nuclease-free water"
            case .gemXV4: return "PBS"
            }
        }

        public var multipletPctPer1k: Double {
            switch self {
            case .v3_1: return 0.8
            case .gemXV4: return 0.4
            }
        }

        public var maxRecommendedRecovery: Int {
            switch self {
            case .v3_1: return 10_000
            case .gemXV4: return 20_000
            }
        }

        public func optimalWindow(targetRecovery: Int) -> (min: Double, max: Double, target: Double) {
            switch self {
            case .v3_1:
                return (700, 1200, 1000)
            case .gemXV4:
                if targetRecovery > 10_000 { return (1300, 1600, 1500) }
                if targetRecovery == 10_000 { return (700, 1600, 1500) }
                return (700, 1200, 1000)
            }
        }
    }

    public enum ChromiumAction: String, Equatable, Sendable {
        case loadDirectly = "load"
        case dilute
        case concentrate
        case insufficient
    }

    public struct ChromiumLoadingPlan: Equatable, Sendable {
        public let preset: ChromiumPreset
        public let diluentName: String
        public let cellsPerUL: Double
        public let cellsToLoad: Int
        public let cellSuspensionUL: Double?
        public let diluentUL: Double?
        public let adjustedConcentrationPerUL: Double?
        public let adjustedCellSuspensionUL: Double?
        public let adjustedDiluentUL: Double?
        public let feasible: Bool
        public let needsAdjustment: Bool
        public let action: ChromiumAction
        public let estimatedMultipletPct: Double
        public let warnings: [String]
        public let guidance: String
    }

    public static func computeChromiumLoading(
        concentrationPerML: Double,
        viabilityPercent: Double? = nil,
        useLiveOnly: Bool = true,
        targetRecovery: Int = 10_000,
        preset: ChromiumPreset = .v3_1,
        stockVolumeUL: Double = 1000.0,
        pelletDeadVolumeUL: Double = 0.0,
        isNuclei: Bool = false
    ) -> ChromiumLoadingPlan {
        let rawConc = max(0.0, concentrationPerML.isFinite ? concentrationPerML : 0.0)
        let viab = viabilityPercent.flatMap { $0.isFinite ? min(100.0, max(0.0, $0)) : nil }
        let liveBasis = !isNuclei && useLiveOnly && viab != nil
        let target = max(0, targetRecovery)
        let stockUL = max(0.0, stockVolumeUL.isFinite ? stockVolumeUL : 0.0)
        let deadUL = max(0.0, pelletDeadVolumeUL.isFinite ? pelletDeadVolumeUL : 0.0)

        let effectivePerML = rawConc * (liveBasis ? (viab! / 100.0) : 1.0)
        let cellsPerUL = effectivePerML / 1000.0
        let eff = preset.captureEfficiency
        let maxVolUL = preset.maxSampleVolumeUL
        let cellsToLoad = Int((Double(target) / eff).rounded())
        let availableCells = cellsPerUL * stockUL
        let multipletPct = roundTo((Double(target) / 1000.0) * preset.multipletPctPer1k, 2)
        let win = preset.optimalWindow(targetRecovery: target)
        let entity = isNuclei ? "nuclei" : "cells"
        let unitPerUL = isNuclei ? "nuclei/µL" : "cells/µL"

        var warnings: [String] = []
        if !isNuclei {
            if let v = viab {
                if v < 70.0 {
                    warnings.append(String(format: "Critical: viability is %.1f%% (< 70%%). Remove dead cells before loading 10x Chromium.", v))
                } else if v < 90.0 {
                    warnings.append(String(format: "Viability is %.1f%% (< 90%%): dead cells increase effective multiplet rate.", v))
                }
            } else {
                warnings.append("Viability unknown; verify >= 70% viability before loading 10x Chromium.")
            }
        }
        if target > preset.maxRecommendedRecovery {
            warnings.append("Target recovery (\(target)) exceeds standard \(preset.displayName) guideline (\(preset.maxRecommendedRecovery)).")
        }

        guard cellsPerUL > 0, cellsToLoad > 0, stockUL > 0 else {
            return ChromiumLoadingPlan(
                preset: preset, diluentName: preset.diluentName, cellsPerUL: roundTo(cellsPerUL, 3),
                cellsToLoad: cellsToLoad, cellSuspensionUL: nil, diluentUL: nil,
                adjustedConcentrationPerUL: nil, adjustedCellSuspensionUL: nil, adjustedDiluentUL: nil,
                feasible: false, needsAdjustment: false, action: .insufficient,
                estimatedMultipletPct: multipletPct, warnings: warnings,
                guidance: "Effective \(entity) concentration or stock volume is 0."
            )
        }

        func volumes(at concPerUL: Double) -> (raw: Double, cells: Double, diluent: Double) {
            let raw = Double(cellsToLoad) / concPerUL
            return (raw, roundTo(raw, 1), roundTo(max(0.0, maxVolUL - raw), 1))
        }

        let stock = volumes(at: cellsPerUL)
        if availableCells < Double(cellsToLoad) * (1.0 - 1e-9) {
            let maxRec = Int(floor(availableCells * eff))
            warnings.append("Insufficient \(entity): \(Int(availableCells.rounded())) available, \(cellsToLoad) needed.")
            return ChromiumLoadingPlan(
                preset: preset, diluentName: preset.diluentName, cellsPerUL: roundTo(cellsPerUL, 3),
                cellsToLoad: cellsToLoad, cellSuspensionUL: nil, diluentUL: nil,
                adjustedConcentrationPerUL: nil, adjustedCellSuspensionUL: nil, adjustedDiluentUL: nil,
                feasible: false, needsAdjustment: false, action: .insufficient,
                estimatedMultipletPct: multipletPct, warnings: warnings,
                guidance: "Insufficient \(entity): lower target recovery to \(maxRec) or less, or collect more \(entity)."
            )
        }

        let minPipetteUL = 1.0
        let minLoadableConc = ceil(Double(cellsToLoad) / maxVolUL - 1e-9)
        let goalConc = max(win.min, minLoadableConc, min(win.target, floor(Double(cellsToLoad) / minPipetteUL)))
        let upperConc = max(win.max, minLoadableConc)
        let exceedsVol = stock.raw > maxVolUL + 1e-9

        if exceedsVol || cellsPerUL < win.min {
            let resuspendUL = max(availableCells / goalConc, deadUL)
            let reachable = availableCells / resuspendUL
            if reachable < minLoadableConc || reachable <= cellsPerUL {
                return ChromiumLoadingPlan(
                    preset: preset, diluentName: preset.diluentName, cellsPerUL: roundTo(cellsPerUL, 3),
                    cellsToLoad: cellsToLoad, cellSuspensionUL: nil, diluentUL: nil,
                    adjustedConcentrationPerUL: nil, adjustedCellSuspensionUL: nil, adjustedDiluentUL: nil,
                    feasible: false, needsAdjustment: false, action: .insufficient,
                    estimatedMultipletPct: multipletPct, warnings: warnings,
                    guidance: "Pellet dead volume prevents concentrating stock into the loadable window."
                )
            }
            let adj = volumes(at: reachable)
            let factor = roundTo(reachable / cellsPerUL, 2)
            let bufferUL = roundTo(max(0.0, resuspendUL - deadUL), 1)
            return ChromiumLoadingPlan(
                preset: preset, diluentName: preset.diluentName, cellsPerUL: roundTo(cellsPerUL, 3),
                cellsToLoad: cellsToLoad, cellSuspensionUL: nil, diluentUL: nil,
                adjustedConcentrationPerUL: roundTo(reachable, 1),
                adjustedCellSuspensionUL: adj.cells, adjustedDiluentUL: adj.diluent,
                feasible: !exceedsVol, needsAdjustment: true, action: .concentrate,
                estimatedMultipletPct: multipletPct, warnings: warnings,
                guidance: String(
                    format: "Concentrate %.2fx: spin down and resuspend in %.1f µL PBS + 0.04%% BSA (target %.0f %@), then load %.1f µL %@ + %.1f µL %@.",
                    factor, bufferUL, reachable, unitPerUL, adj.cells, entity, adj.diluent, preset.diluentName
                )
            )
        }

        let belowPipette = stock.raw < minPipetteUL - 1e-9 && cellsPerUL > goalConc
        if belowPipette || cellsPerUL > upperConc {
            let adj = volumes(at: goalConc)
            let factor = roundTo(cellsPerUL / goalConc, 2)
            return ChromiumLoadingPlan(
                preset: preset, diluentName: preset.diluentName, cellsPerUL: roundTo(cellsPerUL, 3),
                cellsToLoad: cellsToLoad, cellSuspensionUL: nil, diluentUL: nil,
                adjustedConcentrationPerUL: goalConc,
                adjustedCellSuspensionUL: adj.cells, adjustedDiluentUL: adj.diluent,
                feasible: !belowPipette, needsAdjustment: true, action: .dilute,
                estimatedMultipletPct: multipletPct, warnings: warnings,
                guidance: String(
                    format: "Dilute %.2fx in PBS + 0.04%% BSA to %.0f %@, then load %.1f µL %@ + %.1f µL %@.",
                    factor, goalConc, unitPerUL, adj.cells, entity, adj.diluent, preset.diluentName
                )
            )
        }

        if stock.raw < 2.0 {
            warnings.append(String(format: "Low transfer volume (%.2f µL < 2.0 µL); pipetting variability may shift cell load.", stock.raw))
        }
        return ChromiumLoadingPlan(
            preset: preset, diluentName: preset.diluentName, cellsPerUL: roundTo(cellsPerUL, 3),
            cellsToLoad: cellsToLoad, cellSuspensionUL: stock.cells, diluentUL: stock.diluent,
            adjustedConcentrationPerUL: nil, adjustedCellSuspensionUL: nil, adjustedDiluentUL: nil,
            feasible: true, needsAdjustment: false, action: .loadDirectly,
            estimatedMultipletPct: multipletPct, warnings: warnings,
            guidance: String(
                format: "Load directly: add %.1f µL %@ to Master Mix, then add %.1f µL %@.",
                stock.diluent, preset.diluentName, stock.cells, entity
            )
        )
    }

    // MARK: - Helpers

    private static func roundTo(_ value: Double, _ decimals: Int) -> Double {
        guard value.isFinite else { return 0 }
        let factor = pow(10.0, Double(decimals))
        return (value * factor).rounded() / factor
    }

    private static func formatConcShort(_ conc: Double) -> String {
        guard conc.isFinite, conc > 0 else { return "0" }
        if conc >= 1e5 || conc < 1e2 {
            let exp = floor(log10(conc))
            let mant = conc / pow(10.0, exp)
            return String(format: "%.1fe%d", mant, Int(exp))
        }
        return String(format: "%.0f", conc)
    }
}
