import Foundation

public enum CountingEngine {
    /// Map a cell centroid to its counting square index with top/left inclusion and bottom/right exclusion.
    public static func mapToSquare(xPx: Double, yPx: Double, calibration: GridCalibration) -> Int? {
        if calibration.gridMode == .freeFOV { return 0 }
        let (xPx, yPx) = calibration.gridPoint(imageX: xPx, y: yPx)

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

    /// 95% upper limit for the true number of cells when none was counted (exact two-sided Poisson).
    static let zeroCountUpperLimit = 3.688879454

    /// False for values far from the median, compared with the median absolute deviation. Needs four values.
    ///
    /// `noiseFloor` is the spread expected from counting alone. It keeps close values from being flagged when the
    /// others happen to agree, and finds an outlier even when all others are equal.
    public static func robustInliers(_ values: [Double], threshold: Double = 2.8, noiseFloor: Double = 0) -> [Bool] {
        let n = values.count
        guard n > 0 else { return [] }
        guard n >= 4 else { return Array(repeating: true, count: n) }
        let med = median(values)
        let mad = median(values.map { abs($0 - med) })
        let spread = max(mad / 0.6745, noiseFloor)
        guard spread > 1e-9 else { return Array(repeating: true, count: n) }
        return values.map { abs($0 - med) <= threshold * spread }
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

    /// True if every detected cell was measured and none has any color.
    static func areColorless(_ cells: [DetectedCell]) -> Bool {
        let measured = cells.filter { !$0.isManual }
        return !measured.isEmpty && measured.allSatisfy { $0.value > 0 && $0.saturation < 0.005 }
    }

    /// Counts cells per square and derives concentration, viability and 95% interval, all from the same squares.
    ///
    /// Leave `viabilityAvailable` nil to infer it from the color of the cells, for a recount without the photo.
    public static func summarize(
        cells: inout [DetectedCell],
        calibration: GridCalibration,
        params: DetectionParams,
        imageSize: (width: Int, height: Int),
        viabilityAvailable: Bool? = nil
    ) -> CountSummary {
        let viabilityAvailable = viabilityAvailable ?? !areColorless(cells)
        let isPartial = calibration.isPartialGrid
        let nCols = isPartial ? calibration.subGridCols : calibration.gridMode.squaresPerSide
        let nRows = isPartial ? calibration.subGridRows : calibration.gridMode.squaresPerSide
        let totalSquares = nRows * nCols

        func coverage(_ idx: Int) -> Double {
            calibration.squareCoverages.indices.contains(idx) ? calibration.squareCoverages[idx] : 1.0
        }
        func isClipped(_ idx: Int) -> Bool { coverage(idx) < GridCalibration.minCompleteCoverage }
        /// Visible part of a square. The floor keeps a sliver from blowing up the concentration.
        func weight(_ idx: Int) -> Double { min(1.0, max(coverage(idx), 0.05)) }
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
        // Outliers are flagged for the user but stay in every number below.
        let inlierMask = isPartial
            ? Array(repeating: true, count: selectedTotals.count)
            : robustInliers(selectedTotals, noiseFloor: median(selectedTotals).squareRoot())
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

        let isPerMm2 = isPartial || calibration.gridMode == .freeFOV
        let squareArea = isPerMm2 ? 1.0 : calibration.gridMode.squareAreaMm2
        let squaresCounted: Int
        let countedAreaMm2: Double
        if calibration.gridMode == .freeFOV {
            let ppm = max(calibration.pxPerMicron, 1e-6)
            let frameMM2 = (Double(imageSize.width) / (ppm * 1000.0)) * (Double(imageSize.height) / (ppm * 1000.0))
            // Dark eyepiece corners hold no visible cells, so they must not add to the area.
            countedAreaMm2 = max(frameMM2 * max(calibration.fovAreaFraction, 0.1), 1e-4)
            squaresCounted = 1
        } else {
            let visibleSquares = selectedIndices.reduce(0) { $0 + weight($1) }
            countedAreaMm2 = visibleSquares * (isPartial ? calibration.subSquareAreaMm2 : squareArea)
            squaresCounted = selectedIndices.count
        }
        // Per counting square, or per mm² for partial grids and free FOV.
        let meanPerSq = countedAreaMm2 > 0 ? Double(includedTotal) / (countedAreaMm2 / squareArea) : 0

        let depthFactor = ChamberType.volumeFactorPerML(depthMm: params.effectiveDepthMm)
        let concPerCell = countedAreaMm2 > 0 ? depthFactor * params.effectiveDilutionFactor / countedAreaMm2 : 0
        let conc = Double(includedTotal) * concPerCell
        let viability = includedTotal > 0 ? 100.0 * Double(includedLive) / Double(includedTotal) : 0.0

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
            cvPct = 0
            ciLow = 0
            ciHigh = zeroCountUpperLimit * concPerCell
        }

        // 5×5 mode is for small, dense cells, so its working range is set per 0.2 mm square.
        let (low, high, ideal) = calibration.gridMode == .center5x5Subsquares && !isPartial
            ? (5.0, 150.0, "10–120")
            : (20.0, 200.0, "25–150")
        let unit = isPerMm2 ? "mm²" : "sq"
        var warnings: [String] = []
        if calibration.scaleEstimated {
            warnings.append(calibration.gridMode == .freeFOV
                ? "No scale was entered and no grid was found, so the concentration is only a guess. Enter the scale."
                : "Grid lines not detected; the scale is estimated. Confirm the scale or switch to Calibrated FOV.")
        }
        if !params.hasUsableDilution {
            warnings.append("The dilution factor is not a usable number; 1 was used. Enter the dilution.")
        }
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
        if !viabilityAvailable {
            warnings.append("Viability unavailable: the photo has no color, so Trypan Blue staining cannot be seen.")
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
            dilutionFactor: params.effectiveDilutionFactor,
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

        // Var(cᵢ) = cᵢ²/Nᵢ for a Poisson count Nᵢ, so photos may differ in dilution, depth or area. A photo without
        // cells counts as one cell here; its concentration per cell follows from its upper limit.
        let pooledCount = replicates.reduce(0) { $0 + $1.includedTotal }
        let variance = replicates.reduce(0.0) { acc, r in
            if r.includedTotal > 0 { return acc + r.concentrationPerML * r.concentrationPerML / Double(r.includedTotal) }
            return acc + pow(r.concentrationCI95High / zeroCountUpperLimit, 2)
        }
        let ciLow: Double
        let ciHigh: Double
        if n > 0, pooledCount == 0 {
            ciLow = 0
            // No cells in n equal volumes: the limit for one photo, over n times the volume.
            ciHigh = replicates.reduce(0) { $0 + $1.concentrationCI95High } / Double(n * n)
        } else {
            let counting = n > 0 ? 1.96 * sqrt(variance) / Double(n) : 0
            let betweenPhotos = sd.map { studentT95(degreesOfFreedom: n - 1) * $0 / Double(n).squareRoot() } ?? 0
            let halfWidth = max(counting, betweenPhotos)
            ciLow = max(0, mean - halfWidth)
            ciHigh = mean + halfWidth
        }

        let scored = replicates.filter(\.viabilityAvailable)
        let scoredLive = scored.reduce(0) { $0 + $1.includedLive }
        let scoredTotal = scored.reduce(0) { $0 + $1.includedTotal }
        let viability: Double? = scoredTotal > 0 ? 100.0 * Double(scoredLive) / Double(scoredTotal) : nil
        let typicalCount = max(1, median(replicates.map { Double($0.includedTotal) }))
        let inliers = robustInliers(concs, noiseFloor: median(concs) / typicalCount.squareRoot())

        return PooledReplicateSummary(
            replicateCount: n,
            meanConcentrationPerML: (mean * 10).rounded() / 10,
            sdConcentrationPerML: sd.map { ($0 * 10).rounded() / 10 },
            cvPercent: cv.map { ($0 * 100).rounded() / 100 },
            concentrationCI95Low: (ciLow * 10).rounded() / 10,
            concentrationCI95High: (ciHigh * 10).rounded() / 10,
            pooledLive: replicates.reduce(0) { $0 + $1.includedLive },
            pooledDead: replicates.reduce(0) { $0 + $1.includedDead },
            pooledTotal: pooledCount,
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
        // NaN and infinity count as 0, so that the plan can always be shown and saved.
        func number(_ value: Double) -> Double { value.isFinite ? max(0, min(1e15, value)) : 0 }
        let targetCellsPerWell = number(targetCellsPerWell), volumePerWellML = number(volumePerWellML)
        let overagePercent = number(overagePercent)
        let effConc = number(concentrationPerML) * (useLiveOnly ? number(viabilityPercent) / 100.0 : 1.0)
        let overageMult = 1.0 + overagePercent / 100.0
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

    /// Two-sided 95% Student t.
    private static func studentT95(degreesOfFreedom df: Int) -> Double {
        let table = [
            12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228,
            2.201, 2.179, 2.160, 2.145, 2.131, 2.120, 2.110, 2.101, 2.093, 2.086,
            2.080, 2.074, 2.069, 2.064, 2.060, 2.056, 2.052, 2.048, 2.045, 2.042,
        ]
        return df <= table.count ? table[max(df, 1) - 1] : 1.96 + 2.4 / Double(df)
    }

    private static func median(_ xs: [Double]) -> Double {
        guard !xs.isEmpty else { return 0 }
        let s = xs.sorted()
        let n = s.count
        return n % 2 == 1 ? s[n / 2] : 0.5 * (s[n / 2 - 1] + s[n / 2])
    }
}
