import CytoCountCore
import Foundation
import GRDB
import UIKit

public struct SampleRecord: Identifiable, Codable, Sendable, FetchableRecord, PersistableRecord {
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
    /// Relative to the notebook folder; records saved before 2.6 hold an absolute path. Use `thumbnailURL`.
    public var thumbnailPath: String?
    /// Relative to the notebook folder; records saved before 2.6 hold an absolute path. Use `imageURL`.
    public var imagePath: String?

    // Added in 2.6; nil in older records.
    public var countedAreaMm2: Double?
    public var isPartialGrid: Bool?
    public var viabilityAvailable: Bool?
    public var ci95Low: Double?
    public var ci95High: Double?
    public var cvPercent: Double?

    public var thumbnailURL: URL? { NotebookFolders.standard.resolve(thumbnailPath) }
    public var imageURL: URL? { NotebookFolders.standard.resolve(imagePath) }

    /// "94.2%", or "N/A" when live and dead could not be told apart.
    public var viabilityText: String {
        viabilityAvailable == false ? "N/A" : String(format: "%.1f%%", viabilityPercent)
    }
}

/// Where the notebook lives. The app container moves on every update, so only paths relative to these
/// folders are stored and the folders are looked up again at each launch.
public struct NotebookFolders: Sendable {
    /// Documents/CytoCount: annotated images and thumbnails.
    public let images: URL
    /// Application Support/CytoCount: the database, and images saved before 2.6.
    public let support: URL

    public init(images: URL, support: URL) {
        self.images = images
        self.support = support
    }

    public static let standard = NotebookFolders(
        images: FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("CytoCount", isDirectory: true),
        support: FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("CytoCount", isDirectory: true)
    )

    /// Finds an existing file for a stored path, including absolute paths into a container that has moved.
    public func resolve(_ stored: String?) -> URL? {
        guard let stored, !stored.isEmpty else { return nil }
        var relative = stored
        if stored.hasPrefix("/") {
            if FileManager.default.fileExists(atPath: stored) { return URL(fileURLWithPath: stored) }
            guard let marker = stored.range(of: "/CytoCount/", options: .backwards) else { return nil }
            relative = String(stored[marker.upperBound...])
        }
        return [images, support]
            .map { $0.appendingPathComponent(relative) }
            .first { FileManager.default.fileExists(atPath: $0.path) }
    }

    /// Folder of one sample, relative to `images` or `support`.
    static func samplePath(id: String) -> String { "Samples/\(id)" }

    /// Deletes the images of one sample from both locations.
    func removeImages(sampleID: String) throws {
        // An empty or odd id would point at the folder of all samples.
        guard UUID(uuidString: sampleID) != nil else { return }
        for root in [images, support] {
            let folder = root.appendingPathComponent(Self.samplePath(id: sampleID), isDirectory: true)
            if FileManager.default.fileExists(atPath: folder.path) {
                try FileManager.default.removeItem(at: folder)
            }
        }
    }
}

public enum StorageError: LocalizedError {
    case imageEncodingFailed

    public var errorDescription: String? {
        switch self {
        case .imageEncodingFailed: return "The annotated image could not be created."
        }
    }
}

public actor StorageService {
    public static let shared = StorageService()

    private let folders: NotebookFolders
    private var dbQueue: DatabaseQueue?

    public init(folders: NotebookFolders = .standard) {
        self.folders = folders
    }

    public func setup() throws {
        _ = try database()
    }

    private func database() throws -> DatabaseQueue {
        if let dbQueue { return dbQueue }
        try FileManager.default.createDirectory(at: folders.support, withIntermediateDirectories: true)
        let queue = try DatabaseQueue(path: folders.support.appendingPathComponent("notebook.sqlite").path)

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
        migrator.registerMigration("v3_count_details") { db in
            try db.alter(table: "lab_sample") { t in
                t.add(column: "countedAreaMm2", .double)
                t.add(column: "isPartialGrid", .boolean)
                t.add(column: "viabilityAvailable", .boolean)
                t.add(column: "ci95Low", .double)
                t.add(column: "ci95High", .double)
                t.add(column: "cvPercent", .double)
            }
        }
        try migrator.migrate(queue)
        dbQueue = queue
        return queue
    }

    public func save(
        analysis: AnalysisResult,
        image: UIImage?,
        name: String,
        project: String,
        operatorName: String,
        notes: String
    ) async throws -> SampleRecord {
        let queue = try database()
        let id = UUID().uuidString
        do {
            let paths = try image.map { try writeImages(of: $0, analysis: analysis, sampleID: id) }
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
                thumbnailPath: paths?.thumbnail,
                imagePath: paths?.annotated,
                countedAreaMm2: s.countedAreaMm2,
                isPartialGrid: s.isPartialGrid,
                viabilityAvailable: analysis.shownViabilityPercent != nil,
                ci95Low: s.concentrationCI95Low,
                ci95High: s.concentrationCI95High,
                cvPercent: s.poissonCVPercent
            )
            try await queue.write { db in try record.insert(db) }
            return record
        } catch {
            // Do not leave images behind for a record that was never saved.
            try? folders.removeImages(sampleID: id)
            throw error
        }
    }

    /// Newest first. Pass `offset` to load further pages.
    public func fetchAll(query: String = "", limit: Int = 100, offset: Int = 0) async throws -> [SampleRecord] {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
        return try await database().read { db in
            var request = SampleRecord.order(Column("createdAt").desc, Column("id"))
            if !q.isEmpty {
                // SQLite reads wildcards even inside composed characters. Escape "!" first.
                let literal = q.replacingOccurrences(of: "!", with: "!!", options: .literal)
                    .replacingOccurrences(of: "%", with: "!%", options: .literal)
                    .replacingOccurrences(of: "_", with: "!_", options: .literal)
                let like = "%\(literal)%"
                request = request.filter(
                    sql: """
                        name LIKE ? ESCAPE '!' OR project LIKE ? ESCAPE '!'
                        OR operatorName LIKE ? ESCAPE '!' OR notes LIKE ? ESCAPE '!'
                        """,
                    arguments: [like, like, like, like]
                )
            }
            return try request.limit(limit, offset: offset).fetchAll(db)
        }
    }

    /// Deletes the record and its images.
    public func delete(id: String) async throws {
        _ = try await database().write { db in
            try SampleRecord.deleteOne(db, key: id)
        }
        try folders.removeImages(sampleID: id)
    }

    /// Writes both images and returns their paths relative to `folders.images`.
    private func writeImages(
        of image: UIImage,
        analysis: AnalysisResult,
        sampleID: String
    ) throws -> (annotated: String, thumbnail: String) {
        let folder = NotebookFolders.samplePath(id: sampleID)
        try FileManager.default.createDirectory(
            at: folders.images.appendingPathComponent(folder, isDirectory: true), withIntermediateDirectories: true
        )
        let annotated = ImageBridge.renderAnnotated(base: image, analysis: analysis)
        let thumbnail = ImageBridge.makeThumbnail(from: annotated, maxSide: 160)
        guard let annotatedData = annotated.jpegData(compressionQuality: 0.85),
              let thumbnailData = thumbnail.jpegData(compressionQuality: 0.8)
        else { throw StorageError.imageEncodingFailed }

        let paths = (annotated: "\(folder)/annotated.jpg", thumbnail: "\(folder)/thumb.jpg")
        try annotatedData.write(to: folders.images.appendingPathComponent(paths.annotated), options: .atomic)
        try thumbnailData.write(to: folders.images.appendingPathComponent(paths.thumbnail), options: .atomic)
        return paths
    }
}
