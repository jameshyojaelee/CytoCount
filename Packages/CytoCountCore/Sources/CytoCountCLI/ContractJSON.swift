import CytoCountCore
import Foundation

/// A JSON value. Missing numbers are written as null, and keys are sorted, so equal results give equal text.
enum JSONValue: Codable, Equatable {
    case null
    case bool(Bool)
    case int(Int)
    case number(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() {
            self = .null
        } else if let v = try? c.decode(Bool.self) {
            self = .bool(v)
        } else if let v = try? c.decode(Int.self) {
            self = .int(v)
        } else if let v = try? c.decode(Double.self) {
            self = .number(v)
        } else if let v = try? c.decode(String.self) {
            self = .string(v)
        } else if let v = try? c.decode([JSONValue].self) {
            self = .array(v)
        } else {
            self = .object(try c.decode([String: JSONValue].self))
        }
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .null: try c.encodeNil()
        case let .bool(v): try c.encode(v)
        case let .int(v): try c.encode(v)
        case let .number(v): if v.isFinite { try c.encode(v) } else { try c.encodeNil() }
        case let .string(v): try c.encode(v)
        case let .array(v): try c.encode(v)
        case let .object(v): try c.encode(v)
        }
    }

    static func optional(_ v: Double?) -> JSONValue { v.map(JSONValue.number) ?? .null }
    static func strings(_ v: [String]) -> JSONValue { .array(v.map(JSONValue.string)) }

    func text() throws -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        return String(decoding: try encoder.encode(self), as: UTF8.self)
    }

    subscript(key: String) -> JSONValue? {
        guard case let .object(v) = self else { return nil }
        return v[key]
    }

    var double: Double? {
        switch self {
        case let .int(v): return Double(v)
        case let .number(v): return v
        default: return nil
        }
    }

    var integer: Int? { double.flatMap { Int(exactly: $0) } }
    var bool: Bool? { if case let .bool(v) = self { return v } else { return nil } }
    var string: String? { if case let .string(v) = self { return v } else { return nil } }
    var array: [JSONValue]? { if case let .array(v) = self { return v } else { return nil } }
}

/// Settings and results in the snake_case form that all three engines share.
enum ContractJSON {
    private static let numbers: [String: WritableKeyPath<DetectionParams, Double>] = [
        "min_cell_diameter_um": \.minCellDiameterUm, "max_cell_diameter_um": \.maxCellDiameterUm,
        "sensitivity": \.sensitivity, "min_circularity": \.minCircularity, "min_solidity": \.minSolidity,
        "max_aspect_ratio": \.maxAspectRatio, "nms_iou_threshold": \.nmsIoUThreshold, "blue_hue_min": \.blueHueMin,
        "blue_hue_max": \.blueHueMax, "min_blue_saturation": \.minBlueSaturation,
        "blue_lab_b_threshold": \.blueLabBThreshold, "blue_excess_threshold": \.blueExcessThreshold,
        "dilution_factor": \.dilutionFactor, "min_focus_score": \.minFocusScore, "max_glare_ratio": \.maxGlareRatio,
        "expected_diameter_um": \.expectedDiameterUm,
    ]
    private static let optionalNumbers: [String: WritableKeyPath<DetectionParams, Double?>] = [
        "manual_px_per_micron": \.manualPxPerMicron, "custom_depth_mm": \.customDepthMm,
    ]
    private static let flags: [String: WritableKeyPath<DetectionParams, Bool>] = [
        "split_clumps": \.splitClumps, "enable_grid_suppression": \.enableGridSuppression,
        "viability_applicable": \.viabilityApplicable,
    ]
    private static let texts: [String: WritableKeyPath<DetectionParams, String>] = [
        "cell_profile": \.cellProfile, "stain_semantics": \.stainSemantics,
    ]

    /// Default settings with the given JSON object, or the contents of `@file`, laid over them.
    static func params(from argument: String?) throws -> DetectionParams {
        guard let argument else { return DetectionParams() }
        let data: Data
        if argument.hasPrefix("@") {
            guard let contents = FileManager.default.contents(atPath: String(argument.dropFirst())) else {
                throw CLIError("cannot read \(argument.dropFirst())")
            }
            data = contents
        } else {
            data = Data(argument.utf8)
        }
        guard let json = try? JSONDecoder().decode(JSONValue.self, from: data), case let .object(settings) = json else {
            throw CLIError("--params is not a JSON object")
        }
        return try params(settings)
    }

