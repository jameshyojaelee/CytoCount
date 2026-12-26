import Foundation

public struct GridAnalysisResult: Sendable {
    let ambiguousPitch: Bool
    /// The 250 µm ruling runs on past a 1 mm border, which it never does on the selected chamber.
    var looksLikeOtherChamber = false
    public let calibration: GridCalibration
    public let gridMask: [Bool]
    public let inpaintedLuma: [Float]
    /// The planes with the rulings divided out; nil without a traced ruling or with suppression turned off.
    var cleaned: CleanedPlanes?
}

/// Answers "how much of this rectangle is visible?" from a summed-area table of the field-of-view mask.
private struct CoverageMap {
    let width: Int
    let height: Int
    private let sums: [Double]

    init(mask: [Bool], width: Int, height: Int) {
        self.width = width
        self.height = height
        let stride = width + 1
        var sums = [Double](repeating: 0, count: stride * (height + 1))
        for y in 0 ..< height {
            var row = 0.0
            for x in 0 ..< width {
                if mask[y * width + x] { row += 1 }
                sums[(y + 1) * stride + x + 1] = sums[y * stride + x + 1] + row
            }
        }
        self.sums = sums
    }

    var areaFraction: Double { sums[sums.count - 1] / Double(max(width * height, 1)) }

    /// Visible fraction of the full rectangle; the part outside the image counts as not visible.
    func fraction(x0: Double, y0: Double, x1: Double, y1: Double) -> Double {
        let area = (x1 - x0) * (y1 - y0)
        guard area > 0 else { return 0 }
        let visible = integral(x1, y1) - integral(x0, y1) - integral(x1, y0) + integral(x0, y0)
        return (max(0, min(1, visible / area)) * 10000).rounded() / 10000
    }

    /// Visible fraction of each square of a lattice, row-major.
    func squares(originX: Double, originY: Double, stepX: Double, stepY: Double, rows: Int, cols: Int) -> [Double] {
        (0 ..< rows * cols).map { i in
            let x0 = originX + Double(i % cols) * stepX
            let y0 = originY + Double(i / cols) * stepY
            return fraction(x0: x0, y0: y0, x1: x0 + stepX, y1: y0 + stepY)
        }
    }

    /// Visible pixels above and left of (x, y). Interpolating the table is exact for pixel-wide steps.
    private func integral(_ x: Double, _ y: Double) -> Double {
        let cx = max(0, min(Double(width), x)), cy = max(0, min(Double(height), y))
        let ix = min(width - 1, Int(cx)), iy = min(height - 1, Int(cy))
        let fx = cx - Double(ix), fy = cy - Double(iy)
        let stride = width + 1
        let i = iy * stride + ix
        return (sums[i] * (1 - fx) + sums[i + 1] * fx) * (1 - fy)
            + (sums[i + stride] * (1 - fx) + sums[i + stride + 1] * fx) * fy
    }
}

/// What to count when the 1×1 mm square first looks cut off, in working pixels.
private struct ClippedSquarePlan {
    let pxPerUm: Double
    /// Top-left of the 1×1 mm square.
    let boxX: Double
    let boxY: Double
    /// Visible fraction of the 1×1 mm square or, with a lattice, of each small square.
    let coverages: [Double]
    /// Nil when a fully visible 1×1 mm square was found after all.
    let lattice: SubSquareLattice?
}

/// Small ruled squares covering the whole image, in working pixels.
private struct SubSquareLattice {
    let originX: Double
    let originY: Double
    let stepX: Double
    let stepY: Double
    let rows: Int
    let cols: Int
    let areaMm2: Double
}

public enum GridDetector {
    /// Distance in µm between neighboring detected lines, and the scale that follows from it.
    private struct Ruling {
        var pxPerUm: Double
        var lineX: Double
        var lineY: Double
    }

    /// Widest line spacing, as a fraction of the shorter image side, still read as small squares.
    private static let maxSubSquareRatio = 0.48

    public static func analyze(
        flatLuma: [Float],
        fovMask: [Bool],
        width w: Int,
        height h: Int,
        gridMode: GridMode,
        manualPxPerMicron: Double? = nil,
        enableSuppression: Bool = true,
        scaleFactor: Double = 1.0,
        chamberType: ChamberType = .neubauerImproved,
        autoDeskew: Bool = true
    ) -> GridAnalysisResult {
        analyze(
            flatLuma: flatLuma, color: nil, fovMask: fovMask, width: w, height: h, gridMode: gridMode,
            manualPxPerMicron: manualPxPerMicron, enableSuppression: enableSuppression, scaleFactor: scaleFactor,
            chamberType: chamberType, autoDeskew: autoDeskew
        )
    }

