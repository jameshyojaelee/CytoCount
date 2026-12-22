import CytoCountCore
import SwiftUI

private enum ReviewTool: String, CaseIterable, Identifiable {
    case toggle
    case addLive
    case addDead
    case lasso

    var id: String { rawValue }
    var label: String {
        switch self {
        case .toggle: return "Toggle"
        case .addLive: return "+ Live"
        case .addDead: return "+ Dead"
        case .lasso: return "Erase"
        }
    }
    var icon: String {
        switch self {
        case .toggle: return "hand.tap"
        case .addLive: return "plus.circle.fill"
        case .addDead: return "minus.circle.fill"
        case .lasso: return "scissors"
        }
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
    @State private var showResultsSheet = false

    var body: some View {
        let p = theme.palette
        ZStack {
            p.background.ignoresSafeArea()

            if let image = appState.workingImage, let analysis = appState.analysis {
                VStack(spacing: 10) {
                    // Compact Live Metric Header Bar
                    HStack(spacing: 12) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(ScientificFormatter.concentration(analysis.summary.concentrationPerML))
                                .font(.system(.headline, design: .monospaced).weight(.bold))
                                .foregroundColor(p.textPrimary)
                            Text("cells/mL · ±\(String(format: "%.1f%%", analysis.summary.poissonCVPercent)) CV")
                                .font(.caption2)
                                .foregroundColor(p.textSecondary)
                        }
                        Spacer()
                        HStack(spacing: 10) {
                            Label("\(analysis.summary.includedLive)", systemImage: "circle.fill")
                                .font(.system(.subheadline, design: .monospaced).weight(.semibold))
                                .foregroundColor(p.live)
                            Label("\(analysis.summary.includedDead)", systemImage: "circle.fill")
                                .font(.system(.subheadline, design: .monospaced).weight(.semibold))
                                .foregroundColor(p.dead)
                            Text(String(format: "%.1f%%", analysis.summary.viabilityPercent))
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
                                if showGrid && analysis.calibration.gridMode != .freeFOV {
                                    let cal = analysis.calibration
                                    let gx = fit.minX + cal.originX * scaleX
                                    let gy = fit.minY + cal.originY * scaleY
                                    let gw = cal.gridWidthPx * scaleX
                                    let gh = cal.gridHeightPx * scaleY

                                    // Top & Left = Solid Green (Included)
                                    var incPath = Path()
                                    incPath.move(to: CGPoint(x: gx, y: gy + gh))
                                    incPath.addLine(to: CGPoint(x: gx, y: gy))
                                    incPath.addLine(to: CGPoint(x: gx + gw, y: gy))
                                    ctx.stroke(incPath, with: .color(p.live), lineWidth: 1.6 / zoomScale)

                                    // Bottom & Right = Dashed Rose (Excluded)
                                    var excPath = Path()
                                    excPath.move(to: CGPoint(x: gx + gw, y: gy))
                                    excPath.addLine(to: CGPoint(x: gx + gw, y: gy + gh))
                                    excPath.addLine(to: CGPoint(x: gx, y: gy + gh))
                                    ctx.stroke(
                                        excPath,
                                        with: .color(p.dead),
                                        style: StrokeStyle(lineWidth: 1.6 / zoomScale, dash: [6 / zoomScale, 4 / zoomScale])
                                    )
                                }

                                // Detections Overlay
                                if showDetections {
                                    for cell in analysis.cells {
                                        let vx = fit.minX + cell.x * scaleX
                                        let vy = fit.minY + cell.y * scaleY
                                        let vr = max(4.0, cell.radiusPx * scaleX)
                                        let rect = CGRect(x: vx - vr, y: vy - vr, width: vr * 2, height: vr * 2)
                                        let col: Color = !cell.isIncluded ? .gray : (cell.isLive ? p.live : p.dead)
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
                                    let localPt = unproject(val.location, containerSize: geo.size)
                                    if tool == .lasso {
                                        lassoPoints.append(localPt)
                                    } else if zoomScale > 1.05 && hypot(val.translation.width, val.translation.height) > 6 {
                                        panOffset = CGSize(width: lastPan.width + val.translation.width, height: lastPan.height + val.translation.height)
                                    }
                                }
                                .onEnded { val in
                                    let dist = hypot(val.translation.width, val.translation.height)
                                    if tool == .lasso {
                                        handleLassoEnd(fit: fit, imageSize: image.size, analysis: analysis)
                                        lassoPoints.removeAll()
                                    } else if dist <= 8 {
                                        let localPt = unproject(val.location, containerSize: geo.size)
                                        let imgPt = CGPoint(
                                            x: (localPt.x - fit.minX) * (image.size.width / max(fit.width, 1)),
                                            y: (localPt.y - fit.minY) * (image.size.height / max(fit.height, 1))
                                        )
                                        handleTap(at: imgPt, analysis: analysis)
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
                            ForEach(ReviewTool.allCases) { item in
                                Button { tool = item } label: {
                                    Label(item.label, systemImage: item.icon)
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
        .sheet(isPresented: $showResultsSheet) {
            NavigationStack {
                ResultsView()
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

    private func handleTap(at imgPt: CGPoint, analysis: AnalysisResult) {
        switch tool {
        case .toggle:
            if let hit = nearestCell(to: imgPt, in: analysis.cells) {
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                appState.toggleCell(hit.id)
            }
        case .addLive:
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            appState.addCell(at: imgPt, isLive: true)
        case .addDead:
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            appState.addCell(at: imgPt, isLive: false)
        case .lasso:
            if let hit = nearestCell(to: imgPt, in: analysis.cells) {
                appState.removeCells(ids: [hit.id])
            }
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

    private func nearestCell(to pt: CGPoint, in cells: [DetectedCell]) -> DetectedCell? {
        var best: DetectedCell?
        var bestD = Double.infinity
        for c in cells {
            let d = hypot(Double(pt.x) - c.x, Double(pt.y) - c.y)
            let thresh = max(14.0, c.radiusPx * 1.45)
            if d <= thresh && d < bestD {
                bestD = d
                best = c
            }
        }
        return best
    }
}
