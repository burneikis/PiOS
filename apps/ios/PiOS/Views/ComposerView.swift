import PhotosUI
import PiOSCore
import SwiftUI
import UniformTypeIdentifiers

/// Commands handled on the phone. Typed or picked, they never reach the model.
private struct NativeCommand {
    var name: String
    var hint: String
}

/// Commands about a session's project or its name, which pilot's chat has no say in.
private let projectCommands: Set<String> = ["name", "trust"]

private let nativeCommands = [
    NativeCommand(name: "model", hint: "Switch model"),
    NativeCommand(name: "thinking", hint: "Thinking level [level]"),
    NativeCommand(name: "compact", hint: "Compact context [instructions]"),
    NativeCommand(name: "autocompact", hint: "Auto-compaction [on|off]"),
    NativeCommand(name: "name", hint: "Rename session <name>"),
    NativeCommand(name: "copy", hint: "Copy the last reply"),
    NativeCommand(name: "session", hint: "Session info and stats"),
    NativeCommand(name: "export", hint: "Export to HTML [path]"),
    NativeCommand(name: "reload", hint: "Reload extensions and skills"),
    NativeCommand(name: "new", hint: "Start a new session"),
    NativeCommand(name: "sessions", hint: "Back to the session list"),
    NativeCommand(name: "trust", hint: "Trust this directory"),
    NativeCommand(name: "settings", hint: "Machine and app settings"),
]

/// A file that is not a picture, copied into the project as soon as it is picked.
private struct FileAttachment: Identifiable {
    let id = UUID()
    var name: String
    /// Set once the daemon has it.
    var path: String?
    var failed = false
}

/// Compose, then send. Prompts go through the outbox, so composing offline
/// works and a flaky connection never sends a message twice.
///
/// Input and its controls are one surface, as in the PWA. While typing the
/// pickers fold away and the field takes their room, until the text wraps:
/// then the field gets the full width back, above the controls.
struct ComposerView: View {
    let sessionId: String
    let view: SessionView
    let summary: SessionSummary?
    let isDraft: Bool
    var focused: FocusState<Bool>.Binding
    var onAllModels: () -> Void
    var onInfo: () -> Void
    var onSent: () -> Void

    @Environment(AppModel.self) private var model
    @AppStorage("pios.steeringMode") private var steeringMode = StreamingBehavior.steer.rawValue
    @State private var text = ""
    @State private var images: [ImageContent] = []
    @State private var picked: [PhotosPickerItem] = []
    @State private var files: [FileAttachment] = []
    @State private var showLibrary = false
    @State private var showFiles = false
    @State private var showCamera = false
    /// The suggestion the arrow keys are on. Mac only: a phone taps one.
    @State private var highlighted = 0
    @State private var fileMatches: [String] = []
    /// Length the text had when it first wrapped beside the buttons. The full
    /// width layout holds until the text is shorter again: measured there, the
    /// same text fits on one line and the two layouts would flip on every key.
    @State private var wrapAt: Int?
    #if os(iOS)
    /// Bumped to have SwiftUI update the text field when its text hasn't changed.
    @State private var fieldUpdates = 0
    #endif
    #if os(macOS)
    @AppStorage("pios.composer.vimKeys") private var vimKeys = false
    /// Vim's mode, or what a command has to say. Nil while it types.
    @State private var vimNote: String?
    #endif

