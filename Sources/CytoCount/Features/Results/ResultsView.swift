import CytoCountCore
import SwiftUI
import UIKit

struct ResultsView: View {
    @EnvironmentObject private var appState: AppState
    @EnvironmentObject private var theme: ThemeManager
    @EnvironmentObject private var settings: SettingsStore
    @Environment(\.dismiss) private var dismiss

    @State private var project: String = ""
    @State private var operatorName: String = ""
    @State private var notes: String = ""
    @State private var savedToast = false
    @State private var isSaving = false
    @State private var isExporting = false
    @State private var actionError: String?

    // Calculator tab + inputs (Plating | Resuspension | 10x Chromium)
    private enum CalcTab: String, CaseIterable, Identifiable {
        case plating = "Plating"
        case resuspension = "Resuspend"
        case chromium = "10x"
        var id: String { rawValue }
    }

    @State private var calcTab: CalcTab = .plating
    @State private var targetCellsPerWell: Double = 200_000
    @State private var numWells: Int = 6
    @State private var volumePerWellML: Double = 2.0
    @State private var overagePercent: Double = 10.0
    @State private var viableOnly: Bool = true

    // Resuspension inputs
    @State private var currentVolumeML: Double = 2.0
    @State private var targetConcPerML: Double = 1_000_000
    @State private var vialVolumeML: Double = 1.0
    @State private var pelletDeadVolUL: Double = 30.0

    // 10x Chromium inputs
    @State private var chromiumPreset: LabMath.ChromiumPreset = .v3_1
    @State private var targetRecovery: Int = 10_000
    @State private var stockVolumeUL: Double = 1000.0

    @State private var exportedFile: ExportedFile?
    @State private var showsCalibration = false

