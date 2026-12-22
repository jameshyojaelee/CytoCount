import Foundation

public enum CountingEngine {
    /// Map a cell centroid to its large square index with top/left inclusion and bottom/right exclusion.
    public static func mapToSquare(xPx: Double, yPx: Double, calibration: GridCalibration) -> Int? {
        if calibration.gridMode == .freeFOV { return 0 }

        let ppm = max(calibration.pxPerMicron, 1e-6)
        let uUm = (xPx - calibration.originX) / ppm
        let vUm = (yPx - calibration.originY) / ppm

        let nSquares = calibration.gridMode == .fullGrid3mm ? 3 : 1
        let spanUm = 1000.0 * Double(nSquares)

        guard uUm >= 0.0, vUm >= 0.0, uUm < spanUm, vUm < spanUm else {
            return nil
        }
        let col = min(nSquares - 1, Int(floor(uUm / 1000.0)))
        let row = min(nSquares - 1, Int(floor(vUm / 1000.0)))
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

    public static func summarize(
        cells: inout [DetectedCell],
        calibration: GridCalibration,
        params: DetectionParams,
        imageSize: (width: Int, height: Int)
    ) -> CountSummary {
        let nGrid = calibration.gridMode == .fullGrid3mm ? 3 : 1
        let totalSquares = nGrid * nGrid

        var selectedSet: Set<Int>
        if calibration.gridMode == .fullGrid3mm {
            selectedSet = Set(params.selectedSquares.filter { $0 >= 0 && $0 < 9 })
            if selectedSet.isEmpty { selectedSet = [0, 2, 6, 8] }
        } else {
            selectedSet = [0]
        }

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
        } else {
            let inliers = selectedIndices.filter { !outlierSet.contains($0) }.map { liveBySq[$0] + deadBySq[$0] }
            let used = inliers.count >= 2 ? inliers : selectedIndices.map { liveBySq[$0] + deadBySq[$0] }
            meanPerSq = Double(used.reduce(0, +)) / Double(max(used.count, 1))
            squaresCounted = used.count
        }

        let conc = meanPerSq * params.chamberType.volumeFactorPerML * params.dilutionFactor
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

        var warnings: [String] = []
        let densityStatus: String
        if meanPerSq == 0 {
            densityStatus = "low"
        } else if meanPerSq < 20 {
            densityStatus = "low"
            warnings.append(String(format: "Low cell density (%.1f/sq; ideal 25–150).", meanPerSq))
        } else if meanPerSq > 200 {
            densityStatus = "high"
            warnings.append(String(format: "High cell density (%.1f/sq; ideal 25–150). Consider higher dilution.", meanPerSq))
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
            warnings: warnings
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
