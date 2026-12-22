import CoreGraphics
import Foundation

public enum ChamberType: String, CaseIterable, Codable, Sendable {
    case neubauerImproved = "neubauer_improved"
    case burker = "burker"
    case fuchsRosenthal = "fuchs_rosenthal"

    public var displayName: String {
        switch self {
        case .neubauerImproved: return "Neubauer Improved (0.1 mm)"
        case .burker: return "Bürker (0.1 mm)"
        case .fuchsRosenthal: return "Fuchs-Rosenthal (0.2 mm)"
        }
    }

    public var depthMM: Double {
        self == .fuchsRosenthal ? 0.2 : 0.1
    }

    /// Multiplier converting average cells per 1×1 mm large square to cells/mL.
    public var volumeFactorPerML: Double {
        let volML = (1.0 * 1.0 * depthMM) / 1000.0
        return 1.0 / volML
    }
}

public enum GridMode: String, CaseIterable, Codable, Sendable {
    case singleSquare1mm = "single_square_1mm"
    case fullGrid3mm = "full_grid_3mm"
    case freeFOV = "free_fov"

    public var displayName: String {
        switch self {
        case .singleSquare1mm: return "1×1 mm Square (10×)"
        case .fullGrid3mm: return "3×3 mm Grid (4×)"
        case .freeFOV: return "Calibrated FOV"
        }
    }
}

public struct DetectionParams: Codable, Equatable, Sendable {
    public var minCellDiameterUm: Double
    public var maxCellDiameterUm: Double
    public var sensitivity: Double
    public var minCircularity: Double
    public var minSolidity: Double
    public var maxAspectRatio: Double
    public var splitClumps: Bool
    public var nmsIoUThreshold: Double

    public var blueHueMin: Double
    public var blueHueMax: Double
    public var minBlueSaturation: Double
    public var blueLabBThreshold: Double
    public var blueExcessThreshold: Double

    public var gridMode: GridMode
    public var chamberType: ChamberType
    public var dilutionFactor: Double
    public var enableGridSuppression: Bool
    public var manualPxPerMicron: Double?
    public var selectedSquares: [Int]
    public var maxProcessingDim: Int

    public var minFocusScore: Double
    public var maxGlareRatio: Double

    public init(
        minCellDiameterUm: Double = 6.0,
        maxCellDiameterUm: Double = 34.0,
        sensitivity: Double = 0.55,
        minCircularity: Double = 0.42,
        minSolidity: Double = 0.68,
        maxAspectRatio: Double = 2.1,
        splitClumps: Bool = true,
        nmsIoUThreshold: Double = 0.38,
        blueHueMin: Double = 188.0,
        blueHueMax: Double = 268.0,
        minBlueSaturation: Double = 0.12,
        blueLabBThreshold: Double = -4.5,
        blueExcessThreshold: Double = 0.035,
        gridMode: GridMode = .singleSquare1mm,
        chamberType: ChamberType = .neubauerImproved,
        dilutionFactor: Double = 2.0,
        enableGridSuppression: Bool = true,
        manualPxPerMicron: Double? = nil,
        selectedSquares: [Int] = [0, 2, 6, 8],
        maxProcessingDim: Int = 960,
        minFocusScore: Double = 25.0,
        maxGlareRatio: Double = 0.12
    ) {
        self.minCellDiameterUm = minCellDiameterUm
        self.maxCellDiameterUm = maxCellDiameterUm
        self.sensitivity = sensitivity
        self.minCircularity = minCircularity
        self.minSolidity = minSolidity
        self.maxAspectRatio = maxAspectRatio
        self.splitClumps = splitClumps
        self.nmsIoUThreshold = nmsIoUThreshold
        self.blueHueMin = blueHueMin
        self.blueHueMax = blueHueMax
        self.minBlueSaturation = minBlueSaturation
        self.blueLabBThreshold = blueLabBThreshold
        self.blueExcessThreshold = blueExcessThreshold
        self.gridMode = gridMode
        self.chamberType = chamberType
        self.dilutionFactor = dilutionFactor
        self.enableGridSuppression = enableGridSuppression
        self.manualPxPerMicron = manualPxPerMicron
        self.selectedSquares = selectedSquares
        self.maxProcessingDim = maxProcessingDim
        self.minFocusScore = minFocusScore
        self.maxGlareRatio = maxGlareRatio
    }

    public static let standard10x = DetectionParams()
    public static let full3x3 = DetectionParams(minCellDiameterUm: 8.0, maxCellDiameterUm: 36.0, gridMode: .fullGrid3mm)
    public static let smallCells = DetectionParams(minCellDiameterUm: 4.0, maxCellDiameterUm: 18.0, sensitivity: 0.62)
    public static let largeCells = DetectionParams(minCellDiameterUm: 12.0, maxCellDiameterUm: 48.0, sensitivity: 0.50)
}

public struct DetectedCell: Identifiable, Codable, Equatable, Sendable {
    public var id: Int
    public var x: Double
    public var y: Double
    public var radiusPx: Double
    public var diameterUm: Double
    public var areaPx: Double
    public var circularity: Double
    public var solidity: Double
    public var isLive: Bool
    public var confidence: Double
    public var hue: Double
    public var saturation: Double
    public var value: Double
    public var labL: Double
    public var labA: Double
    public var labB: Double
    public var coreContrast: Double
    public var wasClumpSplit: Bool
    public var squareIndex: Int?
    public var isIncluded: Bool
    public var isManual: Bool

