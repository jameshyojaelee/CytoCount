import CytoCountCore
import SwiftUI

@MainActor
public final class SettingsStore: ObservableObject {
    public static let shared = SettingsStore()

    @AppStorage("cytocount.chamberType") public var chamberTypeRaw: String = ChamberType.neubauerImproved.rawValue {
        didSet {
            // A depth measured for one chamber would silently give wrong concentrations for another.
            if chamberTypeRaw != oldValue { customDepthMm = nil }
            objectWillChange.send()
        }
    }
    @AppStorage("cytocount.gridMode") public var gridModeRaw: String = GridMode.singleSquare1mm.rawValue {
        didSet { objectWillChange.send() }
    }
    @AppStorage("cytocount.dilutionFactor") public var dilutionFactor: Double = 2.0 {
        didSet { objectWillChange.send() }
    }
    @AppStorage("cytocount.minDiamUm") public var minCellDiameterUm: Double = 6.0 {
        didSet { objectWillChange.send() }
    }
    @AppStorage("cytocount.maxDiamUm") public var maxCellDiameterUm: Double = 34.0 {
        didSet { objectWillChange.send() }
    }
    @AppStorage("cytocount.sensitivity") public var sensitivity: Double = 0.55 {
        didSet { objectWillChange.send() }
    }
    @AppStorage("cytocount.blueLabB") public var blueLabBThreshold: Double = -4.5 {
        didSet { objectWillChange.send() }
    }
    @AppStorage("cytocount.splitClumps") public var splitClumps: Bool = true {
        didSet { objectWillChange.send() }
    }
    @AppStorage("cytocount.gridSuppress") public var enableGridSuppression: Bool = true {
        didSet { objectWillChange.send() }
    }
    /// 0 means "not set". Use `manualPxPerMicron`.
    @AppStorage("cytocount.pxPerMicron") private var pxPerMicronRaw: Double = 0 {
        didSet { objectWillChange.send() }
    }
    /// 0 means "not set". Use `customDepthMm`.
    @AppStorage("cytocount.customDepthMm") private var customDepthRaw: Double = 0 {
        didSet { objectWillChange.send() }
    }
    @AppStorage("cytocount.project") public var defaultProject: String = "" {
        didSet { objectWillChange.send() }
    }
    @AppStorage("cytocount.operator") public var defaultOperator: String = "" {
        didSet { objectWillChange.send() }
    }

    public var chamberType: ChamberType {
        get { ChamberType(rawValue: chamberTypeRaw) ?? .neubauerImproved }
        set { chamberTypeRaw = newValue.rawValue }
    }

    public var gridMode: GridMode {
        get { GridMode(rawValue: gridModeRaw) ?? .singleSquare1mm }
        set { gridModeRaw = newValue.rawValue }
    }

    /// Image scale in pixels of the original photo per µm; nil detects it from the grid lines.
    public var manualPxPerMicron: Double? {
        get { pxPerMicronRaw > 0 ? pxPerMicronRaw : nil }
        set { pxPerMicronRaw = newValue ?? 0 }
    }

    /// Chamber depth in mm; nil uses the nominal depth of the selected chamber.
    public var customDepthMm: Double? {
        get { customDepthRaw > 0 ? customDepthRaw : nil }
        set { customDepthRaw = newValue ?? 0 }
    }

    /// - Parameter selectedSquares: Squares to count; nil uses the default squares of the current grid mode.
    public func makeDetectionParams(selectedSquares: [Int]? = nil) -> DetectionParams {
        DetectionParams(
            minCellDiameterUm: minCellDiameterUm,
            maxCellDiameterUm: maxCellDiameterUm,
            sensitivity: sensitivity,
            splitClumps: splitClumps,
            blueLabBThreshold: blueLabBThreshold,
            gridMode: gridMode,
            chamberType: chamberType,
            dilutionFactor: dilutionFactor,
            enableGridSuppression: enableGridSuppression,
            manualPxPerMicron: manualPxPerMicron,
            selectedSquares: selectedSquares,
            customDepthMm: customDepthMm
        )
    }

    /// Applies the cell size range and sensitivity of a preset. The chamber is never changed; the grid mode
    /// is changed only when the preset is offered as a field-of-view choice (`includingGridMode`).
    public func applyPreset(_ preset: DetectionParams, includingGridMode: Bool = false) {
        minCellDiameterUm = preset.minCellDiameterUm
        maxCellDiameterUm = preset.maxCellDiameterUm
        sensitivity = preset.sensitivity
        if includingGridMode { gridMode = preset.gridMode }
    }

    public func resetDefaults() {
        let defaults = DetectionParams.standard10x
        applyPreset(defaults, includingGridMode: true)
        chamberType = defaults.chamberType
        splitClumps = defaults.splitClumps
        enableGridSuppression = defaults.enableGridSuppression
        dilutionFactor = defaults.dilutionFactor
        blueLabBThreshold = defaults.blueLabBThreshold
        manualPxPerMicron = nil
        customDepthMm = nil
    }
}
