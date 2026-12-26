import Foundation
#if canImport(XCTest)
import XCTest
#endif
@testable import CytoCountCore

/// Crowding, mixed samples, nuclei, cell profiles and verdicts
extension CytoCountCoreTests {
    // MARK: Drawing

    /// A flat, slightly noisy field of 1 px/µm with live cells (bright middle, dark rim) and stained ones
    private func field(_ cells: [(x: Double, y: Double, radius: Double, isLive: Bool)], side: Int = 600) -> RGBImageBuffer {
        var planes = [Float(0.83), 0.84, 0.82].map { [Float](repeating: $0, count: side * side) }
        for cell in cells {
            let reach = Int(cell.radius * 1.8) + 1
            for y in max(0, Int(cell.y) - reach) ... min(side - 1, Int(cell.y) + reach) {
                for x in max(0, Int(cell.x) - reach) ... min(side - 1, Int(cell.x) + reach) {
                    let d = hypot(Double(x) - cell.x, Double(y) - cell.y) / cell.radius
                    let live = 1 + 0.24 * exp(-pow(d / 0.56, 2)) - 0.38 * exp(-pow((d - 0.88) / 0.2, 2))
                    let stain = 0.62 * max(0, 1 - pow(min(1.5, d / 1.02), 3))
                    for (k, share) in [0.86, 0.68, 0.28].enumerated() {
                        planes[k][y * side + x] = min(1, planes[k][y * side + x] * Float(cell.isLive ? live : 1 - stain * share))
                    }
                }
            }
        }
        var state: UInt64 = 7
        planes = planes.map { plane in
            FloatImageOps.gaussianBlur(plane, width: side, height: side, sigma: 0.6).map { v in
                state = state &* 6_364_136_223_846_793_005 &+ 1_442_695_040_888_963_407
                let noise = (Float(state >> 40) / Float(1 << 24) - 0.5) * 3.46 * 0.004
                return max(0, min(1, ((v + noise) * 255).rounded() / 255))
            }
        }
        return RGBImageBuffer(width: side, height: side, r: planes[0], g: planes[1], b: planes[2])
    }

    private func analyze(_ image: RGBImageBuffer, _ profile: CellProfile = .cellLine, scale: Double = 1) -> AnalysisResult {
        var params = DetectionParams(gridMode: .freeFOV, manualPxPerMicron: scale)
        params.apply(profile)
        return CellDetector.analyze(image: image, params: params)
    }

    /// `rows` by `rows` places in a field of 600 px, far apart
    private func places(_ rows: Int, step: Double = 55) -> [(x: Double, y: Double)] {
        (0 ..< rows * rows).map { (40 + Double($0 % rows) * step, 40 + Double($0 / rows) * step) }
    }

    // MARK: Crowding

    /// Noise is a property of the camera, whatever is on the slide
    func testNoiseDoesNotGrowWithCells() {
        func noise(_ rows: Int, step: Double) -> Double {
            let prep = ImagePreprocessor.preprocess(field(places(rows, step: step).map { ($0.x, $0.y, 7, true) }))
            return CellFocus.noiseLevel(prep.flatLuma, mask: prep.fovMask, width: prep.width, height: prep.height)
        }
        let few = noise(4, step: 120), many = noise(25, step: 21)
        XCTAssertTrue(few > 0.002 && few < 0.012, "\(few)")
        XCTAssertTrue(many < 0.03, "Hardly any open glass is left, and still \(many)")
    }

    /// Glass between touching cells is not bright just because dark rims cover most of the view
    func testGlassLevel() {
        let open = [Float](repeating: 1, count: 900) + [Float](repeating: 0.7, count: 100)
        let crowded = [Float](repeating: 1, count: 350) + (0 ..< 650).map { 0.7 + 0.25 * Float($0) / 650 }
        XCTAssertTrue(CellDetector.glassLevel(open) == 1 && FloatImageOps.median(crowded) < 0.95)
        XCTAssertTrue(abs(CellDetector.glassLevel(crowded) - 1) < 0.01, "\(CellDetector.glassLevel(crowded))")
    }

    /// Live cells 3 px wide, 3000 per mm², are nearly all missed. The slide must not read as thin or as fine because of it.
    func testUnresolvedCellsReadAsSaturated() {
        let side = 300, scale = 0.24, want = Int(3000 * pow(Double(side) / scale / 1000, 2))
        var state: UInt64 = 5
        func random() -> Double {
            state = state &* 6_364_136_223_846_793_005 &+ 1_442_695_040_888_963_407
            return Double(state >> 40) / Double(1 << 24) * Double(side - 1)
        }
        let cells = (0 ..< want).map { _ in (x: random(), y: random(), radius: 7 * scale, isLive: true) }
        let result = analyze(field(cells, side: side), scale: scale), s = result.summary
        XCTAssertTrue(s.totalCount * 4 < want, "\(s.totalCount) of \(want) found")
        XCTAssertTrue(s.rangeStatus == "saturated" && (s.unexplainedPct ?? 0) >= 10, "\(s.rangeStatus), \(s.unexplainedPct ?? -1)%")
        XCTAssertTrue(!s.viabilityAvailable && result.quality.status == .warn && result.verdicts == [.crowdingSaturated])
    }

