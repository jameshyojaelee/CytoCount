import SwiftUI

struct HistoryView: View {
    @EnvironmentObject private var theme: ThemeManager
    @State private var records: [SampleRecord] = []
    @State private var query: String = ""
    @State private var selectedRecord: SampleRecord?
    @State private var hasMore = false
    @State private var loadError: String?
    @State private var deleteError: String?

    private static let pageSize = 100

    var body: some View {
        let p = theme.palette
        ZStack {
            p.background.ignoresSafeArea()

            if let loadError {
                VStack(spacing: 12) {
                    Image(systemName: "exclamationmark.triangle")
                        .font(.system(size: 40, weight: .light))
                        .foregroundColor(p.warn)
                    Text("Notebook Could Not Be Opened")
                        .font(.headline)
                        .foregroundColor(p.textPrimary)
                    Text(loadError)
                        .font(.subheadline)
                        .foregroundColor(p.textSecondary)
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, 36)
                    Button("Try Again") { Task { await reload() } }
                        .buttonStyle(.bordered)
                }
            } else if records.isEmpty && !query.isEmpty {
                Text("No samples match \"\(query)\".")
                    .font(.subheadline)
                    .foregroundColor(p.textSecondary)
            } else if records.isEmpty {
                VStack(spacing: 12) {
                    Image(systemName: "book.closed")
                        .font(.system(size: 40, weight: .light))
                        .foregroundColor(p.accent)
                    Text("Lab Notebook Empty")
                        .font(.headline)
                        .foregroundColor(p.textPrimary)
                    Text("Saved cell counts, thumbnails, and notes will appear here.")
                        .font(.subheadline)
                        .foregroundColor(p.textSecondary)
                }
            } else {
                List {
                    ForEach(records) { rec in
                        Button { selectedRecord = rec } label: {
                            HStack(spacing: 12) {
                                SampleThumb(url: rec.thumbnailURL)
                                VStack(alignment: .leading, spacing: 4) {
                                    Text(rec.name)
                                        .font(.subheadline.weight(.semibold))
                                        .foregroundColor(p.textPrimary)
                                    Text("\(ScientificFormatter.concentration(rec.concentrationPerML)) /mL  ·  \(rec.viabilityText) viable")
                                        .font(.system(.caption, design: .monospaced))
                                        .foregroundColor(p.accent)
                                    Text("\(rec.createdAt.formatted(date: .abbreviated, time: .shortened))\(rec.project.isEmpty ? "" : " · \(rec.project)")")
                                        .font(.caption2)
                                        .foregroundColor(p.textSecondary)
                                }
                                Spacer()
                                QCStatusBadge(status: rec.qcStatus)
                            }
                        }
                        .listRowBackground(p.surface)
                    }
                    .onDelete { offsets in
                        let ids = offsets.map { records[$0].id }
                        Task { await delete(ids: ids) }
                    }

                    if hasMore {
                        ProgressView()
                            .frame(maxWidth: .infinity)
                            .listRowBackground(p.surface)
                            .task(id: records.count) { await loadMore() }
                    }
                }
                .scrollContentBackground(.hidden)
            }
        }
        .navigationTitle("Lab Notebook")
        .searchable(text: $query, prompt: "Search sample, project, operator")
        .task(id: query) { await reload() }
        .alert(
            "Sample Not Fully Deleted",
            isPresented: Binding(get: { deleteError != nil }, set: { if !$0 { deleteError = nil } })
        ) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(deleteError ?? "")
        }
        .sheet(item: $selectedRecord) { rec in
            NavigationStack {
                SampleDetailSheet(record: rec)
            }
        }
    }

    /// Reloads as many records as are shown now, so deleting far down the list keeps the position.
    private func reload() async {
        await load(limit: max(Self.pageSize, records.count), offset: 0)
    }

    private func loadMore() async {
        await load(limit: Self.pageSize, offset: records.count)
    }

    private func load(limit: Int, offset: Int) async {
        let requested = query
        do {
            // One extra record tells whether there is another page.
            let page = try await StorageService.shared.fetchAll(query: requested, limit: limit + 1, offset: offset)
            guard !Task.isCancelled, requested == query, offset == 0 || offset == records.count else { return }
            records = (offset == 0 ? [] : records) + page.prefix(limit)
            hasMore = page.count > limit
            loadError = nil
        } catch {
            // Typing in the search field cancels the previous search.
            guard !Task.isCancelled, requested == query, !(error is CancellationError) else { return }
            loadError = error.localizedDescription
        }
    }

    private func delete(ids: [String]) async {
        do {
            for id in ids { try await StorageService.shared.delete(id: id) }
        } catch {
            deleteError = error.localizedDescription
        }
        await reload()
    }
}

