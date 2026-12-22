import Foundation

public enum CountingEngine {
    /// Map a cell centroid to its counting square index with top/left inclusion and bottom/right exclusion.
    public static func mapToSquare(xPx: Double, yPx: Double, calibration: GridCalibration) -> Int? {
        if calibration.gridMode == .freeFOV { return 0 }

        let ppm = max(calibration.pxPerMicron, 1e-6)
        // Rounding to 1e-6 µm keeps float noise from moving a cell across an exact border.
        let uUm = ((xPx - calibration.originX) / ppm * 1e6).rounded() / 1e6
        let vUm = ((yPx - calibration.originY) / ppm * 1e6).rounded() / 1e6

        let nSquares = calibration.gridMode.squaresPerSide
        let sideUm = calibration.gridMode.squareSideUm
        let spanUm = calibration.gridMode.gridSpanUm

        guard uUm >= 0.0, vUm >= 0.0, uUm < spanUm, vUm < spanUm else {
            return nil
        }
        let col = min(nSquares - 1, Int(floor(uUm / sideUm)))
        let row = min(nSquares - 1, Int(floor(vUm / sideUm)))
        return row * nSquares + col
    }

    public static func robustInliers(_ values: [Double], threshold: Double = 2.8) -> [Bool] {
        let n = values.count
        guard n > 0 else { return [] }
        guard n >= 4 else { return Array(repeating: true, count: n) }
        let med = median(values)
        let mad = median(values.map { abs($0 - med) })
        guard mad > 1e-9 else { return Array(repeating: true, count: n) }
        return values.map { abs(0.6745 * ($0 - med) / mad) <= threshold }
    }

    /// Squares that will be counted for a requested selection.
    ///
    /// Callers that predate the 5×5 mode always pass the 3×3 corners `[0, 2, 6, 8]`. Those are valid but
    /// meaningless 5×5 indices, so in 5×5 mode that exact set is read as "use the default".
    static func resolveSelection(_ requested: [Int], gridMode: GridMode) -> Set<Int> {
        guard gridMode.squaresPerSide > 1 else { return [0] }
        let total = gridMode.squaresPerSide * gridMode.squaresPerSide
        let valid = Set(requested.filter { $0 >= 0 && $0 < total })
        let isLegacyDefault = gridMode == .center5x5Subsquares
            && valid == Set(GridMode.fullGrid3mm.defaultSelectedSquares)
        return valid.isEmpty || isLegacyDefault ? Set(gridMode.defaultSelectedSquares) : valid
    }

