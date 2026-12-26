import CytoCountCore
import SwiftUI

private enum ReviewTool: String, CaseIterable, Identifiable {
    case toggle
    case inspect
    case addLive
    case addDead
    case lasso

    var id: String { rawValue }
    var label: String {
        switch self {
        case .toggle: return "Toggle"
        case .inspect: return "Why?"
        case .addLive: return "+ Live"
        case .addDead: return "+ Dead"
        case .lasso: return "Erase"
        }
    }
    var icon: String {
        switch self {
        case .toggle: return "hand.tap"
        case .inspect: return "questionmark.circle"
        case .addLive: return "plus.circle.fill"
        case .addDead: return "minus.circle.fill"
        case .lasso: return "scissors"
        }
    }

    /// Without a viability there is no live or dead to choose, only what to count.
    static func tools(for analysis: AnalysisResult) -> [ReviewTool] {
        analysis.showsViability ? allCases : [.inspect, .addLive, .lasso]
    }
}

struct ReviewView: View {
    @EnvironmentObject private var appState: AppState
    @EnvironmentObject private var theme: ThemeManager

    @State private var tool: ReviewTool = .toggle
    @State private var showGrid = true
    @State private var showDetections = true
    @State private var zoomScale: CGFloat = 1.0
    @State private var lastZoom: CGFloat = 1.0
    @State private var panOffset: CGSize = .zero
    @State private var lastPan: CGSize = .zero
    @State private var lassoPoints: [CGPoint] = []
    @State private var dragStartTime: Date?
    @State private var showResultsSheet = false
    @State private var showsCalibration = false
    @State private var inspectedCell: DetectedCell?

    /// Nil when the chosen tool does not apply to this result. Taps then do nothing until another one is chosen.
    private var activeTool: ReviewTool? {
        appState.analysis.flatMap { ReviewTool.tools(for: $0).contains(tool) ? tool : nil }
    }