    /// `color` holds the flat-fielded red, green and blue planes, which are then cleaned of rulings as well.
    static func analyze(
        flatLuma: [Float],
        color: (r: [Float], g: [Float], b: [Float])?,
        fovMask: [Bool],
        width w: Int,
        height h: Int,
        gridMode: GridMode,
        manualPxPerMicron: Double?,
        enableSuppression: Bool,
        scaleFactor: Double,
        chamberType: ChamberType,
        autoDeskew: Bool
    ) -> GridAnalysisResult {
        let count = w * h
        let invScale = 1.0 / max(scaleFactor, 1e-6)
        let hasManualScale = (manualPxPerMicron ?? 0) > 0
        guard min(w, h) >= PreprocessedFrame.minimumSide else {
            let scale = hasManualScale ? manualPxPerMicron! : Double(max(1, min(w, h))) * 0.82 * invScale / 1000.0
            let span = scale * gridMode.gridSpanUm
            let calibration = GridCalibration(
                pxPerMicron: scale, gridMode: gridMode, originX: 0, originY: 0, gridWidthPx: span, gridHeightPx: span,
                scaleEstimated: !hasManualScale
            )
            return GridAnalysisResult(
                ambiguousPitch: false, calibration: calibration, gridMask: [Bool](repeating: false, count: count), inpaintedLuma: flatLuma
            )
        }

        var deviation = [Float](repeating: 0, count: count)
        for i in 0 ..< count {
            deviation[i] = fovMask[i] ? abs(1 - flatLuma[i]) : 0
        }

        // Straighten a tilted grid first. Everything up to the calibration is then in straightened pixels.
        let photoMask = fovMask
        var fovMask = fovMask
        let tilt = autoDeskew ? estimateTilt(deviation, fovMask: fovMask, width: w, height: h) : 0
        var rotationDeg = abs(tilt) >= 0.35 ? tilt : 0
        if rotationDeg != 0 {
            deviation = rotated(deviation, width: w, height: h, degrees: -rotationDeg)
            fovMask = rotated(fovMask, width: w, height: h, degrees: -rotationDeg)
        }

        // The dark eyepiece rim looks like a line where it runs along a row or column, so lines are looked for
        // away from it.
        let lineMask = photoMask.contains(false) ? erodedByDisc(fovMask, width: w, height: h) : fovMask
        let visible = photoMask.reduce(0) { $0 + ($1 ? 1 : 0) }
        let active = photoMask.contains(false) ? sqrt(4 * Double(visible) / .pi) : Double(min(w, h))
        let full = gridMode == .fullGrid3mm
        let minSeparation = chamberType.hasDoubleRuling ? 0.01 : 1.0 / 45.0
        let background = FloatImageOps.gaussianBlur(deviation, width: w, height: h, sigma: 4)
        for i in deviation.indices { deviation[i] = lineMask[i] ? max(0, deviation[i] - background[i]) : 0 }
        func axis(horizontal: Bool) -> Axis {
            findAxisLines(
                ridge: deviation, fovMask: lineMask, width: w, height: h, horizontal: horizontal,
                active: active, minSeparation: minSeparation,
                wideBands: gridMode == .singleSquare1mm && chamberType.rulingPitchUm?.short == 250
                    && !chamberType.hasDoubleRuling
            )
        }
        let rows = axis(horizontal: true), cols = axis(horizontal: false)
        var gridMask = [Bool](repeating: false, count: count)
        for y in 0 ..< h {
            for x in 0 ..< w where rows.mask[y] || cols.mask[x] {
                gridMask[y * w + x] = fovMask[y * w + x]
            }
        }

        // Mask the lines where they are in the photo, not in the straightened copy.
        if rotationDeg != 0 {
            gridMask = rotated(gridMask, width: w, height: h, degrees: rotationDeg)
            for i in 0 ..< count where !photoMask[i] { gridMask[i] = false }
        }

        // The center of a Bürker-Türk chamber is ruled like that of a Neubauer chamber, without double lines.
        let mergesPairs = chamberType.hasDoubleRuling && !(chamberType == .burkerTurk && gridMode == .center5x5Subsquares)
        let hLines = mergesPairs ? mergingLinePairs(rows.lines) : rows.lines
        let vLines = mergesPairs ? mergingLinePairs(cols.lines) : cols.lines
        let minGap = full ? 0.026 : (gridMode == .center5x5Subsquares ? 0.022 : 0.035)
        let spacingH = estimateSpacing(lines: hLines, dim: h, minimumSpan: active, minGap: minGap)
        let spacingV = estimateSpacing(lines: vLines, dim: w, minimumSpan: active, minGap: minGap)
        let spacings = [spacingH, spacingV].compactMap { $0 }
        let subSpacingWork: Double? = spacings.isEmpty ? nil : spacings.reduce(0, +) / Double(spacings.count)

        let remover = RulingRemover(
            width: w, height: h, fov: photoMask, planes: [flatLuma] + (color.map { [$0.r, $0.g, $0.b] } ?? []),
            degrees: rotationDeg
        )
        // The two lines of a double ruling are traced one by one, at the distance between them.
        func traced(_ lines: [Int], _ spacing: Double?, horizontal: Bool) -> [RulingBand] {
            guard !lines.isEmpty else { return [] }
            let isDouble = mergesPairs && lines.count >= 2
            let closest = zip(lines.dropFirst(), lines).map { Double($0 - $1) }.min()
            return remover.trace(
                lines: lines, spacing: isDouble ? closest : spacing, fillsGaps: !isDouble, horizontal: horizontal
            )
        }
        let rowBands = traced(rows.lines, spacingH, horizontal: true)
        let colBands = traced(cols.lines, spacingV, horizontal: false)

        // Triple lines are the borders of the 1 mm squares, which settles both the scale and where a square starts.
        let hasBorders = !chamberType.hasDoubleRuling && chamberType.rulingPitchUm?.short == 250
            && (gridMode == .singleSquare1mm || full)
        let tripleStep = hasBorders ? tripleLineStep([rowBands, colBands]) : nil
        let box = tripleStep == 4 && (full || subSpacingWork.map { !isFineRuling($0, viewed: active) } ?? false)
            ? borderBox(rows: rowBands, cols: colBands, squares: gridMode.squaresPerSide, fovMask: fovMask, width: w, height: h)
            : nil

        var autoDetected = false
        var confidence = 0.0
        var pxPerUmOrig: Double
        var ruling: Ruling?

        if let manual = manualPxPerMicron, manual > 0 {
            pxPerUmOrig = manual
            let pitch = chamberType.rulingPitchUm ?? (250, 250)
            let xIsLong = (spacingV ?? 0) >= (spacingH ?? 0)
            ruling = Ruling(
                pxPerUm: manual * scaleFactor, lineX: xIsLong ? pitch.long : pitch.short,
                lineY: xIsLong ? pitch.short : pitch.long
            )
        } else if !spacings.isEmpty, hLines.count >= 2, vLines.count >= 2 {
            let found = readRuling(
                hLines: hLines, vLines: vLines, spacingH: spacingH, spacingV: spacingV, minDim: max(1, active),
                gridMode: gridMode, chamberType: chamberType, tripleStep: tripleStep
            )
            ruling = found
            if let box { ruling?.pxPerUm = box.side / 1000 }
            pxPerUmOrig = (ruling?.pxPerUm ?? found.pxPerUm) * invScale
            autoDetected = true
            confidence = max(0, min(1, 0.5 * (rows.strength + cols.strength)))
        } else {
            let fovSpan = Double(min(w, h))
            let largeSqWork = gridMode == .fullGrid3mm ? (fovSpan * 0.90) / 3.0 : fovSpan * 0.82
            pxPerUmOrig = (largeSqWork * invScale) / 1000.0
        }

        var largeSqOrig = 1000.0 * pxPerUmOrig
        let spanSquares = gridMode.gridSpanUm / 1000.0
        var gridWOrig = largeSqOrig * spanSquares
        var gridHOrig = largeSqOrig * spanSquares
        let origW = Double(w) * invScale
        let origH = Double(h) * invScale

        var originX = max(0.0, (origW - gridWOrig) * 0.5)
        var originY = max(0.0, (origH - gridHOrig) * 0.5)
        if gridMode == .center5x5Subsquares {
            // Being one 200 µm line off would shift every cell by a whole square, so require two lines that
            // are 1 mm apart instead of trusting the outermost lines.
            let spanWork = largeSqOrig / invScale
            if let x = centeredGridStart(lines: vLines, span: spanWork, dim: w) { originX = x * invScale }
            if let y = centeredGridStart(lines: hLines, span: spanWork, dim: h) { originY = y * invScale }
        } else if autoDetected, let firstV = vLines.first, let lastV = vLines.last,
           let firstH = hLines.first, let lastH = hLines.last {
            let spanV = Double(lastV - firstV) * invScale
            let spanH = Double(lastH - firstH) * invScale
            if abs(spanV - gridWOrig) <= gridWOrig * 0.35 { originX = Double(firstV) * invScale }
            if abs(spanH - gridHOrig) <= gridHOrig * 0.35 { originY = Double(firstH) * invScale }
            if gridMode == .fullGrid3mm, let ruling {
                // With an outer line out of view, the first visible line is not where the grid starts.
                let size = gridWOrig * scaleFactor, scale = ruling.pxPerUm
                if let x = clippedGridStart(lines: vLines, pitch: ruling.lineX * scale, size: size, dim: w) {
                    originX = x * invScale
                }
                if let y = clippedGridStart(lines: hLines, pitch: ruling.lineY * scale, size: size, dim: h) {
                    originY = y * invScale
                }
            }
        }

        var confirmedBorders = false
        if gridMode == .singleSquare1mm, ruling != nil {
            let span = largeSqOrig * scaleFactor
            let x = cols.borderStart(span: span), y = rows.borderStart(span: span)
            if let x { originX = x * invScale }
            if let y { originY = y * invScale }
            confirmedBorders = x != nil && y != nil
        }
        if let box, abs(box.side * invScale / largeSqOrig - 1) < 0.12 {
            // The optics bend the rulings, so their tilt is measured where they pass the square.
            let turn = box.lean * .pi / 180
            let dx = box.centerX - Double(w - 1) / 2, dy = box.centerY - Double(h - 1) / 2
            let x = Double(w - 1) / 2 + cos(turn) * dx - sin(turn) * dy
            let y = Double(h - 1) / 2 + sin(turn) * dx + cos(turn) * dy
            originX = x * invScale - gridWOrig / 2
            originY = y * invScale - gridHOrig / 2
            confirmedBorders = true
            if box.lean != 0 {
                rotationDeg = ((rotationDeg + box.lean) * 100).rounded() / 100
                fovMask = rotated(photoMask, width: w, height: h, degrees: -rotationDeg)
            }
        }
        // Whether lines are 50, 200 or 250 µm apart shows in the borders, or in how many equal steps there are.
        let isOddRun = chamberType == .neubauerImproved && tripleStep == nil && ruling?.lineX == 250
            && [hLines, vLines].contains { lines in
                (spacings.min().map { combTeeth(lines: lines, pitch: $0).last?.index ?? 0 } ?? 0) > 5
            }
        var ambiguousPitch = autoDetected && gridMode == .singleSquare1mm && !confirmedBorders
            && (min(hLines.count, vLines.count) <= 3 || (subSpacingWork ?? 0) > active * 0.34 || isOddRun)

        // Visible fraction of each counting square; 1×1 mm squares that are cut off fall back to small squares.
        let coverage = CoverageMap(mask: fovMask, width: w, height: h)
        var squareCoverages: [Double] = []
        var lattice: SubSquareLattice?
        if gridMode != .freeFOV {
            let side = gridMode.squaresPerSide
            let step = largeSqOrig * scaleFactor * gridMode.squareSideUm / 1000.0
            squareCoverages = coverage.squares(
                originX: originX * scaleFactor, originY: originY * scaleFactor, stepX: step, stepY: step,
                rows: side, cols: side
            )
        }
        if gridMode == .singleSquare1mm, let ruling, !spacings.isEmpty {
            let plan = planForClippedSquare(
                hLines: hLines, vLines: vLines, ruling: ruling, squareCoverage: squareCoverages[0],
                chamberType: chamberType, coverage: coverage
            )
            if let plan {
                pxPerUmOrig = plan.pxPerUm * invScale
                largeSqOrig = 1000.0 * pxPerUmOrig
                gridWOrig = largeSqOrig
                gridHOrig = largeSqOrig
                originX = plan.boxX * invScale
                originY = plan.boxY * invScale
                squareCoverages = plan.coverages
                lattice = plan.lattice
            }
        }

        // On a Neubauer chamber, lines at different distances along the two axes, or a cut-off square without its borders,
        // can be any of its three rulings.
        if chamberType == .neubauerImproved, gridMode == .singleSquare1mm, autoDetected {
            let isUneven = spacingH.flatMap { h in spacingV.map { abs(log(h / $0)) > 0.12 } } ?? false
            if isUneven || (lattice != nil && !confirmedBorders) { ambiguousPitch = true }
        }

        // Straight bands do not follow rulings bent by the optics, so each one is traced through the photo.
        var cleaned: CleanedPlanes?
        if enableSuppression, !rowBands.isEmpty || !colBands.isEmpty {
            let result = remover.removing(rows: rowBands, cols: colBands)
            gridMask = result.bandMask
            cleaned = result
        }
        let inpainted = cleaned?.luma ?? ((enableSuppression && gridMask.contains(true))
            ? removeRulings(
                flatLuma, mask: gridMask, fov: photoMask, width: w, height: h,
                rows: rows.mask, cols: cols.mask, tilt: rotationDeg, pxPerUm: pxPerUmOrig * scaleFactor
            )
            : flatLuma)

        // So far the photo was turned about its center. Give the grid as turned about its own center instead: find
        // where that center is in the photo and place the untilted grid around it.
        var latticeX = (lattice?.originX ?? 0) * invScale
        var latticeY = (lattice?.originY ?? 0) * invScale
        if rotationDeg != 0 {
            let a = -rotationDeg * .pi / 180
            let photoX = Double(w - 1) * 0.5 * invScale, photoY = Double(h - 1) * 0.5 * invScale
            func shift(centerX: Double, centerY: Double) -> (x: Double, y: Double) {
                let dx = centerX - photoX, dy = centerY - photoY
                return (cos(a) * dx - sin(a) * dy - dx, sin(a) * dx + cos(a) * dy - dy)
            }
            let grid = shift(centerX: originX + gridWOrig * 0.5, centerY: originY + gridHOrig * 0.5)
            originX += grid.x
            originY += grid.y
            if let lattice {
                let moved = shift(
                    centerX: latticeX + 0.5 * Double(lattice.cols) * lattice.stepX * invScale,
                    centerY: latticeY + 0.5 * Double(lattice.rows) * lattice.stepY * invScale
                )
                latticeX += moved.x
                latticeY += moved.y
            }
        }

        let cal = GridCalibration(
            pxPerMicron: (pxPerUmOrig * 100_000).rounded() / 100_000,
            gridMode: gridMode,
            originX: (originX * 100).rounded() / 100,
            originY: (originY * 100).rounded() / 100,
            gridWidthPx: (gridWOrig * 100).rounded() / 100,
            gridHeightPx: (gridHOrig * 100).rounded() / 100,
            rotationDeg: rotationDeg,
            autoDetected: autoDetected,
            confidence: (confidence * 1000).rounded() / 1000,
            hLinePositions: hLines.map { Double($0) * invScale },
            vLinePositions: vLines.map { Double($0) * invScale },
            subSpacingPx: subSpacingWork.map { $0 * invScale },
            largeSquarePx: largeSqOrig,
            fovAreaFraction: Double(visible) / Double(count),
            isPartialGrid: lattice != nil,
            subGridRows: lattice?.rows ?? 0,
            subGridCols: lattice?.cols ?? 0,
            subSquareAreaMm2: lattice?.areaMm2 ?? 0,
            subSquareOriginX: latticeX,
            subSquareOriginY: latticeY,
            subSquareStepX: (lattice?.stepX ?? 0) * invScale,
            subSquareStepY: (lattice?.stepY ?? 0) * invScale,
            squareCoverages: squareCoverages,
            scaleEstimated: !autoDetected && !hasManualScale,
            scaleAmbiguous: ambiguousPitch
        )

        let looksLikeOtherChamber = chamberType == .neubauerImproved && tripleStep == 4 && ruling?.lineX == 250
            && isEvenAcrossBorders([rowBands, colBands])
        return GridAnalysisResult(
            ambiguousPitch: ambiguousPitch, looksLikeOtherChamber: looksLikeOtherChamber, calibration: cal, gridMask: gridMask,
            inpaintedLuma: inpainted, cleaned: cleaned
        )
    }

