import CytoCountCore
import SwiftUI

/// What the most important finding about a result says on screen.
struct QCAlert: Equatable {
    enum Tone {
        /// The concentration must not be used as it is.
        case stop
        /// The concentration may be wrong and has to be checked first.
        case check
        /// The concentration is right but imprecise.
        case note
    }

    let title: String
    let message: String
    let tone: Tone
    /// True if aligning the grid or setting the scale solves it.
    var offersCalibration = false
}

extension AnalysisResult {
    /// The first finding in the order of the engine contract (`verdict_priority`), or nil if there is nothing to say.
    var alert: QCAlert? {
        switch verdicts.first(where: \.withholdsVolumes) {
        case .scaleEstimated:
            return QCAlert(
                title: "Grid not found",
                message: "The scale is a guess, so the concentration can be off several-fold. Align the grid, or enter the px/µm "
                    + "in Settings and re-analyze.",
                tone: .stop, offersCalibration: true
            )
        case .scaleAmbiguous:
            return QCAlert(
                title: "Check scale",
                message: "Too few grid lines are in view to be sure of the scale. Show more of the grid, or enter the px/µm in Settings.",
                tone: .check, offersCalibration: true
            )
        case .focusFail:
            return QCAlert(
                title: "Image blurry",
                message: params.reportsViability
                    ? "Refocus and retake the photo. Cells may be missed, and live cannot be told from dead."
                    : "Refocus and retake the photo. Some of what should be counted may be missed.",
                tone: .stop
            )
        case .crowdingSaturated:
            return QCAlert(title: "Cells not resolved", message: "Too dense, too small, or blurred. Dilute 10x and recount.", tone: .stop)
        case .lowCount, nil:
            break
        }
        if quality.status == .fail {
            return QCAlert(
                title: "Photo not usable", message: "It failed quality control. Check the warnings and retake the photo.", tone: .stop
            )
        }
        guard verdicts.contains(.lowCount) else { return nil }
        return QCAlert(
            title: "Low count",
            message: "\(summary.includedTotal) counted, so the counting error is \(cvText). Count more squares or dilute less.", tone: .note
        )
    }
}

/// The alert above a result: a colored banner, or one quiet line for a low count.
struct QCAlertBanner: View {
    @ObservedObject private var theme = ThemeManager.shared
    let alert: QCAlert
    /// Opens the calibration screen. Nil hides the button.
    var onCalibrate: (() -> Void)?

    var body: some View {
        if alert.tone == .note { note } else { banner }
    }

    private var note: some View {
        let p = theme.palette
        return HStack(alignment: .firstTextBaseline, spacing: 6) {
            Image(systemName: "info.circle").foregroundColor(p.warn)
            Text(alert.title).fontWeight(.semibold).foregroundColor(p.warn)
            Text(alert.message)
                .foregroundColor(p.textSecondary)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
        .font(.caption)
        .accessibilityElement(children: .combine)
    }

    private var banner: some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: alert.tone == .stop ? "exclamationmark.triangle.fill" : "questionmark.circle.fill").font(.title3)
            VStack(alignment: .leading, spacing: 3) {
                Text(alert.title)
                    .font(.headline)
                Text(alert.message)
                    .font(.caption.weight(.medium))
                    .fixedSize(horizontal: false, vertical: true)
                if alert.offersCalibration, let onCalibrate {
                    Button(action: onCalibrate) {
                        Label("Calibrate", systemImage: "viewfinder")
                            .font(.caption.weight(.bold))
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .background(Color.white.opacity(0.22))
                            .clipShape(Capsule())
                    }
                    .padding(.top, 4)
                }
            }
            Spacer(minLength: 0)
        }
        .foregroundColor(.white)
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        // Darker than the system red and orange, so the small white text stays readable.
        .background(alert.tone == .stop ? Color(red: 0.75, green: 0.07, blue: 0.09) : Color(red: 0.62, green: 0.34, blue: 0.0))
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .accessibilityElement(children: .contain)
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