private struct SampleThumb: View {
    let url: URL?
    var body: some View {
        if let url, let ui = UIImage(contentsOfFile: url.path) {
            Image(uiImage: ui)
                .resizable()
                .scaledToFill()
                .frame(width: 54, height: 54)
                .clipShape(RoundedRectangle(cornerRadius: 10))
        } else {
            RoundedRectangle(cornerRadius: 10)
                .fill(Color.gray.opacity(0.2))
                .frame(width: 54, height: 54)
                .overlay(Image(systemName: "photo").foregroundColor(.secondary))
        }
    }
}

private struct SampleDetailSheet: View {
    @EnvironmentObject private var theme: ThemeManager
    @Environment(\.dismiss) private var dismiss
    let record: SampleRecord

    private var countText: String {
        record.viabilityAvailable == false
            ? "Viability N/A (\(record.liveCount + record.deadCount) cells)"
            : "Viability \(record.viabilityText) (\(record.liveCount) live / \(record.deadCount) dead)"
    }

    var body: some View {
        let p = theme.palette
        ScrollView {
            VStack(spacing: 14) {
                if let url = record.imageURL, let img = UIImage(contentsOfFile: url.path) {
                    Image(uiImage: img)
                        .resizable()
                        .scaledToFit()
                        .clipShape(RoundedRectangle(cornerRadius: 14))
                }
                LabCard {
                    VStack(alignment: .leading, spacing: 8) {
                        HStack {
                            Text(record.name).font(.headline)
                            Spacer()
                            QCStatusBadge(status: record.qcStatus)
                        }
                        Text("\(ScientificFormatter.concentration(record.concentrationPerML)) cells/mL")
                            .font(.system(.title3, design: .monospaced).weight(.bold))
                            .foregroundColor(p.accent)
                        Text("\(countText) · Dilution \(String(format: "%.1f×", record.dilutionFactor))")
                            .font(.caption)
                            .foregroundColor(p.textSecondary)
                        if let low = record.ci95Low, let high = record.ci95High, high > 0 {
                            Text("95% CI \(ScientificFormatter.concentration(low)) to \(ScientificFormatter.concentration(high)) cells/mL")
                                .font(.caption)
                                .foregroundColor(p.textSecondary)
                        }
                        if record.liveCount + record.deadCount > 0 {
                            Text(String(format: "Counting error (CV) ±%.1f%%", record.cvPercent ?? record.poissonCVPercent))
                                .font(.caption)
                                .foregroundColor(p.textSecondary)
                        }
                        if let area = record.countedAreaMm2 {
                            Text(String(format: "Counted area %.3f mm²", area) + (record.isPartialGrid == true ? " (partial grid)" : ""))
                                .font(.caption)
                                .foregroundColor(p.textSecondary)
                        }
                        if !record.notes.isEmpty {
                            Text(record.notes).font(.subheadline).padding(.top, 4)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            .padding()
        }
        .background(p.background.ignoresSafeArea())
        .navigationTitle("Sample Record")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { ToolbarItem(placement: .topBarTrailing) { Button("Done") { dismiss() } } }
    }
}
