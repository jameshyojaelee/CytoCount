import CoreGraphics
import Foundation

public enum ChamberType: String, CaseIterable, Codable, Sendable {
    case neubauerImproved = "neubauer_improved"
    case burker = "burker"
    case fuchsRosenthal = "fuchs_rosenthal"
    case burkerTurk = "burker_turk"
    case malassez = "malassez"
    case makler = "makler"
    case kova = "kova"
    case countess3 = "countess_3"

    public var displayName: String {
        switch self {
        case .neubauerImproved: return "Neubauer Improved (0.1 mm)"
        case .burker: return "Bürker (0.1 mm)"
        case .fuchsRosenthal: return "Fuchs-Rosenthal (0.2 mm)"
        case .burkerTurk: return "Bürker-Türk (0.1 mm)"
        case .malassez: return "Malassez (0.2 mm)"
        case .makler: return "Makler (0.01 mm)"
        case .kova: return "Kova Glasstic (0.1 mm)"
        case .countess3: return "Countess 3 Slide (0.1 mm)"
        }
    }

    /// Nominal chamber depth in millimetres.
    public var depthMm: Double {
        switch self {
        case .neubauerImproved, .burker, .burkerTurk, .kova, .countess3: return 0.1
        case .fuchsRosenthal, .malassez: return 0.2
        case .makler: return 0.01
        }
    }

    /// Earlier spelling of `depthMm`, kept for source compatibility.
    public var depthMM: Double { depthMm }

    /// Multiplier converting average cells per 1×1 mm large square to cells/mL at the nominal depth.
    public var volumeFactorPerML: Double {
        Self.volumeFactorPerML(depthMm: depthMm)
    }

    /// Multiplier converting average cells per mm² to cells/mL for a given depth (1 mL = 1000 mm³).
    public static func volumeFactorPerML(depthMm: Double) -> Double {
        1000.0 / depthMm
    }

    /// Spacing of the finest regular ruling in µm, shorter side first; nil for slides without rulings.
    /// Matches `ChamberSpec.ruling_um` in the Python engine. Bürker values are measured between the
    /// centers of the double lines.
    var rulingPitchUm: (short: Double, long: Double)? {
        switch self {
        case .neubauerImproved, .burker, .fuchsRosenthal, .burkerTurk: return (250, 250)
        case .malassez: return (200, 250)
        case .makler: return (100, 100)
        case .kova: return (1000.0 / 3.0, 1000.0 / 3.0)
        case .countess3: return nil
        }
    }

    /// True for chambers whose 200 µm squares are separated by pairs of lines 50 µm apart.
    var hasDoubleRuling: Bool { self == .burker || self == .burkerTurk }

    /// Scale to use for an unruled slide when none is entered.
    ///
    /// A Countess 3 capture has 2592 × 1944 px and covers 2.26 mm. Only a photo with that 4:3 shape is taken as resized.
    /// Any other shape is a crop, which keeps the scale of the instrument. Same rule as in the Python engine.
    func defaultPxPerMicron(width: Int, height: Int) -> Double? {
        guard self == .countess3, width > 0, height > 0 else { return nil }
        let native = 1.1481
        let long = Double(max(width, height)), short = Double(min(width, height))
        guard abs(long / short / (2592.0 / 1944.0) - 1) <= 0.01 else { return native }
        let ratio = long / 2592
        return native * (abs(ratio - 1) < 0.002 ? 1 : ratio)
    }
}

public enum GridMode: String, CaseIterable, Codable, Sendable {
    case singleSquare1mm = "single_square_1mm"
    case fullGrid3mm = "full_grid_3mm"
    case freeFOV = "free_fov"
    /// Central 1×1 mm Neubauer Improved square ruled into 5×5 squares of 0.2×0.2 mm.
    case center5x5Subsquares = "center_5x5_1mm"

    public var displayName: String {
        switch self {
        case .singleSquare1mm: return "1×1 mm Square (10×)"
        case .fullGrid3mm: return "3×3 mm Grid (4×)"
        case .freeFOV: return "Calibrated FOV"
        case .center5x5Subsquares: return "Center 5×5 (0.2 mm squares)"
        }
    }

    /// Counting squares along each side of the grid.
    public var squaresPerSide: Int {
        switch self {
        case .fullGrid3mm: return 3
        case .center5x5Subsquares: return 5
        case .singleSquare1mm, .freeFOV: return 1
        }
    }

