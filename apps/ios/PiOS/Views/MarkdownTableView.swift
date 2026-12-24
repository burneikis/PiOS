import PiOSCore
import SwiftUI

/// A table as a grid that scrolls sideways rather than collapsing into
/// columns one word wide on a phone.
struct MarkdownTableView: View {
    let table: MarkdownTable

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            TableLayout(columns: table.header.count) {
                ForEach(Array(([table.header] + table.rows).enumerated()), id: \.offset) { row, cells in
                    ForEach(Array(cells.enumerated()), id: \.offset) { column, content in
                        cell(content, header: row == 0, alignment: table.alignments[column])
                    }
                }
            }
        }
    }

    private func cell(_ content: String, header: Bool, alignment: MarkdownTable.Alignment) -> some View {
        Text(styled(content))
            .font(.system(size: Theme.bodySize - 1, weight: header ? .semibold : .regular))
            .lineSpacing(3)
            .foregroundStyle(Theme.text)
            .tint(Theme.text)
            .multilineTextAlignment(alignment.text)
            .textSelection(.enabled)
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: alignment.frame)
            .background(header ? Color.white.opacity(0.04) : .clear)
            // Half on each side of a shared edge.
            .border(Color.white.opacity(0.15), width: 0.5)
    }

    private func styled(_ content: String) -> AttributedString {
        var text = parseInlineMarkdown(content)
        for run in text.runs {
            if run.inlinePresentationIntent?.contains(.code) == true {
                text[run.range].font = Theme.mono(12.5)
                text[run.range].backgroundColor = Theme.well
            }
            if run.link != nil { text[run.range].underlineStyle = .single }
        }
        return text
    }
}

private extension MarkdownTable.Alignment {
    var text: TextAlignment {
        switch self {
        case .left: return .leading
        case .center: return .center
        case .right: return .trailing
        }
    }

    var frame: Alignment {
        switch self {
        case .left: return .topLeading
        case .center: return .top
        case .right: return .topTrailing
        }
    }
}

/// Columns as wide as their widest cell, up to a cap past which cells wrap.
/// `Grid` cannot do this in a sideways scroller: with no width proposed, it
/// never wraps a cell.
private struct TableLayout: Layout {
    /// About 36 characters: a prose column would otherwise scroll for pages.
    static let maxColumn: CGFloat = 280

    let columns: Int

    struct Cache {
        var widths: [CGFloat]
        var heights: [CGFloat]
    }

    func makeCache(subviews: Subviews) -> Cache {
        var widths = [CGFloat](repeating: 0, count: columns)
        for (index, cell) in subviews.enumerated() {
            let ideal = ceil(cell.sizeThatFits(.unspecified).width)
            widths[index % columns] = max(widths[index % columns], min(ideal, Self.maxColumn))
        }
        var heights = [CGFloat](repeating: 0, count: subviews.count / columns)
        for (index, cell) in subviews.enumerated() {
            let fitted = cell.sizeThatFits(ProposedViewSize(width: widths[index % columns], height: nil))
            heights[index / columns] = max(heights[index / columns], ceil(fitted.height))
        }
        return Cache(widths: widths, heights: heights)
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout Cache) -> CGSize {
        CGSize(width: cache.widths.reduce(0, +), height: cache.heights.reduce(0, +))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout Cache) {
        var y = bounds.minY
        for (row, height) in cache.heights.enumerated() {
            var x = bounds.minX
            for (column, width) in cache.widths.enumerated() {
                subviews[row * columns + column].place(
                    at: CGPoint(x: x, y: y), proposal: ProposedViewSize(width: width, height: height)
                )
                x += width
            }
            y += height
        }
    }
}
