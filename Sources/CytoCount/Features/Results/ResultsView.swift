import CytoCountCore
import SwiftUI

struct ResultsView: View {
    @EnvironmentObject private var appState: AppState
    @EnvironmentObject private var theme: ThemeManager
    @EnvironmentObject private var settings: SettingsStore
    @Environment(\.dismiss) private var dismiss

    @State private var project: String = ""
    @State private var operatorName: String = ""
    @State private var notes: String = ""
    @State private var savedToast = false

    // Seeding calculator inputs
    @State private var targetCellsPerWell: Double = 200_000
    @State private var numWells: Int = 6
    @State private var volumePerWellML: Double = 2.0
    @State private var overagePercent: Double = 10.0
    @State private var viableOnly: Bool = true

    @State private var exportURL: URL?

    var body: some View {
        let p = theme.palette
        ScrollView {
            if let analysis = appState.analysis {
                let s = analysis.summary
                let q = analysis.quality

                VStack(spacing: 14) {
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
                                Text("cells / mL")
                                    .font(.caption.weight(.semibold))
                                    .foregroundColor(p.accent)
                                Text(
                                    s.includedTotal > 0
                                        ? "95% CI: \(ScientificFormatter.concentration(s.concentrationCI95Low))–\(ScientificFormatter.concentration(s.concentrationCI95High))"
                                        : "95% CI: —"
                                )
                                .font(.system(size: 10, design: .monospaced))
                                .foregroundColor(p.textSecondary)
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                        }

                        LabCard(padding: 12) {
                            ViabilityRingGauge(percent: s.viabilityPercent, size: 96)
                        }
                    }

                    // Live / Dead / Mean / Poisson CV Strip
                    HStack(spacing: 8) {
                        StatChip(title: "Live", value: "\(s.includedLive)", tint: p.live)
                        StatChip(title: "Dead", value: "\(s.includedDead)", tint: p.dead)
                        StatChip(title: "Mean/Sq", value: String(format: "%.1f", s.meanPerLargeSquare), tint: p.accent)
                        StatChip(title: "CV", value: s.includedTotal > 0 ? String(format: "±%.1f%%", s.poissonCVPercent) : "—", tint: p.textSecondary)
                    }

                    // Dilution Quick Selector
                    LabCard {
                        VStack(alignment: .leading, spacing: 8) {
                            HStack {
                                Text("Dilution Factor")
                                    .font(.subheadline.weight(.semibold))
                                Spacer()
                                Text(s.chamberType.displayName)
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
                                                Text("\(sq.live)L · \(sq.dead)D")
                                                    .font(.system(size: 10, design: .monospaced))
                                                    .foregroundColor(p.textSecondary)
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

                    // Quality Control Card
                    LabCard {
                        VStack(alignment: .leading, spacing: 8) {
                            HStack {
                                Text("Quality Control")
                                    .font(.subheadline.weight(.semibold))
                                Spacer()
                                Text(q.status.rawValue.uppercased())
                                    .font(.caption2.weight(.bold))
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 3)
                                    .background((q.status == .pass ? p.live : (q.status == .warn ? p.warn : p.dead)).opacity(0.18))
                                    .foregroundColor(q.status == .pass ? p.live : (q.status == .warn ? p.warn : p.dead))
                                    .clipShape(Capsule())
                            }
                            QCMetricRow(label: "Focus Sharpness", value: String(format: "%.0f LapVar", q.focusScore))
                            QCMetricRow(label: "Glare / Clipping", value: String(format: "%.1f%%", q.glareRatio * 100))
                            QCMetricRow(label: "Illumination Uniformity", value: String(format: "%.0f%%", q.illuminationUniformity * 100))
                            QCMetricRow(label: "Calibration", value: String(format: "%.3f px/µm (%@)", analysis.calibration.pxPerMicron, analysis.calibration.autoDetected ? "auto" : "manual"))

                            ForEach(q.warnings, id: \.self) { warning in
                                Text(warning)
                                    .font(.caption)
                                    .padding(8)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .background(p.warn.opacity(0.14))
                                    .clipShape(RoundedRectangle(cornerRadius: 8))
                            }
                        }
                    }

                    // Seeding & Passaging Calculator
                    let plan = CountingEngine.seedingPlan(
                        concentrationPerML: s.concentrationPerML,
                        targetCellsPerWell: targetCellsPerWell,
                        numWells: numWells,
                        volumePerWellML: volumePerWellML,
                        overagePercent: overagePercent,
                        useLiveOnly: viableOnly,
                        viabilityPercent: s.viabilityPercent
                    )
                    LabCard {
                        VStack(alignment: .leading, spacing: 10) {
                            Text("Seeding & Passaging Calculator")
                                .font(.subheadline.weight(.semibold))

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

                            Toggle("Count viable cells only", isOn: $viableOnly)
                                .font(.caption)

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

                            Text(plan.guidance)
                                .font(.caption)
                                .foregroundColor(p.textSecondary)
                        }
                    }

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
                                Task {
                                    _ = try? await StorageService.shared.save(
                                        analysis: analysis,
                                        image: appState.workingImage,
                                        name: appState.sampleName,
                                        project: project,
                                        operatorName: operatorName,
                                        notes: notes
                                    )
                                    UINotificationFeedbackGenerator().notificationOccurred(.success)
                                    savedToast = true
                                }
                            } label: {
                                Label(savedToast ? "Saved to Notebook" : "Save to Lab Notebook", systemImage: savedToast ? "checkmark.circle.fill" : "square.and.arrow.down")
                                    .font(.subheadline.weight(.bold))
                                    .frame(maxWidth: .infinity)
                                    .padding(.vertical, 12)
                                    .background(savedToast ? p.live : p.accent)
                                    .foregroundColor(p.accentContrast)
                                    .clipShape(RoundedRectangle(cornerRadius: 12))
                            }

                            HStack(spacing: 10) {
                                if let pdfURL = try? PDFReportExporter.export(
                                    analysis: analysis,
                                    image: appState.workingImage,
                                    sampleName: appState.sampleName,
                                    project: project,
                                    operatorName: operatorName,
                                    notes: notes
                                ) {
                                    ShareLink(item: pdfURL) {
                                        Label("PDF Report", systemImage: "doc.richtext")
                                            .font(.caption.weight(.semibold))
                                            .frame(maxWidth: .infinity)
                                            .padding(.vertical, 10)
                                            .background(p.elevated)
                                            .clipShape(RoundedRectangle(cornerRadius: 10))
                                    }
                                }

                                if let csvURL = writeTempCSV(
                                    ExportFormatter.summaryCSV(result: analysis, sampleName: appState.sampleName, project: project, operatorName: operatorName),
                                    filename: "\(appState.sampleName)_summary.csv"
                                ) {
                                    ShareLink(item: csvURL) {
                                        Label("Summary CSV", systemImage: "tablecells")
                                            .font(.caption.weight(.semibold))
                                            .frame(maxWidth: .infinity)
                                            .padding(.vertical, 10)
                                            .background(p.elevated)
                                            .clipShape(RoundedRectangle(cornerRadius: 10))
                                    }
                                }

                                if let detURL = writeTempCSV(
                                    ExportFormatter.detectionsCSV(cells: analysis.cells),
                                    filename: "\(appState.sampleName)_detections.csv"
                                ) {
                                    ShareLink(item: detURL) {
                                        Label("Cells CSV", systemImage: "list.bullet.rectangle")
                                            .font(.caption.weight(.semibold))
                                            .frame(maxWidth: .infinity)
                                            .padding(.vertical, 10)
                                            .background(p.elevated)
                                            .clipShape(RoundedRectangle(cornerRadius: 10))
                                    }
                                }
                            }
                        }
                    }
                }
                .padding()
            }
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

    private func writeTempCSV(_ content: String, filename: String) -> URL? {
        let safe = filename.replacingOccurrences(of: " ", with: "_")
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(safe)
        try? content.data(using: .utf8)?.write(to: url)
        return url
    }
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