    /// Cells that were found are explained, and the dark edge of an eyepiece view is nothing on the slide
    func testUnexplainedForeground() {
        let sparse = analyze(field(places(10).map { ($0.x, $0.y, 7, true) }))
        XCTAssertTrue(sparse.summary.totalCount == 100 && (sparse.summary.unexplainedPct ?? 9) < 0.5)
        XCTAssertTrue((3 ... 12).contains(sparse.summary.occupiedPct ?? 0), "\(sparse.summary.occupiedPct ?? -1)%")
        let blank = CellDetector.analyze(
            image: SyntheticMicrograph.generate(width: 720, height: 720, numLive: 0, numDead: 0, clumpPairs: 0).buffer
        )
        XCTAssertTrue(
            blank.quality.eyepieceVignetteDetected && blank.summary.rangeStatus == "none"
                && (blank.summary.unexplainedPct ?? 9) < 1 && blank.summary.largeBlobFovFraction == 0,
            "\(blank.summary.rangeStatus), \(blank.summary.unexplainedPct ?? -1)%, \(blank.quality.warnings)"
        )
    }

    /// A large dark area is reported as a share of the view, and hides the cells under it
    func testLargeDarkArea() {
        func blot(_ radius: Double) -> AnalysisResult {
            var image = field(places(10).map { ($0.x, $0.y, 7, true) })
            for y in 0 ..< 600 {
                for x in 0 ..< 600 where hypot(Double(x) - 300, Double(y) - 300) < radius {
                    let i = y * 600 + x
                    (image.r[i], image.g[i], image.b[i]) = (0.2, 0.2, 0.25)
                }
            }
            return analyze(image)
        }
        let small = blot(60).summary, large = blot(110).summary
        XCTAssertTrue((small.largeBlobFovFraction ?? 0) < 0.05 && small.rangeStatus != "saturated", "\(small.largeBlobFovFraction ?? -1)")
        XCTAssertTrue((large.largeBlobFovFraction ?? 0) >= 0.05 && large.rangeStatus == "saturated", "\(large.largeBlobFovFraction ?? -1)")
    }

    /// What the photo showed survives an edit of the cells
    func testRecountKeepsEvidence() {
        var result = analyze(field(places(10).map { ($0.x, $0.y, 7, true) }))
        result.evidence.unexplainedPct = 40
        result.cells.removeAll()
        result.recount()
        XCTAssertTrue(result.summary.rangeStatus == "saturated" && result.verdicts == [.crowdingSaturated])
        XCTAssertTrue(!result.showsViability && result.withholdsVolumes && !result.summary.warnings.contains { $0.contains("no color") })
    }

    /// Deep erosion takes a shortcut, which must not change it
    func testDeepErosion() {
        let w = 90, h = 70
        let mask = (0 ..< w * h).map { hypot(Double($0 % w) - 40, Double($0 / w) - 30) < 32 && $0 % 997 != 0 }
        let steps = (0 ..< 7).reduce(mask) { m, _ in FloatImageOps.erodeMask(m, width: w, height: h, iterations: 1) }
        XCTAssertTrue(FloatImageOps.erodeMask(mask, width: w, height: h, iterations: 7) == steps && steps.contains(true))
    }

    // MARK: Mixed samples and clumps

    func testTwoKindsOfCells() {
        let small = (0 ..< 30).map { 4 + 0.02 * Double($0) }, large = (0 ..< 12).map { 9 + 0.05 * Double($0) }
        let both = PhotoLook.sizes(of: small + large)
        XCTAssertTrue(both.count == 2 && abs(both[0] - 4.29) < 0.02 && abs(both[1] - 9.275) < 0.02, "\(both)")
        XCTAssertTrue(PhotoLook.sizes(of: small).count == 1)
        // A few specks are not a kind of cell
        XCTAssertTrue(PhotoLook.sizes(of: [1.5, 1.6, 1.7, 1.8, 1.9] + large + large.map { $0 + 0.6 }.sorted()).count == 1)
    }

