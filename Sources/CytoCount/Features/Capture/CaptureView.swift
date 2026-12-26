import AVFoundation
import CytoCountCore
import PhotosUI
import SwiftUI
import UIKit

struct CaptureView: View {
    @EnvironmentObject private var appState: AppState
    @EnvironmentObject private var theme: ThemeManager
    @EnvironmentObject private var settings: SettingsStore
    @StateObject private var camera = CameraController()

    @State private var photoItem: PhotosPickerItem?
    @State private var showReticle = true
    @State private var focusPoint: CGPoint?
    @State private var goToCalibrate = false
    @State private var showCameraNotReady = false

    var body: some View {
        let p = theme.palette
        ZStack {
            p.background.ignoresSafeArea()

            VStack(spacing: 0) {
                // Optical Viewfinder Stage
                GeometryReader { geo in
                    ZStack {
                        if camera.isReady {
                            LiveCameraPreview(session: camera.session) { layerPt, devicePt in
                                camera.focus(at: devicePt)
                                withAnimation(.spring(response: 0.3, dampingFraction: 0.7)) {
                                    focusPoint = layerPt
                                }
                                DispatchQueue.main.asyncAfter(deadline: .now() + 0.85) {
                                    withAnimation(.easeOut(duration: 0.2)) { focusPoint = nil }
                                }
                            }
                        } else {
                            // Clean standby card (ideal for Simulator or before camera init)
                            VStack(spacing: 16) {
                                ZStack {
                                    Circle()
                                        .fill(p.accent.opacity(0.12))
                                        .frame(width: 92, height: 92)
                                    Image(systemName: "viewfinder")
                                        .font(.system(size: 38, weight: .light))
                                        .foregroundColor(p.accent)
                                }
                                Text("Hemocytometer Optical Capture")
                                    .font(.headline)
                                    .foregroundColor(p.textPrimary)
                                Text(camera.statusText)
                                    .font(.subheadline)
                                    .foregroundColor(p.textSecondary)
                                    .multilineTextAlignment(.center)
                                    .padding(.horizontal, 24)

                                // Built-in realistic demo slides
                                Menu {
                                    Button("Standard 10× Eyepiece (80% Viable)") {
                                        appState.loadDemoSlide(seed: 202, name: "Demo-10x-Optimal", numLive: 28, numDead: 7, clumps: 3)
                                    }
                                    Button("Heavy Clumped Doublets") {
                                        appState.loadDemoSlide(seed: 303, name: "Demo-Clumped", numLive: 32, numDead: 10, clumps: 8)
                                    }
                                    Button("Low Viability Stress Assay (~30%)") {
                                        appState.loadDemoSlide(seed: 505, name: "Demo-LowViability", numLive: 10, numDead: 24, clumps: 3)
                                    }
                                } label: {
                                    Label("Load Built-In Demo Slide", systemImage: "sparkles")
                                        .font(.subheadline.weight(.semibold))
                                        .padding(.horizontal, 16)
                                        .padding(.vertical, 10)
                                        .background(p.accent.opacity(0.16))
                                        .foregroundColor(p.accent)
                                        .clipShape(Capsule())
                                        .overlay(Capsule().stroke(p.accent.opacity(0.4), lineWidth: 1))
                                }
                            }
                            .frame(maxWidth: .infinity, maxHeight: .infinity)
                            .background(p.elevated)
                        }

                        if showReticle {
                            OpticalReticleOverlay(gridMode: settings.gridMode, accent: p.accent)
                                .allowsHitTesting(false)
                        }

                        if let pt = focusPoint {
                            Circle()
                                .stroke(p.accent, lineWidth: 2)
                                .frame(width: 68, height: 68)
                                .position(pt)
                                .allowsHitTesting(false)
                        }

                        // Top Glass Telemetry HUD
                        VStack {
                            HStack(spacing: 8) {
                                HUDChip(
                                    icon: "scope",
                                    text: settings.gridMode == .fullGrid3mm ? "3×3 mm" : "1×1 mm",
                                    tint: p.accent
                                )
                                if camera.isReady {
                                    HUDChip(
                                        icon: "camera.metering.center.weighted",
                                        text: camera.focusShare.map { String(format: "Focus %.0f%% of best", $0 * 100) } ?? "Turn focus to compare",
                                        tint: camera.focusShare.map { $0 >= LiveFocusGauge.nearBest ? p.live : p.warn } ?? p.textSecondary
                                    )
                                }
                                Spacer()
                                Button { showReticle.toggle() } label: {
                                    Image(systemName: showReticle ? "grid" : "grid.circle")
                                        .font(.subheadline.weight(.semibold))
                                        .foregroundColor(showReticle ? p.accent : p.textSecondary)
                                        .padding(9)
                                        .background(.ultraThinMaterial, in: Circle())
                                }
                                Button { camera.toggleTorch() } label: {
                                    Image(systemName: camera.torchOn ? "flashlight.on.fill" : "flashlight.off.fill")
                                        .font(.subheadline.weight(.semibold))
                                        .foregroundColor(camera.torchOn ? p.warn : p.textSecondary)
                                        .padding(9)
                                        .background(.ultraThinMaterial, in: Circle())
                                }
                            }
                            .padding(.horizontal, 14)
                            .padding(.top, 12)
                            Spacer()
                        }
                    }
                    .clipShape(RoundedRectangle(cornerRadius: 20, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 20, style: .continuous).stroke(p.border, lineWidth: 1))
                    .padding(.horizontal, 12)
                    .padding(.top, 6)
                }

                // Bottom Control Deck
                VStack(spacing: 12) {
                    // Quick Grid Mode Segmented Switcher
                    Picker("Field of View", selection: $settings.gridModeRaw) {
                        Text("1×1 mm (10×)").tag(GridMode.singleSquare1mm.rawValue)
                        Text("3×3 mm (4×)").tag(GridMode.fullGrid3mm.rawValue)
                        Text("Free FOV").tag(GridMode.freeFOV.rawValue)
                    }
                    .pickerStyle(.segmented)
                    .padding(.horizontal, 16)

                    HStack {
                        Text("Cell Type")
                            .font(.subheadline)
                            .foregroundColor(p.textSecondary)
                        Spacer()
                        CellTypePicker()
                            .pickerStyle(.menu)
                    }
                    .padding(.horizontal, 16)

                    HStack(spacing: 36) {
                        // Import from Photo Library
                        PhotosPicker(selection: $photoItem, matching: .images) {
                            VStack(spacing: 4) {
                                Image(systemName: "photo.on.rectangle.angled")
                                    .font(.title3)
                                Text("Import")
                                    .font(.caption2.weight(.medium))
                            }
                            .foregroundColor(p.textPrimary)
                            .frame(width: 60)
                        }
                        .onChange(of: photoItem) { newItem in
                            guard let newItem else { return }
                            Task {
                                let data = try? await newItem.loadTransferable(type: Data.self)
                                // Ignore a slow download that finishes after another photo was picked.
                                guard photoItem == newItem else { return }
                                photoItem = nil // so the same photo can be picked again
                                guard let img = data.flatMap({ UIImage(data: $0) }) else {
                                    appState.errorMessage = "This photo could not be loaded. Check your connection if it is stored in iCloud."
                                    return
                                }
                                appState.setCapturedImage(img, name: "Imported-\(Self.timeSuffix())")
                                goToCalibrate = true
                            }
                        }

                        // Precision Shutter Button
                        Button {
                            if camera.isReady {
                                UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                                camera.captureStill { img in
                                    guard let img else {
                                        appState.errorMessage = "The camera did not return a photo. Try again."
                                        return
                                    }
                                    appState.setCapturedImage(img, name: "Capture-\(Self.timeSuffix())")
                                    goToCalibrate = true
                                }
                            } else {
                                showCameraNotReady = true
                            }
                        } label: {
                            ZStack {
                                Circle()
                                    .stroke(p.accent, lineWidth: 3)
                                    .frame(width: 76, height: 76)
                                Circle()
                                    .fill(camera.isReady ? p.textPrimary : p.textSecondary.opacity(0.4))
                                    .frame(width: 62, height: 62)
                                if !camera.isReady {
                                    Image(systemName: "camera.fill")
                                        .font(.title2.weight(.semibold))
                                        .foregroundColor(p.textPrimary)
                                }
                            }
                        }
                        .accessibilityLabel(camera.isReady ? "Capture Micrograph" : "Camera Not Ready")

                        // Appearance Toggle Button
                        Button {
                            let all = AppTheme.allCases
                            if let idx = all.firstIndex(of: theme.current) {
                                theme.current = all[(idx + 1) % all.count]
                            }
                        } label: {
                            VStack(spacing: 4) {
                                Image(systemName: "circle.lefthalf.filled")
                                    .font(.title3)
                                Text(theme.current.displayName)
                                    .font(.caption2.weight(.medium))
                            }
                            .foregroundColor(p.textPrimary)
                            .frame(width: 60)
                        }
                    }
                    .padding(.bottom, 10)
                }
                .padding(.top, 12)
            }
        }
        .navigationTitle("CytoCount")
        .navigationBarTitleDisplayMode(.inline)
        .navigationDestination(isPresented: $goToCalibrate) {
            CalibrateView()
        }
        .alert("Camera Not Ready", isPresented: $showCameraNotReady) {
            Button("OK", role: .cancel) {}
        } message: {
            Text("\(camera.statusText)\n\nNo photo was taken. You can import a photo or load a demo slide instead.")
        }
        .onAppear { camera.start() }
        .onDisappear { camera.stop() }
    }