    /// Null stands for the default. A setting this engine does not have is reported on stderr and skipped.
    static func params(_ settings: [String: JSONValue]) throws -> DetectionParams {
        func required<T>(_ key: String, _ value: T?) throws -> T {
            guard let value else { throw CLIError("setting \(key) has an unusable value") }
            return value
        }
        let settings = settings.filter { $0.value != .null }
        // The default squares depend on the grid mode, so both are set together.
        let mode = try settings["grid_mode"].map { try required("grid_mode", $0.string.flatMap(GridMode.init)) }
        let squares = try settings["selected_squares"].map { value -> [Int] in
            try required("selected_squares", value.array).map { try required("selected_squares", $0.integer) }
        }
        var out = DetectionParams(gridMode: mode ?? .singleSquare1mm, selectedSquares: squares)
        for (key, value) in settings.sorted(by: { $0.key < $1.key }) {
            if let path = numbers[key] {
                out[keyPath: path] = try required(key, value.double)
            } else if let path = optionalNumbers[key] {
                out[keyPath: path] = try required(key, value.double)
            } else if let path = flags[key] {
                out[keyPath: path] = try required(key, value.bool)
            } else if let path = texts[key] {
                out[keyPath: path] = try required(key, value.string)
            } else if key == "chamber_type" {
                out.chamberType = try required(key, value.string.flatMap(ChamberType.init))
            } else if key == "max_processing_dim" {
                out.maxProcessingDim = try required(key, value.integer)
            } else if key != "grid_mode", key != "selected_squares" {
                FileHandle.standardError.write(Data("CytoCountCLI: setting \(key) is not used by this engine\n".utf8))
            }
        }
        return out
    }

    static func output(_ result: AnalysisResult) -> JSONValue {
        let s = result.summary, q = result.quality, cal = result.calibration
        let hasViability = s.viabilityAvailable && s.includedTotal > 0
        return .object([
            "image_width": .int(result.imageWidth),
            "image_height": .int(result.imageHeight),
            "engine": .string(CytoCountEngine.name),
            "engine_version": .string(CytoCountEngine.version),
            "cells": .array(result.cells.map { c in
                .object([
                    "x": .number(c.x), "y": .number(c.y), "radius_px": .number(c.radiusPx),
                    "outer_radius_px": .optional(c.outerRadiusPx), "diameter_um": .number(c.diameterUm),
                    "is_live": .bool(c.isLive), "is_included": .bool(c.isIncluded), "confidence": .number(c.confidence),
                    "lab_b": .number(c.labB), "core_contrast": .number(c.coreContrast),
                ])
            }),
            "calibration": .object([
                "px_per_micron": .number(cal.pxPerMicron),
                "auto_detected": .bool(cal.autoDetected),
                "scale_estimated": .bool(cal.scaleEstimated),
                "scale_ambiguous": .bool(cal.scaleAmbiguous),
                "grid_mode": .string(cal.gridMode.rawValue),
                "rotation_deg": .number(cal.rotationDeg),
                "is_partial_grid": .bool(cal.isPartialGrid),
            ]),
            "summary": .object([
                "live_count": .int(s.liveCount),
                "dead_count": .int(s.deadCount),
                "total_count": .int(s.totalCount),
                "included_live": .int(s.includedLive),
                "included_dead": .int(s.includedDead),
                "included_total": .int(s.includedTotal),
                "viability_percent": hasViability ? .number(s.viabilityPercent) : .null,
                "viability_available": .bool(s.viabilityAvailable),
                "viability_ci95_low": .optional(s.viabilityCI95Low),
                "viability_ci95_high": .optional(s.viabilityCI95High),
                "concentration_per_ml": .number(s.concentrationPerML),
                "concentration_ci95_low": .number(s.concentrationCI95Low),
                "concentration_ci95_high": .number(s.concentrationCI95High),
                "poisson_cv_percent": .number(s.poissonCVPercent),
                "counted_area_mm2": .number(s.countedAreaMm2),
                "density_status": .string(s.densityStatus),
                "range_status": .string(s.rangeStatus),
                "range_reason": .string(s.rangeReason),
                "packing_fraction": .number(s.packingFraction),
                "unexplained_pct": .optional(s.unexplainedPct),
                "occupied_pct": .optional(s.occupiedPct),
                "large_blob_fov_fraction": .optional(s.largeBlobFovFraction),
                // The codes of the count and of the photo together
                "warning_codes": .strings(q.warningCodes),
            ]),
            "quality": .object([
                "focus_score": .number(q.focusScore),
                "glare_ratio": .number(q.glareRatio),
                "illumination_uniformity": .number(q.illuminationUniformity),
                "qc_status": .string(q.status.rawValue),
                "warnings": .strings(q.warnings),
            ]),
        ])
    }
}
