import Foundation

/// A pipe table, by the same rules as the PWA's `markdown.tsx`.
public struct MarkdownTable: Hashable, Sendable {
    public enum Alignment: Hashable, Sendable { case left, center, right }

    public var alignments: [Alignment]
    public var header: [String]
    /// Every row has as many cells as the header.
    public var rows: [[String]]

    /// The table whose header is `lines[start]`, and the index of the first
    /// line after it. Nil until the delimiter row has arrived, so a header
    /// alone mid-stream stays a paragraph rather than flickering into a grid.
    public static func parse(_ lines: [String], at start: Int) -> (table: MarkdownTable, end: Int)? {
        guard start + 1 < lines.count, lines[start].contains("|"), lines[start + 1].contains("|"),
              let alignments = delimiter(lines[start + 1]) else { return nil }
        let header = splitRow(lines[start])
        guard header.count == alignments.count else { return nil }
        var rows: [[String]] = []
        var index = start + 2
        while index < lines.count, lines[index].contains("|") {
            let cells = splitRow(lines[index]).prefix(header.count)
            rows.append(cells + Array(repeating: "", count: header.count - cells.count))
            index += 1
        }
        return (MarkdownTable(alignments: alignments, header: header, rows: rows), index)
    }

    /// `| :--- | ---: |` as alignments; nil when any cell is not dashes.
    private static func delimiter(_ line: String) -> [Alignment]? {
        var result: [Alignment] = []
        for cell in splitRow(line) {
            let left = cell.hasPrefix(":")
            let right = cell.count > 1 && cell.hasSuffix(":")
            let dashes = cell.dropFirst(left ? 1 : 0).dropLast(right ? 1 : 0)
            guard !dashes.isEmpty, dashes.allSatisfy({ $0 == "-" }) else { return nil }
            result.append(right ? (left ? .center : .right) : .left)
        }
        return result
    }

    /// Pipes inside code spans belong to the cell, not to the grid, and a
    /// backslash escapes a literal pipe.
    static func splitRow(_ line: String) -> [String] {
        var row = Substring(line.trimmingCharacters(in: .whitespacesAndNewlines))
        if row.hasPrefix("|") { row = row.dropFirst() }
        if row.hasSuffix("|"), !row.hasSuffix("\\|") { row = row.dropLast() }
        let characters = Array(row)
        var cells: [String] = []
        var cell = ""
        var fence = 0
        var index = 0
        func finish() {
            cells.append(cell.trimmingCharacters(in: .whitespacesAndNewlines))
            cell = ""
        }
        while index < characters.count {
            let character = characters[index]
            if character == "\\", index + 1 < characters.count, characters[index + 1] == "|" {
                cell.append("|")
                index += 2
            } else if character == "`" {
                let run = characters[index...].prefix { $0 == "`" }.count
                if fence == 0 { fence = run } else if fence == run { fence = 0 }
                cell += String(repeating: "`", count: run)
                index += run
            } else if character == "|", fence == 0 {
                finish()
                index += 1
            } else {
                cell.append(character)
                index += 1
            }
        }
        finish()
        return cells
    }
}