    /// Steps from one triple line to the next, or nil without at least one triple line between single ones.
    private static func tripleLineStep(_ axes: [[RulingBand]]) -> Int? {
        let mixed = axes.filter { bands in bands.contains { $0.isTriple } && bands.contains { !$0.isTriple } }
        guard !mixed.isEmpty else { return nil }
        let steps = mixed.flatMap { bands -> [Int] in
            let gaps = zip(bands.dropFirst(), bands).map { $0.pos - $1.pos }.sorted()
            let triples = bands.filter(\.isTriple).map(\.pos)
            guard let step = gaps.isEmpty ? nil : gaps[gaps.count / 2] else { return [] }
            return zip(triples.dropFirst(), triples).map { Int((($0 - $1) / step).rounded()) }
        }.sorted()
        guard !steps.isEmpty else { return 4 } // every chamber with single lines next to a border has 250 µm squares
        return steps[steps.count / 2] == 5 ? 5 : 4
    }

    /// Lines so close that they are read as the 50 µm ruling in the center of a Neubauer chamber: with 250 µm between
    /// them, 1 mm would be further from its usual size in a photo.
    private static func isFineRuling(_ spacing: Double, viewed: Double) -> Bool {
        abs(log(spacing * 20 / (viewed * 0.75))) < abs(log(spacing * 4 / (viewed * 0.75)))
    }

