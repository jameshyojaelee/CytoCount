import SwiftUI

@main
struct CytoCountApp: App {
    @StateObject private var appState = AppState()
    @StateObject private var theme = ThemeManager.shared
    @StateObject private var settings = SettingsStore.shared

    var body: some Scene {
        WindowGroup {
            RootTabView()
                .environmentObject(appState)
                .environmentObject(theme)
                .environmentObject(settings)
                .preferredColorScheme(theme.current.colorScheme)
        }
    }
}

private struct RootTabView: View {
    @EnvironmentObject private var appState: AppState
    @EnvironmentObject private var theme: ThemeManager

    var body: some View {
        let p = theme.palette
        TabView(selection: $appState.selectedTab) {
            NavigationStack {
                CaptureView()
            }
            .tabItem { Label("Capture", systemImage: "viewfinder") }
            .tag(0)

            NavigationStack {
                ReviewView()
            }
            .tabItem { Label("Review", systemImage: "scope") }
            .tag(1)

            NavigationStack {
                HistoryView()
            }
            .tabItem { Label("Notebook", systemImage: "book.closed") }
            .tag(2)

            NavigationStack {
                SettingsView()
            }
            .tabItem { Label("Settings", systemImage: "slider.horizontal.3") }
            .tag(3)
        }
        .background(p.background.ignoresSafeArea())
        .alert(
            "Something Went Wrong",
            isPresented: Binding(
                get: { appState.errorMessage != nil },
                set: { if !$0 { appState.errorMessage = nil } }
            )
        ) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(appState.errorMessage ?? "")
        }
    }
}