    var body: some View {
        let typing = focused.wrappedValue && wrapAt == nil
        // One layout or the other, with the same children: the field keeps
        // its identity, and with it the keyboard, across the change.
        let layout = typing
            ? AnyLayout(HStackLayout(alignment: .bottom, spacing: 4))
            : AnyLayout(VStackLayout(alignment: .leading, spacing: 4))

        VStack(alignment: .leading, spacing: 0) {
            Fold(item: quote) { quote in
                ReplyBar(quote: quote) { model.setReply(sessionId, nil) }.padding(.bottom, 4)
            }
            Fold(open: !images.isEmpty || !files.isEmpty) { attachments.padding(.bottom, 4) }
            layout {
                // Attaching is part of writing, so it stays while typing.
                if typing { attachMenu }
                #if os(macOS)
                ComposerField(
                    placeholder: placeholder, text: $text, monospaced: isShell,
                    focusRequest: model.composerFocus[sessionId] ?? 0,
                    onSubmit: { submitFromKeyboard() },
                    onKey: { handleKey($0) },
                    onImages: { data in images += data.compactMap { encodeForPrompt($0) } },
                    onFiles: { attach($0) },
                    vim: vimKeys ? $vimNote : nil
                )
                .padding(.horizontal, 8)
                .padding(.vertical, 6)
                #else
                TextField(placeholder, text: $text, axis: .vertical)
                    // Alternating the limit is what makes SwiftUI update the
                    // field again; see `clearInput`.
                    .lineLimit(1 ... 10 + fieldUpdates % 2)
                    .font(isShell ? Theme.mono(14) : Theme.body)
                    .foregroundStyle(Theme.text)
                    .focused(focused)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 8)
                    // The size, not just the height: a layout change always
                    // reports, so the text is measured again where it lands.
                    .onGeometryChange(for: CGSize.self) { $0.size } action: { size in
                        if wrapAt == nil, wraps(size.height) { wrapAt = text.count }
                    }
                #endif
                actions(typing: typing)
            }
        }
        .padding(8)
        .glassSurface(cornerRadius: 20)
        #if os(macOS)
        // On the edge, so nothing moves as it comes and goes.
        .overlay(alignment: .topLeading) {
            if let vimNote {
                Text(vimNote)
                    .font(.system(size: 11))
                    .foregroundStyle(Theme.muted)
                    .lineLimit(1)
                    .truncationMode(.head)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 2)
                    .background(Theme.panel, in: Capsule())
                    .overlay(Capsule().strokeBorder(Theme.line))
                    .padding(.horizontal, 16)
                    .offset(y: -9)
                    .accessibilityIdentifier("vim-mode")
            }
        }
        #endif
        .animation(Motion.move, value: wrapAt == nil)
        .anchorPreference(key: SuggestionsKey.self, value: .bounds) { bounds in
            suggestions.map { Suggestions(view: $0, composer: bounds) }
        }
        .onAppear {
            text = model.client.takeRewoundText(sessionId) ?? model.composerText(sessionId)
        }
        .onChange(of: text) { _, value in
            model.setComposerText(sessionId, value)
            if let at = wrapAt, value.count < at { wrapAt = nil }
        }
        .onChange(of: view.presentation.editorText) { _, value in
            if let value { text = value }
        }
        .onChange(of: model.composerRefills[sessionId]) { _, _ in
            text = model.composerText(sessionId)
        }
        .onChange(of: picked) { _, items in Task { await attach(items) } }
        // Asked again on every opening: a reload or a newly trusted project
        // changes what pi offers, and an answer from attach would be stale.
        .onChange(of: slashQuery != nil) { _, open in
            if open, !isDraft { model.client.listCommands(sessionId) }
        }
        .photosPicker(isPresented: $showLibrary, selection: $picked, maxSelectionCount: 6, matching: .images)
        .fileImporter(isPresented: $showFiles, allowedContentTypes: [.data], allowsMultipleSelection: true) { result in
            switch result {
            case let .success(picked): attach(picked)
            case let .failure(failure): model.toast = failure.localizedDescription
            }
        }
        #if os(macOS)
        .onChange(of: slashQuery ?? mentionQuery) { highlighted = 0 }
        #else
        .fullScreenCover(isPresented: $showCamera) {
            CameraPicker { data in
                if let image = encodeForPrompt(data) { images.append(image) }
            }
            .ignoresSafeArea()
        }
        #endif
        .task(id: mentionQuery) { await searchFiles() }
    }

    /// The message being replied to, in a chat that steers.
    private var quote: QuotedMessage? {
        guard let agent = model.agentName(sessionId), let to = model.replies[sessionId] else { return nil }
        return QuotedMessage(to: to, agent: agent, sessionId: sessionId)
    }

    private var isEmpty: Bool {
        text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && images.isEmpty && uploaded.isEmpty
    }

    private var uploaded: [String] { files.compactMap(\.path) }
    private var uploading: Bool { files.contains { $0.path == nil && !$0.failed } }
    /// A file still on its way would be missing from the prompt.
    private var canSend: Bool { !isEmpty && !uploading }

    /// Pilot sits in no project, so it takes no shell commands and has no
    /// files to name.
    private var isPilot: Bool { model.isPilot(sessionId) }
    private var placeholder: String { "Message \(isPilot ? "pilot" : model.pilotProject(sessionId)?.name ?? "pi")" }
    private var isShell: Bool { !isPilot && text.hasPrefix("!") }

    #if os(iOS)
    /// More than one line at the field's own font, less its vertical padding.
    /// The fonts are fixed size, so this holds at any Dynamic Type setting.
    private func wraps(_ height: CGFloat) -> Bool {
        let font = isShell ? PlatformFont.monospacedSystemFont(ofSize: 14, weight: .regular) : PlatformFont.systemFont(ofSize: 15)
        return height - 16 > font.lineHeight * 1.5
    }
    #endif

    private var behavior: StreamingBehavior { StreamingBehavior(rawValue: steeringMode) ?? .steer }

    // MARK: Actions row

    @ViewBuilder
    private func actions(typing: Bool) -> some View {
        HStack(spacing: 4) {
            if !typing {
                attachMenu
                modelMenu
                thinkingMenu
                Spacer(minLength: 4)
            }
            // Stop sits beside Send, not instead of it: the next turn can be
            // queued while the agent still runs.
            if view.running {
                Button { model.client.interrupt(sessionId) } label: {
                    Image(systemName: "stop.fill").font(.system(size: 13)).frame(width: 36, height: 36)
                }
                .iconButton()
                .foregroundStyle(Theme.muted)
                .disabled(view.interrupting)
            }
            sendButton
        }
    }

    private var attachMenu: some View {
        Menu {
            Button { showLibrary = true } label: { Label("Photo Library", systemImage: "photo.on.rectangle") }
            #if os(iOS)
            if CameraPicker.isAvailable {
                Button { showCamera = true } label: { Label("Take Photo", systemImage: "camera") }
            }
            #endif
            Button { showFiles = true } label: { Label("Choose Files…", systemImage: "folder") }
            Button { pasteImage() } label: { Label("Paste Image", systemImage: "doc.on.clipboard") }
                .disabled(!Clipboard.hasImages)
        } label: {
            Image(systemName: "plus").font(.system(size: 17)).frame(width: 36, height: 36).contentShape(Rectangle())
        }
        .plainMenu()
        .foregroundStyle(Theme.muted)
    }

    /// Tap sends; while the agent works, a long press picks steer or follow-up
    /// for this one message.
    @ViewBuilder
    private var sendButton: some View {
        if view.running {
            Menu {
                Button { send(behavior: .steer) } label: { Label("Steer now", systemImage: "arrow.turn.down.right") }
                Button { send(behavior: .followUp) } label: { Label("Follow up after", systemImage: "text.append") }
            } label: {
                sendGlyph
                    .foregroundStyle(Theme.onAccent)
                    .padding(6)
                    .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(Theme.accent.opacity(canSend ? 1 : 0.4)))
            } primaryAction: {
                send(behavior: behavior)
            }
            .plainMenu()
            .disabled(!canSend)
        } else {
            Button { send(behavior: nil) } label: { sendGlyph }
                .primaryButton()
                .disabled(!canSend)
                .accessibilityIdentifier("send")
        }
    }

    /// The one filled control on screen; the button style supplies the fill.
    private var sendGlyph: some View {
        Image(systemName: view.running && behavior == .followUp ? "text.append" : "arrow.up")
            .font(.system(size: 16, weight: .semibold))
            .frame(width: 24, height: 24)
    }

    /// The session's model scope, as the PWA's dock picker; the whole
    /// catalogue is one more tap, in a searchable sheet.
    private var modelMenu: some View {
        let current = summary?.model
        let options = modelOptions(current: current)
        return Menu {
            if options.isEmpty {
                Button("Load models") { model.client.listModels(sessionId, create: model.create(for: sessionId)) }
            } else {
                Picker("Model", selection: Binding(
                    get: { current?.id ?? "" },
                    set: { id in
                        if let pick = options.first(where: { $0.id == id }) {
                            model.client.setModel(sessionId, provider: pick.provider, modelId: pick.modelId)
                        }
                    }
                )) {
                    ForEach(options) { option in Text(option.name).tag(option.id) }
                }
            }
            Divider()
            Button { onAllModels() } label: { Label("All models…", systemImage: "list.bullet") }
        } label: {
            pickerLabel(current?.name ?? (isDraft ? "Model" : "Default model"))
        }
        .plainMenu()
    }

    /// Scoped models, or everything when pi has no scope. The running model
    /// is always offered, or the menu would hide what is actually in use.
    private func modelOptions(current: ModelOption?) -> [ModelOption] {
        let listing = model.modelsFor(sessionId)
        let scoped = listing.models.filter(\.scoped)
        let options = scoped.isEmpty ? listing.models : scoped
        guard let current, !options.contains(where: { $0.id == current.id }) else { return options }
        return [current] + options
    }

    @ViewBuilder
    private var thinkingMenu: some View {
        let levels = summary?.thinkingLevels ?? []
        if !levels.isEmpty {
            Menu {
                Picker("Thinking", selection: Binding(
                    get: { summary?.thinkingLevel ?? "" },
                    set: { model.client.setThinkingLevel(sessionId, $0) }
                )) {
                    ForEach(levels, id: \.self) { level in Text(level.capitalized).tag(level) }
                }
            } label: {
                pickerLabel((summary?.thinkingLevel ?? "default").capitalized)
            }
            .plainMenu()
        }
    }

    private func pickerLabel(_ text: String) -> some View {
        HStack(spacing: 4) {
            Text(text).lineLimit(1)
            Image(systemName: "chevron.up.chevron.down").font(.system(size: 9, weight: .semibold))
        }
        .font(.system(size: 13))
        .foregroundStyle(Theme.muted)
        .padding(.horizontal, 10)
        .frame(height: 32)
        .contentShape(Rectangle())
    }

    private var attachments: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(Array(images.enumerated()), id: \.offset) { index, image in
                    if let data = Data(base64Encoded: image.data), let ui = PlatformImage(data: data) {
                        Image(platformImage: ui)
                            .resizable()
                            .scaledToFill()
                            .frame(width: 56, height: 56)
                            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                            .overlay(alignment: .topTrailing) {
                                Button { images.remove(at: index) } label: {
                                    Image(systemName: "xmark.circle.fill").foregroundStyle(.white, .black.opacity(0.6))
                                }
                                .iconButton()
                                .offset(x: 4, y: -4)
                            }
                    }
                }
                ForEach(files) { file in fileChip(file) }
            }
            .padding(.top, 4)
            .padding(.horizontal, 4)
        }
    }

    private func fileChip(_ file: FileAttachment) -> some View {
        HStack(spacing: 6) {
            if file.failed {
                Image(systemName: "exclamationmark.triangle").foregroundStyle(Theme.error)
            } else if file.path == nil {
                ProgressView().controlSize(.small)
            } else {
                Image(systemName: fileSymbol(file.name)).foregroundStyle(Theme.muted)
            }
            Text(file.name)
                .foregroundStyle(file.failed ? Theme.error : Theme.text)
                .lineLimit(1)
                .truncationMode(.middle)
                .frame(maxWidth: 180)
                .fixedSize(horizontal: true, vertical: false)
            Button { files.removeAll { $0.id == file.id } } label: {
                Image(systemName: "xmark").font(.system(size: 11, weight: .semibold))
                    .frame(width: 32, height: 36)
                    .contentShape(Rectangle())
            }
            .iconButton()
            .foregroundStyle(Theme.muted)
            .accessibilityLabel("Remove \(file.name)")
        }
        .font(.system(size: 13))
        .padding(.leading, 10)
        .frame(height: 36)
        .background(Theme.hover, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(file.failed ? Theme.error : .clear))
        .accessibilityElement(children: .contain)
        .accessibilityValue(file.failed ? "Failed" : file.path == nil ? "Uploading" : "Attached")
    }

    // MARK: Suggestions

    /// Vim is taking the keys for commands, so nothing is being completed.
    private var commanding: Bool {
        #if os(macOS)
        return vimNote != nil
        #else
        return false
        #endif
    }

    /// The `/word` being typed, when the whole input is one.
    private var slashQuery: String? {
        guard !commanding, text.hasPrefix("/"), !text.contains(" "), !text.contains("\n") else { return nil }
        return String(text.dropFirst()).lowercased()
    }

    /// The `@path` being typed at the end of the input.
    private var mentionQuery: String? {
        guard !isPilot, !commanding, let last = text.split(separator: " ", omittingEmptySubsequences: false).last, last.hasPrefix("@") else { return nil }
        return String(last.dropFirst())
    }

    /// Goes away once a choice is made. Drawn by the chat, over the transcript.
    private var suggestions: AnyView? {
        if let query = slashQuery {
            let entries = commandEntries(query)
            guard !entries.isEmpty else { return nil }
            return AnyView(SuggestionList(follow: entries.first { isHighlighted($0, in: entries) }.map { "/\($0.name)" }) {
                ForEach(entries, id: \.self) { entry in
                    SuggestionRow(
                        title: "/\(entry.name)", detail: entry.detail, badge: entry.badge, highlighted: isHighlighted(entry, in: entries)
                    ) {
                        text = "/\(entry.name) "
                    }
                }
            })
        }
        guard mentionQuery != nil, !fileMatches.isEmpty else { return nil }
        return AnyView(SuggestionList(follow: fileMatches.first { isHighlighted($0, in: fileMatches) }) {
            ForEach(fileMatches, id: \.self) { path in
                SuggestionRow(title: path, detail: nil, highlighted: isHighlighted(path, in: fileMatches)) { completeMention(path) }
            }
        })
    }

    private func isHighlighted<Item: Equatable>(_ item: Item, in items: [Item]) -> Bool {
        #if os(macOS)
        return items.indices.contains(highlighted) && items[highlighted] == item
        #else
        return false
        #endif
    }

    #if os(macOS)
    private var suggestionCount: Int {
        if let query = slashQuery { return commandEntries(query).count }
        return mentionQuery != nil ? fileMatches.count : 0
    }

    private func acceptSuggestion() -> Bool {
        if let query = slashQuery {
            let entries = commandEntries(query)
            guard entries.indices.contains(highlighted) else { return false }
            text = "/\(entries[highlighted].name) "
            return true
        }
        guard mentionQuery != nil, fileMatches.indices.contains(highlighted) else { return false }
        completeMention(fileMatches[highlighted])
        return true
    }

    /// Return picks the suggestion it is on, unless the command is already
    /// typed out in full, when it runs.
    private func submitFromKeyboard() {
        let complete = slashQuery.map { query in commandEntries(query).contains { $0.name.lowercased() == query } } ?? false
        if !complete, acceptSuggestion() { return }
        send(behavior: nil)
    }

    private func handleKey(_ key: ComposerKey) -> Bool {
        let count = suggestionCount
        guard count > 0 else { return false }
        switch key {
        case .up: highlighted = (highlighted + count - 1) % count
        case .down: highlighted = (highlighted + 1) % count
        case .tab: return acceptSuggestion()
        }
        return true
    }
    #endif

    private struct CommandEntry: Hashable {
        var name: String
        var detail: String?
        var badge: String
    }

    /// pi's commands ahead of the app's: they are the ones only this machine
    /// knows, and a long native list would push them out of view. Prefix
    /// matches first, so `re` means `/review` before `/pre-commit`.
    private func commandEntries(_ query: String) -> [CommandEntry] {
        let pi = model.commandsFor(sessionId).map {
            CommandEntry(name: $0.name, detail: $0.description, badge: $0.source ?? "pi")
        }
        let native = nativeCommands.filter { !isPilot || !projectCommands.contains($0.name) }.map { CommandEntry(name: $0.name, detail: $0.hint, badge: "app") }
        let matches = (pi + native).filter { query.isEmpty || $0.name.lowercased().contains(query) }
        let prefixed = matches.filter { $0.name.lowercased().hasPrefix(query) }
        return Array((prefixed + matches.filter { !$0.name.lowercased().hasPrefix(query) }).prefix(40))
    }

    private func completeMention(_ path: String) {
        var parts = text.split(separator: " ", omittingEmptySubsequences: false).map(String.init)
        guard !parts.isEmpty else { return }
        parts[parts.count - 1] = "@\(path) "
        text = parts.joined(separator: " ")
        fileMatches = []
    }

    /// Daemon-side fuzzy search: an installed picker extension cannot serve
    /// a client in RPC mode.
    private func searchFiles() async {
        guard let query = mentionQuery, let api = model.api else {
            fileMatches = []
            return
        }
        try? await Task.sleep(nanoseconds: 150_000_000)
        guard !Task.isCancelled else { return }
        let matches = try? await api.findFiles(model.project(sessionId), query: query, limit: 20)
        fileMatches = matches?.files ?? []
    }

    // MARK: Sending

    /// A screenshot is the fastest way to show the agent something, and on a
    /// phone the clipboard is often the only path to one.
    private func pasteImage() {
        images += Clipboard.images.compactMap { encodeForPrompt($0) }
    }

    private func attach(_ items: [PhotosPickerItem]) async {
        for item in items {
            guard let data = try? await item.loadTransferable(type: Data.self), let image = encodeForPrompt(data) else { continue }
            images.append(image)
        }
        picked = []
    }

    /// A picture the model can look at goes inline; anything else is uploaded.
    private func attach(_ urls: [URL]) {
        for url in urls {
            if let image = readImage(url) { images.append(image) } else { upload(url) }
        }
    }

    private func readImage(_ url: URL) -> ImageContent? {
        guard UTType(filenameExtension: url.pathExtension)?.conforms(to: .image) == true else { return nil }
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        return (try? Data(contentsOf: url)).flatMap { encodeForPrompt($0) }
    }

    private func upload(_ url: URL) {
        let file = FileAttachment(name: url.lastPathComponent)
        files.append(file)
        let project = model.project(sessionId)
        Task {
            var path: String?
            do {
                guard let api = model.api else { throw URLError(.notConnectedToInternet) }
                path = try await api.upload(project, file: url).path
            } catch {
                model.toast = "\(file.name) was not uploaded: \(error.localizedDescription)"
            }
            guard let index = files.firstIndex(where: { $0.id == file.id }) else { return }
            files[index].path = path
            files[index].failed = path == nil
        }
    }

    private func send(behavior: StreamingBehavior?) {
        #if os(macOS)
        // A click on Send leaves the field composing, with that text not in `text`.
        (NSApp.keyWindow?.firstResponder as? ComposerTextView)?.endComposing()
        #endif
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard canSend else { return }
        let bare = images.isEmpty && uploaded.isEmpty

        if bare, runNative(trimmed) {
            clearInput()
            return
        }
        // `!` runs a shell command into the conversation, `!!` for the reader
        // alone. Never queued: replayed later it would hit a tree that moved.
        if !isPilot, trimmed.hasPrefix("!"), bare {
            guard !isDraft else {
                model.toast = "Send a prompt first: a draft has no shell yet."
                return
            }
            let exclude = trimmed.hasPrefix("!!")
            let command = String(trimmed.dropFirst(exclude ? 2 : 1)).trimmingCharacters(in: .whitespaces)
            guard !command.isEmpty else { return }
            if model.client.runBash(sessionId, command, excludeFromContext: exclude) {
                clearInput()
            } else {
                model.toast = "Not connected. Shell commands are never queued."
            }
            return
        }

        model.send(sessionId: sessionId, text: promptText(trimmed, attaching: uploaded), images: images, behavior: view.running ? (behavior ?? self.behavior) : nil)
        clearInput()
        images = []
        files = []
        onSent()
    }

    /// The keyboard can edit the field without changing its text: typing out a
    /// word iOS already shows in grey, or finishing a dictation. SwiftUI then
    /// ignores the next update it has for the field, and if that is the "" of a
    /// send, the sent text stays on screen. A second update, a run loop turn
    /// later, gets through. That turn also clears what a pending autocorrection
    /// wrote back.
    private func clearInput() {
        text = ""
        DispatchQueue.main.async {
            text = ""
            #if os(iOS)
            fieldUpdates += 1
            #endif
        }
    }

    /// True when the input was a phone-side command and has been handled.
    private func runNative(_ input: String) -> Bool {
        guard input.hasPrefix("/") else { return false }
        let parts = input.dropFirst().split(separator: " ", maxSplits: 1).map(String.init)
        guard let name = parts.first?.lowercased() else { return false }
        let args = parts.count > 1 ? parts[1].trimmingCharacters(in: .whitespaces) : ""
        let client = model.client
        if isPilot, projectCommands.contains(name) { return false }
        switch name {
        case "model":
            onAllModels()
        case "thinking":
            guard !args.isEmpty else { return false }
            client.setThinkingLevel(sessionId, args)
        case "compact":
            client.compact(sessionId, instructions: args)
        case "autocompact":
            let current = summary?.autoCompaction ?? true
            let enabled = args.isEmpty ? !current : ["on", "true", "1", "yes"].contains(args.lowercased())
            client.setAutoCompaction(sessionId, enabled)
            model.toast = "Auto-compaction \(enabled ? "on" : "off")"
        case "name":
            guard !args.isEmpty else { return false }
            client.setSessionName(sessionId, args)
        case "copy":
            if let reply = view.lastAssistantText {
                Clipboard.copy(reply)
                model.toast = "Copied last reply"
            } else {
                model.toast = "Nothing to copy"
            }
        case "session":
            onInfo()
        case "export":
            client.exportSession(sessionId, path: args)
        case "reload":
            client.reload(sessionId)
        case "new":
            model.pickerStart = model.cwd(sessionId) ?? ""
        case "settings":
            model.showSettings = true
        case "sessions":
            model.show(.sessions)
            model.open(nil)
        case "trust":
            client.setSessionTrust(sessionId, true)
        default:
            return false
        }
        return true
    }
}