    /// Where the counting grid lies between triple lines, in the straightened photo.
    private struct BorderBox {
        var centerX: Double
        var centerY: Double
        /// 1 mm in working pixels.
        var side: Double
        /// Tilt in degrees that is left where the lines pass the box.
        var lean: Double
    }

    /// The best visible box of `squares` × `squares` mm between triple lines, then the most central one. Nil when none is
    /// nearly complete.
    private static func borderBox(
        rows: [RulingBand], cols: [RulingBand], squares: Int, fovMask: [Bool], width w: Int, height h: Int
    ) -> BorderBox? {
        func pairs(_ bands: [RulingBand]) -> [(RulingBand, RulingBand)] {
            let triples = bands.filter(\.isTriple)
            guard let side = zip(triples.dropFirst(), triples).map({ $0.pos - $1.pos }).min() else { return [] }
            return triples.flatMap { a in
                triples.filter { abs(($0.pos - a.pos) / side - Double(squares)) < 0.12 * Double(squares) }.map { (a, $0) }
            }
        }
        let rowPairs = pairs(rows), colPairs = pairs(cols)
        guard !rowPairs.isEmpty, !colPairs.isEmpty else { return nil }
        let coverage = CoverageMap(mask: fovMask, width: w, height: h)
        var sumX = 0.0, sumY = 0.0, seen = 0.0
        for y in stride(from: 0, to: h, by: 4) {
            for x in stride(from: 0, to: w, by: 4) where fovMask[y * w + x] { sumX += Double(x); sumY += Double(y); seen += 1 }
        }
        var best: (box: BorderBox, visible: Double, distance: Double)?
        for (top, bottom) in rowPairs {
            for (left, right) in colPairs {
                // Each line is read where it passes the middle of the box.
                let midX = (left.pos + right.pos) / 2, midY = (top.pos + bottom.pos) / 2
                let x0 = left.center(at: midY), x1 = right.center(at: midY)
                let y0 = top.center(at: midX), y1 = bottom.center(at: midX)
                guard abs(log((x1 - x0) / (y1 - y0))) < 0.16 else { continue }
                let visible = (min(0.98, coverage.fraction(x0: x0, y0: y0, x1: x1, y1: y1)) * 25).rounded() / 25
                let centerX = (x0 + x1) / 2, centerY = (y0 + y1) / 2
                let distance = hypot(centerX - sumX / max(seen, 1), centerY - sumY / max(seen, 1))
                if let best, (best.visible, -best.distance) >= (visible, -distance) { continue }
                let side = (x1 - x0 + y1 - y0) / Double(2 * squares)
                best = (BorderBox(centerX: centerX, centerY: centerY, side: side, lean: 0), visible, distance)
            }
        }
        guard var box = best?.box, let visible = best?.visible,
              squares > 1 || visible >= GridCalibration.minCompleteCoverage else { return nil }
        /// Typical slope, at the middle of the box, of the four lines nearest to it.
        func slope(_ bands: [RulingBand], near across: Double, at along: Double) -> Double {
            let near = bands.sorted { abs($0.pos - across) < abs($1.pos - across) }.prefix(4)
            let slopes = near.map { band -> Double in
                let n = Double(max(band.length - 1, 1))
                return (band.slope + 2 * band.bend * (2 * along / n - 1)) * 2 / n
            }.sorted()
            return 0.5 * (slopes[(slopes.count - 1) / 2] + slopes[slopes.count / 2])
        }
        let lean = 0.5 * (slope(cols, near: box.centerX, at: box.centerY) - slope(rows, near: box.centerY, at: box.centerX))
        if abs(lean) > 0.004, abs(lean) < 0.05 { box.lean = atan(lean) * 180 / .pi }
        return box
    }

    /// Whether single lines continue at the same distance on both sides of a triple line, along both axes. On a Neubauer
    /// chamber the squares on one side of every border are ruled at another distance.
    private static func isEvenAcrossBorders(_ axes: [[RulingBand]]) -> Bool {
        axes.allSatisfy { bands in
            bands.indices.dropFirst().dropLast().contains { i in
                guard bands[i].isTriple, !bands[i - 1].isTriple, !bands[i + 1].isTriple else { return false }
                return abs(log((bands[i + 1].pos - bands[i].pos) / (bands[i].pos - bands[i - 1].pos))) < 0.1
            }
        }
    }

