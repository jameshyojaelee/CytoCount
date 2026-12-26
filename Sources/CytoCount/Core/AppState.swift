import CytoCountCore
import SwiftUI
import UIKit

public struct ReplicatePoolEntry: Identifiable, Equatable {
    public let id: UUID
    public let label: String
    public let summary: CountSummary
    public let showsViability: Bool

    public init(id: UUID = UUID(), label: String, summary: CountSummary, showsViability: Bool) {
        self.id = id
        self.label = label
        self.summary = summary
        self.showsViability = showsViability
    }
}

@MainActor
public final class AppState: ObservableObject {
    @Published public var selectedTab: Int = 0
    @Published public var sampleName: String = "HEK293-Passage"
    @Published public var capturedImage: UIImage?
    @Published public var workingImage: UIImage?
    @Published public var analysis: AnalysisResult?
    @Published public var isAnalyzing: Bool = false
    @Published public var errorMessage: String?

    /// Active multi-square replicate pool feeding directly into Plating, Resuspension & 10x Chromium calculators.
    @Published public var replicatePool: [ReplicatePoolEntry] = []
    @Published public var usePoolForCalculators: Bool = true

    /// Post-count non-destructive diameter gate bounds in µm (nil = open bound).
    @Published public var diameterGateMinUm: Double? = nil
    @Published public var diameterGateMaxUm: Double? = nil
    private var baseIncludedByID: [Int: Bool] = [:]

    public var pooledSummary: PooledReplicateSummary? {
        guard replicatePool.count >= 2 else { return nil }
        return CountingEngine.poolReplicates(replicatePool.map(\.summary))
    }

    public var activeConcentrationPerML: Double {
        if usePoolForCalculators, let pool = pooledSummary { return pool.meanConcentrationPerML }
        return analysis?.summary.concentrationPerML ?? 0
    }

    public var activeViabilityPercent: Double? {
        if usePoolForCalculators, let pool = pooledSummary { return pool.viabilityPercent }
        return analysis?.shownViabilityPercent
    }

    /// Warnings about the photo itself (focus, glare, viability...). Manual edits cannot change these.
    @Published private var photoWarnings: [String] = []

    /// Set by "Use anyway": shows pipetting volumes although the concentration is in doubt. Ends with the photo, and when an
    /// edit changes what is in doubt.
    @Published public var usesVolumesAnyway = false

    @Published private var undoStack: [[DetectedCell]] = []
    @Published private var redoStack: [[DetectedCell]] = []

    /// Only the newest request may publish a result, so an old photo's counts never land on a newer photo.
    private var analysisRequestID = 0
    private var currentAnalysisTask: Task<Void, Never>?
    /// Demo slides have their own scale, so the user's manual px/µm must not be applied to them.
    private var isDemoImage = false

    /// Count warnings for the current edits, followed by the photo warnings.
    public var currentWarnings: [String] { (analysis?.summary.warnings ?? []) + photoWarnings }

    public var canUndo: Bool { !undoStack.isEmpty }
    public var canRedo: Bool { !redoStack.isEmpty }

    public init() {
        Task {
            try? await StorageService.shared.setup()
        }
    }

    public func setCapturedImage(_ image: UIImage, name: String? = nil) {
        cancelAnalysis()
        let normalized = ImageBridge.normalizedUp(image)
        capturedImage = normalized
        workingImage = normalized
        isDemoImage = false
        errorMessage = nil
        if let name { sampleName = name }
        clearAnalysis()
    }

    public func loadDemoSlide(seed: UInt64 = 202, name: String = "Demo-10x-Eyepiece", numLive: Int = 28, numDead: Int = 8, clumps: Int = 3) {
        let requestID = beginAnalysis()
        var params = SettingsStore.shared.makeDetectionParams()
        params.manualPxPerMicron = nil

        currentAnalysisTask = Task.detached(priority: .userInitiated) { [params] in
            let slide = SyntheticMicrograph.generate(
                width: 720, height: 720,
                numLive: numLive, numDead: numDead, clumpPairs: clumps,
                eyepieceVignette: true, seed: seed
            )
            guard !Task.isCancelled else { return }
            let uiImg = ImageBridge.toUIImage(slide.buffer)
            let result = CellDetector.analyze(image: slide.buffer, params: params)
            await MainActor.run {
                guard self.analysisRequestID == requestID else { return }
                self.capturedImage = uiImg
                self.workingImage = uiImg
                self.isDemoImage = true
                self.sampleName = name
                self.finishAnalysis(result, enteredScale: params.manualPxPerMicron)
                self.selectedTab = 1
            }
        }
    }

