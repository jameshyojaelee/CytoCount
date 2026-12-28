import GRDB
import XCTest
@testable import CytoCount

final class NotebookSearchTests: XCTestCase {
    func testHistorySearchTreatsPunctuationLiterally() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let store = StorageService(folders: NotebookFolders(images: root, support: root))
        try await store.setup()
        let queue = try DatabaseQueue(path: root.appendingPathComponent("notebook.sqlite").path)
        try await queue.write { db in
            try db.execute(sql: """
                INSERT INTO lab_sample (
                    id, createdAt, name, project, operatorName, notes,
                    chamberType, gridMode, dilutionFactor, liveCount, deadCount, viabilityPercent,
                    concentrationPerML, meanPerSquare, poissonCVPercent, qcStatus
                ) VALUES
                    ('a', '2026-01-01', 'Run_01', 'Lot 5%\u{FE0F}', 'ID_7', 'O''Brien!_%', '', '', 1, 0, 0, 0, 0, 0, 0, ''),
                    ('b', '2026-01-02', 'RunX01', 'Lot 50\u{FE0F}', 'IDX7', 'O''Brien!XY', '', '', 1, 0, 0, 0, 0, 0, 0, '')
                """)
        }

        for query in ["  run_01 ", "5%", "id_7", "O'Brien!_%", "%", "_", "!_", "%\u{FE0F}"] {
            let records = try await store.fetchAll(query: query)
            XCTAssertEqual(records.map(\.id), ["a"], query)
        }
        let first = try await store.fetchAll(query: "  ", limit: 1)
        let next = try await store.fetchAll(query: "!", limit: 1, offset: 1)
        XCTAssertEqual(first.map(\.id), ["b"])
        XCTAssertEqual(next.map(\.id), ["a"])
    }
}