    /// Works out how many µm lie between neighboring lines, and the scale in working pixels.
    private static func readRuling(
        hLines: [Int], vLines: [Int], spacingH: Double?, spacingV: Double?, minDim: Double,
        gridMode: GridMode, chamberType: ChamberType, tripleStep: Int?
    ) -> Ruling {
        let pitch = chamberType.rulingPitchUm ?? (250, 250)
        let spacings = [spacingH, spacingV].compactMap { $0 }
        let mean = spacings.reduce(0, +) / Double(spacings.count)
        let expected = minDim * (gridMode == .fullGrid3mm ? 0.28 : 0.75) // 1 mm in a typical photo

        /// The ruling whose 1 mm comes closest to the expected size.
        func closest(_ spacing: Double, _ options: [Double]) -> Double {
            options.min { abs(log(spacing * 1000 / $0 / expected)) < abs(log(spacing * 1000 / $1 / expected)) } ?? 1000
        }

        var spacing = mean
        var lineX: Double
        var lineY: Double
        if pitch.short != pitch.long || pitch.short != 250 {
            // Makler, KOVA, Malassez. With one line missed along an axis, the finer axis shows the true spacing.
            let finest = spacings.min() ?? mean
            let isUneven = (spacings.max() ?? mean) > finest * 1.5
            // The geometric mean does not depend on which way round a Malassez grid was photographed.
            spacing = isUneven ? finest : exp(spacings.map { log($0) }.reduce(0, +) / Double(spacings.count))
            let pitchMean = (pitch.short * pitch.long).squareRoot()
            let isBorder: Bool // only the 1 mm borders were found
            if gridMode == .fullGrid3mm {
                isBorder = closest(spacing, [pitchMean, 1000]) == 1000
            } else {
                isBorder = spacing / minDim > maxSubSquareRatio
            }
            let xIsLong = (spacingV ?? 0) >= (spacingH ?? 0)
            lineX = isBorder ? 1000 : (isUneven ? pitchMean : (xIsLong ? pitch.long : pitch.short))
            lineY = isBorder ? 1000 : (isUneven ? pitchMean : (xIsLong ? pitch.short : pitch.long))
            spacing *= 1000 / (isBorder ? 1000 : pitchMean) // now 1 mm in pixels
        } else {
            var line: Double
            switch gridMode {
            case .center5x5Subsquares:
                let isNeubauerCenter = chamberType == .neubauerImproved || chamberType == .burkerTurk
                line = closest(spacing, isNeubauerCenter ? [200, 50, 1000] : [250, 1000])
            case .fullGrid3mm:
                line = closest(spacing, [250, 1000])
            case .freeFOV:
                line = spacing / minDim < 0.3 ? 250 : 1000
            case .singleSquare1mm:
                let finest = spacings.min() ?? mean
                if spacing / minDim > maxSubSquareRatio, finest / minDim <= maxSubSquareRatio { spacing = finest }
                line = spacing / minDim > maxSubSquareRatio ? 1000 : 250
                if spacing / minDim > 0.32, line == 250 {
                    // Zoomed in on two or three 250 µm squares. With so few lines, one missed line doubles the
                    // typical gap, so a clearly finer gap wins.
                    let gaps = [hLines, vLines].flatMap { zip($0.dropFirst(), $0).map { Double($0 - $1) } }
                    let finestGap = gaps.filter { $0 >= minDim * 0.08 }.min() ?? spacing
                    if finestGap < spacing * 0.75 { spacing = finestGap }
                } else if line == 250, chamberType == .neubauerImproved {
                    // A triple line marks every 1 mm: four 250 µm or five 200 µm squares. Without one, count the equal
                    // steps in a row. More than twelve are the 50 µm squares in the center, and so are fewer if 1 mm
                    // would otherwise be much smaller than usual. Other runs of more than five fit no part of this
                    // chamber: 250 µm is then the ruling of another one, and the scale is reported as ambiguous.
                    let isFine = isFineRuling(spacing, viewed: minDim)
                    let steps = [hLines, vLines].map { lines in
                        combTeeth(lines: lines, pitch: spacing).last?.index ?? 0
                    }
                    if let tripleStep {
                        line = tripleStep == 5 ? 200 : (isFine ? 50 : 250)
                    } else if steps.contains(where: { $0 > 12 }) || (isFine && steps.contains { $0 >= 6 }) {
                        line = 50
                    } else if steps.allSatisfy({ $0 == 5 }) {
                        line = 200
                    }
                }
            }
            lineX = line
            lineY = line
            spacing *= 1000 / line
        }

        // Fitting every line removes the whole-pixel rounding left in a single spacing.
        var pxPerUm = spacing / 1000
        let fitted = [(vLines, lineX), (hLines, lineY)].compactMap { lines, line in
            combPitch(combTeeth(lines: lines, pitch: line * pxPerUm)).map { $0 / line }
        }
        if !fitted.isEmpty { pxPerUm = fitted.reduce(0, +) / Double(fitted.count) }
        return Ruling(pxPerUm: pxPerUm, lineX: lineX, lineY: lineY)
    }

    /// Replaces each pair of lines 50 µm apart (Bürker) by its midpoint. Lines without a partner are dropped, since
    /// they are off-center. Without at least two clear pairs the lines are returned unchanged.
    private static func mergingLinePairs(_ lines: [Int]) -> [Int] {
        let gaps = zip(lines.dropFirst(), lines).map { Double($0 - $1) }.sorted()
        guard gaps.count >= 3 else { return lines }
        // The upper half of the gaps lies between pairs: 200 µm, against 50 µm within a pair.
        let wide = gaps[gaps.count - 1 - gaps.count / 4]
        var merged: [Int] = []
        var i = 0
        while i + 1 < lines.count {
            let gap = Double(lines[i + 1] - lines[i])
            if gap >= wide * 0.12, gap <= wide * 0.40 {
                merged.append((lines[i] + lines[i + 1]) / 2)
                i += 2
            } else {
                i += 1
            }
        }
        return merged.count >= 2 && merged.count * 2 * 10 >= lines.count * 6 ? merged : lines
    }

