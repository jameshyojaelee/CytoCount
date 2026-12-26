import Accelerate
@preconcurrency import AVFoundation
import CoreImage
import UIKit

/// Camera state for SwiftUI. All capture work happens in `CameraWorker`, off the main thread.
@MainActor
public final class CameraController: ObservableObject {
    @Published public var isReady = false
    @Published public var permissionDenied = false
    @Published public var torchOn = false
    /// Sharpness of the live image as a share of the best of the last seconds; nil until the focus has been moved.
    /// See `LiveFocusGauge` for why this is not the focus score of a result.
    @Published public var focusShare: Double?
    @Published public var statusText: String = "Preparing camera…"

    public var session: AVCaptureSession { worker.session }
    private let worker = CameraWorker()
    private var focusGauge = LiveFocusGauge()
    private var captureCompletion: ((UIImage?) -> Void)?

    public init() {}

    public func start() {
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized:
            configureAndStart()
        case .notDetermined:
            Task {
                if await AVCaptureDevice.requestAccess(for: .video) { configureAndStart() } else { showDenied() }
            }
        default:
            showDenied()
        }
    }

    public func stop() {
        isReady = false
        torchOn = false // the system turns the torch off with the session
        worker.stop()
    }

    public func captureStill(completion: @escaping (UIImage?) -> Void) {
        guard isReady else { completion(nil); return }
        captureCompletion = completion
        worker.capturePhoto { [weak self] image in
            Task { @MainActor in
                self?.captureCompletion?(image)
                self?.captureCompletion = nil
            }
        }
    }

    public func toggleTorch() {
        worker.setTorch(!torchOn) { [weak self] isOn in
            Task { @MainActor in self?.torchOn = isOn }
        }
    }

    public func focus(at devicePoint: CGPoint) {
        worker.focus(at: devicePoint)
    }

    private func showDenied() {
        permissionDenied = true
        statusText = "Camera access denied. Allow it in Settings > Privacy & Security > Camera."
    }

    private func configureAndStart() {
        permissionDenied = false
        focusGauge = LiveFocusGauge()
        focusShare = nil
        worker.start(
            onSharpness: { [weak self] score in
                Task { @MainActor in
                    guard let self else { return }
                    self.focusGauge.add(score)
                    self.focusShare = self.focusGauge.shareOfBest
                }
            },
            completion: { [weak self] outcome in
                Task { @MainActor in
                    guard let self else { return }
                    self.isReady = outcome == .running
                    switch outcome {
                    case .running: self.statusText = "Align hemocytometer square"
                    case .stopped: self.statusText = "Camera stopped"
                    case .unavailable: self.statusText = "Camera unavailable (use Import or Demo)"
                    }
                }
            }
        )
    }
}

/// Owns the capture session. `@unchecked Sendable` because every mutable property is only touched on
/// `queue`, which is also the queue of the video frame delegate.
private final class CameraWorker: NSObject, @unchecked Sendable {
    enum Outcome: Sendable { case running, stopped, unavailable }

    let session = AVCaptureSession()
    private let queue = DispatchQueue(label: "com.cytocount.camera")
    private let photoOutput = AVCapturePhotoOutput()
    private let videoOutput = AVCaptureVideoDataOutput()
    private let sharpness = LiveSharpnessMeter()
    private var device: AVCaptureDevice?
    private var onSharpness: (@Sendable (Double) -> Void)?
    private var onPhoto: (@Sendable (UIImage?) -> Void)?
    private var lastSharpnessTime = CMTime.invalid

    /// Seconds between live sharpness readings.
    private static let sharpnessInterval = 0.25

    func start(
        onSharpness: @escaping @Sendable (Double) -> Void,
        completion: @escaping @Sendable (Outcome) -> Void
    ) {
        queue.async {
            self.onSharpness = onSharpness
            guard self.configure() else { completion(.unavailable); return }
            self.session.startRunning()
            completion(self.session.isRunning ? .running : .stopped)
        }
    }

    func stop() {
        queue.async {
            if self.session.isRunning { self.session.stopRunning() }
        }
    }

    func capturePhoto(completion: @escaping @Sendable (UIImage?) -> Void) {
        queue.async {
            // capturePhoto raises an exception without an active connection.
            guard self.photoOutput.connection(with: .video)?.isActive == true else { completion(nil); return }
            self.onPhoto = completion
            self.photoOutput.capturePhoto(with: AVCapturePhotoSettings(), delegate: self)
        }
    }

    /// Reports the state the torch is actually in afterwards.
    func setTorch(_ enabled: Bool, completion: @escaping @Sendable (Bool) -> Void) {
        queue.async {
            guard let device = self.device, device.hasTorch else { completion(false); return }
            let mode: AVCaptureDevice.TorchMode = enabled ? .on : .off
            if device.isTorchModeSupported(mode) {
                self.withLock(on: device) { device.torchMode = mode }
            }
            completion(device.torchMode == .on)
        }
    }

    func focus(at point: CGPoint) {
        queue.async {
            guard let device = self.device else { return }
            self.withLock(on: device) {
                if device.isFocusPointOfInterestSupported, device.isFocusModeSupported(.autoFocus) {
                    device.focusPointOfInterest = point
                    device.focusMode = .autoFocus
                }
                if device.isExposurePointOfInterestSupported, device.isExposureModeSupported(.autoExpose) {
                    device.exposurePointOfInterest = point
                    device.exposureMode = .autoExpose
                }
            }
        }
    }

    /// Changing a device that could not be locked raises an exception, so `change` runs only after a lock.
    private func withLock(on device: AVCaptureDevice, _ change: () -> Void) {
        do { try device.lockForConfiguration() } catch { return }
        defer { device.unlockForConfiguration() }
        change()
    }

