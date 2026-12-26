import Foundation

/// The findings that change what may be done with a result, most important first (`verdict_priority` in
/// `contract/spec.json`). All other codes are plain warnings.
public enum CountVerdict: String, CaseIterable, Sendable {
    case scaleEstimated = "SCALE_ESTIMATED"
    case scaleAmbiguous = "SCALE_AMBIGUOUS"
    case focusFail = "FOCUS_FAIL"
    case crowdingSaturated = "CROWDING_SATURATED"
    case lowCount = "LOW_COUNT"

    /// Whether the concentration may be wrong by so much that pipetting volumes must not be shown unasked. A low count is
    /// right but imprecise, which its interval says.
    public var withholdsVolumes: Bool { self != .lowCount }

    /// Whether live and dead cells cannot be told apart. This holds even if another verdict comes first.
    public var hidesViability: Bool { self == .focusFail || self == .crowdingSaturated }
}

extension AnalysisResult {
    /// Codes that hold for the cells as they are now. `quality` keeps the ones of the first count, which edits outdate.
    public var currentCodes: Set<WarningCode> {
        let ofPhoto = quality.warningCodes.compactMap(WarningCode.init).filter(\.isOfPhoto)
        return Set(ofPhoto).union(summary.warningCodes.compactMap(WarningCode.init))
    }

    /// All verdicts that apply, most important first.
    public var verdicts: [CountVerdict] {
        let codes = currentCodes
        return CountVerdict.allCases.filter { WarningCode(rawValue: $0.rawValue).map(codes.contains) ?? false }
    }

    /// Whether a viability may be shown for this photo.
    public var showsViability: Bool { summary.viabilityAvailable && !verdicts.contains(where: \.hidesViability) }

    /// Whether volumes calculated from this concentration need a deliberate decision first.
    public var withholdsVolumes: Bool { quality.status == .fail || verdicts.contains(where: \.withholdsVolumes) }
}
