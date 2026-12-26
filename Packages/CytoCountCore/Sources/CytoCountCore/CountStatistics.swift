import Foundation

/// Name and version written into exports, so that a number can be traced to the engine that made it.
public enum CytoCountEngine {
    public static let name = "swift"
    /// Same number as in `project.yml`, `pyproject.toml` and the Python package.
    public static let version = "2.8.0"
}

/// Exact 95% intervals for counts and shares, unrounded. The formulas are those of `contract/math/math_vectors.json`.
public enum CountStatistics {
    /// Two-sided 95% quantile of the standard normal distribution.
    static let z95 = 1.959963984540054
    /// Upper limit for the true number of cells when none was counted: -ln(0.025).
    static let zeroCountUpperLimit = -log(0.025)

    /// Exact (Garwood) 95% limits for the expected number of cells behind a count of `n`.
    public static func poissonInterval95(count n: Int) -> (low: Double, high: Double) {
        guard n > 0 else { return (0, zeroCountUpperLimit) }
        let k = Double(n)
        // Newton steps on the logarithm of the tail. It is concave, so they approach the limit from one side.
        func solve(from start: Double, _ tail: (Double) -> (log: Double, slope: Double)) -> Double {
            var x = start
            for _ in 0 ..< 100 {
                let t = tail(x)
                let next = max(x / 4, x - (t.log - log(0.025)) / t.slope)
                let isDone = abs(next - x) <= 1e-14 * x
                x = next
                if isDone { break }
            }
            return x
        }
        func logPmf(_ x: Double) -> Double { k * log(x) - x - lgamma(k + 1).0 }
        // Chance of n cells or more, as a multiple of the chance of exactly n
        let low = solve(from: approximateGammaQuantile(shape: k, z: -z95)) { x in
            var term = 1.0, sum = 1.0, i = k
            while term > 1e-17 * sum { i += 1; term *= x / i; sum += term }
            return (logPmf(x) + log(sum), k / x / sum)
        }
        // Chance of n cells or fewer
        let high = solve(from: approximateGammaQuantile(shape: k + 1, z: z95)) { x in
            var term = 1.0, sum = 1.0, i = k
            while i > 0, term > 1e-17 * sum { term *= i / x; sum += term; i -= 1 }
            return (logPmf(x) + log(sum), -1 / sum)
        }
        return (low, high)
    }

    /// Wilson score interval, in percent, for `successes` out of `total`; nil without any trials.
    public static func wilsonInterval95(successes: Int, total: Int) -> (low: Double, high: Double)? {
        guard total > 0, successes >= 0, successes <= total else { return nil }
        let n = Double(total), p = Double(successes) / n, z2 = z95 * z95
        let center = p + z2 / (2 * n)
        let half = z95 * (p * (1 - p) / n + z2 / (4 * n * n)).squareRoot()
        let scale = 100 / (1 + z2 / n)
        return (successes == 0 ? 0 : max(0, center - half) * scale, successes == total ? 100 : min(100, (center + half) * scale))
    }

    /// Two-sided 95% quantile of Student's t.
    static func studentT95(degreesOfFreedom: Int) -> Double {
        let n = max(1, degreesOfFreedom)
        /// Chance of a value within ±t, as a finite sum over powers of cos²θ with tan θ = t / √n
        func coverage(_ t: Double) -> Double {
            let theta = atan(t / Double(n).squareRoot()), c2 = cos(theta) * cos(theta)
            let isOdd = n % 2 == 1
            var term = isOdd ? cos(theta) : 1, sum = n == 1 ? 0 : term
            for k in stride(from: isOdd ? 3 : 2, to: n, by: 2) {
                term *= c2 * Double(k - 1) / Double(k)
                sum += term
            }
            return isOdd ? (theta + sin(theta) * sum) * 2 / .pi : sin(theta) * sum
        }
        var low = 1.9, high = 13.0
        while true {
            let middle = (low + high) / 2
            if middle <= low || middle >= high { return middle }
            if coverage(middle) < 0.95 { low = middle } else { high = middle }
        }
    }

    /// Wilson and Hilferty's approximation, used as a starting point only.
    private static func approximateGammaQuantile(shape a: Double, z: Double) -> Double {
        a * pow(max(0.05, 1 - 1 / (9 * a) + z / (3 * a.squareRoot())), 3)
    }
}

/// Warning codes shared by all engines (`warning_codes` in `contract/spec.json`), in the order of that list.
public enum WarningCode: String, CaseIterable, Codable, Sendable {
    case scaleEstimated = "SCALE_ESTIMATED"
    case scaleAmbiguous = "SCALE_AMBIGUOUS"
    case focusFail = "FOCUS_FAIL"
    case focusSoft = "FOCUS_SOFT"
    case crowdingSaturated = "CROWDING_SATURATED"
    case crowdingCaution = "CROWDING_CAUTION"
    case packingHigh = "PACKING_HIGH"
    case clippedGrid = "CLIPPED_GRID"
    case partialGrid = "PARTIAL_GRID"
    case unevenSquares = "UNEVEN_SQUARES"
    case lowCount = "LOW_COUNT"
    case rulingArtifacts = "RULING_ARTIFACTS"
    case largeAreaIgnored = "LARGE_AREA_IGNORED"
    case smallCellResolution = "SMALL_CELL_RES"
    case invertedPhase = "INVERTED_PHASE"
    case viabilityUnavailable = "VIABILITY_UNAVAILABLE"
    case glareHigh = "GLARE_HIGH"
    case unevenLighting = "UNEVEN_LIGHTING"

