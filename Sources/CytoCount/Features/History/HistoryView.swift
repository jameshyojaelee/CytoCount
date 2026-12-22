import SwiftUI

struct HistoryView: View {
    @EnvironmentObject private var theme: ThemeManager
    @State private var records: [SampleRecord] = []
    @State private var query: String = ""
    @State private var selectedRecord: SampleRecord?

    var body: some View {
        let p = theme.palette
        ZStack {
            p.background.ignoresSafeArea()

            if records.isEmpty {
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
                                SampleThumb(path: rec.thumbnailPath)
                                VStack(alignment: .leading, spacing: 4) {
                                    Text(rec.name)
                                        .font(.subheadline.weight(.semibold))
                                        .foregroundColor(p.textPrimary)
                                    Text("\(ScientificFormatter.concentration(rec.concentrationPerML)) /mL  ·  \(String(format: "%.1f%%", rec.viabilityPercent)) viable")
                                        .font(.system(.caption, design: .monospaced))
                                        .foregroundColor(p.accent)
                                    Text("\(rec.createdAt.formatted(date: .abbreviated, time: .shortened))\(rec.project.isEmpty ? "" : " · \(rec.project)")")
                                        .font(.caption2)
                                        .foregroundColor(p.textSecondary)
                                }
                                Spacer()
                            }
                        }
                        .listRowBackground(p.surface)
                    }
                    .onDelete { offsets in
                        Task {
                            for i in offsets {
                                try? await StorageService.shared.delete(id: records[i].id)
                            }
                            await reload()
                        }
                    }
                }
                .scrollContentBackground(.hidden)
            }
        }
        .navigationTitle("Lab Notebook")
        .searchable(text: $query, prompt: "Search sample, project, operator")
        .onChange(of: query) { _ in Task { await reload() } }
        .task { await reload() }
        .sheet(item: $selectedRecord) { rec in
            NavigationStack {
                SampleDetailSheet(record: rec)
            }
        }
    }

    private func reload() async {
        records = (try? await StorageService.shared.fetchAll(query: query)) ?? []
    }
}

private struct SampleThumb: View {
    let path: String?
    var body: some View {
        if let path, let ui = UIImage(contentsOfFile: path) {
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

    var body: some View {
        let p = theme.palette
        ScrollView {
            VStack(spacing: 14) {
                if let path = record.imagePath, let img = UIImage(contentsOfFile: path) {
                    Image(uiImage: img)
                        .resizable()
                        .scaledToFit()
                        .clipShape(RoundedRectangle(cornerRadius: 14))
                }
                LabCard {
                    VStack(alignment: .leading, spacing: 8) {
                        Text(record.name).font(.headline)
                        Text("\(ScientificFormatter.concentration(record.concentrationPerML)) cells/mL")
                            .font(.system(.title3, design: .monospaced).weight(.bold))
                            .foregroundColor(p.accent)
                        Text(String(format: "Viability %.1f%% (%d live / %d dead) · Dilution %.1f×", record.viabilityPercent, record.liveCount, record.deadCount, record.dilutionFactor))
                            .font(.caption)
                            .foregroundColor(p.textSecondary)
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