    public static func summarize(
        cells: inout [DetectedCell],
        calibration: GridCalibration,
        params: DetectionParams,
        imageSize: (width: Int, height: Int),
        viabilityAvailable: Bool = true
    ) -> CountSummary {
        let nGrid = calibration.gridMode.squaresPerSide
        let totalSquares = nGrid * nGrid

        let selectedSet = resolveSelection(params.selectedSquares, gridMode: calibration.gridMode)

        var liveBySq = [Int](repeating: 0, count: totalSquares)
        var deadBySq = [Int](repeating: 0, count: totalSquares)
        var totalLive = 0
        var totalDead = 0

        for i in 0 ..< cells.count {
            if cells[i].isLive { totalLive += 1 } else { totalDead += 1 }
            let sq = mapToSquare(xPx: cells[i].x, yPx: cells[i].y, calibration: calibration)
            cells[i].squareIndex = sq
            cells[i].isIncluded = sq.map { selectedSet.contains($0) } ?? false
            if let sq, sq >= 0, sq < totalSquares {
                if cells[i].isLive { liveBySq[sq] += 1 } else { deadBySq[sq] += 1 }
            }
        }

        let selectedIndices = selectedSet.sorted()
        let selectedTotals = selectedIndices.map { Double(liveBySq[$0] + deadBySq[$0]) }
        let inlierMask = robustInliers(selectedTotals, threshold: 2.8)
        var outlierSet = Set<Int>()
        for (idx, ok) in zip(selectedIndices, inlierMask) where !ok {
            outlierSet.insert(idx)
        }

        var perSquare: [SquareCount] = []
        perSquare.reserveCapacity(totalSquares)
        for idx in 0 ..< totalSquares {
            let l = liveBySq[idx]
            let d = deadBySq[idx]
            perSquare.append(
                SquareCount(
                    index: idx,
                    row: idx / nGrid,
                    col: idx % nGrid,
                    live: l,
                    dead: d,
                    total: l + d,
                    selected: selectedSet.contains(idx),
                    isOutlier: outlierSet.contains(idx)
                )
            )
        }

        let includedLive = selectedIndices.reduce(0) { $0 + liveBySq[$1] }
        let includedDead = selectedIndices.reduce(0) { $0 + deadBySq[$1] }
        let includedTotal = includedLive + includedDead

        let meanPerSq: Double
        let squaresCounted: Int
        if calibration.gridMode == .freeFOV {
            let ppm = max(calibration.pxPerMicron, 1e-6)
            let areaMM2 = (Double(imageSize.width) / (ppm * 1000.0)) * (Double(imageSize.height) / (ppm * 1000.0))
            meanPerSq = Double(includedTotal) / max(areaMM2, 1e-4)
            squaresCounted = 1
        } else if calibration.gridMode == .center5x5Subsquares {
            // Flag outliers for user warning, but keep all selected 0.2 mm squares in the mean
            // (matches Python and Web engines so sum * 5e4 * dilution stays exact without Poisson bias).
            let allSelected = selectedIndices.map { liveBySq[$0] + deadBySq[$0] }
            meanPerSq = Double(allSelected.reduce(0, +)) / Double(max(allSelected.count, 1))
            squaresCounted = allSelected.count
        } else {
            let inliers = selectedIndices.filter { !outlierSet.contains($0) }.map { liveBySq[$0] + deadBySq[$0] }
            let used = inliers.count >= 2 ? inliers : selectedIndices.map { liveBySq[$0] + deadBySq[$0] }
            meanPerSq = Double(used.reduce(0, +)) / Double(max(used.count, 1))
            squaresCounted = used.count
        }

        let squareArea = calibration.gridMode.squareAreaMm2
        let depthFactor = ChamberType.volumeFactorPerML(depthMm: params.effectiveDepthMm)
        let conc = meanPerSq / squareArea * depthFactor * params.dilutionFactor
        let vLive = includedTotal > 0 ? includedLive : totalLive
        let vDead = includedTotal > 0 ? includedDead : totalDead
        let vTot = vLive + vDead
        let viability = vTot > 0 ? (100.0 * Double(vLive) / Double(vTot)) : 0.0

        let cvPct: Double
        let ciLow: Double
        let ciHigh: Double
        if includedTotal > 0 {
            let rootN = sqrt(Double(includedTotal))
            cvPct = 100.0 / rootN
            let se = conc / rootN
            ciLow = max(0.0, conc - 1.96 * se)
            ciHigh = conc + 1.96 * se
        } else {
            cvPct = 0; ciLow = 0; ciHigh = 0
        }

        // 5×5 mode is for small, dense cells, so its working range is set per 0.2 mm square.
        let (low, high, ideal) = calibration.gridMode == .center5x5Subsquares
            ? (5.0, 100.0, "10–80")
            : (20.0, 200.0, "25–150")
        var warnings: [String] = []
        let densityStatus: String
        if meanPerSq == 0 {
            densityStatus = "low"
        } else if meanPerSq < low {
            densityStatus = "low"
            warnings.append(String(format: "Low cell density (%.1f/sq; ideal %@).", meanPerSq, ideal))
        } else if meanPerSq > high {
            densityStatus = "high"
            warnings.append(String(format: "High cell density (%.1f/sq; ideal %@). Consider higher dilution.", meanPerSq, ideal))
        } else {
            densityStatus = "optimal"
        }
        if !outlierSet.isEmpty {
            warnings.append("Uneven square distribution detected; gently resuspend before loading.")
        }

        return CountSummary(
            liveCount: totalLive,
            deadCount: totalDead,
            totalCount: totalLive + totalDead,
            includedLive: includedLive,
            includedDead: includedDead,
            includedTotal: includedTotal,
            viabilityPercent: (viability * 100).rounded() / 100,
            meanPerLargeSquare: (meanPerSq * 100).rounded() / 100,
            concentrationPerML: (conc * 10).rounded() / 10,
            poissonCVPercent: (cvPct * 100).rounded() / 100,
            concentrationCI95Low: (ciLow * 10).rounded() / 10,
            concentrationCI95High: (ciHigh * 10).rounded() / 10,
            squaresCounted: squaresCounted,
            dilutionFactor: params.dilutionFactor,
            chamberType: params.chamberType,
            gridMode: calibration.gridMode,
            perSquare: perSquare,
            densityStatus: densityStatus,
            warnings: warnings,
            viabilityAvailable: viabilityAvailable
        )
    }

