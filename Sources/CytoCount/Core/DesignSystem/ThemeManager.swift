import SwiftUI

public enum AppTheme: String, CaseIterable, Identifiable {
    case system
    case light
    case dark

    public var id: String { rawValue }

    public var displayName: String {
        switch self {
        case .system: return "System"
        case .light: return "Light"
        case .dark: return "Dark"
        }
    }

    public var colorScheme: ColorScheme? {
        switch self {
        case .system: return nil
        case .light: return .light
        case .dark: return .dark
        }
    }
}

public struct ThemePalette: Sendable {
    public let background: Color
    public let elevated: Color
    public let surface: Color
    public let border: Color
    public let textPrimary: Color
    public let textSecondary: Color
    public let accent: Color
    public let accentContrast: Color
    public let live: Color
    public let dead: Color
    public let warn: Color

    /// Native Apple Studio adaptive palette (pure neutral grays, zero navy/cyan tint).
    public static let adaptive = ThemePalette(
        background: Color(UIColor.systemGroupedBackground),
        elevated: Color(UIColor.secondarySystemGroupedBackground),
        surface: Color(UIColor.secondarySystemGroupedBackground),
        border: Color(UIColor.separator).opacity(0.45),
        textPrimary: Color(UIColor.label),
        textSecondary: Color(UIColor.secondaryLabel),
        accent: Color(UIColor.label),
        accentContrast: Color(UIColor.systemBackground),
        live: Color(UIColor.systemGreen),
        dead: Color(UIColor.systemRed),
        warn: Color(UIColor.systemOrange)
    )
}

@MainActor
public final class ThemeManager: ObservableObject {
    public static let shared = ThemeManager()

    @AppStorage("cytocount.appearance") private var storedTheme: String = AppTheme.dark.rawValue {
        didSet { objectWillChange.send() }
    }

    public var current: AppTheme {
        get { AppTheme(rawValue: storedTheme) ?? .dark }
        set { storedTheme = newValue.rawValue }
    }

    public var palette: ThemePalette { .adaptive }
}

// MARK: - Clean Native Components

public struct LabCard<Content: View>: View {
    @ObservedObject private var theme = ThemeManager.shared
    private let padding: CGFloat
    private let content: () -> Content

    public init(padding: CGFloat = 14, @ViewBuilder content: @escaping () -> Content) {
        self.padding = padding
        self.content = content
    }

    public var body: some View {
        let p = theme.palette
        content()
            .padding(padding)
            .background(p.surface)
            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .stroke(p.border, lineWidth: 0.5)
            )
    }
}

public struct ViabilityRingGauge: View {
    let percent: Double?
    let size: CGFloat
    @ObservedObject private var theme = ThemeManager.shared

    /// - Parameter percent: nil when live and dead cells could not be told apart; shown as "N/A".
    public init(percent: Double?, size: CGFloat = 88) {
        self.percent = percent
        self.size = size
    }

    public var body: some View {
        let p = theme.palette
        let clamped = percent.map { max(0, min(100, $0)) }

        VStack(alignment: .trailing, spacing: 6) {
            Text(clamped.map { String(format: "%.1f%%", $0) } ?? "N/A")
                .font(.system(size: 24, weight: .semibold, design: .monospaced))
                .foregroundColor(p.textPrimary)
            Text("Viable")
                .font(.caption)
                .foregroundColor(p.textSecondary)
            GeometryReader { geo in
                ZStack(alignment: .leading) {
                    Capsule().fill(clamped == nil ? p.border : p.dead.opacity(0.85))
                    if let clamped {
                        Capsule().fill(p.live).frame(width: geo.size.width * (clamped / 100.0))
                    }
                }
            }
            .frame(width: size, height: 5)
        }
    }
}

public enum ScientificFormatter {
    public static func concentration(_ value: Double) -> String {
        guard value.isFinite else { return "n/a" }
        guard value > 0 else { return "0" }
        // "%e" rounds before it picks the exponent, so 999,800 becomes 1.00e+06 and not 10.00e+05.
        let parts = String(format: "%.2e", value).split(separator: "e")
        guard parts.count == 2, let exp = Int(parts[1]) else { return "n/a" }
        let supers: [Character: Character] = [
            "-": "⁻", "0": "⁰", "1": "¹", "2": "²", "3": "³", "4": "⁴",
            "5": "⁵", "6": "⁶", "7": "⁷", "8": "⁸", "9": "⁹",
        ]
        let expStr = String(String(exp).map { supers[$0] ?? $0 })
        return "\(parts[0]) × 10\(expStr)"
    }
}
