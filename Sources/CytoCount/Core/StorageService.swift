import CytoCountCore
import Foundation
import GRDB
import UIKit

public struct SampleRecord: Identifiable, Codable, FetchableRecord, PersistableRecord {
    public static let databaseTableName = "lab_sample"

    public var id: String
    public var createdAt: Date
    public var name: String
    public var project: String
    public var operatorName: String
    public var notes: String
    public var chamberType: String
    public var gridMode: String
    public var dilutionFactor: Double
    public var liveCount: Int
    public var deadCount: Int
    public var viabilityPercent: Double
    public var concentrationPerML: Double
    public var meanPerSquare: Double
    public var poissonCVPercent: Double
    public var qcStatus: String
    public var thumbnailPath: String?
    public var imagePath: String?
}

public actor StorageService {
    public static let shared = StorageService()

    private var dbQueue: DatabaseQueue?

    public func setup() async throws {
        guard dbQueue == nil else { return }
        let base = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
        let dir = base.appendingPathComponent("CytoCount", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let dbURL = dir.appendingPathComponent("notebook.sqlite")
        let queue = try DatabaseQueue(path: dbURL.path)

        var migrator = DatabaseMigrator()
        migrator.registerMigration("v2_lab_sample") { db in
            try db.create(table: "lab_sample", ifNotExists: true) { t in
                t.column("id", .text).primaryKey()
                t.column("createdAt", .datetime).notNull()
                t.column("name", .text).notNull()
                t.column("project", .text).notNull().defaults(to: "")
                t.column("operatorName", .text).notNull().defaults(to: "")
                t.column("notes", .text).notNull().defaults(to: "")
                t.column("chamberType", .text).notNull()
                t.column("gridMode", .text).notNull()
                t.column("dilutionFactor", .double).notNull()
                t.column("liveCount", .integer).notNull()
                t.column("deadCount", .integer).notNull()
                t.column("viabilityPercent", .double).notNull()
                t.column("concentrationPerML", .double).notNull()
                t.column("meanPerSquare", .double).notNull()
                t.column("poissonCVPercent", .double).notNull()
                t.column("qcStatus", .text).notNull()
                t.column("thumbnailPath", .text)
                t.column("imagePath", .text)
            }
        }
        try migrator.migrate(queue)
        dbQueue = queue
    }

    public func save(
        analysis: AnalysisResult,
        image: UIImage?,
        name: String,
        project: String,
        operatorName: String,
        notes: String
    ) async throws -> SampleRecord {
        if dbQueue == nil { try await setup() }
        guard let dbQueue else { throw NSError(domain: "Storage", code: -1) }

        let id = UUID().uuidString
        let folder = try sampleFolder(id: id)
        var thumbPath: String?
        var imgPath: String?
        if let image {
            let annotated = ImageBridge.renderAnnotated(base: image, analysis: analysis)
            if let data = annotated.jpegData(compressionQuality: 0.85) {
                let u = folder.appendingPathComponent("annotated.jpg")
                try? data.write(to: u)
                imgPath = u.path
            }
            let thumb = ImageBridge.makeThumbnail(from: annotated, maxSide: 160)
            if let data = thumb.jpegData(compressionQuality: 0.8) {
                let u = folder.appendingPathComponent("thumb.jpg")
                try? data.write(to: u)
                thumbPath = u.path
            }
        }

        let s = analysis.summary
        let record = SampleRecord(
            id: id,
            createdAt: Date(),
            name: name.isEmpty ? "Untitled Sample" : name,
            project: project,
            operatorName: operatorName,
            notes: notes,
            chamberType: s.chamberType.rawValue,
            gridMode: s.gridMode.rawValue,
            dilutionFactor: s.dilutionFactor,
            liveCount: s.includedLive,
            deadCount: s.includedDead,
            viabilityPercent: s.viabilityPercent,
            concentrationPerML: s.concentrationPerML,
            meanPerSquare: s.meanPerLargeSquare,
            poissonCVPercent: s.poissonCVPercent,
            qcStatus: analysis.quality.status.rawValue,
            thumbnailPath: thumbPath,
            imagePath: imgPath
        )

        try await dbQueue.write { db in
            try record.insert(db)
        }
        return record
    }

    public func fetchAll(query: String = "") async throws -> [SampleRecord] {
        if dbQueue == nil { try await setup() }
        guard let dbQueue else { return [] }
        return try await dbQueue.read { db in
            let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
            if q.isEmpty {
                return try SampleRecord.order(Column("createdAt").desc).limit(200).fetchAll(db)
            } else {
                let like = "%\(q)%"
                return try SampleRecord
                    .filter(sql: "name LIKE ? OR project LIKE ? OR operatorName LIKE ? OR notes LIKE ?", arguments: [like, like, like, like])
                    .order(Column("createdAt").desc)
                    .limit(200)
                    .fetchAll(db)
            }
        }
    }

    public func delete(id: String) async throws {
        if dbQueue == nil { try await setup() }
        guard let dbQueue else { return }
        _ = try await dbQueue.write { db in
            try SampleRecord.deleteOne(db, key: id)
        }
    }

    private func sampleFolder(id: String) throws -> URL {
        let base = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
        let dir = base.appendingPathComponent("CytoCount/Samples/\(id)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }
}