/// The composer's suggestions, on their way up to the chat that draws them.
struct Suggestions {
    let view: AnyView
    let composer: Anchor<CGRect>
}

struct SuggestionsKey: PreferenceKey {
    static let defaultValue: Suggestions? = nil

    static func reduce(value: inout Suggestions?, nextValue: () -> Suggestions?) { value = value ?? nextValue() }
}

/// The suggestions over the chat, resting on the composer. In the dock they
/// would push the transcript up; hung outside its bounds they would take no taps.
struct SuggestionsOverlay: View {
    let suggestions: Suggestions?

    var body: some View {
        GeometryReader { geometry in
            ZStack(alignment: .bottom) {
                if let suggestions {
                    let composer = geometry[suggestions.composer]
                    suggestions.view
                        .frame(width: composer.width)
                        .frame(height: max(composer.minY - 6, 0), alignment: .bottom)
                        .offset(x: composer.minX)
                        .transition(.opacity)
                }
            }
            .animation(Motion.fade, value: suggestions == nil)
        }
    }
}

struct SuggestionList<Content: View>: View {
    /// The row to keep in view, by its title.
    var follow: String?
    @ViewBuilder var content: Content

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 0) { content }
                    .padding(4)
            }
            .onChange(of: follow) { _, row in
                if let row { proxy.scrollTo(row) }
            }
        }
        .frame(maxHeight: 260)
        .fixedSize(horizontal: false, vertical: true)
        .glassSurface(cornerRadius: 16)
    }
}

struct SuggestionRow: View {
    let title: String
    let detail: String?
    var badge: String?
    var highlighted = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 8) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).font(Theme.mono(13)).foregroundStyle(Theme.text).lineLimit(1)
                    if let detail {
                        Text(detail).font(.system(size: 12)).foregroundStyle(Theme.muted).lineLimit(1)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                if let badge {
                    Text(badge).font(.system(size: 11)).foregroundStyle(Theme.muted)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(highlighted ? Theme.hover : .clear))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .id(title)
    }
}