    /// Side length of one counting square in µm.
    public var squareSideUm: Double {
        self == .center5x5Subsquares ? 200.0 : 1000.0
    }

    /// Area of one counting square in mm² (free FOV means are already normalized to 1 mm²).
    public var squareAreaMm2: Double {
        self == .center5x5Subsquares ? 0.04 : 1.0
    }

    /// Side length of the whole counting grid in µm.
    public var gridSpanUm: Double {
        Double(squaresPerSide) * squareSideUm
    }

    /// Conventional squares to count: four corners (3×3), or four corners plus center (5×5).
    public var defaultSelectedSquares: [Int] {
        self == .center5x5Subsquares ? [0, 4, 12, 20, 24] : [0, 2, 6, 8]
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
    /// Longest side in pixels used for analysis. See `effectiveMaxProcessingDim` for 3×3 grids.
    public var maxProcessingDim: Int
    /// Overrides the nominal chamber depth when it is a usable number (0.0001 to 100 mm); otherwise ignored.
    public var customDepthMm: Double?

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
        selectedSquares: [Int]? = nil,
        maxProcessingDim: Int = 1280,
        minFocusScore: Double = 25.0,
        maxGlareRatio: Double = 0.12,
        customDepthMm: Double? = nil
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
        self.selectedSquares = selectedSquares ?? gridMode.defaultSelectedSquares
        self.maxProcessingDim = maxProcessingDim
        self.minFocusScore = minFocusScore
        self.maxGlareRatio = maxGlareRatio
        self.customDepthMm = customDepthMm
    }

    /// Chamber depth used for concentration: a valid `customDepthMm`, else the chamber's nominal depth.
    public var effectiveDepthMm: Double {
        if let custom = customDepthMm, Self.usableDepthMm.contains(custom) { return custom }
        return chamberType.depthMm
    }

    /// Dilution used for concentration: `dilutionFactor`, or 1 if that is not a usable number.
    public var effectiveDilutionFactor: Double { hasUsableDilution ? dilutionFactor : 1 }

    var hasUsableDilution: Bool { Self.usableDilution.contains(dilutionFactor) }

    /// Far wider than any real chamber or dilution. Values beyond overflow the concentration, and `contains` is false
    /// for NaN.
    private static let usableDepthMm = 1e-4 ... 100.0
    private static let usableDilution = 1e-6 ... 1e9

    /// These parameters with every value that no analysis can run with replaced by its default. The dilution and the
    /// depth stay as they are, because the count reports them.
    func sanitized() -> DetectionParams {
        let base = DetectionParams()
        var out = self
        let usableDiameterUm = 1e-3 ... 5000.0
        if !usableDiameterUm.contains(minCellDiameterUm) { out.minCellDiameterUm = base.minCellDiameterUm }
        if !usableDiameterUm.contains(maxCellDiameterUm) || maxCellDiameterUm <= out.minCellDiameterUm {
            out.maxCellDiameterUm = max(base.maxCellDiameterUm, 2 * out.minCellDiameterUm)
        }
        out.sensitivity = sensitivity.isFinite ? max(0, min(1, sensitivity)) : base.sensitivity
        if let scale = manualPxPerMicron, !(1e-6 ... 1e6).contains(scale) { out.manualPxPerMicron = nil }
        out.maxProcessingDim = maxProcessingDim > 0 ? max(64, maxProcessingDim) : base.maxProcessingDim
        return out
    }

    /// Base working limit before the single-square eyepiece adjustment. A 3×3 grid spreads the same photo over nine times the area, so
    /// its cells need more pixels to be resolved. A limit set below the default is respected.
    public var effectiveMaxProcessingDim: Int {
        gridMode == .fullGrid3mm && maxProcessingDim >= 1280 ? max(maxProcessingDim, 2048) : maxProcessingDim
    }

    /// These parameters with the unruled-slide defaults filled in: a Countess 3 slide without an entered scale
    /// is counted over the whole photo at the instrument's scale.
    func resolved(imageWidth: Int, imageHeight: Int) -> DetectionParams {
        guard manualPxPerMicron == nil,
              let scale = chamberType.defaultPxPerMicron(width: imageWidth, height: imageHeight) else { return self }
        var out = self
        out.gridMode = .freeFOV
        out.manualPxPerMicron = scale
        return out
    }

