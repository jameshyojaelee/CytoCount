import CytoCountCore
import Foundation

/// Checks the counting math against the shared vectors of the engine contract.
enum MathVectors {
    struct Report {
        var cases = 0
        var checks = 0
        var failures: [String] = []
        /// Expected values that this engine does not publish, so nothing here vouches for them.
        var unpublished: Set<String> = []
        var isPassed: Bool { failures.isEmpty && cases > 0 }

        var json: JSONValue {
            .object([
                "engine": .string(CytoCountEngine.name), "engine_version": .string(CytoCountEngine.version),
                "cases": .int(cases), "checks": .int(checks), "passed": .bool(isPassed), "failures": .strings(failures),
                "unpublished_fields": .strings(unpublished.sorted()),
            ])
        }
    }

    private static let sections = ["poisson_ci", "viability_ci", "border_inclusion", "summarize", "pooling", "seeding"]
    private static let notSections = ["schema_version", "description", "comparison", "constants", "formulas"]

    static func check(path: String) throws -> Report {
        guard let data = FileManager.default.contents(atPath: path) else { throw CLIError("cannot read \(path)") }
        guard let json = try? JSONDecoder().decode(JSONValue.self, from: data), case let .object(root) = json else {
            throw CLIError("\(path) is not a JSON object")
        }
        guard root["schema_version"] == .int(1) else { throw CLIError("unsupported schema_version in \(path)") }
        let unknown = Set(root.keys).subtracting(sections + notSections)
        guard unknown.isEmpty else { throw CLIError("sections not covered by this check: \(unknown.sorted().joined(separator: ", "))") }
        guard let comparison = root["comparison"], let relative = comparison["relative_tolerance"]?.double,
              let absolute = comparison["absolute_tolerance"]?.double, case let .object(decimals)? = comparison["reported_decimals"]
        else { throw CLIError("no usable comparison rule in \(path)") }

        var run = Run(relative: relative, absolute: absolute, decimals: decimals.compactMapValues(\.integer))
        for name in sections {
            guard let cases = root[name]?["cases"]?.array, !cases.isEmpty else { throw CLIError("section \(name) has no cases") }
            for item in cases {
                run.label = "\(name)/\(item["id"]?.string ?? "?")"
                run.report.cases += 1
                switch name {
                case "poisson_ci": try run.poisson(item)
                case "viability_ci": try run.wilson(item)
                case "border_inclusion": try run.borders(item)
                case "summarize": try run.summarize(item)
                case "pooling": try run.pooling(item)
                default: try run.seeding(item)
                }
            }
        }
        return run.report
    }

    private struct Run {
        let relative: Double
        let absolute: Double
        let decimals: [String: Int]
        var label = ""
        var report = Report()

        init(relative: Double, absolute: Double, decimals: [String: Int]) {
            self.relative = relative
            self.absolute = absolute
            self.decimals = decimals
        }

        // MARK: Reading

        private func need<T>(_ value: T?, _ key: String) throws -> T {
            guard let value else { throw CLIError("\(label): \(key) is missing or has the wrong type") }
            return value
        }

        private func number(_ item: JSONValue, _ key: String) throws -> Double { try need(item[key]?.double, key) }
        private func integer(_ item: JSONValue, _ key: String) throws -> Int { try need(item[key]?.integer, key) }
        private func flag(_ item: JSONValue, _ key: String) throws -> Bool { try need(item[key]?.bool, key) }
        private func object(_ item: JSONValue, _ key: String) throws -> [String: JSONValue] {
            guard case let .object(v)? = item[key] else { throw CLIError("\(label): \(key) is missing") }
            return v
        }

        private func calibration(_ item: JSONValue) throws -> GridCalibration {
            let c = JSONValue.object(try object(item, "calibration"))
            let isPartial = try flag(c, "is_partial_grid")
            return GridCalibration(
                pxPerMicron: try number(c, "px_per_micron"),
                gridMode: try need(c["grid_mode"]?.string.flatMap(GridMode.init), "grid_mode"),
                originX: try number(c, "origin_x"), originY: try number(c, "origin_y"),
                gridWidthPx: try number(c, "grid_width_px"), gridHeightPx: try number(c, "grid_height_px"),
                rotationDeg: try number(c, "rotation_deg"), autoDetected: true, isPartialGrid: isPartial,
                subGridRows: isPartial ? try integer(c, "sub_grid_rows") : 0,
                subGridCols: isPartial ? try integer(c, "sub_grid_cols") : 0,
                subSquareAreaMm2: isPartial ? try number(c, "sub_square_area_mm2") : 0,
                subSquareOriginX: isPartial ? try number(c, "sub_square_origin_x") : 0,
                subSquareOriginY: isPartial ? try number(c, "sub_square_origin_y") : 0,
                subSquareStepX: isPartial ? try number(c, "sub_square_step_x") : 0,
                subSquareStepY: isPartial ? try number(c, "sub_square_step_y") : 0,
                squareCoverages: try c["square_coverages"].map { try need($0.array, "square_coverages").compactMap(\.double) } ?? []
            )
        }