    /// Ruled small squares to count when the 1×1 mm square is cut off, or a better place for that square.
    /// Nil when the square is visible as placed, the chamber has no ruling, or no small square is complete.
    ///
    /// `squareCoverage` is the visible fraction of the square as placed.
    private static func planForClippedSquare(
        hLines: [Int], vLines: [Int], ruling: Ruling, squareCoverage: Double, chamberType: ChamberType,
        coverage: CoverageMap
    ) -> ClippedSquarePlan? {
        guard let pitch = chamberType.rulingPitchUm, squareCoverage < GridCalibration.minCompleteCoverage else { return nil }

        // Malassez squares are 0.20 × 0.25 mm; the axis with the wider spacing gets the longer side.
        let isTurned = ruling.lineX < ruling.lineY
        var cellX = isTurned ? pitch.short : pitch.long
        var cellY = isTurned ? pitch.long : pitch.short
        if ruling.lineX == 200 || ruling.lineX == 50, pitch.short == 250 {
            cellX = 200 // center square of a Neubauer chamber
            cellY = 200
        }
        let (pxPerUm, lineX, lineY) = (ruling.pxPerUm, ruling.lineX, ruling.lineY)
        let teethX = combTeeth(lines: vLines, pitch: lineX * pxPerUm)
        let teethY = combTeeth(lines: hLines, pitch: lineY * pxPerUm)

        let largeSquare = 1000.0 * pxPerUm
        let boxX = largeSquareStart(lines: vLines, span: largeSquare, dim: coverage.width)
        let boxY = largeSquareStart(lines: hLines, span: largeSquare, dim: coverage.height)

        // A false line, such as the dark eyepiece rim, can push the square off the ruling. Prefer a visible
        // square with both borders detected on each axis.
        let startsX = ruledSquareStarts(teeth: teethX, linesPerSquare: Int((1000 / lineX).rounded()))
        let startsY = ruledSquareStarts(teeth: teethY, linesPerSquare: Int((1000 / lineY).rounded()))
        let placed = startsX.flatMap { x in startsY.map { y in
            (x: x, y: y, coverage: coverage.fraction(x0: x, y0: y, x1: x + largeSquare, y1: y + largeSquare))
        } }.max { $0.coverage < $1.coverage }
        if let placed, placed.coverage >= GridCalibration.minCompleteCoverage {
            return ClippedSquarePlan(
                pxPerUm: pxPerUm, boxX: placed.x, boxY: placed.y, coverages: [placed.coverage], lattice: nil
            )
        }

        let stepX = cellX * pxPerUm
        let stepY = cellY * pxPerUm
        let x = latticeAxis(teeth: teethX, linePitch: lineX * pxPerUm, step: stepX, dim: coverage.width)
        let y = latticeAxis(teeth: teethY, linePitch: lineY * pxPerUm, step: stepY, dim: coverage.height)
        let coverages = coverage.squares(
            originX: x.origin, originY: y.origin, stepX: stepX, stepY: stepY, rows: y.count, cols: x.count
        )
        guard coverages.contains(where: { $0 >= GridCalibration.minCompleteCoverage }) else { return nil }
        return ClippedSquarePlan(
            pxPerUm: pxPerUm, boxX: boxX, boxY: boxY, coverages: coverages,
            lattice: SubSquareLattice(
                originX: x.origin, originY: y.origin, stepX: stepX, stepY: stepY, rows: y.count, cols: x.count,
                areaMm2: cellX * cellY / 1e6
            )
        )
    }

    /// The tilt in degrees, up to 9 either way, at which rows and columns show the sharpest lines. 0 unless that is
    /// clearly better than no tilt. Port of `_estimate_tilt_angle` in the Python engine.
    private static func estimateTilt(_ dark: [Float], fovMask: [Bool], width w: Int, height h: Int) -> Double {
        let step = max(1, max(w, h) / 180)
        let sw = (w + step - 1) / step, sh = (h + step - 1) / step
        var small = [Float](repeating: 0, count: sw * sh)
        var inView: [Int] = []
        for y in 0 ..< sh {
            for x in 0 ..< sw {
                // The strongest pixel of each block: plain striding would skip right over some of the thin lines.
                var peak: Float = 0
                for yy in (y * step) ..< min(h, (y + 1) * step) {
                    for xx in (x * step) ..< min(w, (x + 1) * step) { peak = max(peak, dark[yy * w + xx]) }
                }
                small[y * sw + x] = peak
                if fovMask[y * step * w + x * step] { inView.append(y * sw + x) }
            }
        }
        guard inView.count * 10 >= sw * sh else { return 0 }
        let blur = FloatImageOps.gaussianBlur(small, width: sw, height: sh, sigma: 2.5)
        let sharp = zip(small, blur).map { max(Float(0), $0 - $1) }
        guard FloatImageOps.percentile(inView.map { sharp[$0] }.sorted(), p: 98) >= 0.03 else { return 0 }

        func variance(_ xs: [Double]) -> Double {
            let mean = xs.reduce(0, +) / Double(xs.count)
            return xs.reduce(0) { $0 + ($1 - mean) * ($1 - mean) } / Double(xs.count)
        }
        func score(_ degrees: Double) -> Double {
            let turned = degrees == 0 ? sharp : rotated(sharp, width: sw, height: sh, degrees: -degrees)
            var rows = [Double](repeating: 0, count: sh), cols = [Double](repeating: 0, count: sw)
            for y in 0 ..< sh {
                for x in 0 ..< sw {
                    let v = Double(turned[y * sw + x])
                    rows[y] += v / Double(sw)
                    cols[x] += v / Double(sh)
                }
            }
            return variance(rows) + variance(cols)
        }
        let upright = score(0)
        var best = (degrees: 0.0, score: upright)
        func attempt(_ degrees: Double) {
            let value = score(degrees)
            if value > best.score { best = (degrees, value) }
        }
        for degrees in -8 ... 8 where degrees != 0 { attempt(Double(degrees)) }
        let coarse = best.degrees
        for k in -4 ... 4 where k != 0 { attempt(coarse + Double(k) * 0.25) }
        return best.score >= upright * 1.12 ? best.degrees : 0
    }

    /// For each output pixel, the position in the source it is taken from, for a turn about the image center.
    /// Same convention as `scipy.ndimage.rotate(reshape=False)`. `body` gets output index, x and y.
    private static func forEachRotated(width w: Int, height h: Int, degrees: Double, _ body: (Int, Double, Double) -> Void) {
        let a = degrees * .pi / 180, c = cos(a), s = sin(a)
        let cx = Double(w - 1) / 2, cy = Double(h - 1) / 2
        for y in 0 ..< h {
            for x in 0 ..< w {
                let dx = Double(x) - cx, dy = Double(y) - cy
                let sx = cx + c * dx - s * dy, sy = cy + s * dx + c * dy
                if sx >= 0, sy >= 0, sx <= Double(w - 1), sy <= Double(h - 1) { body(y * w + x, sx, sy) }
            }
        }
    }

    private static func rotated(_ src: [Float], width w: Int, height h: Int, degrees: Double) -> [Float] {
        var out = [Float](repeating: 0, count: w * h)
        forEachRotated(width: w, height: h, degrees: degrees) { i, sx, sy in
            let x0 = min(w - 2, Int(sx)), y0 = min(h - 2, Int(sy))
            let u = Float(sx - Double(x0)), v = Float(sy - Double(y0))
            let p = y0 * w + x0
            out[i] = (src[p] * (1 - u) + src[p + 1] * u) * (1 - v) + (src[p + w] * (1 - u) + src[p + w + 1] * u) * v
        }
        return out
    }

