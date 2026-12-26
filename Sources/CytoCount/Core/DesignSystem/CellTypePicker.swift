import CytoCountCore
import SwiftUI

/// Chooses the kind of sample. The field of view and the chamber stay as they are.
struct CellTypePicker: View {
    @EnvironmentObject private var settings: SettingsStore

    var body: some View {
        Picker("Cell Type", selection: $settings.cellProfileRaw) {
            ForEach(CellProfile.allCases, id: \.rawValue) { profile in
                Text(profile.displayName).tag(profile.rawValue)
            }
        }
    }
}
