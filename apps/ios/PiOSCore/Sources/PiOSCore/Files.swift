import Foundation

/// What `/upload` answers with. The daemon never overwrites, so the name may
/// differ from the one sent.
public struct UploadedFile: Decodable, Hashable, Sendable {
    public var path: String
    /// Relative to the project, which is how the agent is told about it.
    public var relativePath: String
    public var bytes: Int
}

/// Response header with a file's size, sent even when the body is chunked.
public let fileSizeHeader = "x-file-size"

/// Files past this are fetched only when asked: on a phone it may be mobile data.
public let largeFileBytes: Int64 = 25 * 1024 * 1024

/// The prompt with its uploaded files listed under it. The model only sees
/// text and images, so a file is handed over as a path it can read with its
/// own tools. Worded as the web client words it.
public func promptText(_ text: String, attaching paths: [String]) -> String {
    guard !paths.isEmpty else { return text }
    let listed = "Attached files:\n" + paths.map { "- \($0)" }.joined(separator: "\n")
    return text.isEmpty ? listed : "\(text)\n\n\(listed)"
}

/// A dotfile, or anything inside a dot-directory: hidden by Unix convention.
public func isHiddenPath(_ path: String) -> Bool {
    path.split(separator: "/").contains { $0.hasPrefix(".") && $0 != "." && $0 != ".." }
}

/// `items` as a URL query. `URLComponents` leaves `+` alone, but the daemon
/// reads it as a space, which would rename `a+b.txt`.
public func percentEncodedQuery(_ items: [URLQueryItem]) -> String? {
    var components = URLComponents()
    components.queryItems = items
    return components.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
}