    var body: some View {
        let p = theme.palette
        ZStack {
            p.background.ignoresSafeArea()

            if let image = appState.workingImage, let analysis = appState.analysis {
                VStack(spacing: 10) {
                    if let alert = analysis.alert {
                        QCAlertBanner(alert: alert) { showsCalibration = true }.padding(.horizontal, 12)
                    }

                    // Compact Live Metric Header Bar
                    HStack(spacing: 12) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(ScientificFormatter.concentration(analysis.summary.concentrationPerML))
                                .font(.system(.headline, design: .monospaced).weight(.bold))
                                .foregroundColor(p.textPrimary)
                            Text("\(analysis.countsNuclei ? "nuclei" : "cells")/mL · \(analysis.cvText) CV")
                                .font(.caption2)
                                .foregroundColor(p.textSecondary)
                        }
                        Spacer()
                        HStack(spacing: 10) {
                            if analysis.showsViability {
                                Label("\(analysis.summary.includedLive)", systemImage: "circle.fill")
                                    .font(.system(.subheadline, design: .monospaced).weight(.semibold))
                                    .foregroundColor(p.live)
                                Label("\(analysis.summary.includedDead)", systemImage: "circle.fill")
                                    .font(.system(.subheadline, design: .monospaced).weight(.semibold))
                                    .foregroundColor(p.dead)
                            }
                            Text(analysis.showsViability
                                ? analysis.viabilityText : "\(analysis.summary.includedTotal) \(analysis.countsNuclei ? "nuclei" : "cells")")
                                .font(.system(.subheadline, design: .monospaced).weight(.bold))
                                .padding(.horizontal, 8)
                                .padding(.vertical, 4)
                                .background(p.accent.opacity(0.16))
                                .foregroundColor(p.accent)
                                .clipShape(Capsule())
                        }
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                    .background(p.surface)
                    .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(p.border, lineWidth: 1))
                    .padding(.horizontal, 12)

                    // Pixel-Accurate Interactive Micrograph Canvas
                    GeometryReader { geo in
                        let fit = ImageBridge.aspectFitRect(imageSize: image.size, in: geo.size)
                        ZStack {
                            Image(uiImage: image)
                                .resizable()
                                .scaledToFit()
                                .frame(width: geo.size.width, height: geo.size.height)

                            Canvas { ctx, _ in
                                let scaleX = fit.width / max(image.size.width, 1)
                                let scaleY = fit.height / max(image.size.height, 1)

                                // Grid & Inclusion Boundary Overlay
                                if showGrid {
                                    let overlay = CountingOverlay(analysis: analysis)
                                    let toView = CGAffineTransform(translationX: fit.minX, y: fit.minY).scaledBy(x: scaleX, y: scaleY)
                                    func path(_ p: CGPath) -> Path { Path(p).applying(toView) }
                                    let lw = 1.6 / zoomScale

                                    // The small-square lattice may start outside the photo.
                                    var grid = ctx
                                    grid.clip(to: Path(fit.insetBy(dx: -lw, dy: -lw)))
                                    // Cut-off squares are dimmed; other uncounted squares get a thin outline.
                                    grid.fill(path(overlay.clipped), with: .color(.black.opacity(0.45)))
                                    grid.stroke(path(overlay.clipped), with: .color(.gray.opacity(0.6)), lineWidth: lw * 0.5)
                                    grid.stroke(path(overlay.uncounted), with: .color(.gray.opacity(0.6)), lineWidth: lw * 0.5)
                                    // Bottom & Right = Dashed Rose (Excluded)
                                    grid.stroke(
                                        path(overlay.excluded),
                                        with: .color(p.dead),
                                        style: StrokeStyle(lineWidth: lw, dash: [6 / zoomScale, 4 / zoomScale])
                                    )
                                    // Top & Left = Solid Green (Included)
                                    grid.stroke(path(overlay.included), with: .color(p.live), lineWidth: lw)
                                }

                                // Detections Overlay
                                if showDetections {
                                    let showsViability = analysis.showsViability
                                    for cell in analysis.cells {
                                        let vx = fit.minX + cell.x * scaleX
                                        let vy = fit.minY + cell.y * scaleY
                                        let vr = max(4.0, cell.radiusPx * scaleX)
                                        let rect = CGRect(x: vx - vr, y: vy - vr, width: vr * 2, height: vr * 2)
                                        let col: Color = !cell.isIncluded ? .gray : !showsViability ? .teal : cell.isLive ? p.live : p.dead
                                        ctx.stroke(Path(ellipseIn: rect), with: .color(col), lineWidth: 1.8 / zoomScale)
                                        let dot = CGRect(x: vx - 1.5 / zoomScale, y: vy - 1.5 / zoomScale, width: 3 / zoomScale, height: 3 / zoomScale)
                                        ctx.fill(Path(ellipseIn: dot), with: .color(col))
                                    }
                                }

                                // Active Lasso Path
                                if lassoPoints.count > 1 {
                                    var lp = Path()
                                    lp.move(to: lassoPoints[0])
                                    for pt in lassoPoints.dropFirst() { lp.addLine(to: pt) }
                                    lp.closeSubpath()
                                    ctx.fill(lp, with: .color(p.dead.opacity(0.18)))
                                    ctx.stroke(lp, with: .color(p.dead), style: StrokeStyle(lineWidth: 1.8 / zoomScale, dash: [5, 4]))
                                }
                            }
                            .allowsHitTesting(false)
                        }
                        .scaleEffect(zoomScale)
                        .offset(panOffset)
                        .contentShape(Rectangle())
                        .gesture(
                            MagnificationGesture()
                                .onChanged { val in zoomScale = max(1.0, min(6.0, lastZoom * val)) }
                                .onEnded { _ in
                                    lastZoom = zoomScale
                                    if zoomScale <= 1.02 {
                                        withAnimation(.spring()) { zoomScale = 1.0; lastZoom = 1.0; panOffset = .zero; lastPan = .zero }
                                    }
                                }
                        )
                        .simultaneousGesture(
                            DragGesture(minimumDistance: 0)
                                .onChanged { val in
                                    if dragStartTime == nil { dragStartTime = val.time }
                                    let localPt = unproject(val.location, containerSize: geo.size)
                                    if activeTool == .lasso {
                                        lassoPoints.append(localPt)
                                    } else if zoomScale > 1.05 && hypot(val.translation.width, val.translation.height) > 6 {
                                        panOffset = CGSize(width: lastPan.width + val.translation.width, height: lastPan.height + val.translation.height)
                                    }
                                }
                                .onEnded { val in
                                    let elapsed = dragStartTime.map { val.time.timeIntervalSince($0) } ?? 0
                                    dragStartTime = nil
                                    let dist = hypot(val.translation.width, val.translation.height)
                                    if activeTool == .lasso {
                                        handleLassoEnd(fit: fit, imageSize: image.size, analysis: analysis)
                                        lassoPoints.removeAll()
                                    } else if dist <= 8 {
                                        let localPt = unproject(val.location, containerSize: geo.size)
                                        // Taps on the black bars around the image are ignored.
                                        if let imgPt = ImageBridge.imagePoint(fromView: localPt, fit: fit, imageSize: image.size) {
                                            let pxPerPoint = image.size.width / max(fit.width, 1) / zoomScale
                                            if elapsed >= 0.45,
                                               let hit = ImageBridge.nearestCell(to: imgPt, in: analysis.cells, minRadiusPx: Self.hitRadiusPoints * pxPerPoint) {
                                                UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                                                inspectedCell = hit
                                            } else {
                                                handleTap(at: imgPt, hitRadiusPx: Self.hitRadiusPoints * pxPerPoint, analysis: analysis)
                                            }
                                        }
                                    } else {
                                        lastPan = panOffset
                                    }
                                }
                        )
                    }
                    .background(Color.black)
                    .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(p.border, lineWidth: 1))
                    .padding(.horizontal, 12)

                    // Floating Tactile Tool Dock
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            ForEach(ReviewTool.tools(for: analysis)) { item in
                                Button { tool = item } label: {
                                    Label(
                                        item == .addLive && !analysis.showsViability
                                            ? (analysis.countsNuclei ? "+ Nucleus" : "+ Cell") : item.label,
                                        systemImage: item.icon
                                    )
                                        .font(.caption.weight(.semibold))
                                        .padding(.horizontal, 11)
                                        .padding(.vertical, 8)
                                        .background(tool == item ? p.accent.opacity(0.2) : p.surface)
                                        .foregroundColor(tool == item ? p.accent : p.textPrimary)
                                        .clipShape(Capsule())
                                        .overlay(Capsule().stroke(tool == item ? p.accent : p.border, lineWidth: 1))
                                }
                            }

                            Button { appState.undo() } label: {
                                Image(systemName: "arrow.uturn.backward")
                                    .padding(9)
                                    .background(p.surface, in: Circle())
                                    .overlay(Circle().stroke(p.border, lineWidth: 1))
                            }
                            .disabled(!appState.canUndo)

                            Button { appState.redo() } label: {
                                Image(systemName: "arrow.uturn.forward")
                                    .padding(9)
                                    .background(p.surface, in: Circle())
                                    .overlay(Circle().stroke(p.border, lineWidth: 1))
                            }
                            .disabled(!appState.canRedo)

                            Button { showGrid.toggle() } label: {
                                Image(systemName: "square.grid.3x3")
                                    .padding(9)
                                    .background(showGrid ? p.accent.opacity(0.2) : p.surface, in: Circle())
                                    .foregroundColor(showGrid ? p.accent : p.textSecondary)
                            }
                        }
                        .padding(.horizontal, 12)
                    }

                    // Bottom Action Bar
                    HStack(spacing: 12) {
                        Button { appState.runAnalysis() } label: {
                            Label("Re-Analyze", systemImage: "arrow.clockwise")
                                .font(.subheadline.weight(.semibold))
                                .padding(.horizontal, 14)
                                .padding(.vertical, 12)
                                .background(p.surface)
                                .foregroundColor(p.textPrimary)
                                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                                .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(p.border, lineWidth: 1))
                        }

                        Button { showResultsSheet = true } label: {
                            Label("Results, Seeding & Export", systemImage: "chart.bar.doc.horizontal")
                                .font(.subheadline.weight(.bold))
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 12)
                                .background(p.accent)
                                .foregroundColor(p.accentContrast)
                                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                        }
                    }
                    .padding(.horizontal, 12)
                    .padding(.bottom, 8)
                }
            } else if appState.isAnalyzing {
                VStack(spacing: 14) {
                    ProgressView().scaleEffect(1.3)
                    Text("Analyzing hemocytometer micrograph…")
                        .font(.subheadline.weight(.medium))
                        .foregroundColor(p.textSecondary)
                }
            } else {
                VStack(spacing: 14) {
                    Image(systemName: "scope")
                        .font(.system(size: 42, weight: .light))
                        .foregroundColor(p.accent)
                    Text("No Micrograph Loaded")
                        .font(.headline)
                        .foregroundColor(p.textPrimary)
                    Text("Capture or import a slide from the Capture tab, or load a realistic demo slide to inspect the engine.")
                        .font(.subheadline)
                        .foregroundColor(p.textSecondary)
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, 36)
                    Button("Load 10× Demo Micrograph") {
                        appState.loadDemoSlide()
                    }
                    .buttonStyle(.borderedProminent)
                }
            }
        }
        .navigationTitle(appState.sampleName)
        .navigationBarTitleDisplayMode(.inline)
        .navigationDestination(isPresented: $showsCalibration) { CalibrateView() }
        .sheet(isPresented: $showResultsSheet) {
            NavigationStack {
                ResultsView()
            }
        }
        .sheet(item: $inspectedCell) { cell in
            if let analysis = appState.analysis {
                CellInspectorSheet(
                    cell: cell,
                    showsViability: analysis.showsViability,
                    scaleEstimated: analysis.calibration.scaleEstimated,
                    onFlip: {
                        appState.toggleCell(cell.id)
                        inspectedCell = nil
                    },
                    onDelete: {
                        appState.removeCells(ids: [cell.id])
                        inspectedCell = nil
                    }
                )
                .presentationDetents([.medium])
            }
        }
    }

    private func unproject(_ viewPoint: CGPoint, containerSize: CGSize) -> CGPoint {
        let cx = containerSize.width * 0.5
        let cy = containerSize.height * 0.5
        let x = (viewPoint.x - panOffset.width - cx) / zoomScale + cx
        let y = (viewPoint.y - panOffset.height - cy) / zoomScale + cy
        return CGPoint(x: x, y: y)
    }

    /// Half of the 44 pt minimum touch target.
    private static let hitRadiusPoints: CGFloat = 22

    private func handleTap(at imgPt: CGPoint, hitRadiusPx: CGFloat, analysis: AnalysisResult) {
        switch activeTool {
        case .toggle:
            if let hit = ImageBridge.nearestCell(to: imgPt, in: analysis.cells, minRadiusPx: hitRadiusPx) {
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                appState.toggleCell(hit.id)
            }
        case .inspect:
            if let hit = ImageBridge.nearestCell(to: imgPt, in: analysis.cells, minRadiusPx: hitRadiusPx) {
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                inspectedCell = hit
            }
        case .addLive:
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            appState.addCell(at: imgPt, isLive: true)
        case .addDead:
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            appState.addCell(at: imgPt, isLive: false)
        case .lasso:
            if let hit = ImageBridge.nearestCell(to: imgPt, in: analysis.cells, minRadiusPx: hitRadiusPx) {
                appState.removeCells(ids: [hit.id])
            }
        case nil:
            break
        }
    }

    private func handleLassoEnd(fit: CGRect, imageSize: CGSize, analysis: AnalysisResult) {
        guard lassoPoints.count >= 4 else { return }
        let sx = imageSize.width / max(fit.width, 1)
        let sy = imageSize.height / max(fit.height, 1)
        let poly = lassoPoints.map { CGPoint(x: ($0.x - fit.minX) * sx, y: ($0.y - fit.minY) * sy) }
        var path = Path()
        path.move(to: poly[0])
        for pt in poly.dropFirst() { path.addLine(to: pt) }
        path.closeSubpath()

        let ids = Set(analysis.cells.filter { path.contains($0.centroid) }.map(\.id))
        if !ids.isEmpty {
            UIImpactFeedbackGenerator(style: .medium).impactOccurred()
            appState.removeCells(ids: ids)
        }
    }
}