    /// Pool several photos of one sample. See `PooledReplicateSummary` for how each field is defined.
    public static func poolReplicates(_ replicates: [CountSummary]) -> PooledReplicateSummary {
        let n = replicates.count
        let concs = replicates.map(\.concentrationPerML)
        let mean = n > 0 ? concs.reduce(0, +) / Double(n) : 0
        let sd: Double? = n > 1
            ? sqrt(concs.reduce(0) { $0 + ($1 - mean) * ($1 - mean) } / Double(n - 1))
            : nil
        let cv = sd.flatMap { mean > 0 ? 100.0 * $0 / mean : nil }

        // Var(cᵢ) = cᵢ²/Nᵢ for a Poisson count Nᵢ, so photos may differ in dilution, depth or area.
        let variance = replicates.reduce(0.0) { acc, r in
            r.includedTotal > 0 ? acc + r.concentrationPerML * r.concentrationPerML / Double(r.includedTotal) : acc
        }
        let halfWidth = n > 0 ? 1.96 * sqrt(variance) / Double(n) : 0

        let scored = replicates.filter(\.viabilityAvailable)
        let scoredLive = scored.reduce(0) { $0 + $1.includedLive }
        let scoredTotal = scored.reduce(0) { $0 + $1.includedTotal }
        let viability: Double? = scoredTotal > 0 ? 100.0 * Double(scoredLive) / Double(scoredTotal) : nil
        let inliers = robustInliers(concs)

        return PooledReplicateSummary(
            replicateCount: n,
            meanConcentrationPerML: (mean * 10).rounded() / 10,
            sdConcentrationPerML: sd.map { ($0 * 10).rounded() / 10 },
            cvPercent: cv.map { ($0 * 100).rounded() / 100 },
            concentrationCI95Low: (max(0, mean - halfWidth) * 10).rounded() / 10,
            concentrationCI95High: ((mean + halfWidth) * 10).rounded() / 10,
            pooledLive: replicates.reduce(0) { $0 + $1.includedLive },
            pooledDead: replicates.reduce(0) { $0 + $1.includedDead },
            pooledTotal: replicates.reduce(0) { $0 + $1.includedTotal },
            viabilityPercent: viability.map { ($0 * 100).rounded() / 100 },
            viabilityAvailable: !scored.isEmpty,
            outlierIndices: inliers.indices.filter { !inliers[$0] }
        )
    }

    public static func seedingPlan(
        concentrationPerML: Double,
        targetCellsPerWell: Double,
        numWells: Int = 6,
        volumePerWellML: Double = 2.0,
        overagePercent: Double = 10.0,
        useLiveOnly: Bool = true,
        viabilityPercent: Double = 100.0
    ) -> SeedingPlan {
        let effConc = concentrationPerML * (useLiveOnly ? viabilityPercent / 100.0 : 1.0)
        let overageMult = 1.0 + max(0.0, overagePercent) / 100.0
        let totalCells = targetCellsPerWell * Double(max(1, numWells)) * overageMult
        let totalVol = volumePerWellML * Double(max(1, numWells)) * overageMult

        guard effConc > 0 else {
            return SeedingPlan(
                targetCellsPerWell: targetCellsPerWell,
                numWells: numWells,
                volumePerWellML: volumePerWellML,
                overagePercent: overagePercent,
                totalCellsNeeded: totalCells,
                totalFinalVolumeML: totalVol,
                cellSuspensionML: 0,
                freshMediaML: totalVol,
                feasible: false,
                guidance: "Measured concentration is 0 cells/mL."
            )
        }

        let cellVol = totalCells / effConc
        let feasible = cellVol <= totalVol
        let mediaVol = feasible ? (totalVol - cellVol) : 0.0
        let guidance: String
        if !feasible {
            guidance = String(format: "Required volume (%.2f mL) exceeds target (%.2f mL). Spin down and resuspend.", cellVol, totalVol)
        } else if cellVol < 0.01 {
            guidance = String(format: "Transfer volume is small (%.1f µL). Make a 1:10 intermediate dilution first.", cellVol * 1000.0)
        } else {
            guidance = String(format: "Mix %.3f mL cell suspension + %.3f mL fresh media, then dispense %.2f mL/well.", cellVol, mediaVol, volumePerWellML)
        }

        return SeedingPlan(
            targetCellsPerWell: targetCellsPerWell,
            numWells: numWells,
            volumePerWellML: volumePerWellML,
            overagePercent: overagePercent,
            totalCellsNeeded: totalCells,
            totalFinalVolumeML: totalVol,
            cellSuspensionML: cellVol,
            freshMediaML: mediaVol,
            feasible: feasible,
            guidance: guidance
        )
    }

    private static func median(_ xs: [Double]) -> Double {
        guard !xs.isEmpty else { return 0 }
        let s = xs.sorted()
        let n = s.count
        return n % 2 == 1 ? s[n / 2] : 0.5 * (s[n / 2 - 1] + s[n / 2])
    }
}