    private static func rotated(_ src: [Bool], width w: Int, height h: Int, degrees: Double) -> [Bool] {
        var out = [Bool](repeating: false, count: w * h)
        forEachRotated(width: w, height: h, degrees: degrees) { i, sx, sy in
            out[i] = src[Int(sy.rounded()) * w + Int(sx.rounded())]
        }
        return out
    }

    /// The mask without a band along its edge, 2.5% of the shorter side wide.
    private static func erodedByDisc(_ mask: [Bool], width w: Int, height h: Int) -> [Bool] {
        // A blurred step falls to 0.98 about two sigmas inside the edge, in every direction.
        let sigma = Float(min(w, h)) * 0.0125
        let soft = FloatImageOps.gaussianBlur(mask.map { $0 ? 1 : 0 }, width: w, height: h, sigma: sigma)
        let inner = zip(mask, soft).map { $0 && $1 > 0.98 }
        return inner.contains(true) ? inner : mask
    }

    /// Lines that have another detected line exactly 1 mm further on.
    private static func ruledSquareStarts(teeth: [LineTooth], linesPerSquare: Int) -> [Double] {
        teeth.filter { start in teeth.contains { $0.index == start.index + linesPerSquare } }.map(\.position)
    }

    /// First line if the lines span about one large square, else the start of a centered square.
    private static func largeSquareStart(lines: [Int], span: Double, dim: Int) -> Double {
        if let first = lines.first, let last = lines.last, abs(Double(last - first) - span) <= span * 0.35 {
            return Double(first)
        }
        return max(0, (Double(dim) - span) * 0.5)
    }

    /// A detected line and its whole-number position on an evenly spaced ruling.
    private typealias LineTooth = (index: Int, position: Double)

    /// The largest set of lines that sit on one ruling. Each line is measured from the previous match, so a
    /// small error in `pitch` does not add up across the image.
    private static func combTeeth(lines: [Int], pitch: Double) -> [LineTooth] {
        guard pitch > 0 else { return [] }
        var best: [LineTooth] = []
        for start in lines.indices {
            var teeth: [LineTooth] = [(0, Double(lines[start]))]
            for line in lines[(start + 1)...] {
                let last = teeth[teeth.count - 1]
                let steps = (Double(line) - last.position) / pitch
                if steps >= 0.5, abs(steps - steps.rounded()) <= 0.12 {
                    teeth.append((last.index + Int(steps.rounded()), Double(line)))
                }
            }
            if teeth.count > best.count { best = teeth }
        }
        return best
    }

    /// Least-squares distance between neighboring teeth.
    private static func combPitch(_ teeth: [LineTooth]) -> Double? {
        guard teeth.count >= 2 else { return nil }
        let n = Double(teeth.count)
        let meanIndex = teeth.reduce(0) { $0 + Double($1.index) } / n
        let meanPosition = teeth.reduce(0) { $0 + $1.position } / n
        let covariance = teeth.reduce(0) { $0 + (Double($1.index) - meanIndex) * ($1.position - meanPosition) }
        let variance = teeth.reduce(0) { $0 + pow(Double($1.index) - meanIndex, 2) }
        return covariance / variance
    }

    /// Origin (at or before pixel 0) and number of squares needed to cover one image side in phase with the lines.
    private static func latticeAxis(teeth: [LineTooth], linePitch: Double, step: Double, dim: Int) -> (origin: Double, count: Int) {
        let anchor = teeth.isEmpty
            ? 0 : teeth.reduce(0) { $0 + $1.position - Double($1.index) * linePitch } / Double(teeth.count)
        let origin = anchor - (anchor / step).rounded(.up) * step
        return (origin, max(1, Int(((Double(dim) - origin) / step).rounded(.up))))
    }

    private struct Axis {
        var mask: [Bool]
        var lines: [Int] = []
        var borders: [(center: Int, strength: Float)] = []
        var strength = 0.0

        /// A wide line alone cannot distinguish which side of it is the counting square.
        func borderStart(span: Double) -> Double? {
            var best: (start: Int, strength: Float)?
            for a in borders {
                for b in borders where abs(Double(b.center - a.center) - span) <= max(3, span * 0.06) {
                    let score = a.strength + b.strength
                    if score > (best?.strength ?? 0) { best = (a.center, score) }
                }
            }
            return best.map { Double($0.start) }
        }
    }

    private static func findAxisLines(
        ridge: [Float], fovMask: [Bool], width w: Int, height h: Int, horizontal: Bool,
        active: Double, minSeparation: Double, wideBands: Bool
    ) -> Axis {
        let n = horizontal ? h : w
        var axis = Axis(mask: [Bool](repeating: false, count: n))
        let minSpan = max(32, active * 0.28)
        let fovRidges = stride(from: 0, to: ridge.count, by: 8).compactMap { fovMask[$0] ? ridge[$0] : nil }
        guard fovRidges.count >= 64 else { return axis }
        let rMed = FloatImageOps.median(fovRidges)
        let rMad = FloatImageOps.median(fovRidges.map { abs($0 - rMed) }) * 1.4826
        let pixThresh = max(Float(0.025), (rMad + 0.006) * 2.5)

        var profile = [Float](repeating: 0, count: n)
        var continuity = [Float](repeating: 0, count: n)
        var validProfiles: [Float] = []

        for idx in 0 ..< n {
            var hits = 0
            var sum: Float = 0
            var cnt = 0
            if horizontal {
                let base = idx * w
                for x in 0 ..< w where fovMask[base + x] {
                    cnt += 1
                    let v = ridge[base + x]
                    sum += v
                    if v > pixThresh { hits += 1 }
                }
            } else {
                for y in 0 ..< h where fovMask[y * w + idx] {
                    cnt += 1
                    let v = ridge[y * w + idx]
                    sum += v
                    if v > pixThresh { hits += 1 }
                }
            }
            guard Double(cnt) >= minSpan else { continue }
            let cont = Float(hits) / Float(cnt)
            let meanR = sum / Float(cnt)
            continuity[idx] = cont
            let p = meanR * max(0, min(1, (cont - 0.20) / 0.25))
            profile[idx] = p
            validProfiles.append(p)
        }
        guard !validProfiles.isEmpty else { return axis }

        // Smooth 1D profile
        var smooth = profile
        for i in 1 ..< (n - 1) {
            smooth[i] = 0.25 * profile[i - 1] + 0.5 * profile[i] + 0.25 * profile[i + 1]
        }

        let med = FloatImageOps.median(validProfiles)
        let mad = FloatImageOps.median(validProfiles.map { abs($0 - med) }) * 1.4826
        let peakThresh = max(Float(0.012), med + max(5.0 * mad, 0.010))
        let minSep = max(minSeparation < 0.02 ? 4 : 6, Int(active * minSeparation))

        var lines: [Int] = []
        var contSum = 0.0
        for i in 0 ..< n {
            let v = smooth[i]
            if v < peakThresh || continuity[i] < 0.24 { continue }
            var isMax = true
            let lo = max(0, i - minSep)
            let hi = min(n - 1, i + minSep)
            for j in lo ... hi where j != i {
                // Of equally high neighbors only the first counts, or a line two pixels wide would be found twice.
                if smooth[j] > v || (j < i && smooth[j] == v) { isMax = false; break }
            }
            if isMax {
                lines.append(i)
                contSum += Double(continuity[i])
            }
        }
        // Extend through companion ridges and fill the channels between them. Cap the search
        // so adjacent small squares and the two sides of a Bürker pair remain distinct.
        let reach = max(3, Int(active * (wideBands ? 0.032 : 0.009)))
        // Curvature and perspective move the ends of an eyepiece ruling several pixels
        // from the axial peak. Keep a narrow mask on thin, straight rulings.
        let pad = max(1, Int((active * 0.0015).rounded()))
        for peak in lines {
            let floor = max(peakThresh * 0.55, smooth[peak] * 0.12)
            let lo = max(0, peak - reach), hi = min(n - 1, peak + reach)
            let left = (lo ... peak).first { smooth[$0] >= floor } ?? peak
            let right = (peak ... hi).last { smooth[$0] >= floor } ?? peak
            let margin = wideBands && right - left >= 5 ? max(pad, Int(active * 0.010)) : pad
            for i in max(0, left - margin) ... min(n - 1, right + margin) { axis.mask[i] = true }
            let wide = wideBands && right - left >= max(6, Int(active * 0.014))
            let center = wide ? (left + right) / 2 : peak
            if let last = axis.lines.last, center - last <= minSep { continue }
            axis.lines.append(center)
            if wide { axis.borders.append((center, smooth[left ... right].reduce(0, +))) }
        }
        axis.strength = lines.count >= 2 ? min(1, contSum / Double(lines.count) * 1.5) : 0
        return axis
    }