    /// Last four digits of the current time in seconds, to tell sample names apart.
    private static func timeSuffix() -> Int {
        Int(Date().timeIntervalSince1970) % 10000
    }
}

private struct HUDChip: View {
    let icon: String
    let text: String
    let tint: Color

    var body: some View {
        HStack(spacing: 5) {
            Image(systemName: icon)
                .font(.caption2.weight(.bold))
                .foregroundColor(tint)
            Text(text)
                .font(.system(.caption, design: .monospaced).weight(.semibold))
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(.ultraThinMaterial, in: Capsule())
    }
}

private struct OpticalReticleOverlay: View {
    let gridMode: GridMode
    let accent: Color

    var body: some View {
        GeometryReader { geo in
            let side = min(geo.size.width, geo.size.height) * 0.72
            let rect = CGRect(
                x: (geo.size.width - side) * 0.5,
                y: (geo.size.height - side) * 0.5,
                width: side,
                height: side
            )
            let divs = gridMode == .fullGrid3mm ? 3 : 4
            Path { path in
                path.addRect(rect)
                for i in 1 ..< divs {
                    let frac = CGFloat(i) / CGFloat(divs)
                    path.move(to: CGPoint(x: rect.minX + side * frac, y: rect.minY))
                    path.addLine(to: CGPoint(x: rect.minX + side * frac, y: rect.maxY))
                    path.move(to: CGPoint(x: rect.minX, y: rect.minY + side * frac))
                    path.addLine(to: CGPoint(x: rect.maxX, y: rect.minY + side * frac))
                }
            }
            .stroke(accent.opacity(0.45), style: StrokeStyle(lineWidth: 1, dash: [5, 5]))
        }
    }
}

private struct LiveCameraPreview: UIViewRepresentable {
    let session: AVCaptureSession
    let onTap: (CGPoint, CGPoint) -> Void

    func makeUIView(context: Context) -> PreviewUIView {
        let v = PreviewUIView()
        v.videoPreviewLayer.session = session
        v.videoPreviewLayer.videoGravity = .resizeAspectFill
        v.onTap = onTap
        return v
    }

    func updateUIView(_ uiView: PreviewUIView, context: Context) {
        uiView.videoPreviewLayer.session = session
    }

    final class PreviewUIView: UIView {
        var onTap: ((CGPoint, CGPoint) -> Void)?
        override class var layerClass: AnyClass { AVCaptureVideoPreviewLayer.self }
        var videoPreviewLayer: AVCaptureVideoPreviewLayer { layer as! AVCaptureVideoPreviewLayer }

        override init(frame: CGRect) {
            super.init(frame: frame)
            addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(handleTap(_:))))
        }

        required init?(coder: NSCoder) { fatalError() }

        @objc private func handleTap(_ gr: UITapGestureRecognizer) {
            let pt = gr.location(in: self)
            let dev = videoPreviewLayer.captureDevicePointConverted(fromLayerPoint: pt)
            onTap?(pt, dev)
        }
    }
}