private struct CellInspectorSheet: View {
    @ObservedObject private var theme = ThemeManager.shared
    let cell: DetectedCell
    let showsViability: Bool
    let scaleEstimated: Bool
    let onFlip: () -> Void
    let onDelete: () -> Void

    var body: some View {
        let p = theme.palette
        NavigationStack {
            VStack(alignment: .leading, spacing: 14) {
                HStack {
                    Text("Cell #\(cell.id)")
                        .font(.headline.monospaced())
                    Spacer()
                    Text(!cell.isIncluded ? "Excluded" : !showsViability ? "Counted" : cell.isLive ? "Live" : "Dead (Trypan Blue)")
                        .font(.caption.weight(.bold))
                        .padding(.horizontal, 10)
                        .padding(.vertical, 4)
                        .background((!showsViability ? p.accent : cell.isLive ? p.live : p.dead).opacity(0.18))
                        .foregroundColor(!showsViability ? p.accent : cell.isLive ? p.live : p.dead)
                        .clipShape(Capsule())
                }

                VStack(spacing: 8) {
                    inspectorRow("Diameter", String(format: "%.1f µm%@", cell.diameterUm, scaleEstimated ? " (est)" : ""))
                    inspectorRow("Core contrast", String(format: "%+.3f", cell.coreContrast))
                    inspectorRow("CIE Lab b* (blueness)", String(format: "%.2f", cell.labB))
                    inspectorRow("Circularity / Solidity", String(format: "%.2f / %.2f", cell.circularity, cell.solidity))
                    inspectorRow("Confidence", String(format: "%.0f%%", cell.confidence * 100))
                    inspectorRow("Origin", cell.isManual ? "Manual edit" : cell.wasClumpSplit ? "Clump split" : "Single detection")
                }
                .padding(12)
                .background(p.surface)
                .clipShape(RoundedRectangle(cornerRadius: 12))
                .overlay(RoundedRectangle(cornerRadius: 12).stroke(p.border, lineWidth: 1))

                HStack(spacing: 12) {
                    if showsViability {
                        Button(action: onFlip) {
                            Label(cell.isLive ? "Flip to Dead" : "Flip to Live", systemImage: "arrow.triangle.2.circlepath")
                                .font(.subheadline.weight(.semibold))
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 11)
                                .background(p.accent)
                                .foregroundColor(p.accentContrast)
                                .clipShape(RoundedRectangle(cornerRadius: 10))
                        }
                    }
                    Button(role: .destructive, action: onDelete) {
                        Label("Delete", systemImage: "trash")
                            .font(.subheadline.weight(.semibold))
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 11)
                            .background(p.dead.opacity(0.18))
                            .foregroundColor(p.dead)
                            .clipShape(RoundedRectangle(cornerRadius: 10))
                    }
                }
                Spacer()
            }
            .padding()
            .background(p.background.ignoresSafeArea())
            .navigationTitle("Why was this called?")
            .navigationBarTitleDisplayMode(.inline)
        }
    }

    private func inspectorRow(_ label: String, _ value: String) -> some View {
        HStack {
            Text(label).font(.caption).foregroundColor(theme.palette.textSecondary)
            Spacer()
            Text(value).font(.system(.caption, design: .monospaced).weight(.semibold))
        }
    }
}
