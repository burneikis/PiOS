import AppKit
import PiOSCore
import SwiftUI

/// A table as one text view that scrolls sideways when it is wide.
///
/// Not a grid of cells as on iOS: each selectable `Text` is an AppKit view
/// of its own on a Mac, and a few tables of them made every frame of a
/// scroll late.
struct MarkdownTableView: View {
    let table: MarkdownTable
    @State private var available: CGFloat = .infinity

    var body: some View {
        let rendered = renderTable(table)
        let grid = SelectableText(text: rendered.text).frame(width: rendered.width)
        Group {
            // Most tables fit, and a scroll view costs time on every frame.
            // Not `ViewThatFits`, which costs more than it saves.
            if rendered.width <= available {
                grid
            } else {
                ScrollView(.horizontal, showsIndicators: false) { grid }
            }
        }
        .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { available = $0 }
    }
}

/// Past this a cell wraps, as on iOS.
private let maxColumnWidth: CGFloat = 280
private let cellPadding = CGSize(width: 10, height: 6)
private let borderWidth: CGFloat = 1

/// Columns as wide as their widest cell, up to the cap.
private func renderTable(_ table: MarkdownTable) -> (text: NSAttributedString, width: CGFloat) {
    let rows = ([table.header] + table.rows).enumerated().map { row, cells in
        cells.map {
            inlineMarkdown(
                $0, font: .systemFont(ofSize: Theme.bodySize - 1, weight: row == 0 ? .semibold : .regular), codeSize: 12.5
            )
        }
    }
    let widths = table.header.indices.map { column in
        // A point spare: a cell exactly as wide as its text can still wrap.
        min(rows.map { ceil($0[column].size().width) + 1 }.max() ?? 0, maxColumnWidth)
    }

    let grid = NSTextTable()
    grid.numberOfColumns = widths.count
    grid.layoutAlgorithm = .fixedLayoutAlgorithm
    grid.collapsesBorders = true
    let result = NSMutableAttributedString()
    for (row, cells) in rows.enumerated() {
        for (column, cell) in cells.enumerated() {
            let block = NSTextTableBlock(table: grid, startingRow: row, rowSpan: 1, startingColumn: column, columnSpan: 1)
            block.setContentWidth(widths[column], type: .absoluteValueType)
            for edge in [NSRectEdge.minX, .maxX] {
                block.setWidth(cellPadding.width, type: .absoluteValueType, for: .padding, edge: edge)
            }
            for edge in [NSRectEdge.minY, .maxY] {
                block.setWidth(cellPadding.height, type: .absoluteValueType, for: .padding, edge: edge)
            }
            block.setWidth(borderWidth, type: .absoluteValueType, for: .border)
            block.setBorderColor(NSColor(white: 1, alpha: 0.15))
            if row == 0 { block.backgroundColor = NSColor(white: 1, alpha: 0.04) }

            let style = NSMutableParagraphStyle()
            style.textBlocks = [block]
            style.lineSpacing = 3
            style.alignment = table.alignments[column].text
            // A cell is a paragraph. The last needs no end, which would
            // leave an empty line under the table.
            if row < rows.count - 1 || column < cells.count - 1 {
                var end = cell.attributes(at: cell.length - 1, effectiveRange: nil)
                // Or a code span's well would run on to the cell's edge.
                end[.backgroundColor] = nil
                cell.append(NSAttributedString(string: "\n", attributes: end))
            }
            cell.addAttribute(.paragraphStyle, value: style, range: NSRange(location: 0, length: cell.length))
            result.append(cell)
        }
    }
    let edges = 2 * cellPadding.width + 2 * borderWidth
    return (result, widths.reduce(0) { $0 + $1 + edges })
}

private extension MarkdownTable.Alignment {
    var text: NSTextAlignment {
        switch self {
        case .left: return .left
        case .center: return .center
        case .right: return .right
        }
    }
}