    public static let standard10x = DetectionParams()
    public static let full3x3 = DetectionParams(minCellDiameterUm: 8.0, maxCellDiameterUm: 36.0, gridMode: .fullGrid3mm)
    public static let center5x5 = DetectionParams(gridMode: .center5x5Subsquares)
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
    /// Radius of the whole live cell, out to where its dark rim fades. `radiusPx` covers the bright core only.
    /// Nil for stained and hand-placed cells.
    public var outerRadiusPx: Double?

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
        isManual: Bool = false,
        outerRadiusPx: Double? = nil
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
        self.outerRadiusPx = outerRadiusPx
    }
}

public struct GridCalibration: Codable, Equatable, Sendable {
    public var pxPerMicron: Double
    public var gridMode: GridMode
    public var originX: Double
    public var originY: Double
    public var gridWidthPx: Double
    public var gridHeightPx: Double
    /// Counterclockwise tilt of the grid in the photo. `originX` and `originY` give the counting grid before it is
    /// turned by this angle about its own center; the same holds for the `subSquare…` lattice. Use `gridPoint` and
    /// `imagePoint` to convert. Line positions are in the straightened photo.
    public var rotationDeg: Double
    public var autoDetected: Bool
    public var confidence: Double
    public var hLinePositions: [Double]
    public var vLinePositions: [Double]
    public var subSpacingPx: Double?
    public var largeSquarePx: Double

    /// Squares covered less than this by the visible field are treated as clipped.
    public static let minCompleteCoverage = 0.92

    /// Visible fraction of the whole image (below 1 when an eyepiece edge darkens the corners).
    public var fovAreaFraction: Double
    /// True when the 1×1 mm square is cut off and complete small squares are counted instead.
    /// The `sub…` fields then describe that lattice in original image pixels; it may start outside the image.
    public var isPartialGrid: Bool
    public var subGridRows: Int
    public var subGridCols: Int
    public var subSquareAreaMm2: Double
    public var subSquareOriginX: Double
    public var subSquareOriginY: Double
    public var subSquareStepX: Double
    public var subSquareStepY: Double
    /// Visible fraction of each counting square, row-major. Empty means "not measured", read as fully visible.
    public var squareCoverages: [Double]
    /// True when no ruling was found and no scale was entered, so `pxPerMicron` is only a guess.
    public var scaleEstimated: Bool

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
        largeSquarePx: Double = 0,
        fovAreaFraction: Double = 1.0,
        isPartialGrid: Bool = false,
        subGridRows: Int = 0,
        subGridCols: Int = 0,
        subSquareAreaMm2: Double = 0.0,
        subSquareOriginX: Double = 0.0,
        subSquareOriginY: Double = 0.0,
        subSquareStepX: Double = 0.0,
        subSquareStepY: Double = 0.0,
        squareCoverages: [Double] = [],
        scaleEstimated: Bool = false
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
        self.fovAreaFraction = fovAreaFraction
        self.isPartialGrid = isPartialGrid
        self.subGridRows = subGridRows
        self.subGridCols = subGridCols
        self.subSquareAreaMm2 = subSquareAreaMm2
        self.subSquareOriginX = subSquareOriginX
        self.subSquareOriginY = subSquareOriginY
        self.subSquareStepX = subSquareStepX
        self.subSquareStepY = subSquareStepY
        self.squareCoverages = squareCoverages
        self.scaleEstimated = scaleEstimated
    }

    /// Center of the counting grid or, on a partial grid, of the lattice. The tilt turns the grid about this point.
    public var rotationCenter: (x: Double, y: Double) {
        isPartialGrid
            ? (
                subSquareOriginX + 0.5 * Double(subGridCols) * subSquareStepX,
                subSquareOriginY + 0.5 * Double(subGridRows) * subSquareStepY
            )
            : (originX + 0.5 * gridMode.gridSpanUm * pxPerMicron, originY + 0.5 * gridMode.gridSpanUm * pxPerMicron)
    }

    /// Position of a photo pixel relative to the untilted grid given by `originX`, `originY` or the lattice fields.
    public func gridPoint(imageX x: Double, y: Double) -> (x: Double, y: Double) { turned(x, y, by: rotationDeg) }

    /// Photo pixel for a position on the untilted grid, for drawing it. Inverse of `gridPoint`.
    public func imagePoint(gridX x: Double, y: Double) -> (x: Double, y: Double) { turned(x, y, by: -rotationDeg) }

    private func turned(_ x: Double, _ y: Double, by degrees: Double) -> (x: Double, y: Double) {
        guard degrees != 0 else { return (x, y) }
        let a = degrees * .pi / 180
        let center = rotationCenter
        let dx = x - center.x, dy = y - center.y
        return (center.x + cos(a) * dx - sin(a) * dy, center.y + sin(a) * dx + cos(a) * dy)
    }
}

