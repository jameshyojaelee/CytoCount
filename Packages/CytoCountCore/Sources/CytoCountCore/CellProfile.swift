import Foundation

/// Kind of sample, with its settings from `cell_profiles` in `contract/spec.json`. It says nothing about the grid.
public enum CellProfile: String, CaseIterable, Codable, Sendable {
    case cellLine = "cell_line"
    case pbmcMixed = "pbmc_mixed"
    case largePrimary = "large_primary"
    case smallYeast = "small_yeast"
    case nuclei

    public var displayName: String {
        switch self {
        case .cellLine: return "Cell Line"
        case .pbmcMixed: return "PBMC"
        case .largePrimary: return "Large / Primary"
        case .smallYeast: return "Small / Yeast (Beta)"
        case .nuclei: return "Nuclei (Total)"
        }
    }

    /// True for samples on which the engine has been tested less.
    public var isBeta: Bool { self == .smallYeast }

    public var minCellDiameterUm: Double {
        switch self {
        case .cellLine: return 6
        case .pbmcMixed, .nuclei: return 4
        case .largePrimary: return 10
        case .smallYeast: return 3
        }
    }

    public var maxCellDiameterUm: Double {
        switch self {
        case .cellLine: return 34
        case .pbmcMixed: return 24
        case .largePrimary: return 50
        case .smallYeast: return 12
        case .nuclei: return 16
        }
    }

    public var expectedDiameterUm: Double {
        switch self {
        case .cellLine: return 14
        case .pbmcMixed: return 7.5
        case .largePrimary: return 20
        case .smallYeast: return 5
        case .nuclei: return 8
        }
    }

    public var minCircularity: Double { self == .largePrimary ? 0.3 : 0.42 }
    public var minSolidity: Double { self == .largePrimary ? 0.58 : 0.68 }
    public var maxAspectRatio: Double { self == .largePrimary ? 2.8 : 2.1 }
    public var stainSemantics: String { self == .nuclei ? DetectionParams.stainedIsTarget : "trypan_live_dead" }
    public var viabilityApplicable: Bool { self != .nuclei }
}

extension DetectionParams {
    /// Takes over everything a profile defines, including its size limits. Grid, chamber, scale and dilution stay.
    public mutating func apply(_ profile: CellProfile) {
        cellProfile = profile.rawValue
        minCellDiameterUm = profile.minCellDiameterUm
        maxCellDiameterUm = profile.maxCellDiameterUm
        expectedDiameterUm = profile.expectedDiameterUm
        minCircularity = profile.minCircularity
        minSolidity = profile.minSolidity
        maxAspectRatio = profile.maxAspectRatio
        stainSemantics = profile.stainSemantics
        viabilityApplicable = profile.viabilityApplicable
    }
}