    public var centroid: CGPoint { CGPoint(x: x, y: y) }

    public init(
        id: Int,
        x: Double,
        y: Double,
        radiusPx: Double,
        diameterUm: Double,
        areaPx: Double,
        circularity: Double,
        solidity: Double,
        isLive: Bool,
        confidence: Double,
        hue: Double = 0,
        saturation: Double = 0,
        value: Double = 0,
        labL: Double = 50,
        labA: Double = 0,
        labB: Double = 0,
        coreContrast: Double = 0,
        wasClumpSplit: Bool = false,
        squareIndex: Int? = nil,
        isIncluded: Bool = true,
        isManual: Bool = false
    ) {
        self.id = id
        self.x = x
        self.y = y
        self.radiusPx = radiusPx
        self.diameterUm = diameterUm
        self.areaPx = areaPx
        self.circularity = circularity
        self.solidity = solidity
        self.isLive = isLive
        self.confidence = confidence
        self.hue = hue
        self.saturation = saturation
        self.value = value
        self.labL = labL
        self.labA = labA
        self.labB = labB
        self.coreContrast = coreContrast
        self.wasClumpSplit = wasClumpSplit
        self.squareIndex = squareIndex
        self.isIncluded = isIncluded
        self.isManual = isManual
    }
}

public struct GridCalibration: Codable, Equatable, Sendable {
    public var pxPerMicron: Double
    public var gridMode: GridMode
    public var originX: Double
    public var originY: Double
    public var gridWidthPx: Double
    public var gridHeightPx: Double
    public var rotationDeg: Double
    public var autoDetected: Bool
    public var confidence: Double
    public var hLinePositions: [Double]
    public var vLinePositions: [Double]
    public var subSpacingPx: Double?
    public var largeSquarePx: Double

    public init(
        pxPerMicron: Double,
        gridMode: GridMode,
        originX: Double,
        originY: Double,
        gridWidthPx: Double,
        gridHeightPx: Double,
        rotationDeg: Double = 0,
        autoDetected: Bool = false,
        confidence: Double = 0,
        hLinePositions: [Double] = [],
        vLinePositions: [Double] = [],
        subSpacingPx: Double? = nil,
        largeSquarePx: Double = 0
    ) {
        self.pxPerMicron = pxPerMicron
        self.gridMode = gridMode
        self.originX = originX
        self.originY = originY
        self.gridWidthPx = gridWidthPx
        self.gridHeightPx = gridHeightPx
        self.rotationDeg = rotationDeg
        self.autoDetected = autoDetected
        self.confidence = confidence
        self.hLinePositions = hLinePositions
        self.vLinePositions = vLinePositions
        self.subSpacingPx = subSpacingPx
        self.largeSquarePx = largeSquarePx > 0 ? largeSquarePx : pxPerMicron * 1000.0
    }
}

public enum QCStatus: String, Codable, Sendable {
    case pass
    case warn
    case fail
}

public struct QualityMetrics: Codable, Equatable, Sendable {
    public let focusScore: Double
    public let glareRatio: Double
    public let illuminationUniformity: Double
    public let eyepieceVignetteDetected: Bool
    public let fovCoverageRatio: Double
    public let warnings: [String]
    public let status: QCStatus

    public init(
        focusScore: Double,
        glareRatio: Double,
        illuminationUniformity: Double,
        eyepieceVignetteDetected: Bool,
        fovCoverageRatio: Double,
        warnings: [String],
        status: QCStatus
    ) {
        self.focusScore = focusScore
        self.glareRatio = glareRatio
        self.illuminationUniformity = illuminationUniformity
        self.eyepieceVignetteDetected = eyepieceVignetteDetected
        self.fovCoverageRatio = fovCoverageRatio
        self.warnings = warnings
        self.status = status
    }
}

public struct SquareCount: Identifiable, Codable, Equatable, Sendable {
    public var id: Int { index }
    public let index: Int
    public let row: Int
    public let col: Int
    public let live: Int
    public let dead: Int
    public let total: Int
    public let selected: Bool
    public let isOutlier: Bool
}

public struct CountSummary: Codable, Equatable, Sendable {
    public let liveCount: Int
    public let deadCount: Int
    public let totalCount: Int
    public let includedLive: Int
    public let includedDead: Int
    public let includedTotal: Int
    public let viabilityPercent: Double
    public let meanPerLargeSquare: Double
    public let concentrationPerML: Double
    public let poissonCVPercent: Double
    public let concentrationCI95Low: Double
    public let concentrationCI95High: Double
    public let squaresCounted: Int
    public let dilutionFactor: Double
    public let chamberType: ChamberType
    public let gridMode: GridMode
    public let perSquare: [SquareCount]
    public let densityStatus: String
    public let warnings: [String]
}

public struct SeedingPlan: Codable, Equatable, Sendable {
    public let targetCellsPerWell: Double
    public let numWells: Int
    public let volumePerWellML: Double
    public let overagePercent: Double
    public let totalCellsNeeded: Double
    public let totalFinalVolumeML: Double
    public let cellSuspensionML: Double
    public let freshMediaML: Double
    public let feasible: Bool
    public let guidance: String
}

public struct AnalysisResult: Sendable {
    public let imageWidth: Int
    public let imageHeight: Int
    public var cells: [DetectedCell]
    public var calibration: GridCalibration
    public let quality: QualityMetrics
    public var summary: CountSummary
    public var params: DetectionParams
    public let timingsMs: [String: Double]
}