    /// Analyzes `image`, or re-analyzes the current photo when nil.
    public func runAnalysis(on image: UIImage? = nil) {
        guard let target = image ?? workingImage ?? capturedImage else { return }
        let requestID = beginAnalysis()
        let normalized = ImageBridge.normalizedUp(target)

        var params = SettingsStore.shared.makeDetectionParams()
        if isDemoImage { params.manualPxPerMicron = nil }
        if image == nil, let previous = analysis, Self.canReuseSelection(from: previous, for: params) {
            params.selectedSquares = previous.params.selectedSquares
        }
        // The old cells do not belong to a new (e.g. perspective-corrected) image.
        if image != nil { clearAnalysis() }
        workingImage = normalized

        currentAnalysisTask = Task.detached(priority: .userInitiated) { [params] in
            guard !Task.isCancelled else { return }
            guard let buffer = ImageBridge.toRGBBuffer(normalized) else {
                await MainActor.run {
                    guard self.analysisRequestID == requestID else { return }
                    self.errorMessage = "Could not decode this image. Try another photo."
                    self.isAnalyzing = false
                }
                return
            }
            guard !Task.isCancelled else { return }
            let result = CellDetector.analyze(image: buffer, params: params)
            await MainActor.run {
                guard self.analysisRequestID == requestID else { return }
                self.finishAnalysis(result, enteredScale: params.manualPxPerMicron)
            }
        }
    }

    private func cancelAnalysis() {
        currentAnalysisTask?.cancel()
        currentAnalysisTask = nil
        analysisRequestID += 1
        isAnalyzing = false
    }

    private func beginAnalysis() -> Int {
        cancelAnalysis()
        isAnalyzing = true
        errorMessage = nil
        return analysisRequestID
    }

    private func clearAnalysis() {
        analysis = nil
        usesVolumesAnyway = false
        photoWarnings = []
        diameterGateMinUm = nil
        diameterGateMaxUm = nil
        baseIncludedByID.removeAll()
        undoStack.removeAll()
        redoStack.removeAll()
    }

    private func finishAnalysis(_ result: AnalysisResult, enteredScale: Double?) {
        var recount = result
        // The engine fills in a default scale for some chambers; keep telling it apart from one the user entered.
        recount.params.manualPxPerMicron = enteredScale
        // The dilution may have been changed on the results screen while this analysis ran.
        recount.params.dilutionFactor = SettingsStore.shared.dilutionFactor
        // Whatever a recount of the same cells does not report comes from the photo, not from the count.
        recompute(&recount)
        var seen = Set(recount.summary.warnings)
        photoWarnings = (result.summary.warnings + result.quality.warnings).filter { seen.insert($0).inserted }
        usesVolumesAnyway = false
        diameterGateMinUm = nil
        diameterGateMaxUm = nil
        baseIncludedByID = Dictionary(uniqueKeysWithValues: recount.cells.map { ($0.id, $0.isIncluded) })
        analysis = recount
        undoStack.removeAll()
        redoStack.removeAll()
        currentAnalysisTask = nil
        isAnalyzing = false
    }

    /// Square indices only mean the same thing while the grid layout is unchanged.
    private static func canReuseSelection(from previous: AnalysisResult, for params: DetectionParams) -> Bool {
        guard previous.params.gridMode == params.gridMode else { return false }
        // The small-square lattice of a cut-off grid also depends on scale and chamber ruling.
        return !previous.summary.isPartialGrid
            || (previous.params.manualPxPerMicron == params.manualPxPerMicron
                && previous.params.chamberType == params.chamberType)
    }

    // MARK: - Interactive Cell Edits (always keep AnalysisResult & Summary in 100% sync!)

    private func pushUndo() {
        guard let cells = analysis?.cells else { return }
        undoStack.append(cells)
        if undoStack.count > 40 { undoStack.removeFirst() }
        redoStack.removeAll()
    }

    public func toggleCell(_ id: Int) {
        guard var current = analysis, !current.params.countsStainedAsTarget,
              let idx = current.cells.firstIndex(where: { $0.id == id }) else { return }
        pushUndo()
        current.cells[idx].isLive.toggle()
        current.cells[idx].isManual = true
        recompute(&current)
        analysis = current
    }