    /// Start of a grid of width `size` whose outer lines lie outside the photo; nil if none are missing or it cannot be
    /// told on which side. Placed by the edge that is still visible, or centrally if both are out of view.
    private static func clippedGridStart(lines: [Int], pitch: Double, size: Double, dim: Int) -> Double? {
        guard let first = lines.first.map(Double.init), let last = lines.last.map(Double.init), pitch > 0 else { return nil }
        let missing = Int(((size - (last - first)) / pitch).rounded())
        guard missing >= 1 else { return nil }
        // A Bürker pair is lost as soon as one of its lines, 0.1 pitch from the center, leaves the photo.
        let margin = 0.15 * pitch
        let isStartHidden = first - pitch < margin
        let isEndHidden = last + pitch > Double(dim - 1) - margin
        switch (isStartHidden, isEndHidden) {
        case (true, true):
            let starts = (0 ... missing).map { first - Double($0) * pitch }
            return starts.min { abs($0 + (size - Double(dim)) / 2) < abs($1 + (size - Double(dim)) / 2) }
        case (true, false): return last - size
        case (false, true): return first
        case (false, false): return nil
        }
    }

    /// First line of the pair spanning `span` pixels that is best centered. The tolerance is under half of a 50 µm
    /// square, so that neighboring lines cannot be mixed up.
    private static func centeredGridStart(lines: [Int], span: Double, dim: Int) -> Double? {
        let tolerance = max(2.0, span / 45.0)
        let starts = lines.filter { start in
            lines.contains { abs(Double($0 - start) - span) <= tolerance }
        }
        let offCenter = { (start: Int) in abs(Double(start) + (span - Double(dim)) * 0.5) }
        return starts.min { offCenter($0) < offCenter($1) }.map(Double.init)
    }

    private static func estimateSpacing(lines: [Int], dim: Int, minimumSpan: Double, minGap: Double) -> Double? {
        guard lines.count >= 2 else { return nil }
        let sorted = lines.sorted()
        var diffs: [Double] = []
        for i in 1 ..< sorted.count {
            let d = Double(sorted[i] - sorted[i - 1])
            if d >= minimumSpan * minGap && d <= Double(dim) * 0.92 {
                diffs.append(d)
            }
        }
        guard !diffs.isEmpty else { return nil }
        if diffs.count <= 2 {
            return diffs.reduce(0, +) / Double(diffs.count)
        }
        var bestVal = diffs[diffs.count / 2]
        var bestCount = 0
        for d in diffs {
            let inliers = diffs.filter { abs($0 - d) <= max(4.0, d * 0.10) }
            if inliers.count > bestCount {
                bestCount = inliers.count
                bestVal = inliers.sorted()[inliers.count / 2]
            }
        }
        return bestVal
    }

    /// Estimate the ruling along its own axis. Crossings do not follow a product model.
    /// Use the surrounding background there and wherever no cell extends beyond the band.
    private static func removeRulings(
        _ luma: [Float], mask: [Bool], fov: [Bool], width w: Int, height h: Int,
        rows: [Bool], cols: [Bool], tilt: Double, pxPerUm: Double
    ) -> [Float] {
        var valid = [Float](repeating: 0, count: w * h)
        var masked = valid
        for i in luma.indices where fov[i] && !mask[i] {
            valid[i] = 1
            masked[i] = luma[i]
        }
        let num = FloatImageOps.gaussianBlur(masked, width: w, height: h, sigma: 3.5)
        let den = FloatImageOps.gaussianBlur(valid, width: w, height: h, sigma: 3.5)
        let a = tilt * .pi / 180, c = cos(a), s = sin(a)
        let cx = Double(w - 1) / 2, cy = Double(h - 1) / 2
        let step = min(28, max(5, pxPerUm * 20))
        var out = luma
        for i in luma.indices where mask[i] {
            let x = Double(i % w), y = Double(i / w)
            let gx = Int((cx + c * (x - cx) - s * (y - cy)).rounded())
            let gy = Int((cy + s * (x - cx) + c * (y - cy)).rounded())
            let around = den[i] > 0.01 ? num[i] / den[i] : 1
            out[i] = min(1.03, max(0.97, around))
            guard cols.indices.contains(gx), rows.indices.contains(gy), rows[gy] != cols[gx],
                  den[i] > 0.01 else { continue }
            let dx = rows[gy] ? c : s, dy = rows[gy] ? -s : c
            var samples: [Float] = []
            for k in [-3, -2, -1, 1, 2, 3] {
                let u = Int((x + Double(k) * step * dx).rounded())
                let v = Int((y + Double(k) * step * dy).rounded())
                if u >= 0, u < w, v >= 0, v < h, fov[v * w + u] { samples.append(luma[v * w + u]) }
            }
            guard samples.count >= 4 else { continue }
            let axial = FloatImageOps.median(samples)
            let residual = luma[i] - axial
            if abs(around - 1) > 0.035 || abs(residual) > 0.1 {
                out[i] = 1 + min(0.4, max(-0.65, residual))
            }
        }
        return out
    }
}
