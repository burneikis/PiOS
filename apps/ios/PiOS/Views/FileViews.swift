import PiOSCore
import SwiftUI

/// The project's files: the tree when the search is empty, the daemon's
/// gitignore-aware fuzzy search when it is not. Browsing is explicit intent
/// and shows what git hides; searching is for finding, and does not.
struct FilesView: View {
    let project: Project
    let root: String
    /// Nil is the project root.
    var path: String? = nil
    @Environment(AppModel.self) private var model
    @State private var listing: DirectoryListing? = nil
    @State private var query = ""
    @State private var matches: [String] = []
    @State private var error: String? = nil

    var body: some View {
        List {
            if let error { empty(error, color: Theme.error) }
            if !query.isEmpty {
                ForEach(matches, id: \.self) { match in
                    NavigationLink(value: ChatRoute.file(absolute(match))) {
                        fileRow(name: (match as NSString).lastPathComponent, detail: (match as NSString).deletingLastPathComponent, dir: false)
                    }
                }
                if matches.isEmpty { empty("No matching files.") }
            } else if let listing {
                ForEach(listing.entries) { entry in
                    NavigationLink(value: entry.dir == true ? ChatRoute.files(entry.path) : ChatRoute.file(entry.path)) {
                        fileRow(name: entry.name, detail: nil, dir: entry.dir == true)
                    }
                }
                if listing.entries.isEmpty { empty("Empty directory.") }
            } else if error == nil {
                HStack { Spacer(); ProgressView(); Spacer() }.listRowBackground(Color.clear)
            }
        }
        .listRowBackground(Theme.panel)
        .themedList()
        .navigationTitle(path.map { ($0 as NSString).lastPathComponent } ?? "Files")
        .inlineTitle()
        .searchable(text: $query, prompt: "Search files")
        .task(id: path) { await load() }
        .task(id: query) { await search() }
        .refreshable { await load() }
    }

    private func fileRow(name: String, detail: String?, dir: Bool) -> some View {
        HStack(spacing: 10) {
            Image(systemName: dir ? "folder" : fileSymbol(name))
                .font(.system(size: 14))
                .foregroundStyle(Theme.muted)
                .frame(width: 18)
            VStack(alignment: .leading, spacing: 1) {
                Text(name).font(.system(size: 14)).foregroundStyle(Theme.text).lineLimit(1)
                if let detail, !detail.isEmpty {
                    Text(detail).font(.system(size: 11.5)).foregroundStyle(Theme.muted).lineLimit(1).truncationMode(.head)
                }
            }
        }
    }

    /// Search results are relative to the project root.
    private func absolute(_ match: String) -> String {
        match.hasPrefix("/") ? match : (root as NSString).appendingPathComponent(match)
    }

