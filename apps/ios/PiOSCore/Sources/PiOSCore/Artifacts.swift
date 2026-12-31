import Foundation

/// Something an agent made for the user to look at: a plan, a mockup, a
/// chart. The chat carries only what a card needs, and the bytes are fetched
/// when it is opened. Matches `protocol/src/artifacts.ts`.
public struct ArtifactRef: Hashable, Sendable, Identifiable {
    public enum Kind: String, Hashable, Sendable {
        case markdown, page, image, diff, text
    }

    /// The artifact's own, the same for every version of it.
    public var id: String
    public var version: Int
    public var title: String
    /// File name, which says what to save it as.
    public var name: String
    public var kind: Kind
    public var bytes: Int

    public init?(json: JSON?) {
        guard let id = json?["id"]?.string, let version = json?["version"]?.int, let title = json?["title"]?.string,
              let name = json?["name"]?.string
        else { return nil }
        // Both end up in a path on this device.
        guard !id.isEmpty, id.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber) }), version > 0 else { return nil }
        self.id = id
        self.version = version
        self.title = title
        self.name = (name as NSString).lastPathComponent
        // A kind this build doesn't know yet can still be read as text.
        kind = json?["kind"]?.string.flatMap(Kind.init(rawValue:)) ?? .text
        bytes = json?["bytes"]?.int ?? 0
    }

    /// What the user reads under the title.
    public var label: String {
        switch kind {
        case .markdown: return "Document"
        case .page: return isDrawing ? "Drawing" : "Web page"
        case .image: return "Picture"
        case .diff: return "Changes"
        case .text: return "File"
        }
    }

    private var isDrawing: Bool { name.lowercased().hasSuffix(".svg") }

    /// The page to load for one an agent wrote, or for its drawing.
    ///
    /// The policy goes first, ahead of anything of the agent's, and a page
    /// can only ever add to it. It lets the page run and draw what it
    /// carries, and load or send nothing.
    public func sealedPage(_ text: String) -> String {
        let head = """
        <!doctype html><meta http-equiv="Content-Security-Policy" content="\(Self.policy)">\
        <meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
        """
        guard isDrawing else { return head + text }
        return head
            + "<style>html,body{margin:0;height:100%}body{display:grid;place-items:center}svg{max-width:100%;max-height:100vh}</style>"
            + text
    }

    static let policy = [
        "default-src 'none'", "script-src 'unsafe-inline' 'unsafe-eval'", "style-src 'unsafe-inline'",
        "img-src data: blob:", "font-src data:", "media-src data: blob:", "connect-src 'none'", "frame-src 'none'",
        "worker-src 'none'", "form-action 'none'", "base-uri 'none'",
    ].joined(separator: "; ")

    /// The artifacts an attribute of a message names, dropping any it can't read.
    static func list(_ text: String?) -> [ArtifactRef] {
        guard let text, let items = (try? JSON.parse(text))?.array else { return [] }
        return items.compactMap { ArtifactRef(json: $0) }
    }
}

extension ToolExecution {
    /// What an `artifact` call showed, once it has.
    public var shownArtifact: ArtifactRef? {
        toolName == "artifact" ? ArtifactRef(json: result?["details"]?["artifact"]) : nil
    }
}

extension SessionView {
    /// The highest version of an artifact this chat has shown.
    public func newestShown(of id: String) -> Int {
        tools.values.reduce(0) { newest, tool in
            guard let shown = tool.shownArtifact, shown.id == id else { return newest }
            return max(newest, shown.version)
        }
    }
}

/// Where a tapped link leads, if it is a plain web address: a page can write
/// anything, and one with a name in it can pass for another site.
public func openableLink(_ url: URL?) -> URL? {
    guard let url, let scheme = url.scheme?.lowercased(), scheme == "https" || scheme == "http",
          url.user == nil, url.password == nil, url.host != nil, url.absoluteString.count <= 2048
    else { return nil }
    return url
}
