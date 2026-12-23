import CytoCountCore
import SwiftUI

struct SettingsView: View {
    @EnvironmentObject private var theme: ThemeManager
    @EnvironmentObject private var settings: SettingsStore

    var body: some View {
        let p = theme.palette
        List {
            Section("Appearance") {
                Picker("Theme", selection: $theme.current) {
                    ForEach(AppTheme.allCases) { option in
                        Text(option.displayName).tag(option)
                    }
                }
                .pickerStyle(.segmented)
            }

            Section("Presets") {
                Button("10× (1 mm square, 6–34 µm)") { settings.applyPreset(.standard10x, includingGridMode: true) }
                Button("4× (3×3 mm grid, 8–36 µm)") { settings.applyPreset(.full3x3, includingGridMode: true) }
                Button("Small cells (4–18 µm)") { settings.applyPreset(.smallCells) }
                Button("Large cells (12–48 µm)") { settings.applyPreset(.largeCells) }
            }

            Section("Chamber") {
                Picker("Type", selection: $settings.chamberTypeRaw) {
                    ForEach(ChamberType.allCases, id: \.rawValue) { c in
                        Text(c.displayName).tag(c.rawValue)
                    }
                }
                Picker("Field of view", selection: $settings.gridModeRaw) {
                    ForEach(GridMode.allCases, id: \.rawValue) { g in
                        Text(g.displayName).tag(g.rawValue)
                    }
                }
                Stepper(String(format: "Dilution: %.1f×", settings.dilutionFactor), value: $settings.dilutionFactor, in: 0.5 ... 100, step: 0.5)
                TextField("Default project", text: $settings.defaultProject)
                TextField("Initials", text: $settings.defaultOperator)
            }

            Section {
                OptionalNumberField(
                    title: "Scale (px/µm)", placeholder: "Auto", range: 0.01 ... 100,
                    value: $settings.manualPxPerMicron
                )
                OptionalNumberField(
                    title: "Chamber depth (mm)", placeholder: String(format: "%g", settings.chamberType.depthMm),
                    range: 0.001 ... 10, value: $settings.customDepthMm
                )
            } header: {
                Text("Calibration")
            } footer: {
                Text("Leave blank to find the scale from the grid lines and use the chamber's nominal depth. For slides without grid lines, choose Calibrated FOV and enter the scale in pixels of the original photo per µm. Countess 3 photos without a scale are assumed to be uncropped images from the instrument. A scale entered here applies to every photo, so clear it when you change magnification. Choosing another chamber clears the depth.")
            }

            Section("Detection") {
                VStack(alignment: .leading) {
                    HStack {
                        Text("Sensitivity")
                        Spacer()
                        Text(String(format: "%.2f", settings.sensitivity)).font(.system(.caption, design: .monospaced))
                    }
                    Slider(value: $settings.sensitivity, in: 0.15 ... 0.90, step: 0.05)
                }
                VStack(alignment: .leading) {
                    HStack {
                        Text("Trypan blue cutoff (b*)")
                        Spacer()
                        Text(String(format: "%.1f", settings.blueLabBThreshold)).font(.system(.caption, design: .monospaced))
                    }
                    Slider(value: $settings.blueLabBThreshold, in: -18 ... -1, step: 0.5)
                }
                Stepper(String(format: "Min diameter: %.0f µm", settings.minCellDiameterUm), value: $settings.minCellDiameterUm, in: 2 ... 40, step: 1)
                Stepper(String(format: "Max diameter: %.0f µm", settings.maxCellDiameterUm), value: $settings.maxCellDiameterUm, in: 10 ... 100, step: 2)
                Toggle("Split touching cells", isOn: $settings.splitClumps)
                Toggle("Suppress grid lines", isOn: $settings.enableGridSuppression)
            }

            Section("Counting rule") {
                Text("Top and left square borders are included; bottom and right borders are excluded. Research use only.")
                    .font(.caption)
                    .foregroundColor(p.textSecondary)
            }

            Section {
                Button("Reset defaults", role: .destructive) {
                    settings.resetDefaults()
                }
            }
        }
        .navigationTitle("Settings")
    }
}

/// Number field that can be left blank (nil). Out-of-range or unreadable text is flagged and not used.
private struct OptionalNumberField: View {
    @EnvironmentObject private var theme: ThemeManager
    let title: String
    let placeholder: String
    let range: ClosedRange<Double>
    @Binding var value: Double?

    @State private var text = ""
    @FocusState private var isFocused: Bool

    var body: some View {
        let p = theme.palette
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text(title)
                Spacer()
                TextField(placeholder, text: $text)
                    .keyboardType(.decimalPad)
                    .multilineTextAlignment(.trailing)
                    .font(.system(.body, design: .monospaced))
                    .frame(maxWidth: 120)
                    .focused($isFocused)
            }
            if !isBlank, parsed == nil {
                Text(String(format: "Enter a number from %g to %g, or leave blank. This value is not used.", range.lowerBound, range.upperBound))
                    .font(.caption)
                    .foregroundColor(p.warn)
            }
        }
        .onAppear { showValue() }
        .onChange(of: text) { _ in
            if value != parsed { value = parsed }
        }
        .onChange(of: value) { newValue in
            // Changed elsewhere, e.g. by Reset defaults.
            if newValue != parsed { showValue() }
        }
        .onChange(of: value == nil) { isNil in
            if isNil, !isFocused { text = "" }
        }
        .toolbar {
            ToolbarItemGroup(placement: .keyboard) {
                if isFocused {
                    Spacer()
                    Button("Done") { isFocused = false }
                }
            }
        }
    }

    private var isBlank: Bool { text.trimmingCharacters(in: .whitespaces).isEmpty }

    /// The decimal pad types a comma in many regions.
    private var parsed: Double? {
        let normalized = text.trimmingCharacters(in: .whitespaces).replacingOccurrences(of: ",", with: ".")
        return Double(normalized).flatMap { range.contains($0) ? $0 : nil }
    }

    private func showValue() {
        text = value.map { String($0) } ?? ""
    }
}