    /// True for doubts about the photo itself. The others follow from the count and change with an edit.
    var isOfPhoto: Bool {
        switch self {
        case .focusFail, .focusSoft, .rulingArtifacts, .largeAreaIgnored, .smallCellResolution, .invertedPhase, .glareHigh,
             .unevenLighting:
            return true
        case .scaleEstimated, .scaleAmbiguous, .crowdingSaturated, .crowdingCaution, .packingHigh, .clippedGrid, .partialGrid,
             .unevenSquares, .lowCount, .viabilityUnavailable:
            return false
        }
    }

    /// Raw values in contract order, without repeats.
    static func list(_ codes: Set<WarningCode>) -> [String] { allCases.filter(codes.contains).map(\.rawValue) }
}

/// Whether a count lies in the range that can be counted well (`range_statuses` in `contract/spec.json`). This is
/// separate from the QC status of the photo.
public enum CountRange: String, CaseIterable, Codable, Sendable {
    /// No cells, and no sign that they were merely not resolved.
    case none
    case lowSevere = "low_severe"
    case lowCaution = "low_caution"
    case optimal
    case crowded
    case saturated

    // `range_thresholds` in the contract
    static let lowSevereCount = 30
    static let lowCautionCount = 100
    static let unexplainedCautionPct = 5.0
    static let unexplainedSaturatedPct = 10.0
    static let occupiedCautionPct = 45.0
    static let packingCaution = 0.15
    static let packingHigh = 0.25
    static let largeBlobSaturatedFov = 0.05

    /// Whether the photo shows much that no detected cell accounts for. The cells found are then only some of them.
    static func isUnresolved(unexplainedPct: Double?, largeBlobFovFraction: Double?) -> Bool {
        (unexplainedPct ?? 0) >= unexplainedSaturatedPct || (largeBlobFovFraction ?? 0) >= largeBlobSaturatedFov
    }

    /// Crowding comes first: a slide too dense to resolve gives a small count, and must not be read as a thin sample.
    static func judge(
        count: Int, packing: Double, unexplainedPct: Double?, occupiedPct: Double?, largeBlobFovFraction: Double? = nil
    ) -> (range: CountRange, reason: String, codes: Set<WarningCode>) {
        let unexplained = unexplainedPct ?? 0, occupied = occupiedPct ?? 0
        func text(_ parts: [(Bool, String, Double, Double)]) -> String {
            parts.filter(\.0).map { String(format: "%@ %.1f%% >= %.0f%%", $1, $2, $3) }.joined(separator: "; ")
        }
        let isUnresolved = isUnresolved(unexplainedPct: unexplainedPct, largeBlobFovFraction: largeBlobFovFraction)
        if isUnresolved || packing >= packingHigh {
            let blobs = largeBlobFovFraction ?? 0
            let why = text([
                (packing >= packingHigh, "cell packing", 100 * packing, 100 * packingHigh),
                (unexplained >= unexplainedSaturatedPct, "unexplained foreground", unexplained, unexplainedSaturatedPct),
                (blobs >= largeBlobSaturatedFov, "large dark areas", 100 * blobs, 100 * largeBlobSaturatedFov),
            ])
            return (
                .saturated, "Too dense to count reliably (\(why)); dilute and recount.",
                packing >= packingHigh ? [.crowdingSaturated, .packingHigh] : [.crowdingSaturated]
            )
        }
        if unexplained >= unexplainedCautionPct || occupied >= occupiedCautionPct || packing >= packingCaution {
            let why = text([
                (packing >= packingCaution, "cell packing", 100 * packing, 100 * packingCaution),
                (unexplained >= unexplainedCautionPct, "unexplained foreground", unexplained, unexplainedCautionPct),
                (occupied >= occupiedCautionPct, "occupied area", occupied, occupiedCautionPct),
            ])
            return (
                .crowded, "Crowded (\(why)); consider a higher dilution.",
                packing >= packingCaution ? [.crowdingCaution, .packingHigh] : [.crowdingCaution]
            )
        }
        guard count > 0 else { return (.none, "No cells counted.", []) }
        let error = String(format: "%d cells, counting CV %.1f%%", count, 100 / Double(count).squareRoot())
        if count < lowSevereCount { return (.lowSevere, "Low count (\(error)); count more squares or dilute less.", [.lowCount]) }
        if count < lowCautionCount { return (.lowCaution, "Moderate count (\(error)); 100 cells bring the CV to 10%.", []) }
        return (.optimal, "", [])
    }
}
