import CytoCountCore
import SwiftUI

struct CalibrateView: View {
    @EnvironmentObject private var appState: AppState
    @EnvironmentObject private var theme: ThemeManager
    @EnvironmentObject private var settings: SettingsStore
    @Environment(\.dismiss) private var dismiss

    @State private var usePerspectiveWarp = false
    @State private var corners: [CGPoint] = [] // Normalized [0..1] in top-left image coordinates: TL, TR, BR, BL

    var body: some View {
        let p = theme.palette
        VStack(spacing: 14) {
            if let img = appState.capturedImage {
                GeometryReader { geo in
                    let fit = ImageBridge.aspectFitRect(imageSize: img.size, in: geo.size)
                    ZStack {
                        Image(uiImage: img)
                            .resizable()
                            .scaledToFit()
                            .frame(width: geo.size.width, height: geo.size.height)

                        if usePerspectiveWarp && corners.count == 4 {
                            // Perspective quadrilateral overlay in exact fitted view coordinates
                            Path { path in
                                let pts = corners.map { pt in
                                    CGPoint(x: fit.minX + pt.x * fit.width, y: fit.minY + pt.y * fit.height)
                                }
                                path.move(to: pts[0])
                                path.addLines([pts[1], pts[2], pts[3], pts[0]])
                            }
                            .stroke(p.accent, lineWidth: 2)

                            ForEach(0 ..< 4, id: \.self) { idx in
                                let pos = CGPoint(
                                    x: fit.minX + corners[idx].x * fit.width,
                                    y: fit.minY + corners[idx].y * fit.height
                                )
                                Circle()
                                    .fill(p.accent)
                                    .frame(width: 26, height: 26)
                                    .overlay(Circle().stroke(Color.white, lineWidth: 2))
                                    .position(pos)
                                    .gesture(
                                        DragGesture()
                                            .onChanged { val in
                                                let nx = max(0, min(1, (val.location.x - fit.minX) / max(fit.width, 1)))
                                                let ny = max(0, min(1, (val.location.y - fit.minY) / max(fit.height, 1)))
                                                corners[idx] = CGPoint(x: nx, y: ny)
                                            }
                                    )
                            }
                        }
                    }
                }
                .background(p.elevated)
                .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(p.border, lineWidth: 1))
                .padding(.horizontal)

                LabCard {
                    VStack(spacing: 10) {
                        Toggle("4-Corner Perspective Correction", isOn: $usePerspectiveWarp)
                            .font(.subheadline.weight(.medium))

                        Picker("Field of View", selection: $settings.gridModeRaw) {
                            Text("1×1 mm (10×)").tag(GridMode.singleSquare1mm.rawValue)
                            Text("3×3 mm (4×)").tag(GridMode.fullGrid3mm.rawValue)
                            Text("Free FOV").tag(GridMode.freeFOV.rawValue)
                        }
                        .pickerStyle(.segmented)

                        HStack {
                            Text("Cell Type")
                                .font(.subheadline)
                                .foregroundColor(p.textSecondary)
                            Spacer()
                            CellTypePicker()
                                .pickerStyle(.menu)
                        }

                        HStack {
                            Text("Chamber")
                                .font(.subheadline)
                                .foregroundColor(p.textSecondary)
                            Spacer()
                            Picker("Chamber", selection: $settings.chamberTypeRaw) {
                                ForEach(ChamberType.allCases, id: \.rawValue) { c in
                                    Text(c.displayName).tag(c.rawValue)
                                }
                            }
                            .pickerStyle(.menu)
                        }
                    }
                }
                .padding(.horizontal)

                Button {
                    let finalImg: UIImage
                    if usePerspectiveWarp && corners.count == 4 {
                        let pxCorners = corners.map { pt in
                            CGPoint(x: pt.x * img.size.width, y: pt.y * img.size.height)
                        }
                        finalImg = ImageBridge.perspectiveCorrect(img, corners: pxCorners)
                    } else {
                        finalImg = img
                    }
                    appState.runAnalysis(on: finalImg)
                    appState.selectedTab = 1
                    dismiss()
                } label: {
                    Label("Analyze Micrograph", systemImage: "waveform.path.ecg")
                        .font(.headline)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 14)
                        .background(p.accent)
                        .foregroundColor(p.accentContrast)
                        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                }
                .padding(.horizontal)
                .padding(.bottom, 10)
            } else {
                Text("No image captured.")
                    .foregroundColor(p.textSecondary)
            }
        }
        .background(p.background.ignoresSafeArea())
        .navigationTitle("Calibrate & Analyze")
        .navigationBarTitleDisplayMode(.inline)
        .onAppear {
            if corners.isEmpty {
                corners = [
                    CGPoint(x: 0.12, y: 0.12),
                    CGPoint(x: 0.88, y: 0.12),
                    CGPoint(x: 0.88, y: 0.88),
                    CGPoint(x: 0.12, y: 0.88),
                ]
            }
        }
    }
}
