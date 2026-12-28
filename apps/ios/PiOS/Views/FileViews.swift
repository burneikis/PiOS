import PhotosUI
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
    @AppStorage("pios.files.showHidden") private var showHidden = true
    @State private var choosingFiles = false
    @State private var choosingPhotos = false
    @State private var photos: [PhotosPickerItem] = []
    @State private var uploading: String? = nil
    @State private var uploaded: String? = nil
    @State private var uploadError: String? = nil
    @State private var saving: Task<Void, Never>? = nil
    @State private var large: LargeFile? = nil

    /// A file big enough to ask before fetching it.
    private struct LargeFile {
        var path: String
        var size: Int64
    }

    private func shown(_ path: String) -> Bool { showHidden || !isHiddenPath(path) }

    var body: some View {
        let matches = matches.filter(shown)
        let entries = listing?.entries.filter { shown($0.name) } ?? []
        List {
            if let error { empty(error, color: Theme.error) }
            if !query.isEmpty {
                ForEach(matches, id: \.self) { match in
                    NavigationLink(value: ChatRoute.file(absolute(match))) {
                        fileRow(name: (match as NSString).lastPathComponent, detail: (match as NSString).deletingLastPathComponent, dir: false)
                    }
                    .contextMenu { saveButton(absolute(match)) }
                }
                if matches.isEmpty { empty("No matching files.") }
            } else if listing != nil {
                ForEach(entries) { entry in
                    NavigationLink(value: entry.dir == true ? ChatRoute.files(entry.path) : ChatRoute.file(entry.path)) {
                        fileRow(name: entry.name, detail: nil, dir: entry.dir == true)
                    }
                    .contextMenu { if entry.dir != true { saveButton(entry.path) } }
                }
                if entries.isEmpty { empty(listing?.entries.isEmpty == true ? "Empty directory." : "Only hidden files here.") }
            } else if error == nil {
                HStack { Spacer(); ProgressView(); Spacer() }.listRowBackground(Color.clear)
            }
        }
        .listRowBackground(Theme.panel)
        .themedList()
        .navigationTitle(path.map { ($0 as NSString).lastPathComponent } ?? "Files")
        .inlineTitle()
        .searchable(text: $query, prompt: "Search files")
        .safeAreaInset(edge: .top, spacing: 0) { transfers }
        .toolbar {
            ToolbarItem(placement: .barTrailing) {
                Menu {
                    Section("Upload to this folder") {
                        Button { choosingFiles = true } label: { Label("Choose Files", systemImage: "folder") }
                        Button { choosingPhotos = true } label: { Label("Photo Library", systemImage: "photo.on.rectangle") }
                    }
                    .disabled(listing == nil || uploading != nil)
                    Toggle(isOn: $showHidden) { Label("Show Hidden", systemImage: "eye") }
                } label: {
                    Image(systemName: "ellipsis")
                }
                .accessibilityLabel("Folder actions")
            }
        }
        .fileImporter(isPresented: $choosingFiles, allowedContentTypes: [.data], allowsMultipleSelection: true) { result in
            switch result {
            case let .success(files): Task { await upload(files) }
            case let .failure(failure): uploadError = failure.localizedDescription
            }
        }
        .photosPicker(isPresented: $choosingPhotos, selection: $photos)
        .onChange(of: photos) { _, items in
            guard !items.isEmpty else { return }
            photos = []
            Task { await upload(items) }
        }
        .confirmationDialog(
            large.map { "Fetch \(($0.path as NSString).lastPathComponent)?" } ?? "",
            isPresented: Binding(get: { large != nil }, set: { if !$0 { large = nil } }),
            titleVisibility: .visible, presenting: large
        ) { file in
            Button("Fetch \(file.size.formatted(.byteCount(style: .file)))") { save(file.path, anySize: true) }
        }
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

    // MARK: To and from this device

    @ViewBuilder
    private var transfers: some View {
        VStack(spacing: 6) {
            if let uploading { StatusLine(text: uploading) { ProgressView().controlSize(.small) } }
            if let uploadError { StatusLine(text: uploadError, tone: .error) { Button("Dismiss") { self.uploadError = nil } } }
            if let uploaded { StatusLine(text: uploaded) { Button("Dismiss") { self.uploaded = nil } } }
            if let saving { StatusLine(text: "Fetching the file…") {
                Button("Cancel") {
                    saving.cancel()
                    self.saving = nil
                }
            } }
        }
        .padding(.horizontal, 12)
    }

    private func saveButton(_ path: String) -> some View {
        Button { save(path) } label: { Label(saveFileLabel, systemImage: "square.and.arrow.down") }
    }

    /// Fetches the file, then hands it to the share sheet, where Save to Files is.
    private func save(_ path: String, anySize: Bool = false) {
        guard let api = model.api else { return }
        saving?.cancel()
        saving = Task {
            do {
                if !anySize, let size = try await api.fileSize(project, path: path), size > largeFileBytes {
                    guard !Task.isCancelled else { return }
                    large = LargeFile(path: path, size: size)
                } else {
                    let file = try await api.download(project, path: path)
                    guard !Task.isCancelled else { return }
                    model.share(file: file)
                }
            } catch {
                // Cancelled by the reader, who already knows; a newer save owns the line.
                guard !Task.isCancelled else { return }
                model.toast = "Could not fetch it: \(error.localizedDescription)"
            }
            saving = nil
        }
    }

    private func upload(_ items: [PhotosPickerItem]) async {
        uploading = "Preparing…"
        var files: [URL] = []
        var unread = 0
        for item in items {
            if let file = try? await item.loadTransferable(type: PickedFile.self) { files.append(file.url) } else { unread += 1 }
        }
        await upload(files)
        for file in files { try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }
        if unread > 0 { uploadError = "\(unread) of \(items.count) could not be read from the photo library." }
    }

    private func upload(_ files: [URL]) async {
        defer { uploading = nil }
        guard let api = model.api, let dir = listing?.path, !files.isEmpty else { return }
        uploaded = nil
        uploadError = nil
        var landed: [String] = []
        var failed: [String] = []
        for (index, file) in files.enumerated() {
            uploading = files.count == 1 ? "Uploading \(file.lastPathComponent)..." : "Uploading \(index + 1) of \(files.count)..."
            do {
                landed.append((try await api.upload(project, file: file, dir: dir).path as NSString).lastPathComponent)
            } catch {
                failed.append("\(file.lastPathComponent) was not uploaded: \(error.localizedDescription)")
            }
        }
        // A renamed file is only noticed if it is named.
        if !landed.isEmpty { uploaded = "Uploaded \(landed.joined(separator: ", "))" }
        if !failed.isEmpty { uploadError = failed.joined(separator: "\n") }
        await load()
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
    #if os(macOS)
    @AppStorage("pios.editor.vimKeys") private var vimKeys = false
    @State private var vimStatus = ""
    #endif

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
                editor
            } else if error == nil {
                Spacer()
                ProgressView()
                Spacer()
            }
        }
        .background(Theme.bg)
        .navigationTitle((path as NSString).lastPathComponent + (dirty ? " \u{2022}" : ""))
        .inlineTitle()
        .toolbar { toolbar }
        .task(id: path) { await load() }
    }

    private var editor: some View {
        #if os(macOS)
        VStack(spacing: 0) {
            CodeTextView(
                text: $text, editable: canEdit, wrap: wrap, fontSize: fontSize, onEdit: edited,
                vim: vimKeys ? VimHost(status: $vimStatus, perform: perform) : nil
            )
            if vimKeys {
                Text(vimStatus)
                    .font(Theme.mono(12))
                    .foregroundStyle(Theme.muted)
                    .lineLimit(1)
                    .truncationMode(.head)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 5)
                    .overlay(alignment: .top) { Theme.line.frame(height: 1) }
                    .accessibilityIdentifier("vim-status")
            }
        }
        #else
        CodeTextView(text: $text, editable: canEdit, wrap: wrap, fontSize: fontSize, onEdit: edited)
        #endif
    }

    private var canEdit: Bool { editing && file?.editable == true }

    #if os(macOS)
    /// What `:w`, `:q` and the rest do. Answers with why not, if not.
    private func perform(_ request: VimRequest) -> String? {
        let unsaved = "Unsaved changes. :w saves them, or add ! to drop them."
        switch request {
        case let .write(force):
            if dirty { Task { await save(force: force) } }
        case let .writeAndClose(force):
            Task {
                if dirty {
                    guard await save(force: force) else { return }
                }
                dismiss()
            }
        case let .close(discard):
            if dirty, !discard { return unsaved }
            if discard { model.storage.remove(draftKey) }
            dismiss()
        case let .reload(force):
            if dirty, !force { return unsaved }
            Task { await reload() }
        }
        return nil
    }
    #endif

    @ToolbarContentBuilder
    private var toolbar: some ToolbarContent {
        ToolbarItemGroup(placement: .barTrailing) {
            if file?.editable == true {
                if editing {
                    Button(saving ? "Saving…" : "Save") { Task { await save(force: false) } }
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
                // Normal mode is already a mode for reading, so vim needs no Edit first.
                #if os(macOS)
                if vimKeys, loaded.editable { editing = true }
                #endif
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

    /// Whether the file was written.
    @discardableResult
    private func save(force: Bool) async -> Bool {
        guard let api = model.api, let current = file else { return false }
        saving = true
        defer { saving = false }
        error = nil
        let sent = text
        do {
            switch try await api.saveText(project, path: path, text: sent, file: current, force: force) {
            case let .saved(etag):
                file?.etag = etag
                restored = false
                conflict = false
                if text == sent {
                    dirty = false
                    model.storage.remove(draftKey)
                } else {
                    // Typed while it was saving: still unsaved, on top of what was.
                    edited()
                }
                return true
            case .conflict:
                conflict = true
            case let .failed(message):
                error = message
            }
        } catch {
            self.error = error.localizedDescription
        }
        return false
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
