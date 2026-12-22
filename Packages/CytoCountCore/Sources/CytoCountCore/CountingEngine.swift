import Foundation

public enum CountingEngine {
    /// Map a cell centroid to its counting square index with top/left inclusion and bottom/right exclusion.
    public static func mapToSquare(xPx: Double, yPx: Double, calibration: GridCalibration) -> Int? {
        if calibration.gridMode == .freeFOV { return 0 }

        if calibration.isPartialGrid {
            guard calibration.subSquareStepX > 0, calibration.subSquareStepY > 0 else { return nil }
            // Same rounding guard as below, in fractions of a square.
            let u = ((xPx - calibration.subSquareOriginX) / calibration.subSquareStepX * 1e9).rounded() / 1e9
            let v = ((yPx - calibration.subSquareOriginY) / calibration.subSquareStepY * 1e9).rounded() / 1e9
            guard u >= 0, v >= 0, u < Double(calibration.subGridCols), v < Double(calibration.subGridRows) else {
                return nil
            }
            return Int(v) * calibration.subGridCols + Int(u)
        }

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

    /// Small squares to count on a partial grid: complete ones only. A list equal to a grid mode's default
    /// was filled in automatically, so it does not narrow the selection. Matches the Python engine.
    private static func resolvePartialSelection(_ requested: [Int], intact: Set<Int>) -> Set<Int> {
        let chosen = Set(requested)
        let isAutomatic = GridMode.allCases.contains { Set($0.defaultSelectedSquares) == chosen }
        let usable = chosen.intersection(intact)
        return isAutomatic || usable.isEmpty ? intact : usable
    }

    /// Drops clipped squares from a default selection. With fewer than two complete corners left, every
    /// complete square is used instead. Hand-picked selections are returned unchanged.
    private static func replacingClippedDefaults(_ selected: Set<Int>, intact: Set<Int>, gridMode: GridMode) -> Set<Int> {
        let n = gridMode.squaresPerSide
        guard n > 1, !intact.isEmpty, selected == Set(gridMode.defaultSelectedSquares) else { return selected }
        let corners = intact.intersection([0, n - 1, n * (n - 1), n * n - 1])
        return corners.count >= 2 ? selected.intersection(intact) : intact
    }

    public static func summarize(
        cells: inout [DetectedCell],
        calibration: GridCalibration,
        params: DetectionParams,
        imageSize: (width: Int, height: Int),
        viabilityAvailable: Bool = true
    ) -> CountSummary {
        let isPartial = calibration.isPartialGrid
        let nCols = isPartial ? calibration.subGridCols : calibration.gridMode.squaresPerSide
        let nRows = isPartial ? calibration.subGridRows : calibration.gridMode.squaresPerSide
        let totalSquares = nRows * nCols

        func coverage(_ idx: Int) -> Double {
            calibration.squareCoverages.indices.contains(idx) ? calibration.squareCoverages[idx] : 1.0
        }
        func isClipped(_ idx: Int) -> Bool { coverage(idx) < GridCalibration.minCompleteCoverage }
        /// Whole squares of visible area: a clipped square that has to be counted adds only what is visible.
        func weight(_ idx: Int) -> Double { isClipped(idx) ? max(coverage(idx), 0.05) : 1.0 }
        let intact = Set((0 ..< totalSquares).filter { !isClipped($0) })

        let requestedSet = resolveSelection(params.selectedSquares, gridMode: calibration.gridMode)
        let selectedSet = isPartial
            ? resolvePartialSelection(params.selectedSquares, intact: intact)
            : replacingClippedDefaults(requestedSet, intact: intact, gridMode: calibration.gridMode)
        let skippedClipped = isPartial ? 0 : requestedSet.subtracting(selectedSet).subtracting(intact).count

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
        let selectedTotals = selectedIndices.map { Double(liveBySq[$0] + deadBySq[$0]) / weight($0) }
        // Partial-grid squares hold too few cells for the outlier test, which would often fire by chance.
        let inlierMask = isPartial
            ? Array(repeating: true, count: selectedTotals.count)
            : robustInliers(selectedTotals, threshold: 2.8)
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
                    row: idx / nCols,
                    col: idx % nCols,
                    live: l,
                    dead: d,
                    total: l + d,
                    selected: selectedSet.contains(idx),
                    isOutlier: outlierSet.contains(idx),
                    isClipped: isClipped(idx),
                    fovCoverage: coverage(idx)
                )
            )
        }

        let includedLive = selectedIndices.reduce(0) { $0 + liveBySq[$1] }
        let includedDead = selectedIndices.reduce(0) { $0 + deadBySq[$1] }
        let includedTotal = includedLive + includedDead

        let meanPerSq: Double
        let squaresCounted: Int
        let countedAreaMm2: Double
        if isPartial {
            // Normalized to 1 mm², so the density range and depth factor below apply unchanged.
            squaresCounted = selectedIndices.count
            countedAreaMm2 = Double(squaresCounted) * calibration.subSquareAreaMm2
            meanPerSq = countedAreaMm2 > 0 ? Double(includedTotal) / countedAreaMm2 : 0
        } else if calibration.gridMode == .freeFOV {
            let ppm = max(calibration.pxPerMicron, 1e-6)
            let frameMM2 = (Double(imageSize.width) / (ppm * 1000.0)) * (Double(imageSize.height) / (ppm * 1000.0))
            // Dark eyepiece corners hold no visible cells, so they must not add to the area.
            countedAreaMm2 = max(frameMM2 * max(calibration.fovAreaFraction, 0.1), 1e-4)
            meanPerSq = Double(includedTotal) / countedAreaMm2
            squaresCounted = 1
        } else if calibration.gridMode == .center5x5Subsquares {
            // Flag outliers for user warning, but keep all selected 0.2 mm squares in the mean
            // (matches Python and Web engines so sum * 5e4 * dilution stays exact without Poisson bias).
            let visibleSquares = selectedIndices.reduce(0) { $0 + weight($1) }
            meanPerSq = Double(includedTotal) / visibleSquares
            squaresCounted = selectedIndices.count
            countedAreaMm2 = visibleSquares * calibration.gridMode.squareAreaMm2
        } else {
            let inliers = selectedIndices.filter { !outlierSet.contains($0) }
            let used = inliers.count >= 2 ? inliers : selectedIndices
            let visibleSquares = used.reduce(0) { $0 + weight($1) }
            meanPerSq = Double(used.reduce(0) { $0 + liveBySq[$1] + deadBySq[$1] }) / visibleSquares
            squaresCounted = used.count
            countedAreaMm2 = visibleSquares * calibration.gridMode.squareAreaMm2
        }

        let squareArea = calibration.gridMode.squareAreaMm2 // 1 for partial grids and free FOV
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
        let unit = isPartial ? "mm²" : "sq"
        var warnings: [String] = []
        let clippedCounted = selectedIndices.filter(isClipped).count
        if isPartial {
            warnings.append(String(
                format: "The 1×1 mm square is cut off, so only complete small squares were counted (%d squares, %.3f mm²).",
                squaresCounted, countedAreaMm2
            ))
        } else if clippedCounted > 0 {
            warnings.append(
                "\(clippedCounted) counted square\(clippedCounted == 1 ? " is" : "s are") cut off by the photo edge or eyepiece; "
                    + "only the visible area was used. Retake the photo with whole squares in view."
            )
        } else if skippedClipped > 0 {
            warnings.append(
                "\(skippedClipped) default square\(skippedClipped == 1 ? " is" : "s are") cut off by the photo edge or eyepiece "
                    + "and not counted; selected \(selectedSet.count) complete square\(selectedSet.count == 1 ? "" : "s")."
            )
        }
        let densityStatus: String
        if meanPerSq == 0 {
            densityStatus = "low"
        } else if meanPerSq < low {
            densityStatus = "low"
            warnings.append(String(format: "Low cell density (%.1f/%@; ideal %@).", meanPerSq, unit, ideal))
        } else if meanPerSq > high {
            densityStatus = "high"
            warnings.append(String(format: "High cell density (%.1f/%@; ideal %@). Consider higher dilution.", meanPerSq, unit, ideal))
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
            viabilityAvailable: viabilityAvailable,
            countedAreaMm2: countedAreaMm2,
            isPartialGrid: isPartial,
            clippedSquares: totalSquares - intact.count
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