    /// Monocytes outnumber the lymphocytes of a blood sample here, and must not make them look like specks
    func testSmallCellsAmongLargeOnes() {
        let cells = places(10).enumerated().map { i, p in (x: p.x, y: p.y, radius: i % 5 < 2 ? 3.6 : 8.5, isLive: true) }
        let found = analyze(field(cells), .pbmcMixed).cells
        let missed = cells.filter { c in !found.contains { hypot($0.x - c.x, $0.y - c.y) < 4 } }
        XCTAssertTrue(missed.count <= 2 && found.count <= 102, "\(found.count) found, small ones missed: \(missed.filter { $0.radius < 5 }.count)")
    }

    /// The outline of a cell in a compact clump takes in its neighbors. Clumps alone must not set the usual size.
    func testCompactLiveClumps() {
        var cells: [(x: Double, y: Double, radius: Double, isLive: Bool)] = []
        for center in places(3, step: 200).map({ (x: $0.x + 40, y: $0.y + 40) }) {
            cells.append((center.x, center.y, 7, true))
            for k in 0 ..< 6 { cells.append((center.x + 14 * cos(Double(k) * .pi / 3), center.y + 14 * sin(Double(k) * .pi / 3), 7, true)) }
        }
        let found = analyze(field(cells)).cells
        let missed = cells.filter { c in !found.contains { hypot($0.x - c.x, $0.y - c.y) < 5 } }.count
        XCTAssertTrue(cells.count == 63 && missed <= 3 && found.count <= 66, "\(found.count) found, \(missed) of 63 missed")
    }

    // MARK: Nuclei and small cells

    /// Stained or not, every nucleus counts, and none is dead
    func testNucleiMode() {
        let cells = places(9).enumerated().map { i, p in (x: p.x, y: p.y, radius: 5.0, isLive: i % 3 == 0) }
        let image = field(cells)
        let nuclei = analyze(image, .nuclei), s = nuclei.summary
        XCTAssertTrue(abs(s.includedTotal - 81) <= 2 && s.includedLive == s.includedTotal && s.includedDead == 0, "\(s.includedTotal)")
        XCTAssertTrue(!s.viabilityAvailable && s.viabilityCI95Low == nil && s.warningCodes.contains("VIABILITY_UNAVAILABLE"))
        let words = (s.warnings + nuclei.quality.warnings).joined(separator: " ").lowercased()
        XCTAssertTrue(!words.contains("viability") && !words.contains("dead") && nuclei.quality.status == .pass, words)
        let asCells = analyze(image, .pbmcMixed).summary
        XCTAssertTrue(asCells.viabilityAvailable && asCells.includedDead >= 50, "\(asCells.includedDead) stained")
        // The meaning of the stain alone decides, whatever the viability setting says
        var params = DetectionParams(gridMode: .freeFOV, manualPxPerMicron: 1)
        params.stainSemantics = "stained_is_target"
        XCTAssertTrue(!params.reportsViability && !CellDetector.analyze(image: image, params: params).viabilityAvailable)
    }

    /// The width of an expected cell in working pixels decides, not the sizes that were measured
    func testSmallCellLimits() {
        let image = field(places(10).map { ($0.x, $0.y, 7, true) })
        func result(_ widthPx: Double) -> AnalysisResult {
            CellDetector.analyze(image: image, params: DetectionParams(
                gridMode: .freeFOV, manualPxPerMicron: 1, expectedDiameterUm: widthPx
            ))
        }
        let states = [5.4, 5.6, 6.4, 6.6].map { width -> (Bool, Bool) in
            let r = result(width)
            return (r.quality.warningCodes.contains("SMALL_CELL_RES"), r.viabilityAvailable)
        }
        XCTAssertTrue(states.map(\.0) == [true, true, true, false], "\(states)")
        XCTAssertTrue(states.map(\.1) == [false, true, true, true], "\(states)")
        XCTAssertTrue(result(5.4).summary.warnings.contains { $0.contains("Viability withheld") && !$0.contains("color") })
    }

    // MARK: Engine contract

