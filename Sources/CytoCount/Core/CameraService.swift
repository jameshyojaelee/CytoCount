import AVFoundation
import CoreImage
import UIKit

@MainActor
public final class CameraController: NSObject, ObservableObject {
    @Published public var isReady = false
    @Published public var permissionDenied = false
    @Published public var torchOn = false
    @Published public var focusScore: Double = 0
    @Published public var glareRatio: Double = 0
    @Published public var statusText: String = "Preparing camera…"

    public let session = AVCaptureSession()
    private let photoOutput = AVCapturePhotoOutput()
    private let videoOutput = AVCaptureVideoDataOutput()
    private let queue = DispatchQueue(label: "com.cytocount.camera")
    private let ciContext = CIContext(options: [.useSoftwareRenderer: false])
    private var captureCompletion: ((UIImage?) -> Void)?
    private var frameCounter = 0

    public func start() {
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized:
            configureAndStart()
        case .notDetermined:
            AVCaptureDevice.requestAccess(for: .video) { granted in
                Task { @MainActor in
                    if granted { self.configureAndStart() }
                    else {
                        self.permissionDenied = true
                        self.statusText = "Camera access denied"
                    }
                }
            }
        default:
            permissionDenied = true
            statusText = "Camera access denied"
        }
    }

    public func stop() {
        queue.async { [session] in
            if session.isRunning { session.stopRunning() }
            Task { @MainActor in self.isReady = false }
        }
    }

    public func captureStill(completion: @escaping (UIImage?) -> Void) {
        guard isReady else { completion(nil); return }
        captureCompletion = completion
        queue.async { [photoOutput] in
            let settings = AVCapturePhotoSettings()
            photoOutput.capturePhoto(with: settings, delegate: self)
        }
    }

    public func toggleTorch() {
        torchOn.toggle()
        let enabled = torchOn
        queue.async {
            guard let device = AVCaptureDevice.default(for: .video), device.hasTorch else { return }
            try? device.lockForConfiguration()
            device.torchMode = enabled ? .on : .off
            device.unlockForConfiguration()
        }
    }

    public func focus(at devicePoint: CGPoint) {
        queue.async {
            guard let device = AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .back) else { return }
            try? device.lockForConfiguration()
            if device.isFocusPointOfInterestSupported {
                device.focusPointOfInterest = devicePoint
                device.focusMode = .autoFocus
            }
            if device.isExposurePointOfInterestSupported {
                device.exposurePointOfInterest = devicePoint
                device.exposureMode = .autoExpose
            }
            device.unlockForConfiguration()
        }
    }

    private func configureAndStart() {
        queue.async {
            self.session.beginConfiguration()
            self.session.sessionPreset = .photo
            self.session.inputs.forEach { self.session.removeInput($0) }
            self.session.outputs.forEach { self.session.removeOutput($0) }

            guard let device = AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .back),
                  let input = try? AVCaptureDeviceInput(device: device),
                  self.session.canAddInput(input)
            else {
                self.session.commitConfiguration()
                Task { @MainActor in self.statusText = "Camera unavailable (use Import or Demo)" }
                return
            }
            self.session.addInput(input)
            if self.session.canAddOutput(self.photoOutput) { self.session.addOutput(self.photoOutput) }
            if self.session.canAddOutput(self.videoOutput) {
                self.videoOutput.alwaysDiscardsLateVideoFrames = true
                self.videoOutput.setSampleBufferDelegate(self, queue: self.queue)
                self.session.addOutput(self.videoOutput)
            }
            self.session.commitConfiguration()
            self.session.startRunning()
            Task { @MainActor in
                self.isReady = self.session.isRunning
                self.statusText = self.isReady ? "Align hemocytometer square" : "Camera stopped"
            }
        }
    }
}

extension CameraController: AVCapturePhotoCaptureDelegate {
    nonisolated public func photoOutput(_: AVCapturePhotoOutput, didFinishProcessingPhoto photo: AVCapturePhoto, error: Error?) {
        let img = photo.fileDataRepresentation().flatMap { UIImage(data: $0) }.map { ImageBridge.normalizedUp($0) }
        Task { @MainActor in
            self.captureCompletion?(img)
            self.captureCompletion = nil
        }
    }
}

extension CameraController: AVCaptureVideoDataOutputSampleBufferDelegate {
    nonisolated public func captureOutput(_: AVCaptureOutput, didOutput sampleBuffer: CMSampleBuffer, from _: AVCaptureConnection) {
        // Throttle live sharpness/glare checks to ~4 Hz
        guard let pb = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        let ci = CIImage(cvPixelBuffer: pb).transformed(by: CGAffineTransform(scaleX: 0.25, y: 0.25))
        let kernel: [CGFloat] = [0, 1, 0, 1, -4, 1, 0, 1, 0]
        let lap = ci.applyingFilter("CIConvolution3X3", parameters: [
            "inputWeights": CIVector(values: kernel, count: 9),
            "inputBias": 0.5,
        ])
        let avg = lap.applyingFilter("CIAreaAverage", parameters: [kCIInputExtentKey: CIVector(cgRect: lap.extent)])
        var rgba = [UInt8](repeating: 0, count: 4)
        ciContext.render(avg, toBitmap: &rgba, rowBytes: 4, bounds: CGRect(x: 0, y: 0, width: 1, height: 1), format: .RGBA8, colorSpace: CGColorSpaceCreateDeviceRGB())
        let deviation = abs(Double(rgba[0]) / 255.0 - 0.5) * 400.0

        Task { @MainActor in
            self.frameCounter += 1
            if self.frameCounter % 6 == 0 {
                self.focusScore = deviation
            }
        }
    }
}
