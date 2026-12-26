import Foundation
#if canImport(XCTest)
import XCTest
#endif
@testable import CytoCountCore

extension CytoCountCoreTests {

    func testResuspensionDirectDilutionAndCryovials() {
        let plan = LabMath.computeResuspensionPlan(
            concentrationPerML: 2_500_000,
            currentVolumeML: 4.0,
            viabilityPercent: 90.0,
            useLiveOnly: true,
            targetConcentrationPerML: 1_000_000,
            vialVolumeML: 1.0,
            pelletDeadVolumeUL: 50.0
        )
        XCTAssertTrue(plan.feasible)
        XCTAssertTrue(plan.canDiluteDirectly)
        XCTAssertTrue(abs(plan.effectiveConcentrationPerML - 2_250_000) <= 1.0)
        XCTAssertTrue(abs(plan.resuspendVolumeML - 9.0) <= 1e-4)
        XCTAssertTrue(abs(plan.directAddMediaML - 5.0) <= 1e-4)
        XCTAssertTrue(abs(plan.bufferToAddUL - 8950.0) <= 0.5)
        XCTAssertTrue(plan.fullVials == 9)
    }

    func testResuspensionPelletDeadVolumeInfeasible() {
        let plan = LabMath.computeResuspensionPlan(
            concentrationPerML: 100_000,
            currentVolumeML: 1.0,
            viabilityPercent: 95.0,
            useLiveOnly: false,
            targetConcentrationPerML: 5_000_000,
            pelletDeadVolumeUL: 50.0
        )
        XCTAssertTrue(!plan.feasible)
        XCTAssertTrue(abs(plan.achievableConcentrationPerML - 2_000_000) <= 10.0)
        XCTAssertTrue(abs(plan.bufferToAddUL) <= 1e-6)
    }

    func testChromiumV3DirectLoadMatches10xTable() {
        let plan = LabMath.computeChromiumLoading(
            concentrationPerML: 1_000_000,
            viabilityPercent: 95.0,
            useLiveOnly: true,
            targetRecovery: 10_000,
            preset: .v3_1,
            stockVolumeUL: 1000.0
        )
        XCTAssertTrue(plan.feasible)
        XCTAssertTrue(!plan.needsAdjustment)
        XCTAssertTrue(plan.action == .loadDirectly)
        XCTAssertTrue(plan.cellsToLoad == 16_500)
        XCTAssertTrue(abs((plan.cellSuspensionUL ?? -1) - 17.4) <= 0.1)
        XCTAssertTrue(abs((plan.diluentUL ?? -1) - 25.8) <= 0.1)
        XCTAssertTrue(abs(plan.estimatedMultipletPct - 8.0) <= 0.01)
    }

    func testChromiumGemXV4HighRecoveryAndNucleiSafety() {
        // Nuclei mode must NOT scale down by 5% Trypan-stained viability!
        let plan = LabMath.computeChromiumLoading(
            concentrationPerML: 1_500_000,
            viabilityPercent: 5.0,
            useLiveOnly: true,
            targetRecovery: 15_000,
            preset: .gemXV4,
            stockVolumeUL: 500.0,
            isNuclei: true
        )
        XCTAssertTrue(plan.feasible)
        XCTAssertTrue(plan.action == .loadDirectly)
        XCTAssertTrue(abs(plan.cellsPerUL - 1500.0) <= 0.1)
        XCTAssertTrue(plan.cellsToLoad == 21_750)
        XCTAssertTrue(abs((plan.cellSuspensionUL ?? -1) - 14.5) <= 0.1)
        XCTAssertTrue(abs((plan.diluentUL ?? -1) - 22.1) <= 0.1)
        XCTAssertTrue(plan.diluentName == "PBS")
        XCTAssertTrue(!plan.warnings.contains { $0.contains("70%") })
    }

    func testChromiumConcentrateAndDiluteGuidance() {
        let lowStock = LabMath.computeChromiumLoading(
            concentrationPerML: 300_000,
            viabilityPercent: 92.0,
            useLiveOnly: true,
            targetRecovery: 5_000,
            preset: .v3_1,
            stockVolumeUL: 1000.0
        )
        XCTAssertTrue(lowStock.action == .concentrate)
        XCTAssertTrue(lowStock.needsAdjustment)
        XCTAssertTrue(lowStock.adjustedCellSuspensionUL != nil)

        let highStock = LabMath.computeChromiumLoading(
            concentrationPerML: 4_000_000,
            viabilityPercent: 95.0,
            useLiveOnly: true,
            targetRecovery: 5_000,
            preset: .v3_1,
            stockVolumeUL: 1000.0
        )
        XCTAssertTrue(highStock.action == .dilute)
        XCTAssertTrue(highStock.needsAdjustment)
        XCTAssertTrue(highStock.adjustedCellSuspensionUL != nil)
    }
}