extension GridCalibration {
    /// Decodes calibrations saved before the partial-grid fields existed as a full, unclipped grid.
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            pxPerMicron: try c.decode(Double.self, forKey: .pxPerMicron),
            gridMode: try c.decode(GridMode.self, forKey: .gridMode),
            originX: try c.decode(Double.self, forKey: .originX),
            originY: try c.decode(Double.self, forKey: .originY),
            gridWidthPx: try c.decode(Double.self, forKey: .gridWidthPx),
            gridHeightPx: try c.decode(Double.self, forKey: .gridHeightPx),
            rotationDeg: try c.decode(Double.self, forKey: .rotationDeg),
            autoDetected: try c.decode(Bool.self, forKey: .autoDetected),
            confidence: try c.decode(Double.self, forKey: .confidence),
            hLinePositions: try c.decode([Double].self, forKey: .hLinePositions),
            vLinePositions: try c.decode([Double].self, forKey: .vLinePositions),
            subSpacingPx: try c.decodeIfPresent(Double.self, forKey: .subSpacingPx),
            largeSquarePx: try c.decode(Double.self, forKey: .largeSquarePx),
            fovAreaFraction: try c.decodeIfPresent(Double.self, forKey: .fovAreaFraction) ?? 1.0,
            isPartialGrid: try c.decodeIfPresent(Bool.self, forKey: .isPartialGrid) ?? false,
            subGridRows: try c.decodeIfPresent(Int.self, forKey: .subGridRows) ?? 0,
            subGridCols: try c.decodeIfPresent(Int.self, forKey: .subGridCols) ?? 0,
            subSquareAreaMm2: try c.decodeIfPresent(Double.self, forKey: .subSquareAreaMm2) ?? 0.0,
            subSquareOriginX: try c.decodeIfPresent(Double.self, forKey: .subSquareOriginX) ?? 0.0,
            subSquareOriginY: try c.decodeIfPresent(Double.self, forKey: .subSquareOriginY) ?? 0.0,
            subSquareStepX: try c.decodeIfPresent(Double.self, forKey: .subSquareStepX) ?? 0.0,
            subSquareStepY: try c.decodeIfPresent(Double.self, forKey: .subSquareStepY) ?? 0.0,
            squareCoverages: try c.decodeIfPresent([Double].self, forKey: .squareCoverages) ?? [],
            scaleEstimated: try c.decodeIfPresent(Bool.self, forKey: .scaleEstimated) ?? false
        )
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
    /// True when the photo edge or eyepiece cuts off part of this square.
    public var isClipped: Bool = false
    /// Visible fraction of this square.
    public var fovCoverage: Double = 1.0
}

extension SquareCount {
    /// Decodes squares saved before clipping was recorded as fully visible.
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            index: try c.decode(Int.self, forKey: .index),
            row: try c.decode(Int.self, forKey: .row),
            col: try c.decode(Int.self, forKey: .col),
            live: try c.decode(Int.self, forKey: .live),
            dead: try c.decode(Int.self, forKey: .dead),
            total: try c.decode(Int.self, forKey: .total),
            selected: try c.decode(Bool.self, forKey: .selected),
            isOutlier: try c.decode(Bool.self, forKey: .isOutlier),
            isClipped: try c.decodeIfPresent(Bool.self, forKey: .isClipped) ?? false,
            fovCoverage: try c.decodeIfPresent(Double.self, forKey: .fovCoverage) ?? 1.0
        )
    }
}