        private func cells(_ count: Int, x: Double, y: Double, isLive: Bool) -> [DetectedCell] {
            (0 ..< count).map {
                DetectedCell(
                    id: $0, x: x, y: y, radiusPx: 5, diameterUm: 12, areaPx: 78, circularity: 1, solidity: 1, isLive: isLive,
                    confidence: 1
                )
            }
        }

        // MARK: Comparing

        /// `isRounded` allows half a unit of the published decimals on top of the tolerances.
        private mutating func compare(_ key: String, _ actual: Double?, _ expected: JSONValue?, isRounded: Bool = true) throws {
            let expected = try need(expected, key)
            report.checks += 1
            if expected == .null {
                if let actual { report.failures.append("\(label): \(key) is \(actual), expected none") }
                return
            }
            let wanted = try need(expected.double, key)
            let rounding = isRounded ? decimals[key].map { 0.5 * pow(10, -Double($0)) * (1 + 1e-9) } ?? 0 : 0
            guard let actual, abs(actual - wanted) <= max(absolute, relative * abs(wanted)) + rounding else {
                report.failures.append("\(label): \(key) is \(actual.map { "\($0)" } ?? "none"), expected \(wanted)")
                return
            }
        }

        private mutating func compare(_ key: String, _ actual: JSONValue, _ expected: JSONValue?) throws {
            report.checks += 1
            let expected = try need(expected, key)
            if actual != expected { report.failures.append("\(label): \(key) is \(try actual.text()), expected \(try expected.text())") }
        }

        /// Compares every expected value. One that is neither known nor listed as unpublished is a failure.
        private mutating func compareAll(
            _ expected: [String: JSONValue], numbers: [String: Double?], exact: [String: JSONValue], unpublished: Set<String> = []
        ) throws {
            for (key, value) in expected.sorted(by: { $0.key < $1.key }) {
                if let actual = numbers[key] {
                    try compare(key, actual, value)
                } else if let actual = exact[key] {
                    try compare(key, actual, value)
                } else if unpublished.contains(key) {
                    report.unpublished.insert(key)
                } else {
                    report.failures.append("\(label): nothing to compare \(key) with")
                }
            }
        }

        // MARK: Sections

        mutating func poisson(_ item: JSONValue) throws {
            let limits = CountStatistics.poissonInterval95(count: try integer(item, "n"))
            try compare("low", limits.low, item["low"], isRounded: false)
            try compare("high", limits.high, item["high"], isRounded: false)
        }

        mutating func wilson(_ item: JSONValue) throws {
            let live = try integer(item, "live"), total = live + (try integer(item, "dead"))
            let limits = CountStatistics.wilsonInterval95(successes: live, total: total)
            try compare("low_percent", limits?.low, item["low_percent"], isRounded: false)
            try compare("high_percent", limits?.high, item["high_percent"], isRounded: false)
        }

        mutating func borders(_ item: JSONValue) throws {
            let calibration = try calibration(item)
            for point in try need(item["points"]?.array, "points") {
                let x = try number(point, "x"), y = try number(point, "y")
                let square = CountingEngine.mapToSquare(xPx: x, yPx: y, calibration: calibration)
                try compare("square of (\(x), \(y))", square.map(JSONValue.int) ?? .null, point["square"])
            }
        }

