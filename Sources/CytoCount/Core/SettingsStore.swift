import CytoCountCore
import SwiftUI

@MainActor
public final class SettingsStore: ObservableObject {
    public static let shared = SettingsStore()

    @AppStorage("cytocount.chamberType") public var chamberTypeRaw: String = ChamberType.neubauerImproved.rawValue {
        didSet { objectWillChange.send() }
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

    public func makeDetectionParams(selectedSquares: [Int] = [0, 2, 6, 8]) -> DetectionParams {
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
            selectedSquares: selectedSquares
        )
    }

    public func applyPreset(_ preset: DetectionParams) {
        minCellDiameterUm = preset.minCellDiameterUm
        maxCellDiameterUm = preset.maxCellDiameterUm
        sensitivity = preset.sensitivity
        gridMode = preset.gridMode
        chamberType = preset.chamberType
        splitClumps = preset.splitClumps
        enableGridSuppression = preset.enableGridSuppression
    }

    public func resetDefaults() {
        applyPreset(.standard10x)
        dilutionFactor = 2.0
        blueLabBThreshold = -4.5
    }
}
