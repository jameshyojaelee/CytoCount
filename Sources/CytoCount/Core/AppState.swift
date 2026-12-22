import CytoCountCore
import SwiftUI
import UIKit

@MainActor
public final class AppState: ObservableObject {
    @Published public var selectedTab: Int = 0
    @Published public var sampleName: String = "HEK293-Passage"
    @Published public var capturedImage: UIImage?
    @Published public var workingImage: UIImage?
    @Published public var analysis: AnalysisResult?
    @Published public var isAnalyzing: Bool = false
    @Published public var errorMessage: String?

    @Published private var undoStack: [[DetectedCell]] = []
    @Published private var redoStack: [[DetectedCell]] = []

    public var canUndo: Bool { !undoStack.isEmpty }
    public var canRedo: Bool { !redoStack.isEmpty }

    public init() {
        Task {
            try? await StorageService.shared.setup()
        }
    }

    public func setCapturedImage(_ image: UIImage, name: String? = nil) {
        let normalized = ImageBridge.normalizedUp(image)
        capturedImage = normalized
        workingImage = normalized
        if let name { sampleName = name }
        analysis = nil
        undoStack.removeAll()
        redoStack.removeAll()
    }

    public func loadDemoSlide(seed: UInt64 = 202, name: String = "Demo-10x-Eyepiece", numLive: Int = 28, numDead: Int = 8, clumps: Int = 3) {
        isAnalyzing = true
        Task.detached(priority: .userInitiated) {
            let slide = SyntheticMicrograph.generate(
                width: 720, height: 720,
                numLive: numLive, numDead: numDead, clumpPairs: clumps,
                eyepieceVignette: true, seed: seed
            )
            let uiImg = ImageBridge.toUIImage(slide.buffer)
            let params = await MainActor.run { SettingsStore.shared.makeDetectionParams() }
            let result = CellDetector.analyze(image: slide.buffer, params: params)
            await MainActor.run {
                self.capturedImage = uiImg
                self.workingImage = uiImg
                self.sampleName = name
                self.analysis = result
                self.undoStack.removeAll()
                self.redoStack.removeAll()
                self.isAnalyzing = false
                self.selectedTab = 1
            }
        }
    }

    public func runAnalysis(on image: UIImage? = nil) {
        guard let target = image ?? workingImage ?? capturedImage else { return }
        let normalized = ImageBridge.normalizedUp(target)
        workingImage = normalized
        isAnalyzing = true
        errorMessage = nil

        let params = SettingsStore.shared.makeDetectionParams(
            selectedSquares: analysis?.params.selectedSquares ?? [0, 2, 6, 8]
        )

        Task.detached(priority: .userInitiated) {
            guard let buffer = ImageBridge.toRGBBuffer(normalized) else {
                await MainActor.run {
                    self.errorMessage = "Could not decode image buffer."
                    self.isAnalyzing = false
                }
                return
            }
            let result = CellDetector.analyze(image: buffer, params: params)
            await MainActor.run {
                self.analysis = result
                self.undoStack.removeAll()
                self.redoStack.removeAll()
                self.isAnalyzing = false
            }
        }
    }

    // MARK: - Interactive Cell Edits (always keep AnalysisResult & Summary in 100% sync!)

    private func pushUndo() {
        guard let cells = analysis?.cells else { return }
        undoStack.append(cells)
        if undoStack.count > 40 { undoStack.removeFirst() }
        redoStack.removeAll()
    }

    public func toggleCell(_ id: Int) {
        guard var current = analysis,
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
                isLive: isLive,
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
        guard var current = analysis, dilution > 0 else { return }
        SettingsStore.shared.dilutionFactor = dilution
        current.params.dilutionFactor = dilution
        recompute(&current)
        analysis = current
    }

    public func toggleSquare(_ index: Int) {
        guard var current = analysis else { return }
        var sel = current.params.selectedSquares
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

    private func recompute(_ current: inout AnalysisResult) {
        var cells = current.cells
        let summary = CountingEngine.summarize(
            cells: &cells,
            calibration: current.calibration,
            params: current.params,
            imageSize: (current.imageWidth, current.imageHeight)
        )
        current.cells = cells
        current.summary = summary
    }
}
