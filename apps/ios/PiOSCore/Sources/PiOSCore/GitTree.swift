import Foundation

/// Changed files as rows of a folder tree, for the changes list. Matches
/// `apps/web/src/git-tree.ts`.
///
/// Folders come before files at each level, each group sorted by name. A
/// folder holding nothing but one other folder shares its row
/// (`apps/web/src`), so a deep path does not cost a row per level before
/// reaching a file.
public enum GitTreeRow: Hashable, Sendable, Identifiable {
    case folder(path: String, label: String, depth: Int, count: Int, open: Bool)
    case file(GitFile, label: String, depth: Int)

    public var id: String {
        switch self {
        case let .folder(path, _, _, _, _): return "d:\(path)"
        case let .file(file, _, _): return "f:\(file.path)"
        }
    }

    public var depth: Int {
        switch self {
        case let .folder(_, _, depth, _, _): return depth
        case let .file(_, _, depth): return depth
        }
    }
}

public enum GitTree {
    private final class Node {
        var folders: [String: Node] = [:]
        var files: [GitFile] = []
        var count: Int { files.count + folders.values.reduce(0) { $0 + $1.count } }
    }

    /// Rows for `files`, leaving out what sits inside a folder in `closed`.
    ///
    /// `closed` holds folder paths (`apps/web/src`), so a fold survives the
    /// list changing around it. A rename is placed by its new path and keeps
    /// its old one in the label, since that is what changed.
    public static func rows(_ files: [GitFile], closed: Set<String> = []) -> [GitTreeRow] {
        let root = Node()
        for file in files {
            let parts = file.path.split(separator: "/").map(String.init)
            var at = root
            for part in parts.dropLast() {
                if let next = at.folders[part] {
                    at = next
                } else {
                    let next = Node()
                    at.folders[part] = next
                    at = next
                }
            }
            at.files.append(file)
        }

        var rows: [GitTreeRow] = []
        func walk(_ at: Node, depth: Int, prefix: String) {
            for part in at.folders.keys.sorted() {
                var folder = at.folders[part]!
                var label = part
                while folder.files.isEmpty, folder.folders.count == 1, let only = folder.folders.first {
                    label += "/\(only.key)"
                    folder = only.value
                }
                let path = prefix + label
                let open = !closed.contains(path)
                rows.append(.folder(path: path, label: label, depth: depth, count: folder.count, open: open))
                if open { walk(folder, depth: depth + 1, prefix: path + "/") }
            }
            for file in at.files.sorted(by: { name($0.path) < name($1.path) }) {
                let label = file.from.map { "\($0) → \(name(file.path))" } ?? name(file.path)
                rows.append(.file(file, label: label, depth: depth))
            }
        }
        walk(root, depth: 0, prefix: "")
        return rows
    }

    private static func name(_ path: String) -> String {
        path.split(separator: "/").last.map(String.init) ?? path
    }
}