    private func load() async {
        guard let api = model.api else { return }
        do {
            listing = try await api.tree(project, path: path)
            error = nil
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func search() async {
        guard !query.isEmpty, let api = model.api else {
            matches = []
            return
        }
        try? await Task.sleep(nanoseconds: 150_000_000)
        guard !Task.isCancelled else { return }
        matches = (try? await api.findFiles(project, query: query, limit: 60).files) ?? []
    }
}

func fileSymbol(_ name: String) -> String {
    switch (name as NSString).pathExtension.lowercased() {
    case "png", "jpg", "jpeg", "gif", "webp", "heic", "bmp": return "photo"
    case "md", "txt", "rst": return "doc.plaintext"
    case "json", "yml", "yaml", "toml": return "curlybraces"
    default: return "doc.text"
    }
}

private let imageExtensions: Set<String> = ["png", "jpg", "jpeg", "gif", "webp", "heic", "bmp"]

/// One file: read by default, edited on request, saved against the etag it
/// was loaded with. Unsaved text is kept on the device, so leaving is safe.
struct FileEditorView: View {
    let project: Project
    let path: String
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @AppStorage("pios.editorFontSize") private var fontSize = 12.0
    @AppStorage("pios.editor.wrap") private var wrap = true
    @State private var file: TextFile? = nil
    @State private var text = ""
    @State private var dirty = false
    @State private var editing = false
    @State private var restored = false
    @State private var conflict = false
    @State private var saving = false
    @State private var error: String? = nil
    @State private var image: PlatformImage? = nil
    @State private var confirmLeave = false

    private var isImage: Bool { imageExtensions.contains((path as NSString).pathExtension.lowercased()) }

    var body: some View {
        VStack(spacing: 6) {
            VStack(spacing: 6) {
                if let error { StatusLine(text: error, tone: .error) }
                if let refusal = file?.refusal { StatusLine(text: refusal, tone: .warn) }
                if restored { StatusLine(text: "Restored unsaved changes from this device.") {
                    Button("Discard") { Task { await reload() } }
                } }
                if conflict {
                    StatusLine(text: "The file changed on the machine since it was opened.", tone: .warn) {
                        Button("Reload") { Task { await reload() } }
                        Button("Overwrite") { Task { await save(force: true) } }
                    }
                }
            }
            .padding(.horizontal, 12)

            if isImage {
                if let image {
                    ScrollView([.horizontal, .vertical]) {
                        Image(platformImage: image).resizable().scaledToFit().frame(maxWidth: .infinity)
                    }
                } else {
                    Spacer()
                    ProgressView()
                    Spacer()
                }
            } else if file != nil {
                CodeTextView(
                    text: $text,
                    editable: editing && file?.editable == true,
                    wrap: wrap,
                    fontSize: fontSize,
                    onEdit: edited
                )
            } else if error == nil {
                Spacer()
                ProgressView()
                Spacer()
            }
        }
        .background(Theme.bg)
        .navigationTitle((path as NSString).lastPathComponent + (dirty ? " \u{2022}" : ""))
        .inlineTitle()
        .navigationBarBackButtonHidden(dirty)
        .toolbar { toolbar }
        .confirmationDialog("Leave with unsaved changes?", isPresented: $confirmLeave, titleVisibility: .visible) {
            Button("Leave") { dismiss() }
            Button("Stay", role: .cancel) {}
        } message: {
            Text("They are kept on this device as a draft.")
        }
        .task(id: path) { await load() }
    }

    @ToolbarContentBuilder
    private var toolbar: some ToolbarContent {
        if dirty {
            ToolbarItem(placement: .barLeading) {
                Button { confirmLeave = true } label: { Image(systemName: "chevron.left") }
            }
        }
        ToolbarItemGroup(placement: .barTrailing) {
            if file?.editable == true {
                if editing {
                    Button(saving ? "Saving..." : "Save") { Task { await save(force: false) } }
                        .keyboardShortcut("s")
                        .disabled(!dirty || saving)
                } else {
                    Button("Edit") { editing = true }
                }
            }
            Menu {
                Toggle(isOn: $wrap) { Label("Wrap lines", systemImage: "text.word.spacing") }
                Button { Clipboard.copy(text) } label: { Label("Copy contents", systemImage: "doc.on.doc") }
                Button { Clipboard.copy(path) } label: { Label("Copy path", systemImage: "link") }
                Button { Task { await share() } } label: { Label(shareFileLabel, systemImage: "square.and.arrow.up") }
                Button { Task { await reload() } } label: { Label("Reload", systemImage: "arrow.clockwise") }
            } label: {
                Image(systemName: "ellipsis")
            }
            .menuIndicator(.hidden)
        }
    }

    private var draftKey: String { "pios.filedraft.\(project.sessionId).\(path)" }

    private struct FileDraft: Codable {
        var text: String
        var etag: String
    }

    private func load() async {
        guard let api = model.api else { return }
        if isImage {
            do {
                image = PlatformImage(data: try await api.file(project, path: path))
            } catch {
                self.error = error.localizedDescription
            }
            return
        }
        do {
            let loaded = try await api.textFile(project, path: path)
            let draft = readVersioned(model.storage, draftKey, version: 1, fallback: FileDraft?.none)
            file = loaded
            // A draft from an older version is still the user's work: shown,
            // and the stale etag surfaces as a conflict on save.
            if let draft, loaded.editable {
                text = draft.text
                file?.etag = draft.etag
                dirty = true
                restored = true
                editing = true
            } else {
                text = loaded.text
            }
            error = nil
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func edited() {
        dirty = true
        if let file { writeVersioned(model.storage, draftKey, version: 1, FileDraft(text: text, etag: file.etag)) }
    }

    private func save(force: Bool) async {
        guard let api = model.api, let current = file else { return }
        saving = true
        defer { saving = false }
        error = nil
        do {
            switch try await api.saveText(project, path: path, text: text, file: current, force: force) {
            case let .saved(etag):
                file?.etag = etag
                dirty = false
                restored = false
                conflict = false
                model.storage.remove(draftKey)
            case .conflict:
                conflict = true
            case let .failed(message):
                error = message
            }
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func reload() async {
        model.storage.remove(draftKey)
        dirty = false
        restored = false
        conflict = false
        editing = false
        file = nil
        await load()
    }

    private func share() async {
        guard let api = model.api, let data = try? await api.file(project, path: path) else { return }
        model.share(data: data, named: (path as NSString).lastPathComponent)
    }
}