public struct CountSummary: Codable, Equatable, Sendable {
    public let liveCount: Int
    public let deadCount: Int
    public let totalCount: Int
    public let includedLive: Int
    public let includedDead: Int
    public let includedTotal: Int
    public let viabilityPercent: Double
    /// Mean cells per counting square: 1 mm² squares, or 0.04 mm² squares in `center5x5Subsquares` mode.
    /// Partial grids and free FOV are normalized to 1 mm².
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
    /// False when live/dead cannot be judged (e.g. a grayscale photo); `viabilityPercent` is then meaningless.
    public var viabilityAvailable: Bool = true
    /// Area behind `concentrationPerML`: squares left out of the mean are not part of it.
    public var countedAreaMm2: Double = 1.0
    /// True when complete small squares were counted because the 1×1 mm square is cut off.
    public var isPartialGrid: Bool = false
    /// Squares in `perSquare` cut off by the photo edge or eyepiece, counted or not.
    public var clippedSquares: Int = 0
}

extension CountSummary {
    /// Decodes summaries saved before `viabilityAvailable` existed as `true`, and before partial grids
    /// existed as unclipped.
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            liveCount: try c.decode(Int.self, forKey: .liveCount),
            deadCount: try c.decode(Int.self, forKey: .deadCount),
            totalCount: try c.decode(Int.self, forKey: .totalCount),
            includedLive: try c.decode(Int.self, forKey: .includedLive),
            includedDead: try c.decode(Int.self, forKey: .includedDead),
            includedTotal: try c.decode(Int.self, forKey: .includedTotal),
            viabilityPercent: try c.decode(Double.self, forKey: .viabilityPercent),
            meanPerLargeSquare: try c.decode(Double.self, forKey: .meanPerLargeSquare),
            concentrationPerML: try c.decode(Double.self, forKey: .concentrationPerML),
            poissonCVPercent: try c.decode(Double.self, forKey: .poissonCVPercent),
            concentrationCI95Low: try c.decode(Double.self, forKey: .concentrationCI95Low),
            concentrationCI95High: try c.decode(Double.self, forKey: .concentrationCI95High),
            squaresCounted: try c.decode(Int.self, forKey: .squaresCounted),
            dilutionFactor: try c.decode(Double.self, forKey: .dilutionFactor),
            chamberType: try c.decode(ChamberType.self, forKey: .chamberType),
            gridMode: try c.decode(GridMode.self, forKey: .gridMode),
            perSquare: try c.decode([SquareCount].self, forKey: .perSquare),
            densityStatus: try c.decode(String.self, forKey: .densityStatus),
            warnings: try c.decode([String].self, forKey: .warnings),
            viabilityAvailable: try c.decodeIfPresent(Bool.self, forKey: .viabilityAvailable) ?? true,
            countedAreaMm2: try c.decodeIfPresent(Double.self, forKey: .countedAreaMm2) ?? 1.0,
            isPartialGrid: try c.decodeIfPresent(Bool.self, forKey: .isPartialGrid) ?? false,
            clippedSquares: try c.decodeIfPresent(Int.self, forKey: .clippedSquares) ?? 0
        )
    }
}

/// Several photos of the same sample pooled into one estimate.
public struct PooledReplicateSummary: Codable, Equatable, Sendable {
    public let replicateCount: Int
    /// Unweighted mean of the per-photo concentrations. Outliers are flagged, not removed.
    public let meanConcentrationPerML: Double
    /// Between-photo sample SD (n − 1); nil with fewer than two photos.
    public let sdConcentrationPerML: Double?
    /// 100 × SD / mean; nil without an SD or when the mean is 0.
    public let cvPercent: Double?
    /// 95% interval of the mean: Student t on the spread between photos, never narrower than Poisson counting error.
    public let concentrationCI95Low: Double
    public let concentrationCI95High: Double
    /// Included cells summed over all photos.
    public let pooledLive: Int
    public let pooledDead: Int
    public let pooledTotal: Int
    /// Σlive / Σ(live + dead) over photos with `viabilityAvailable` only; nil when those hold no cells.
    public let viabilityPercent: Double?
    /// True when at least one photo has a usable live/dead call.
    public let viabilityAvailable: Bool
    /// Positions in the input array flagged by the MAD test (needs at least four photos).
    public let outlierIndices: [Int]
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

    /// False when the photo has no color, so live and dead cells cannot be told apart.
    public var viabilityAvailable: Bool { summary.viabilityAvailable }
    /// True when the scale is only a guess; see `GridCalibration.scaleEstimated`.
    public var scaleEstimated: Bool { calibration.scaleEstimated }
}
