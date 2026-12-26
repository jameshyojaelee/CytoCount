import Foundation

/// One sample in a multi-record export.
public struct BulkExportRecord: Sendable {
    public var sampleName: String
    public var project: String
    public var operatorName: String
    public var timestamp: Date
    public var result: AnalysisResult
    public var notes: String

    public init(
        result: AnalysisResult,
        sampleName: String,
        project: String = "",
        operatorName: String = "",
        timestamp: Date = Date(),
        notes: String = ""
    ) {
        self.notes = notes
        self.result = result
        self.sampleName = sampleName
        self.project = project
        self.operatorName = operatorName
        self.timestamp = timestamp
    }
}

public enum ExportFormatter {
    private static func csvEscape(_ value: String) -> String {
        // Compare scalars: Swift treats "\r\n" as a single Character that is not equal to "\n".
        if value.unicodeScalars.contains(where: { $0 == "," || $0 == "\"" || $0 == "\r" || $0 == "\n" }) {
            return "\"" + value.replacingOccurrences(of: "\"", with: "\"\"") + "\""
        }
        return value
    }

    /// User text that a spreadsheet would run as a formula gets a leading apostrophe. Numbers are left alone.
    private static func plainText(_ value: String) -> String {
        guard let first = value.unicodeScalars.first, "=+-@\t\r".unicodeScalars.contains(first), Double(value) == nil else {
            return value
        }
        return "'" + value
    }

    /// Column names shared with the Python and web engines (`summary_csv_required_columns` in `contract/spec.json`).
    /// The live, dead and total counts are the cells inside the counted squares.
    private static let summaryHeaders = [
        "timestamp_utc", "sample_name", "project", "operator", "chamber_type", "grid_mode",
        "dilution_factor", "squares_counted", "counted_area_mm2", "is_partial_grid", "live_count", "dead_count", "total_count",
        "viability_percent", "mean_per_large_square", "concentration_cells_per_ml",
        "ci95_low_cells_per_ml", "ci95_high_cells_per_ml", "poisson_cv_percent",
        "px_per_micron", "focus_score", "glare_ratio", "qc_status", "chamber_depth_mm", "notes",
        "range_status", "range_reason", "unexplained_pct", "engine", "engine_version",
    ]

    private static func summaryFields(_ record: BulkExportRecord) -> [String] {
        let s = record.result.summary
        let q = record.result.quality
        let showsViability = record.result.showsViability
        return [
            ISO8601DateFormatter().string(from: record.timestamp),
            plainText(record.sampleName),
            plainText(record.project),
            plainText(record.operatorName),
            s.chamberType.rawValue,
            s.gridMode.rawValue,
            String(format: "%.2f", s.dilutionFactor),
            String(s.squaresCounted),
            String(format: "%.4f", s.countedAreaMm2),
            s.isPartialGrid ? "true" : "false",
            showsViability ? String(s.includedLive) : "",
            showsViability ? String(s.includedDead) : "",
            String(s.includedTotal),
            showsViability ? String(format: "%.2f", s.viabilityPercent) : "",
            String(format: "%.2f", s.meanPerLargeSquare),
            String(format: "%.4e", s.concentrationPerML),
            String(format: "%.4e", s.concentrationCI95Low),
            String(format: "%.4e", s.concentrationCI95High),
            String(format: "%.2f", s.poissonCVPercent),
            String(format: "%.5f", record.result.calibration.pxPerMicron),
            String(format: "%.2f", q.focusScore),
            String(format: "%.4f", q.glareRatio),
            q.status.rawValue,
            String(format: "%.4f", record.result.params.effectiveDepthMm),
            plainText(record.notes),
            s.rangeStatus,
            s.rangeReason,
            s.unexplainedPct.map { String(format: "%.2f", $0) } ?? "",
            CytoCountEngine.name,
            CytoCountEngine.version,
        ]
    }

    public static func summaryCSV(
        result: AnalysisResult,
        sampleName: String,
        project: String = "",
        operatorName: String = "",
        timestamp: Date = Date(),
        notes: String = ""
    ) -> String {
        let record = BulkExportRecord(
            result: result, sampleName: sampleName, project: project, operatorName: operatorName, timestamp: timestamp,
            notes: notes
        )
        return summaryHeaders.joined(separator: ",") + "\n"
            + summaryFields(record).map(csvEscape).joined(separator: ",") + "\n"
    }

    /// RFC-4180 CSV (CRLF rows) with one header and one row per record, in input order.
    /// Same columns as `summaryCSV`, plus whether viability could be judged.
    public static func bulkSummaryCSV(records: [BulkExportRecord]) -> String {
        let header = summaryHeaders + ["viability_available"]
        let rows = records.map { record in
            summaryFields(record) + [record.result.showsViability ? "true" : "false"]
        }
        return ([header] + rows)
            .map { $0.map(csvEscape).joined(separator: ",") + "\r\n" }
            .joined()
    }

    /// One row per cell. `label` is blank when live and dead cannot be told apart; leave `viabilityAvailable` nil to
    /// infer that from the color of the cells.
    public static func detectionsCSV(cells: [DetectedCell], viabilityAvailable: Bool? = nil) -> String {
        let isLabeled = viabilityAvailable ?? !CountingEngine.areColorless(cells)
        let headers = [
            "cell_id", "x_px", "y_px", "radius_px", "diameter_um", "area_px",
            "circularity", "solidity", "label", "confidence", "square_index",
            "is_included", "was_clump_split", "is_manual", "lab_b",
        ]
        var lines = [headers.joined(separator: ",")]
        for c in cells {
            lines.append([
                String(c.id),
                String(format: "%.2f", c.x),
                String(format: "%.2f", c.y),
                String(format: "%.2f", c.radiusPx),
                String(format: "%.2f", c.diameterUm),
                String(format: "%.1f", c.areaPx),
                String(format: "%.3f", c.circularity),
                String(format: "%.3f", c.solidity),
                isLabeled ? (c.isLive ? "live" : "dead") : "",
                String(format: "%.3f", c.confidence),
                c.squareIndex.map(String.init) ?? "",
                c.isIncluded ? "true" : "false",
                c.wasClumpSplit ? "true" : "false",
                c.isManual ? "true" : "false",
                String(format: "%.2f", c.labB),
            ].joined(separator: ","))
        }
        return lines.joined(separator: "\n") + "\n"
    }
}