    var body: some View {
        let p = theme.palette
        ScrollView {
            if let analysis = appState.analysis {
                let s = analysis.summary
                let q = analysis.quality

                VStack(spacing: 14) {
                    if let alert = analysis.alert {
                        QCAlertBanner(alert: alert) { showsCalibration = true }
                    }

                    // Hero Concentration + Viability Ring
                    HStack(spacing: 12) {
                        LabCard {
                            VStack(alignment: .leading, spacing: 6) {
                                Text("CONCENTRATION")
                                    .font(.caption2.weight(.bold))
                                    .tracking(0.8)
                                    .foregroundColor(p.textSecondary)
                                Text(ScientificFormatter.concentration(s.concentrationPerML))
                                    .font(.system(size: 22, weight: .bold, design: .monospaced))
                                    .foregroundColor(p.textPrimary)
                                    .minimumScaleFactor(0.7)
                                Text(analysis.countsNuclei ? "nuclei / mL" : "cells / mL")
                                    .font(.caption.weight(.semibold))
                                    .foregroundColor(p.accent)
                                Text(
                                    s.concentrationCI95High > 0
                                        ? "95% CI: \(ScientificFormatter.concentration(s.concentrationCI95Low)) to \(ScientificFormatter.concentration(s.concentrationCI95High))"
                                        : "95% CI: n/a"
                                )
                                .font(.system(size: 10, design: .monospaced))
                                .foregroundColor(p.textSecondary)
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                        }

                        LabCard(padding: 12) {
                            if analysis.countsNuclei {
                                VStack(alignment: .trailing, spacing: 6) {
                                    Text("\(s.includedTotal)")
                                        .font(.system(size: 24, weight: .semibold, design: .monospaced))
                                        .foregroundColor(p.textPrimary)
                                    Text("Total nuclei")
                                        .font(.caption)
                                        .foregroundColor(p.textSecondary)
                                }
                                .frame(minWidth: 96, alignment: .trailing)
                            } else {
                                VStack(alignment: .trailing, spacing: 6) {
                                    ViabilityRingGauge(percent: analysis.shownViabilityPercent, size: 96)
                                    if let interval = analysis.viabilityIntervalText {
                                        Text(interval)
                                            .font(.system(size: 10, design: .monospaced))
                                            .foregroundColor(p.textSecondary)
                                    }
                                }
                            }
                        }
                    }

                    // Live / Dead / Mean / Poisson CV Strip
                    HStack(spacing: 8) {
                        if analysis.showsViability {
                            StatChip(title: "Live", value: "\(s.includedLive)", tint: p.live)
                            StatChip(title: "Dead", value: "\(s.includedDead)", tint: p.dead)
                        } else {
                            StatChip(title: analysis.countsNuclei ? "Nuclei" : "Cells", value: "\(s.includedTotal)", tint: p.textPrimary)
                        }
                        StatChip(title: "Mean/Sq", value: String(format: "%.1f", s.meanPerLargeSquare), tint: p.accent)
                        StatChip(title: "CV", value: analysis.cvText, tint: p.textSecondary)
                    }

                    // Dilution Quick Selector
                    LabCard {
                        VStack(alignment: .leading, spacing: 8) {
                            HStack {
                                Text("Dilution Factor")
                                    .font(.subheadline.weight(.semibold))
                                Spacer()
                                Text(analysis.chamberText)
                                    .font(.caption)
                                    .foregroundColor(p.textSecondary)
                            }
                            HStack(spacing: 8) {
                                ForEach([1.0, 2.0, 5.0, 10.0], id: \.self) { val in
                                    Button("\(Int(val))×") { appState.updateDilution(val) }
                                        .font(.system(.subheadline, design: .monospaced).weight(.semibold))
                                        .padding(.horizontal, 12)
                                        .padding(.vertical, 7)
                                        .background(s.dilutionFactor == val ? p.accent.opacity(0.2) : p.elevated)
                                        .foregroundColor(s.dilutionFactor == val ? p.accent : p.textPrimary)
                                        .clipShape(RoundedRectangle(cornerRadius: 8))
                                        .overlay(RoundedRectangle(cornerRadius: 8).stroke(s.dilutionFactor == val ? p.accent : p.border, lineWidth: 1))
                                }
                                Spacer()
                            }
                        }
                    }

                    // Interactive 3x3 Square Selector (when in 3x3 mode)
                    if s.gridMode == .fullGrid3mm {
                        LabCard {
                            VStack(alignment: .leading, spacing: 8) {
                                Text("Counting Squares (Tap to include/exclude)")
                                    .font(.subheadline.weight(.semibold))
                                LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 8), count: 3), spacing: 8) {
                                    ForEach(s.perSquare) { sq in
                                        Button { appState.toggleSquare(sq.index) } label: {
                                            VStack(spacing: 2) {
                                                Text("\(sq.total)")
                                                    .font(.system(.headline, design: .monospaced).weight(.bold))
                                                if analysis.showsViability {
                                                    Text("\(sq.live)L · \(sq.dead)D")
                                                        .font(.system(size: 10, design: .monospaced))
                                                        .foregroundColor(p.textSecondary)
                                                }
                                            }
                                            .frame(maxWidth: .infinity)
                                            .padding(.vertical, 10)
                                            .background(sq.selected ? p.accent.opacity(0.2) : p.elevated)
                                            .clipShape(RoundedRectangle(cornerRadius: 10))
                                            .overlay(RoundedRectangle(cornerRadius: 10).stroke(sq.isOutlier ? p.warn : (sq.selected ? p.accent : p.border), lineWidth: 1.5))
                                        }
                                        .buttonStyle(.plain)
                                    }
                                }
                            }
                        }
                    }

                    replicatePoolCard(analysis)

                    diameterGateCard(analysis)

                    // Quality Control Card
                    LabCard {
                        VStack(alignment: .leading, spacing: 8) {
                            HStack {
                                Text("Quality Control")
                                    .font(.subheadline.weight(.semibold))
                                Spacer()
                                QCStatusBadge(status: q.status.rawValue)
                            }
                            QCMetricRow(label: "Cell Focus (0 to 100)", value: analysis.focusText)
                            QCMetricRow(label: "Glare / Clipping", value: String(format: "%.1f%%", q.glareRatio * 100))
                            QCMetricRow(label: "Illumination Uniformity", value: String(format: "%.0f%%", q.illuminationUniformity * 100))
                            QCMetricRow(label: "Calibration", value: String(format: "%.3f px/µm (%@)", analysis.calibration.pxPerMicron, analysis.scaleSourceText))

                            ForEach(appState.currentWarnings, id: \.self) { warning in
                                Text(warning)
                                    .font(.caption)
                                    .padding(8)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .background(p.warn.opacity(0.14))
                                    .clipShape(RoundedRectangle(cornerRadius: 8))
                            }
                        }
                    }

                    seedingCard(analysis)

                    // Save to Notebook & Watermark-Free Exports
                    LabCard {
                        VStack(alignment: .leading, spacing: 10) {
                            Text("Lab Notebook & Export")
                                .font(.subheadline.weight(.semibold))
                            TextField("Sample Name", text: $appState.sampleName)
                                .textFieldStyle(.roundedBorder)
                            HStack {
                                TextField("Project", text: $project).textFieldStyle(.roundedBorder)
                                TextField("Operator", text: $operatorName).textFieldStyle(.roundedBorder)
                            }
                            TextField("Notes (passage, media…)", text: $notes).textFieldStyle(.roundedBorder)

                            Button {
                                Task { await save(analysis) }
                            } label: {
                                Label(savedToast ? "Saved to Notebook" : "Save to Lab Notebook", systemImage: savedToast ? "checkmark.circle.fill" : "square.and.arrow.down")
                                    .font(.subheadline.weight(.bold))
                                    .frame(maxWidth: .infinity)
                                    .padding(.vertical, 12)
                                    .background(savedToast ? p.live : p.accent)
                                    .foregroundColor(p.accentContrast)
                                    .clipShape(RoundedRectangle(cornerRadius: 12))
                            }
                            .disabled(isSaving)

                            HStack(spacing: 10) {
                                exportButton("PDF Report", icon: "doc.richtext", .pdf, analysis)
                                exportButton("Summary CSV", icon: "tablecells", .summaryCSV, analysis)
                                exportButton("Cells CSV", icon: "list.bullet.rectangle", .cellsCSV, analysis)
                            }
                            .disabled(isExporting)
                        }
                    }
                }
                .padding()
                // Edits after saving are not in the notebook yet.
                .onChange(of: s) { _ in savedToast = false }
            } else if appState.isAnalyzing {
                ProgressView("Analyzing…").padding(.top, 80)
            }
        }
        .navigationDestination(isPresented: $showsCalibration) { CalibrateView() }
        .sheet(item: $exportedFile) { file in
            ShareSheet(url: file.url)
        }
        .alert(
            "Something Went Wrong",
            isPresented: Binding(get: { actionError != nil }, set: { if !$0 { actionError = nil } })
        ) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(actionError ?? "")
        }
        .background(p.background.ignoresSafeArea())
        .navigationTitle("Results & Seeding")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button("Done") { dismiss() }
            }
        }
        .onAppear {
            if project.isEmpty { project = settings.defaultProject }
            if operatorName.isEmpty { operatorName = settings.defaultOperator }
        }
    }

    /// Active multi-square replicate pool feeding directly into Plating, Resuspension & 10x Chromium calculators.
    private func replicatePoolCard(_ analysis: AnalysisResult) -> some View {
        let p = theme.palette
        return LabCard {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    Text("Replicate Pool (\(appState.replicatePool.count))")
                        .font(.subheadline.weight(.semibold))
                    Spacer()
                    Button {
                        appState.addCurrentToPool()
                    } label: {
                        Label("Add Photo", systemImage: "plus.circle.fill")
                            .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.bordered)
                }

                if !appState.replicatePool.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            ForEach(appState.replicatePool) { entry in
                                HStack(spacing: 6) {
                                    VStack(alignment: .leading, spacing: 1) {
                                        Text(entry.label).font(.caption2.weight(.semibold))
                                        Text("\(entry.summary.includedTotal) cells · \(ScientificFormatter.concentration(entry.summary.concentrationPerML))")
                                            .font(.system(size: 10, design: .monospaced))
                                            .foregroundColor(p.textSecondary)
                                    }
                                    Button {
                                        appState.removePoolEntry(id: entry.id)
                                    } label: {
                                        Image(systemName: "xmark.circle.fill")
                                            .font(.caption)
                                            .foregroundColor(p.textSecondary)
                                    }
                                    .buttonStyle(.plain)
                                }
                                .padding(.horizontal, 10)
                                .padding(.vertical, 6)
                                .background(p.elevated)
                                .clipShape(RoundedRectangle(cornerRadius: 8))
                            }
                        }
                    }

                    if let pool = appState.pooledSummary {
                        VStack(spacing: 6) {
                            QCMetricRow(label: "Pooled Mean", value: "\(ScientificFormatter.concentration(pool.meanConcentrationPerML))/mL")
                            if let cv = pool.cvPercent {
                                QCMetricRow(label: "Between-Photo CV", value: String(format: "%.1f%%", cv))
                            }
                            if let viab = pool.viabilityPercent {
                                QCMetricRow(label: "Pooled Viability", value: String(format: "%.1f%%", viab))
                            }
                        }
                        HStack {
                            Toggle("Feed pooled mean to recipes", isOn: $appState.usePoolForCalculators)
                                .font(.caption)
                            Button("Clear", role: .destructive) { appState.clearPool() }
                                .font(.caption.weight(.semibold))
                        }
                    } else {
                        HStack {
                            Text("Add at least 1 more photo to pool squares.")
                                .font(.caption)
                                .foregroundColor(p.textSecondary)
                            Spacer()
                            Button("Clear", role: .destructive) { appState.clearPool() }
                                .font(.caption.weight(.semibold))
                        }
                    }
                } else {
                    Text("Pool 2 to 4 chamber squares for tighter volume-weighted CI and between-square CV.")
                        .font(.caption)
                        .foregroundColor(p.textSecondary)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    /// Interactive post-count diameter gate histogram (zero CV recount).
    private func diameterGateCard(_ analysis: AnalysisResult) -> some View {
        let p = theme.palette
        let diams = analysis.cells.map(\.diameterUm).filter { $0.isFinite && $0 > 0 }
        let loBound = max(2.0, floor((diams.min() ?? 4.0) - 1.0))
        let hiBound = max(loBound + 4.0, min(60.0, ceil((diams.max() ?? 34.0) + 1.0)))
        let effMin = appState.diameterGateMinUm ?? loBound
        let effMax = appState.diameterGateMaxUm ?? hiBound
        let nBins = 16
        let step = (hiBound - loBound) / Double(nBins)
        var bins = [Int](repeating: 0, count: nBins)
        for d in diams {
            let idx = min(nBins - 1, max(0, Int((d - loBound) / max(step, 1e-6))))
            bins[idx] += 1
        }
        let maxBin = max(1, bins.max() ?? 1)
        let isActive = appState.diameterGateMinUm != nil || appState.diameterGateMaxUm != nil

        return LabCard {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    Text("Diameter Gate (µm)")
                        .font(.subheadline.weight(.semibold))
                    Spacer()
                    Text(isActive ? String(format: "%.0f to %.0f µm", effMin, effMax) : "All sizes")
                        .font(.system(.caption, design: .monospaced))
                        .foregroundColor(isActive ? p.accent : p.textSecondary)
                }

                // Compact histogram bars
                HStack(alignment: .bottom, spacing: 2) {
                    ForEach(0 ..< nBins, id: \.self) { i in
                        let center = loBound + (Double(i) + 0.5) * step
                        let inGate = center >= effMin - 1e-9 && center <= effMax + 1e-9
                        let h = max(2.0, 44.0 * Double(bins[i]) / Double(maxBin))
                        RoundedRectangle(cornerRadius: 2)
                            .fill(inGate ? p.accent : p.border)
                            .frame(maxWidth: .infinity)
                            .frame(height: bins[i] > 0 ? h : 2)
                    }
                }
                .frame(height: 46, alignment: .bottom)

                HStack {
                    Text(String(format: "Min %.0f µm", effMin)).font(.caption2.monospaced()).frame(width: 72, alignment: .leading)
                    Slider(
                        value: Binding(
                            get: { effMin },
                            set: { val in
                                let clamped = min(val, effMax - 1.0)
                                appState.applyDiameterGate(minUm: clamped <= loBound + 0.1 ? nil : clamped.rounded(), maxUm: appState.diameterGateMaxUm)
                            }
                        ),
                        in: loBound ... max(loBound + 1.0, hiBound - 1.0),
                        step: 1.0
                    )
                }

                HStack {
                    Text(String(format: "Max %.0f µm", effMax)).font(.caption2.monospaced()).frame(width: 72, alignment: .leading)
                    Slider(
                        value: Binding(
                            get: { effMax },
                            set: { val in
                                let clamped = max(val, effMin + 1.0)
                                appState.applyDiameterGate(minUm: appState.diameterGateMinUm, maxUm: clamped >= hiBound - 0.1 ? nil : clamped.rounded())
                            }
                        ),
                        in: min(hiBound - 1.0, loBound + 1.0) ... hiBound,
                        step: 1.0
                    )
                }

                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        gatePresetButton("All", minUm: nil, maxUm: nil)
                        gatePresetButton(">= 5 µm", minUm: 5, maxUm: nil)
                        gatePresetButton("Lymph 5-11", minUm: 5, maxUm: 11)
                        gatePresetButton("Mono 11-22", minUm: 11, maxUm: 22)
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func gatePresetButton(_ title: String, minUm: Double?, maxUm: Double?) -> some View {
        let p = theme.palette
        let active = appState.diameterGateMinUm == minUm && appState.diameterGateMaxUm == maxUm
        return Button(title) {
            appState.applyDiameterGate(minUm: minUm, maxUm: maxUm)
        }
        .font(.caption2.weight(.semibold))
        .padding(.horizontal, 9)
        .padding(.vertical, 5)
        .background(active ? p.accent.opacity(0.2) : p.elevated)
        .foregroundColor(active ? p.accent : p.textPrimary)
        .clipShape(Capsule())
    }

    /// Pipetting volumes (Plating, Resuspension & 10x Chromium). Hidden when concentration is in doubt until overridden.
    private func seedingCard(_ analysis: AnalysisResult) -> some View {
        let p = theme.palette
        let showsViability = analysis.showsViability
        let activeConc = appState.activeConcentrationPerML
        let activeViab = appState.activeViabilityPercent
        let usingPool = appState.usePoolForCalculators && appState.pooledSummary != nil

        return LabCard {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    Text("Bench Recipes")
                        .font(.subheadline.weight(.semibold))
                    Spacer()
                    if usingPool {
                        Text("Using Pooled Mean")
                            .font(.caption2.weight(.bold))
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(p.accent.opacity(0.18))
                            .foregroundColor(p.accent)
                            .clipShape(Capsule())
                    }
                }

                Picker("Recipe", selection: $calcTab) {
                    ForEach(CalcTab.allCases) { tab in
                        Text(tab.rawValue).tag(tab)
                    }
                }
                .pickerStyle(.segmented)

                if analysis.withholdsVolumes, !appState.usesVolumesAnyway {
                    Text("Volumes are hidden because the concentration is in doubt.")
                        .font(.caption)
                        .foregroundColor(p.textSecondary)
                    Button("Use anyway") { appState.usesVolumesAnyway = true }
                        .font(.subheadline.weight(.semibold))
                        .buttonStyle(.bordered)
                } else {
                    if analysis.withholdsVolumes {
                        Label("The concentration is in doubt. Check these volumes yourself.", systemImage: "exclamationmark.triangle")
                            .font(.caption.weight(.semibold))
                            .foregroundColor(p.warn)
                    }

                    if showsViability {
                        Toggle("Count viable cells only", isOn: $viableOnly)
                            .font(.caption)
                    } else {
                        Text(analysis.countsNuclei ? "All plans use total nuclei (no Trypan Blue viability scaling)." : "Viability: N/A. Plans use all cells, live and dead.")
                            .font(.caption)
                            .foregroundColor(analysis.countsNuclei ? p.textSecondary : p.warn)
                    }

                    switch calcTab {
                    case .plating:
                        platingCalculatorBody(
                            concentrationPerML: activeConc,
                            viabilityPercent: activeViab,
                            useLiveOnly: viableOnly && showsViability && !analysis.countsNuclei
                        )
                    case .resuspension:
                        resuspensionCalculatorBody(
                            concentrationPerML: activeConc,
                            viabilityPercent: activeViab,
                            useLiveOnly: viableOnly && showsViability && !analysis.countsNuclei,
                            isNuclei: analysis.countsNuclei
                        )
                    case .chromium:
                        chromiumCalculatorBody(
                            concentrationPerML: activeConc,
                            viabilityPercent: activeViab,
                            useLiveOnly: viableOnly && showsViability && !analysis.countsNuclei,
                            isNuclei: analysis.countsNuclei
                        )
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    @ViewBuilder
    private func platingCalculatorBody(concentrationPerML: Double, viabilityPercent: Double?, useLiveOnly: Bool) -> some View {
        let p = theme.palette
        let plan = CountingEngine.seedingPlan(
            concentrationPerML: concentrationPerML,
            targetCellsPerWell: targetCellsPerWell,
            numWells: numWells,
            volumePerWellML: volumePerWellML,
            overagePercent: overagePercent,
            useLiveOnly: useLiveOnly && viabilityPercent != nil,
            viabilityPercent: viabilityPercent ?? 100.0
        )
        HStack(spacing: 8) {
            ForEach([(6, 2.0, 200_000.0), (12, 1.0, 100_000.0), (24, 0.5, 50_000.0), (96, 0.1, 10_000.0)], id: \.0) { preset in
                Button("\(preset.0)-well") {
                    numWells = preset.0
                    volumePerWellML = preset.1
                    targetCellsPerWell = preset.2
                }
                .font(.caption.weight(.semibold))
                .padding(.horizontal, 9)
                .padding(.vertical, 6)
                .background(numWells == preset.0 ? p.accent.opacity(0.2) : p.elevated)
                .foregroundColor(numWells == preset.0 ? p.accent : p.textPrimary)
                .clipShape(RoundedRectangle(cornerRadius: 7))
            }
        }
        HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                Text("Cell Suspension").font(.caption2).foregroundColor(p.textSecondary)
                Text(String(format: "%.3f mL", plan.cellSuspensionML))
                    .font(.system(.headline, design: .monospaced).weight(.bold))
                    .foregroundColor(p.accent)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(10)
            .background(p.accent.opacity(0.14))
            .clipShape(RoundedRectangle(cornerRadius: 10))

            VStack(alignment: .leading, spacing: 2) {
                Text("Fresh Media").font(.caption2).foregroundColor(p.textSecondary)
                Text(String(format: "%.3f mL", plan.freshMediaML))
                    .font(.system(.headline, design: .monospaced).weight(.bold))
                    .foregroundColor(p.textPrimary)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(10)
            .background(p.elevated)
            .clipShape(RoundedRectangle(cornerRadius: 10))
        }
        Text(plan.guidance).font(.caption).foregroundColor(p.textSecondary)
    }

    @ViewBuilder
    private func resuspensionCalculatorBody(concentrationPerML: Double, viabilityPercent: Double?, useLiveOnly: Bool, isNuclei: Bool) -> some View {
        let p = theme.palette
        let plan = LabMath.computeResuspensionPlan(
            concentrationPerML: concentrationPerML,
            currentVolumeML: currentVolumeML,
            viabilityPercent: viabilityPercent,
            useLiveOnly: useLiveOnly,
            targetConcentrationPerML: targetConcPerML,
            vialVolumeML: vialVolumeML,
            pelletDeadVolumeUL: pelletDeadVolUL,
            isNuclei: isNuclei
        )
        HStack(spacing: 8) {
            ForEach([("1M/mL", 1_000_000.0), ("2M/mL", 2_000_000.0), ("5M/mL", 5_000_000.0), ("10M/mL", 10_000_000.0)], id: \.0) { label, val in
                Button(label) { targetConcPerML = val }
                    .font(.caption.weight(.semibold))
                    .padding(.horizontal, 8)
                    .padding(.vertical, 5)
                    .background(targetConcPerML == val ? p.accent.opacity(0.2) : p.elevated)
                    .foregroundColor(targetConcPerML == val ? p.accent : p.textPrimary)
                    .clipShape(RoundedRectangle(cornerRadius: 7))
            }
        }
        HStack {
            Text(String(format: "Vol: %.1f mL", currentVolumeML)).font(.caption2.monospaced())
            Stepper("", value: $currentVolumeML, in: 0.5 ... 50.0, step: 0.5).labelsHidden()
            Spacer()
            Text(String(format: "Pellet: %.0f µL", pelletDeadVolUL)).font(.caption2.monospaced())
            Stepper("", value: $pelletDeadVolUL, in: 0 ... 200, step: 10).labelsHidden()
        }
        HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                Text("Add Buffer").font(.caption2).foregroundColor(p.textSecondary)
                Text(String(format: "%.1f µL", plan.bufferToAddUL))
                    .font(.system(.headline, design: .monospaced).weight(.bold))
                    .foregroundColor(p.accent)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(10)
            .background(p.accent.opacity(0.14))
            .clipShape(RoundedRectangle(cornerRadius: 10))

            VStack(alignment: .leading, spacing: 2) {
                Text("Cryovials (\(String(format: "%.1f", vialVolumeML)) mL)").font(.caption2).foregroundColor(p.textSecondary)
                Text("\(plan.fullVials) full")
                    .font(.system(.headline, design: .monospaced).weight(.bold))
                    .foregroundColor(p.textPrimary)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(10)
            .background(p.elevated)
            .clipShape(RoundedRectangle(cornerRadius: 10))
        }
        Text(plan.guidance).font(.caption).foregroundColor(p.textSecondary)
    }

    @ViewBuilder
    private func chromiumCalculatorBody(concentrationPerML: Double, viabilityPercent: Double?, useLiveOnly: Bool, isNuclei: Bool) -> some View {
        let p = theme.palette
        let plan = LabMath.computeChromiumLoading(
            concentrationPerML: concentrationPerML,
            viabilityPercent: viabilityPercent,
            useLiveOnly: useLiveOnly,
            targetRecovery: targetRecovery,
            preset: chromiumPreset,
            stockVolumeUL: stockVolumeUL,
            pelletDeadVolumeUL: pelletDeadVolUL,
            isNuclei: isNuclei
        )
        Picker("Chemistry", selection: $chromiumPreset) {
            ForEach(LabMath.ChromiumPreset.allCases) { preset in
                Text(preset.displayName).tag(preset)
            }
        }
        .pickerStyle(.segmented)

        HStack(spacing: 8) {
            ForEach([3_000, 5_000, 10_000, 20_000], id: \.self) { rec in
                Button("\(rec / 1000)k") { targetRecovery = rec }
                    .font(.caption.weight(.semibold))
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                    .background(targetRecovery == rec ? p.accent.opacity(0.2) : p.elevated)
                    .foregroundColor(targetRecovery == rec ? p.accent : p.textPrimary)
                    .clipShape(RoundedRectangle(cornerRadius: 7))
            }
            Spacer()
            Text(String(format: "~%.1f%% mult.", plan.estimatedMultipletPct))
                .font(.caption2.monospaced())
                .foregroundColor(p.textSecondary)
        }

        let cellUL = plan.cellSuspensionUL ?? plan.adjustedCellSuspensionUL
        let dilUL = plan.diluentUL ?? plan.adjustedDiluentUL
        if let cellUL, let dilUL {
            HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(plan.needsAdjustment ? "Load (After Adj.)" : (isNuclei ? "Nuclei Susp." : "Cell Susp.")).font(.caption2).foregroundColor(p.textSecondary)
                    Text(String(format: "%.1f µL", cellUL))
                        .font(.system(.headline, design: .monospaced).weight(.bold))
                        .foregroundColor(p.accent)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(10)
                .background(p.accent.opacity(0.14))
                .clipShape(RoundedRectangle(cornerRadius: 10))

                VStack(alignment: .leading, spacing: 2) {
                    Text(plan.diluentName).font(.caption2).foregroundColor(p.textSecondary)
                    Text(String(format: "%.1f µL", dilUL))
                        .font(.system(.headline, design: .monospaced).weight(.bold))
                        .foregroundColor(p.textPrimary)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(10)
                .background(p.elevated)
                .clipShape(RoundedRectangle(cornerRadius: 10))
            }
        }
        Text(plan.guidance).font(.caption).foregroundColor(p.textSecondary)
        ForEach(plan.warnings, id: \.self) { w in
            Text(w)
                .font(.caption2)
                .padding(6)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(p.warn.opacity(0.14))
                .clipShape(RoundedRectangle(cornerRadius: 6))
        }
    }

    private enum ExportKind {
        case pdf, summaryCSV, cellsCSV
    }

    private func exportButton(_ title: String, icon: String, _ kind: ExportKind, _ analysis: AnalysisResult) -> some View {
        Button {
            Task { await export(kind, analysis) }
        } label: {
            Label(title, systemImage: icon)
                .font(.caption.weight(.semibold))
                .frame(maxWidth: .infinity)
                .padding(.vertical, 10)
                .background(theme.palette.elevated)
                .clipShape(RoundedRectangle(cornerRadius: 10))
        }
    }

    private func save(_ analysis: AnalysisResult) async {
        guard !isSaving else { return }
        isSaving = true
        defer { isSaving = false }
        do {
            _ = try await StorageService.shared.save(
                analysis: analysis,
                image: appState.workingImage,
                name: appState.sampleName,
                project: project,
                operatorName: operatorName,
                notes: notes
            )
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            // The count may have been edited while saving.
            savedToast = appState.analysis?.summary == analysis.summary
        } catch {
            UINotificationFeedbackGenerator().notificationOccurred(.error)
            savedToast = false
            actionError = "The sample was not saved. \(error.localizedDescription)"
        }
    }

    /// Builds the file off the main thread, then opens the share sheet.
    private func export(_ kind: ExportKind, _ analysis: AnalysisResult) async {
        guard !isExporting else { return }
        isExporting = true
        defer { isExporting = false }
        let image = appState.workingImage
        let warnings = appState.currentWarnings
        let sampleName = appState.sampleName
        let (project, operatorName, notes) = (project, operatorName, notes)
        do {
            let url = try await Task.detached(priority: .userInitiated) {
                switch kind {
                case .pdf:
                    return try PDFReportExporter.export(
                        analysis: analysis, image: image, warnings: warnings,
                        sampleName: sampleName, project: project, operatorName: operatorName, notes: notes
                    )
                case .summaryCSV:
                    let csv = ExportFormatter.summaryCSV(
                        result: analysis, sampleName: sampleName, project: project, operatorName: operatorName,
                        notes: notes
                    )
                    return try ExportFiles.writeCSV(csv, sampleName: sampleName, suffix: "_summary.csv")
                case .cellsCSV:
                    let csv = ExportFormatter.detectionsCSV(
                        cells: analysis.cells,
                        viabilityAvailable: analysis.showsViability
                    )
                    return try ExportFiles.writeCSV(csv, sampleName: sampleName, suffix: "_detections.csv")
                }
            }.value
            exportedFile = ExportedFile(url: url)
        } catch {
            actionError = "The file could not be exported. \(error.localizedDescription)"
        }
    }
}

private struct ExportedFile: Identifiable {
    let id = UUID()
    let url: URL
}

private struct ShareSheet: UIViewControllerRepresentable {
    let url: URL

    func makeUIViewController(context: Context) -> UIActivityViewController {
        UIActivityViewController(activityItems: [url], applicationActivities: nil)
    }

    func updateUIViewController(_: UIActivityViewController, context: Context) {}
}

private struct StatChip: View {
    @ObservedObject private var theme = ThemeManager.shared
    let title: String
    let value: String
    let tint: Color

    var body: some View {
        let p = theme.palette
        VStack(alignment: .leading, spacing: 3) {
            Text(title).font(.caption2).foregroundColor(p.textSecondary)
            Text(value).font(.system(.subheadline, design: .monospaced).weight(.bold)).foregroundColor(tint)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(10)
        .background(p.surface)
        .clipShape(RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).stroke(p.border, lineWidth: 1))
    }
}

private struct QCMetricRow: View {
    @ObservedObject private var theme = ThemeManager.shared
    let label: String
    let value: String

    var body: some View {
        let p = theme.palette
        HStack {
            Text(label).font(.caption).foregroundColor(p.textSecondary)
            Spacer()
            Text(value).font(.system(.caption, design: .monospaced).weight(.medium)).foregroundColor(p.textPrimary)
        }
    }
}
