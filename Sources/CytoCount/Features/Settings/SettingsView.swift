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
                Button("10× (1 mm square, 6–34 µm)") { settings.applyPreset(.standard10x) }
                Button("4× (3×3 mm grid, 8–36 µm)") { settings.applyPreset(.full3x3) }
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