    /// Profiles, range limits, codes and verdict order are those of `contract/spec.json`
    func testContractFile() {
        let root = (0 ..< 5).reduce(URL(fileURLWithPath: #filePath)) { url, _ in url.deletingLastPathComponent() }
        guard let data = try? Data(contentsOf: root.appendingPathComponent("contract/spec.json")),
              let spec = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let profiles = spec["cell_profiles"] as? [String: [String: Any]],
              let range = spec["range_thresholds"] as? [String: Double] else {
            XCTAssertTrue(false, "contract/spec.json cannot be read")
            return
        }
        XCTAssertTrue(Set(profiles.keys) == Set(CellProfile.allCases.map(\.rawValue)))
        for profile in CellProfile.allCases {
            let wanted = profiles[profile.rawValue] ?? [:]
            var params = DetectionParams(gridMode: .fullGrid3mm, dilutionFactor: 5)
            params.apply(profile)
            let numbers: [(String, Double)] = [
                ("min_cell_diameter_um", params.minCellDiameterUm), ("max_cell_diameter_um", params.maxCellDiameterUm),
                ("expected_diameter_um", params.expectedDiameterUm), ("min_circularity", params.minCircularity),
                ("min_solidity", params.minSolidity), ("max_aspect_ratio", params.maxAspectRatio),
            ]
            XCTAssertTrue(numbers.allSatisfy { wanted[$0.0] as? Double == $0.1 }, "\(profile): \(numbers)")
            XCTAssertTrue(
                wanted["beta"] as? Bool == profile.isBeta && wanted["stain_semantics"] as? String == params.stainSemantics
                    && wanted["viability_applicable"] as? Bool == params.viabilityApplicable && params.cellProfile == profile.rawValue,
                "\(profile)"
            )
            XCTAssertTrue(params.gridMode == .fullGrid3mm && params.dilutionFactor == 5, "A profile leaves the grid alone")
        }
        let limits: [String: Double] = [
            "low_severe_n": Double(CountRange.lowSevereCount), "low_caution_n": Double(CountRange.lowCautionCount),
            "unexplained_caution_pct": CountRange.unexplainedCautionPct, "unexplained_saturated_pct": CountRange.unexplainedSaturatedPct,
            "occupied_caution_pct": CountRange.occupiedCautionPct, "packing_caution": CountRange.packingCaution,
            "packing_high": CountRange.packingHigh, "large_blob_saturated_fov": CountRange.largeBlobSaturatedFov,
        ]
        XCTAssertTrue(range == limits)
        XCTAssertTrue(spec["warning_codes"] as? [String] == WarningCode.allCases.map(\.rawValue))
        XCTAssertTrue(spec["range_statuses"] as? [String] == CountRange.allCases.map(\.rawValue))
        let order = (spec["verdict_priority"] as? [String] ?? []).filter { CountVerdict(rawValue: $0) != nil }
        XCTAssertTrue(order == CountVerdict.allCases.map(\.rawValue), "\(order)")
    }

    // MARK: Verdicts

    func testVerdicts() {
        func result(
            cells: Int, focus: Double = 80, unexplained: Double? = 0, estimated: Bool = false, ambiguous: Bool = false
        ) -> AnalysisResult {
            let params = DetectionParams()
            var list = (0 ..< cells).map {
                DetectedCell(
                    id: $0, x: 500, y: 500, radiusPx: 5, diameterUm: 12, areaPx: 78, circularity: 1, solidity: 1, isLive: true,
                    confidence: 1
                )
            }
            let calibration = GridCalibration(
                pxPerMicron: 1, gridMode: .singleSquare1mm, originX: 0, originY: 0, gridWidthPx: 1000, gridHeightPx: 1000,
                scaleEstimated: estimated, scaleAmbiguous: ambiguous
            )
            let evidence = PhotoEvidence(unexplainedPct: unexplained)
            let summary = CountingEngine.summarize(
                cells: &list, calibration: calibration, params: params, imageSize: (1000, 1000), evidence: evidence
            )
            let quality = QualityMetrics(
                focusScore: focus, glareRatio: 0, illuminationUniformity: 1, eyepieceVignetteDetected: false, fovCoverageRatio: 1,
                warnings: [], status: focus < 10 ? .fail : .pass,
                // The codes of the first count stay here and must be ignored after an edit
                warningCodes: (focus < 10 ? ["FOCUS_FAIL"] : []) + ["LOW_COUNT"]
            )
            return AnalysisResult(
                imageWidth: 1000, imageHeight: 1000, cells: list, calibration: calibration, quality: quality, summary: summary,
                params: params, timingsMs: [:], evidence: evidence
            )
        }
        let good = result(cells: 150), low = result(cells: 12), dense = result(cells: 12, unexplained: 30)
        XCTAssertTrue(good.verdicts.isEmpty && good.showsViability && !good.withholdsVolumes)
        XCTAssertTrue(low.verdicts == [.lowCount] && low.showsViability && !low.withholdsVolumes, "A low count is only imprecise")
        XCTAssertTrue(dense.verdicts == [.crowdingSaturated] && !dense.showsViability && dense.withholdsVolumes)
        let guess = result(cells: 150, estimated: true), unsure = result(cells: 150, ambiguous: true)
        XCTAssertTrue(guess.verdicts == [.scaleEstimated] && guess.withholdsVolumes && guess.showsViability)
        XCTAssertTrue(unsure.verdicts == [.scaleAmbiguous] && unsure.withholdsVolumes)
        // The scale is named first, and the blur still hides the viability
        let both = result(cells: 150, focus: 4, ambiguous: true)
        XCTAssertTrue(both.verdicts == [.scaleAmbiguous, .focusFail] && !both.showsViability && both.withholdsVolumes)
    }
}
