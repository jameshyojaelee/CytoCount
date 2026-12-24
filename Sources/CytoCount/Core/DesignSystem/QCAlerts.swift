import SwiftUI

/// Red banner shown above a concentration that must not be used as it is.
struct QCAlertBanner: View {
    let message: String

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: "exclamationmark.triangle.fill").font(.title3)
            VStack(alignment: .leading, spacing: 3) {
                Text("Do not use this concentration")
                    .font(.headline)
                Text(message)
                    .font(.caption.weight(.medium))
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
        }
        .foregroundColor(.white)
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        // Darker than the system red, so the small white text stays readable.
        .background(Color(red: 0.75, green: 0.07, blue: 0.09))
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .accessibilityElement(children: .combine)
    }
}

/// "QC PASS", "QC WARN" or "QC FAIL".
struct QCStatusBadge: View {
    @ObservedObject private var theme = ThemeManager.shared
    /// Raw value of `QCStatus`, as saved in the notebook.
    let status: String

    init(status: String) { self.status = status }

    var body: some View {
        let p = theme.palette
        let tint = status == "pass" ? p.live : (status == "warn" ? p.warn : p.dead)
        Text("QC \(status.uppercased())")
            .font(.caption2.weight(.bold))
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(tint.opacity(0.18))
            .foregroundColor(tint)
            .clipShape(Capsule())
            .fixedSize()
    }
}