    private func configure() -> Bool {
        session.beginConfiguration()
        defer { session.commitConfiguration() }
        session.sessionPreset = .photo
        session.inputs.forEach { session.removeInput($0) }
        session.outputs.forEach { session.removeOutput($0) }
        device = nil

        guard let camera = AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .back),
              let input = try? AVCaptureDeviceInput(device: camera),
              session.canAddInput(input)
        else { return false }
        session.addInput(input)
        device = camera
        if session.canAddOutput(photoOutput) { session.addOutput(photoOutput) }
        if session.canAddOutput(videoOutput) {
            videoOutput.alwaysDiscardsLateVideoFrames = true
            videoOutput.setSampleBufferDelegate(self, queue: queue)
            session.addOutput(videoOutput)
        }
        return true
    }
}

extension CameraWorker: AVCapturePhotoCaptureDelegate {
    func photoOutput(_: AVCapturePhotoOutput, didFinishProcessingPhoto photo: AVCapturePhoto, error: Error?) {
        let image = error == nil
            ? photo.fileDataRepresentation().flatMap { UIImage(data: $0) }.map { ImageBridge.normalizedUp($0) }
            : nil
        queue.async {
            self.onPhoto?(image)
            self.onPhoto = nil
        }
    }
}

extension CameraWorker: AVCaptureVideoDataOutputSampleBufferDelegate {
    func captureOutput(_: AVCaptureOutput, didOutput sampleBuffer: CMSampleBuffer, from _: AVCaptureConnection) {
        // Skip frames before doing any Core Image work.
        let time = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
        if lastSharpnessTime.isValid {
            let elapsed = CMTimeGetSeconds(CMTimeSubtract(time, lastSharpnessTime))
            if elapsed >= 0, elapsed < Self.sharpnessInterval { return }
        }
        lastSharpnessTime = time
        guard let pixels = CMSampleBufferGetImageBuffer(sampleBuffer),
              let score = sharpness.score(CIImage(cvPixelBuffer: pixels))
        else { return }
        onSharpness?(score)
    }
}

/// Turns live sharpness readings into a gauge for turning the focus knob.
///
/// A live frame cannot be judged on the scale of `QualityMetrics.focusScore` (soft below 25, blurred below 10). That one is
/// the sharpness of the counted cells, and a live reading is mostly that of the rulings, which can be sharp above blurred
/// cells. So the gauge only compares each reading with the best one near it in time, and the photo is judged when analyzed.
struct LiveFocusGauge {
    /// Share of the best reading from which the focus is about as good as it gets.
    static let nearBest = 0.9
    /// Readings to look back on: ten seconds at four per second.
    private static let memory = 40
    /// The best reading says something only if the others were clearly lower.
    private static let leastRange = 1.3
    private var recent: [Double] = []

    mutating func add(_ score: Double) {
        guard score.isFinite else { return }
        recent = (recent + [max(0, score)]).suffix(Self.memory)
    }

    /// Nil until the readings differ enough to tell a good focus from a bad one.
    var shareOfBest: Double? {
        guard let now = recent.last, let best = recent.max(), let least = recent.min(), best > 0, best >= Self.leastRange * least else {
            return nil
        }
        return now / best
    }
}

/// Focus measure for live frames: variance of the brightness Laplacian.
final class LiveSharpnessMeter {
    /// No color management, so values stay on the same gamma-encoded scale the counting engine uses.
    private let context = CIContext(options: [.workingColorSpace: NSNull(), .cacheIntermediates: false])
    private static let maxSide: CGFloat = 960
    /// Only sets the unit, because readings are compared with each other alone.
    private static let laplacianScale = 200.0

    func score(_ image: CIImage) -> Double? {
        let longSide = max(image.extent.width, image.extent.height)
        guard longSide.isFinite, longSide >= 8 else { return nil }
        let scale = min(1, Self.maxSide / longSide)
        let scaled = image.transformed(by: CGAffineTransform(scaleX: scale, y: scale))
        // Leave out the outermost pixels, which are blended with the empty area around the frame.
        let area = scaled.extent.insetBy(dx: 2, dy: 2).integral
        let width = Int(area.width)
        let height = Int(area.height)
        guard width > 2, height > 2 else { return nil }

        let luma = CIVector(x: 0.299, y: 0.587, z: 0.114, w: 0)
        let laplacian = scaled
            .applyingFilter("CIColorMatrix", parameters: [
                "inputRVector": luma, "inputGVector": luma, "inputBVector": luma,
            ])
            // The RGB variant keeps alpha; the plain one would zero it, as the weights add up to 0.
            .applyingFilter("CIConvolutionRGB3X3", parameters: [
                "inputWeights": CIVector(values: [0, 1, 0, 1, -4, 1, 0, 1, 0], count: 9),
                "inputBias": 0,
            ])
            .cropped(to: area)

        // Float output keeps the negative half of the Laplacian.
        var values = [Float](repeating: 0, count: width * height)
        values.withUnsafeMutableBytes { bytes in
            guard let base = bytes.baseAddress else { return }
            context.render(
                laplacian, toBitmap: base, rowBytes: width * MemoryLayout<Float>.stride,
                bounds: area, format: .Rf, colorSpace: nil
            )
        }

        var mean: Float = 0
        var deviation: Float = 0
        vDSP_normalize(values, 1, nil, 1, &mean, &deviation, vDSP_Length(values.count))
        let scaledDeviation = Double(deviation) * Self.laplacianScale
        return scaledDeviation * scaledDeviation
    }
}