    public func addCell(at point: CGPoint, isLive: Bool) {
        guard var current = analysis else { return }
        pushUndo()
        let nextID = (current.cells.map(\.id).max() ?? 0) + 1
        let r = max(5.5, 7.0 * current.calibration.pxPerMicron)
        let diamUm = (2.0 * r) / max(current.calibration.pxPerMicron, 1e-6)
        current.cells.append(
            DetectedCell(
                id: nextID,
                x: Double(point.x),
                y: Double(point.y),
                radiusPx: r,
                diameterUm: diamUm,
                areaPx: .pi * r * r,
                circularity: 1.0,
                solidity: 1.0,
                isLive: isLive || current.params.countsStainedAsTarget, // no nucleus is dead
                confidence: 1.0,
                isManual: true
            )
        )
        recompute(&current)
        analysis = current
    }

    public func removeCells(ids: Set<Int>) {
        guard !ids.isEmpty, var current = analysis else { return }
        pushUndo()
        current.cells.removeAll { ids.contains($0.id) }
        recompute(&current)
        analysis = current
    }

    public func undo() {
        guard let prev = undoStack.popLast(), var current = analysis else { return }
        redoStack.append(current.cells)
        current.cells = prev
        recompute(&current)
        analysis = current
    }

    public func redo() {
        guard let next = redoStack.popLast(), var current = analysis else { return }
        undoStack.append(current.cells)
        current.cells = next
        recompute(&current)
        analysis = current
    }

    public func updateDilution(_ dilution: Double) {
        guard var current = analysis, dilution.isFinite, dilution > 0 else { return }
        SettingsStore.shared.dilutionFactor = dilution
        current.params.dilutionFactor = dilution
        recompute(&current)
        analysis = current
    }

    public func toggleSquare(_ index: Int) {
        guard var current = analysis else { return }
        // Start from the squares actually counted: the engine may have replaced the requested list
        // (e.g. squares cut off by the photo edge).
        var sel = current.summary.perSquare.filter(\.selected).map(\.index)
        if let pos = sel.firstIndex(of: index) {
            if sel.count > 1 { sel.remove(at: pos) }
        } else {
            sel.append(index)
            sel.sort()
        }
        current.params.selectedSquares = sel
        recompute(&current)
        analysis = current
    }

    // MARK: - Replicate Pool & Non-Destructive Diameter Gate

    public func addCurrentToPool() {
        guard let current = analysis else { return }
        let idx = replicatePool.count + 1
        let label = "\(sampleName) #\(idx)"
        replicatePool.append(
            ReplicatePoolEntry(label: label, summary: current.summary, showsViability: current.showsViability)
        )
    }

    public func removePoolEntry(id: UUID) {
        replicatePool.removeAll { $0.id == id }
    }

    public func clearPool() {
        replicatePool.removeAll()
    }

    public func applyDiameterGate(minUm: Double?, maxUm: Double?) {
        guard var current = analysis else { return }
        if baseIncludedByID.isEmpty {
            baseIncludedByID = Dictionary(uniqueKeysWithValues: current.cells.map { ($0.id, $0.isIncluded) })
        }
        diameterGateMinUm = minUm
        diameterGateMaxUm = maxUm
        recompute(&current)
        analysis = current
    }

    public func resetDiameterGate() {
        applyDiameterGate(minUm: nil, maxUm: nil)
    }

    private func recompute(_ current: inout AnalysisResult) {
        let doubts = current.verdicts.filter(\.withholdsVolumes)
        // Also takes into account what the photo showed besides the cells, such as crowding.
        current.recount()
        // Snapshot grid-included flags and apply optional post-count diameter gate non-destructively.
        for cell in current.cells where baseIncludedByID[cell.id] == nil {
            baseIncludedByID[cell.id] = cell.isIncluded
        }
        if diameterGateMinUm != nil || diameterGateMaxUm != nil {
            var filteredCells = current.cells
            for i in filteredCells.indices {
                let gridIn = filteredCells[i].isIncluded
                let d = filteredCells[i].diameterUm
                let passMin = diameterGateMinUm.map { d >= $0 - 1e-9 } ?? true
                let passMax = diameterGateMaxUm.map { d <= $0 + 1e-9 } ?? true
                filteredCells[i].isIncluded = gridIn && passMin && passMax
            }
            let gatedOnly = filteredCells.filter(\.isIncluded)
            var gated = current
            gated.cells = gatedOnly
            gated.recount()
            current.cells = filteredCells
            current.summary = gated.summary
        }
        if current.verdicts.filter(\.withholdsVolumes) != doubts { usesVolumesAnyway = false }
    }
}
