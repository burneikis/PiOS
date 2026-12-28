import PiOSCore
import SwiftUI

/// An artifact open over the chat its card is in. Held by the app model and
/// presented from the root, as an open image is.
struct OpenArtifact: Identifiable {
    let id = UUID()
    let artifact: ArtifactRef
    /// The chat it was opened from, which may show a newer version meanwhile.
    let sessionId: String?
}

/// What an `artifact` call showed: one row, of the same height before and
/// after it answers.
struct ArtifactCard: View {
    let tool: ToolExecution
    let cwd: String?
    let sessionId: String?

    var body: some View {
        if let artifact = tool.shownArtifact {
            ArtifactRow(artifact: artifact, sessionId: sessionId).cardSurface()
        } else if tool.status == .running {
            let title = tool.args?["title"]?.string ?? tool.args?["path"]?.string.map(folderName)
            ArtifactLine(symbol: "doc", title: title ?? "Artifact", detail: "Getting it ready").cardSurface()
        } else {
            // Refused, or read back without its details: what it said is all there is.
            ToolCardView(tool: tool, cwd: cwd, blocked: false)
        }
    }
}

struct ArtifactRow: View {
    let artifact: ArtifactRef
    let sessionId: String?
    @Environment(AppModel.self) private var model

    var body: some View {
        Button { model.openArtifact = OpenArtifact(artifact: artifact, sessionId: sessionId) } label: {
            ArtifactLine(symbol: symbol, title: artifact.title, detail: detail, opens: true)
        }
        .buttonStyle(.plain)
    }

    private var detail: String {
        artifact.version > 1 ? "\(artifact.label) · version \(artifact.version)" : artifact.label
    }

    private var symbol: String {
        switch artifact.kind {
        case .page: return "macwindow"
        case .image: return "photo"
        case .diff: return "plusminus"
        case .markdown, .text: return "doc.text"
        }
    }
}

private struct ArtifactLine: View {
    let symbol: String
    let title: String
    let detail: String
    var opens = false

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: symbol).font(.system(size: 13)).foregroundStyle(Theme.muted).frame(width: 16)
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.system(size: 14.5)).foregroundStyle(Theme.text)
                Text(detail).font(.system(size: 12.5)).foregroundStyle(Theme.muted)
            }
            .lineLimit(1)
            Spacer(minLength: 4)
            if opens {
                Image(systemName: "chevron.right").font(.system(size: 11, weight: .semibold)).foregroundStyle(Theme.muted)
            }
        }
        .padding(.leading, 12)
        .padding(.trailing, 10)
        .frame(minHeight: 52)
        .contentShape(Rectangle())
    }
}

/// An artifact, over the chat.
///
/// The bar is always the app's own: a page may draw what it likes under it, a
/// login form too, so what the user is looking at and the way out are never
/// the page's to draw.
struct ArtifactViewer: View {
    let open: OpenArtifact
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @State private var shown: ArtifactRef
    @State private var newest: ArtifactRef?
    @State private var data: Data?
    /// The same bytes under the artifact's own name, to hand on.
    @State private var file: URL?
    @State private var error: String?
    @State private var link: URL?

    init(open: OpenArtifact) {
        self.open = open
        _shown = State(initialValue: open.artifact)
    }

    /// The newest version the chat has shown, so one that arrives while this
    /// is open is noticed.
    private var seen: Int {
        open.sessionId.map { model.view($0).newestShown(of: open.artifact.id) } ?? 0
    }

    var body: some View {
        VStack(spacing: 0) {
            bar
            Divider().overlay(Theme.line)
            if let error {
                StatusLine(text: error, tone: .error).padding(12)
            }
            if let data {
                ArtifactContent(artifact: shown, data: data) { link = $0 }
                    .id("\(shown.id) \(shown.version)")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                Spacer()
                if error == nil { ProgressView() }
                Spacer()
            }
        }
        .background(Theme.bg.ignoresSafeArea())
        .task(id: shown) { await load() }
        .task(id: seen) { await findNewest() }
        .confirmationDialog(
            "Open this link?", isPresented: Binding(get: { link != nil }, set: { if !$0 { link = nil } }),
            titleVisibility: .visible, presenting: link
        ) { url in
            Button("Open") { openURL(url) }
            Button("Cancel", role: .cancel) {}
        } message: { url in
            Text("\(url.absoluteString)\n\nThe page asked for this, and what it added to the address goes with it.")
        }
    }

    private var bar: some View {
        HStack(spacing: 12) {
            Button { dismiss() } label: { Image(systemName: "xmark").frame(width: 32, height: 32).contentShape(Rectangle()) }
                .buttonStyle(.plain)
                .keyboardShortcut(.cancelAction)
                .accessibilityLabel("Close")
            VStack(alignment: .leading, spacing: 1) {
                Text(shown.title).font(.system(size: 15, weight: .medium)).foregroundStyle(Theme.text)
                if let newest, newest.version > 1 {
                    Text(shown.version == newest.version ? "Version \(shown.version)" : "Version \(shown.version) of \(newest.version)")
                        .font(.system(size: 12))
                        .foregroundStyle(Theme.muted)
                }
            }
            .lineLimit(1)
            Spacer(minLength: 4)
            if let newest, shown.version < newest.version {
                Button("Show newest") { shown = newest }.font(.system(size: 14))
            }
            if let file {
                ShareFileButton(file: file) { error = $0 }
            }
        }
        .foregroundStyle(Theme.text)
        .padding(.horizontal, 14)
        .frame(height: 52)
    }

    private func load() async {
        data = nil
        file = nil
        error = nil
        guard let api = model.api else { return }
        do {
            let loaded = try await api.artifact(shown)
            let name = shown.name
            file = try? temporaryPlace(for: name) { try loaded.write(to: $0) }
            data = loaded
        } catch is CancellationError {
            // Another version was asked for meanwhile.
        } catch MachineAPIError.status(404, _) {
            error = "This version is no longer kept."
        } catch let failure as URLError where failure.code != .cancelled {
            error = "Your machine can't be reached, and this hasn't been opened on this device before."
        } catch {
            if !Task.isCancelled { self.error = error.localizedDescription }
        }
    }

    /// Someone on the newest is following the work, and moves along with it;
    /// someone on an older one asked for that one.
    private func findNewest() async {
        // Without the list, the version asked for can still be read.
        guard let latest = try? await model.api?.artifactVersions(open.artifact.id).last else { return }
        let before = newest
        newest = latest
        if let before, latest.version > before.version, shown.version == before.version { shown = latest }
    }
}

private struct ArtifactContent: View {
    let artifact: ArtifactRef
    let data: Data
    let onLink: (URL) -> Void
    @AppStorage("pios.editorFontSize") private var fontSize = 12.0
    @AppStorage("pios.editor.wrap") private var wrap = true

    var body: some View {
        switch artifact.kind {
        case .markdown:
            ScrollView {
                MarkdownText(text: text)
                    .frame(maxWidth: 760)
                    .padding(16)
                    .frame(maxWidth: .infinity)
            }
        case .page:
            SealedPage(html: artifact.sealedPage(text), onLink: onLink).ignoresSafeArea(edges: .bottom)
        case .image:
            if let image = PlatformImage(data: data) {
                ZoomableImage(image: image)
            } else {
                Text("This picture can't be read.").foregroundStyle(Theme.muted)
            }
        case .diff:
            ScrollView { PatchView(patch: text).padding(12) }
        case .text:
            CodeTextView(text: .constant(text), editable: false, wrap: wrap, fontSize: fontSize) {}
        }
    }

    private var text: String { String(decoding: data, as: UTF8.self) }
}