        mutating func summarize(_ item: JSONValue) throws {
            let calibration = try calibration(item)
            var settings = try object(item, "params")
            settings["grid_mode"] = .string(calibration.gridMode.rawValue)
            var list: [DetectedCell] = []
            for cell in try need(item["cells"]?.array, "cells") {
                list += cells(
                    try integer(cell, "repeat"), x: try number(cell, "x"), y: try number(cell, "y"), isLive: try flag(cell, "is_live")
                )
            }
            let s = CountingEngine.summarize(
                cells: &list, calibration: calibration, params: try ContractJSON.params(settings),
                imageSize: (try integer(item, "image_width"), try integer(item, "image_height")),
                viabilityAvailable: !(try flag(item, "is_grayscale"))
            )
            func squares(_ isWanted: (SquareCount) -> Bool) -> JSONValue {
                .array(s.perSquare.filter(isWanted).map { .int($0.index) })
            }
            try compareAll(try object(item, "expected"), numbers: [
                "counted_area_mm2": s.countedAreaMm2, "mean_per_large_square": s.meanPerLargeSquare,
                "concentration_per_ml": s.concentrationPerML, "concentration_ci95_low": s.concentrationCI95Low,
                "concentration_ci95_high": s.concentrationCI95High, "poisson_cv_percent": s.poissonCVPercent,
                "viability_percent": s.viabilityAvailable && s.includedTotal > 0 ? s.viabilityPercent : nil,
                "viability_ci95_low": s.viabilityCI95Low, "viability_ci95_high": s.viabilityCI95High,
            ], exact: [
                "live_count": .int(s.liveCount), "dead_count": .int(s.deadCount), "total_count": .int(s.totalCount),
                "included_live": .int(s.includedLive), "included_dead": .int(s.includedDead),
                "included_total": .int(s.includedTotal), "squares_counted": .int(s.squaresCounted),
                "viability_available": .bool(s.viabilityAvailable), "selected_squares": squares(\.selected),
                "outlier_squares": squares(\.isOutlier),
            ])
        }

        mutating func pooling(_ item: JSONValue) throws {
            var photos: [CountSummary] = []
            for photo in try need(item["photos"]?.array, "photos") {
                // A whole field of 1000 x 1000 px at the scale that gives the wanted area
                let area = try number(photo, "counted_area_mm2")
                let field = GridCalibration(
                    pxPerMicron: 1 / area.squareRoot(), gridMode: .freeFOV, originX: 0, originY: 0, gridWidthPx: 1000,
                    gridHeightPx: 1000, autoDetected: true
                )
                var list = cells(try integer(photo, "included_live"), x: 500, y: 500, isLive: true)
                    + cells(try integer(photo, "included_dead"), x: 500, y: 500, isLive: false)
                let summary = CountingEngine.summarize(
                    cells: &list, calibration: field,
                    params: DetectionParams(
                        gridMode: .freeFOV, dilutionFactor: try number(photo, "dilution_factor"),
                        customDepthMm: try number(photo, "chamber_depth_mm")
                    ),
                    imageSize: (1000, 1000), viabilityAvailable: try flag(photo, "viability_available")
                )
                try compare("concentration_per_ml", summary.concentrationPerML, photo["concentration_per_ml"])
                photos.append(summary)
            }
            let p = CountingEngine.poolReplicates(photos)
            try compareAll(try object(item, "expected"), numbers: [
                "concentration_per_ml": p.meanConcentrationPerML, "between_photo_sd": p.sdConcentrationPerML,
                "between_photo_cv_percent": p.cvPercent, "concentration_ci95_low": p.concentrationCI95Low,
                "concentration_ci95_high": p.concentrationCI95High, "viability_percent": p.viabilityPercent,
                "viability_ci95_low": p.viabilityCI95Low, "viability_ci95_high": p.viabilityCI95High,
            ], exact: [
                "replicate_count": .int(p.replicateCount), "included_total": .int(p.pooledTotal),
                "outlier_photos": .array(p.outlierIndices.map(JSONValue.int)),
            ], unpublished: ["weights", "counting_half_width", "spread_half_width", "viability_live", "viability_dead"])
        }

        mutating func seeding(_ item: JSONValue) throws {
            let input = JSONValue.object(try object(item, "input"))
            let plan = CountingEngine.seedingPlan(
                concentrationPerML: try number(input, "concentration_per_ml"),
                targetCellsPerWell: try number(input, "target_cells_per_well"), numWells: try integer(input, "num_wells"),
                volumePerWellML: try number(input, "volume_per_well_ml"), overagePercent: try number(input, "overage_percent"),
                useLiveOnly: try flag(input, "use_live_only"), viabilityPercent: try number(input, "viability_percent")
            )
            try compareAll(try object(item, "expected"), numbers: [
                "total_cells_needed": plan.totalCellsNeeded, "total_final_volume_ml": plan.totalFinalVolumeML,
                "cell_suspension_ml": plan.cellSuspensionML, "fresh_media_ml": plan.freshMediaML,
            ], exact: ["feasible": .bool(plan.feasible)])
        }
    }
}
