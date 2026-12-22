import Foundation

public enum ExportFormatter {
    private static func csvEscape(_ value: String) -> String {
        if value.contains(",") || value.contains("\"") || value.contains("\n") {
            return "\"" + value.replacingOccurrences(of: "\"", with: "\"\"") + "\""
        }
        return value
    }

    public static func summaryCSV(
        result: AnalysisResult,
        sampleName: String,
        project: String = "",
        operatorName: String = "",
        timestamp: Date = Date()
    ) -> String {
        let iso = ISO8601DateFormatter().string(from: timestamp)
        let s = result.summary
        let q = result.quality
        let c = result.calibration
        let headers = [
            "timestamp_utc", "sample_name", "project", "operator", "chamber_type", "grid_mode",
            "dilution_factor", "squares_counted", "included_live", "included_dead", "included_total",
            "viability_percent", "mean_per_large_square", "concentration_cells_per_ml",
            "ci95_low_cells_per_ml", "ci95_high_cells_per_ml", "poisson_cv_percent",
            "px_per_micron", "focus_score", "glare_ratio", "qc_status",
        ]
        let row = [
            iso,
            sampleName,
            project,
            operatorName,
            s.chamberType.rawValue,
            s.gridMode.rawValue,
            String(format: "%.2f", s.dilutionFactor),
            String(s.squaresCounted),
            String(s.includedLive),
            String(s.includedDead),
            String(s.includedTotal),
            String(format: "%.2f", s.viabilityPercent),
            String(format: "%.2f", s.meanPerLargeSquare),
            String(format: "%.4e", s.concentrationPerML),
            String(format: "%.4e", s.concentrationCI95Low),
            String(format: "%.4e", s.concentrationCI95High),
            String(format: "%.2f", s.poissonCVPercent),
            String(format: "%.5f", c.pxPerMicron),
            String(format: "%.2f", q.focusScore),
            String(format: "%.4f", q.glareRatio),
            q.status.rawValue,
        ]
        return headers.joined(separator: ",") + "\n" + row.map(csvEscape).joined(separator: ",") + "\n"
    }

    public static func detectionsCSV(cells: [DetectedCell]) -> String {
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
                c.isLive ? "live" : "dead",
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
